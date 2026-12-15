import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StateDocument, deriveKey, seal, unseal, type StorageBackend } from './state.ts';
import type { Mutations } from './mutations.ts';
import { invoke, imageMimeType } from './cli.ts';
import { digest, failure } from './mutations.ts';
import { CHUNK_BYTES, MAX_UPLOAD_BYTES, decodeChunk, downloadInput, type FileBytes } from './file-input.ts';
import { fileFormat, fileWindow } from './files.ts';
import { docxReceipt, docxTarget, docxUploadPlan, hasDocxFields, type DocxInput } from './docx-upload.ts';

const tokenPattern = /^[A-Za-z0-9_-]{1,256}$/;
export const MAX_IM_IMAGE_BYTES = 10_000_000;
// A crashed invocation cannot outlive the 300-second Vercel function limit.
const INVOCATION_MS = 300_000;
export interface UploadTargetInput extends DocxInput { name?: string; folderToken?: string; destination?: 'drive' | 'im_image' | 'docx' | 'staged'; imageType?: 'avatar' | 'message' }
export function uploadTarget(input: UploadTargetInput) {
  const { name, folderToken, destination = 'drive', imageType } = input;
  if (typeof name !== 'string' || !name.trim() || Buffer.byteLength(name) > 240 || /[\x00-\x1f\x7f/\\]/.test(name) || name === '.' || name === '..') throw failure('invalid_upload_name');
  if (destination === 'docx') {
    if (folderToken !== undefined || imageType !== undefined) throw failure('docx_does_not_accept_drive_folder_or_im_image_type');
    return docxTarget(name, input);
  }
  if (hasDocxFields(input)) throw failure('document_options_require_docx_destination');
  if (destination === 'staged') {
    if (folderToken !== undefined || imageType !== undefined) throw failure('staged_file_has_no_remote_target');
    return { name, destination } as const;
  }
  if (destination !== 'drive' && destination !== 'im_image') throw failure('invalid_upload_destination');
  if (destination === 'im_image') {
    if (folderToken !== undefined) throw failure('im_image_does_not_accept_drive_folder');
    if (imageType !== 'avatar' && imageType !== 'message') throw failure('im_image_requires_avatar_or_message_type');
    return { name, destination, imageType } as const;
  }
  if (imageType !== undefined) throw failure('image_type_requires_im_image_destination');
  if (folderToken !== undefined && !tokenPattern.test(folderToken)) throw failure('invalid_folder_token');
  // Preserve the original Drive fingerprint for in-flight uploads and retries.
  return { name, ...(folderToken ? { folderToken } : {}) };
}

export type UploadTarget = ReturnType<typeof uploadTarget>;
interface FileReceipt { fileRef: string; name: string; bytes: number; sha256: string; expiresAt: string; mimeType: string }

function uploadIntent(target: UploadTarget, bytes: number, sha256: string) {
  const operation = target.destination === 'staged' ? 'stage_file' : target.destination === 'docx' ? 'docx_media_insert'
    : target.destination === 'im_image' ? 'im_image_upload' : 'drive_upload';
  return { operation, target, bytes, sha256 };
}

function checkCapacity(records, count: number, bytes: number) {
  const live = Object.values<any>(records).filter(entry => !entry.cancelled);
  const used = live.reduce((sum, entry) => sum + (entry.result && entry.target.destination !== 'staged' ? 0 : entry.bytes), 0);
  if (live.length + count > 32 || used + bytes > 96 * 1024 * 1024) throw failure('temporary_upload_capacity_reached_cancel_or_wait_for_cleanup');
}

function uploadPlan(target: UploadTarget, bytes: Buffer) {
  if (target.destination === 'staged') throw failure('staged_file_has_no_remote_target');
  if (target.destination === 'docx') return docxUploadPlan(target, bytes);
  if (target.destination === 'im_image') {
    if (bytes.length > MAX_IM_IMAGE_BYTES) throw failure('im_image_exceeds_10_mb_limit');
    const mime = imageMimeType(bytes);
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[mime];
    const filename = `input.${extension}`;
    return { filename,
      args: ['im', 'images', 'create', `--data=${JSON.stringify({ image_type: target.imageType })}`, `--file=image=./${filename}`, '--as=user', '--json'] };
  }
  return { filename: 'input.bin',
    args: ['drive', '+upload', '--file=./input.bin', `--name=${target.name}`, ...(target.folderToken ? [`--folder-token=${target.folderToken}`] : []), '--as=user', '--json'] };
}

export class Uploads {
  state: StateDocument;
  backend: StorageBackend;
  key: Buffer;
  private stagedKey: Buffer;
  mutations: Mutations;
  remove: (paths: string[]) => Promise<void>;
  now: () => number;
  run: typeof invoke;
  download: typeof downloadInput;
  constructor({ master, mutations, state, backend, remove, now = Date.now, run = invoke, download = downloadInput }: { master: string; mutations: Mutations; state?: StateDocument; backend: StorageBackend; remove?: (paths: string[]) => Promise<void>; now?: () => number; run?: typeof invoke; download?: typeof downloadInput }) {
    this.state = state || new StateDocument({ master, name: 'uploads', backend });
    this.backend = backend;
    this.key = deriveKey(master, 'temporary-upload-chunks');
    // A pending reference must never be consumable as a Drive upload on rollback.
    this.stagedKey = deriveKey(master, 'staged-file-chunks');
    this.mutations = mutations;
    this.remove = remove || (paths => backend.remove(paths));
    this.now = now;
    this.run = run;
    this.download = download;
  }
  private id(clientId, account, requestId) { return this.state.identifier(JSON.stringify([clientId, account, requestId])); }
  owner(clientId, account) { return this.state.identifier(JSON.stringify([clientId, account])); }
  record(doc, id, clientId, account) {
    const value = doc.records[id];
    if (!value || value.owner !== this.owner(clientId, account)) throw failure('upload_not_found_for_this_client_and_account');
    if (value.cancelled || value.expires <= this.now()) throw failure('upload_expired_start_new_request');
    return value;
  }
  public(id, record) {
    return { uploadId: id, requestId: record.requestId, account: record.account, identity: 'user', name: record.target.name, bytes: record.bytes, sha256: record.sha256,
      destination: record.target.destination || 'drive', ...(record.target.imageType ? { imageType: record.target.imageType } : {}),
      ...(record.target.destination === 'docx' ? record.target : {}),
      chunkBytes: CHUNK_BYTES, chunks: Math.ceil(record.bytes / CHUNK_BYTES), stagedIndices: Object.keys(record.parts).map(Number),
      expiresAt: new Date(record.expires).toISOString(), phase: record.result ? 'done' : record.committingUntil > this.now() ? 'committing' : 'staging',
      ...(record.result ? { result: record.result } : {}) };
  }
  async reserve(clientId, account, input) {
    const { requestId, bytes, sha256 } = input;
    const target = uploadTarget(input);
    this.mutations.key(clientId, account, requestId);
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_UPLOAD_BYTES) throw failure('upload_size_must_be_1_byte_to_32_mib');
    if (target.destination === 'im_image' && bytes > MAX_IM_IMAGE_BYTES) throw failure('im_image_exceeds_10_mb_limit');
    if (!/^[a-f0-9]{64}$/.test(sha256 || '')) throw failure('upload_sha256_required');
    const receipt = await this.mutations.reserve(clientId, account, requestId, uploadIntent(target, bytes, sha256));
    return { target, receipt, openManifest: () => this.openManifest(clientId, account, requestId, target, bytes, sha256) };
  }
  async begin(clientId, account, input) {
    const reservation = await this.reserve(clientId, account, input);
    return reservation.openManifest();
  }
  private async openManifest(clientId, account, requestId, target: UploadTarget, bytes: number, sha256: string) {
    const id = this.id(clientId, account, requestId);
    const fingerprint = digest(JSON.stringify({ target, bytes, sha256 }));
    const record = await this.state.update(doc => {
      if (doc.records[id]) {
        const prior = this.record(doc, id, clientId, account);
        if (prior.fingerprint !== fingerprint) throw failure('request_id_reused_with_different_input');
        return prior;
      }
      checkCapacity(doc.records, 1, bytes);
      const value = { owner: this.owner(clientId, account), account, requestId, target, bytes, sha256, fingerprint, parts: {}, expires: this.now() + 86400_000 };
      doc.records[id] = value;
      return value;
    });
    return this.public(id, record);
  }
  path(id, index) { return `temporary-uploads/v1/${id}/${index}.json`; }
  async status(clientId, account, id) { return this.public(id, this.record(await this.state.read(), id, clientId, account)); }
  async chunk(clientId, account, { uploadId, index, data }) {
    const bytes = decodeChunk(data);
    await this.persist(clientId, account, uploadId, [{ index, bytes }]);
    return { uploadId, index, bytes: bytes.length, sha256: digest(bytes), accepted: true };
  }
  private async persist(clientId, account, uploadId, chunks: { index: number; bytes: Buffer }[]) {
    const parts = chunks.map(({ index, bytes }) => ({ index, bytes, hash: digest(bytes) }));
    const staged = await this.state.update(doc => {
      const entry = this.record(doc, uploadId, clientId, account);
      if (entry.result) throw failure('upload_already_committed');
      if (entry.committingUntil > this.now()) throw failure('upload_commit_in_progress_check_status');
      for (const { index, bytes, hash } of parts) {
        if (!Number.isInteger(index) || index < 0 || index >= Math.ceil(entry.bytes / CHUNK_BYTES) || bytes.length !== Math.min(CHUNK_BYTES, entry.bytes - index * CHUNK_BYTES)) throw failure('chunk_index_or_size_mismatch');
        if (entry.parts[index] && entry.parts[index] !== hash) throw failure('chunk_already_reserved_with_different_content');
        entry.parts[index] = hash;
      }
      return entry.target.destination === 'staged';
    });
    const key = staged ? this.stagedKey : this.key;
    for (let i = 0; i < parts.length; i += 4) {
      await Promise.all(parts.slice(i, i + 4).map(async ({ index, bytes, hash }) => {
        const path = this.path(uploadId, index);
        const body = seal({ data: bytes.toString('base64') }, key, path);
        try { if (await this.backend.compareExchange(path, null, body)) return; } catch { /* Reconcile an uncertain object create below. */ }
        const existing = await this.backend.read(path);
        if (!existing || digest(Buffer.from(unseal(existing.body, key, path).data, 'base64')) !== hash) throw failure('chunk_not_persisted_retry_same_chunk');
      }));
    }
  }
  async assemble(id, record, start = 0, end = record.bytes) {
    const count = Math.ceil(record.bytes / CHUNK_BYTES);
    if (Object.keys(record.parts).length !== count) throw failure('upload_missing_chunks');
    const key = record.target.destination === 'staged' ? this.stagedKey : this.key;
    const first = Math.floor(start / CHUNK_BYTES);
    const last = Math.ceil(end / CHUNK_BYTES);
    const chunks: Buffer[] = [];
    for (let index = first; index < last; index += 4) {
      chunks.push(...await Promise.all(Array.from({ length: Math.min(4, last - index) }, async (_, offset) => {
        const part = index + offset;
        const path = this.path(id, part);
        const blob = await this.backend.read(path);
        if (!blob) throw failure('upload_missing_chunks_retry_unconfirmed_chunk');
        const bytes = decodeChunk(unseal(blob.body, key, path).data);
        if (digest(bytes) !== record.parts[part]) throw failure('upload_chunk_integrity_failed');
        return bytes;
      })));
    }
    const bytes = Buffer.concat(chunks).subarray(start - first * CHUNK_BYTES, end - first * CHUNK_BYTES);
    if (bytes.length !== end - start || (start === 0 && end === record.bytes && digest(bytes) !== record.sha256)) throw failure('upload_size_or_sha256_mismatch');
    return bytes;
  }
  private async ready(clientId, account, id, bytes: Buffer) {
    const { mimeType, utf8 } = fileFormat(bytes);
    return this.state.update(doc => {
      const entry = this.record(doc, id, clientId, account);
      if (entry.target.destination !== 'staged') throw failure('invalid_file_reference');
      if (entry.result) return { ...entry.result, replayed: true };
      entry.utf8 = utf8;
      entry.result = { ok: true, account, identity: 'user', destination: 'staged', fileRef: id, name: entry.target.name,
        bytes: entry.bytes, sha256: entry.sha256, mimeType, expiresAt: new Date(entry.expires).toISOString() };
      return entry.result;
    });
  }
  // Reserve all parts in one metadata transaction. Publish only after every
  // encrypted chunk has been persisted. Caller-owned uploads can be retried.
  private async stage(clientId, account, requestId, { name, bytes }: FileBytes) {
    const { uploadId, result } = await this.begin(clientId, account, { requestId, destination: 'staged', name, bytes: bytes.length, sha256: digest(bytes) });
    if (result) return { ...result, replayed: true };
    return this.stageBytes(clientId, account, uploadId, bytes);
  }
  // A raw HTTP part can batch several consecutive encrypted storage chunks.
  async putBytes(clientId, account, uploadId, first: number, bytes: Buffer) {
    const chunks = Array.from({ length: Math.ceil(bytes.length / CHUNK_BYTES) }, (_, index) =>
      ({ index: first + index, bytes: bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES) }));
    await this.persist(clientId, account, uploadId, chunks);
  }
  private async stageBytes(clientId, account, uploadId, bytes: Buffer) {
    await this.putBytes(clientId, account, uploadId, 0, bytes);
    return this.ready(clientId, account, uploadId, bytes);
  }
  async stageOutputs(clientId, account, files: FileBytes[]) {
    const results: FileReceipt[] = [];
    if (!files.length) return results;
    const owner = this.owner(clientId, account);
    const batch = files.map(file => {
      const requestId = randomUUID();
      const target = uploadTarget({ name: file.name, destination: 'staged' });
      const bytes = file.bytes.length;
      if (!bytes || bytes > MAX_UPLOAD_BYTES) throw failure('upload_size_must_be_1_byte_to_32_mib');
      return { id: this.id(clientId, account, requestId), requestId, target, bytes, sha256: digest(file.bytes) };
    });
    const size = batch.reduce((sum, file) => sum + file.bytes, 0);
    // Internal output IDs are never public write IDs. Reserve the entire batch
    // atomically before the first Blob write, including on CAS retries.
    await this.state.update(doc => {
      checkCapacity(doc.records, batch.length, size);
      for (const { id, ...file } of batch) {
        doc.records[id] = { ...file, owner, account, parts: {}, expires: this.now() + 86400_000 };
      }
    });
    try {
      for (const [i, { id }] of batch.entries()) {
        results.push(await this.stageBytes(clientId, account, id, files[i].bytes));
      }
      return results;
    } catch (error) {
      // No client has these references. Release their reservations now.
      for (const { id } of batch) await this.cancel(clientId, account, id).catch(() => {});
      throw error;
    }
  }
  private reference(doc, clientId, account, id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id)) throw failure('invalid_file_reference');
    const entry = this.record(doc, id, clientId, account);
    if (entry.target.destination !== 'staged' || !entry.result) throw failure('file_reference_not_ready');
    return entry;
  }
  async resolve(clientId, account, refs: string[], check?: (name: string, bytes: number, index: number) => void): Promise<FileBytes[]> {
    if (!refs.length) return [];
    const doc = await this.state.read();
    const entries = refs.map(id => this.reference(doc, clientId, account, id));
    if (entries.reduce((n, e) => n + e.bytes, 0) > MAX_UPLOAD_BYTES) throw failure('combined_inputs_exceed_32_mib_limit');
    if (check) entries.forEach((entry, index) => check(entry.target.name, entry.bytes, index));
    const files: FileBytes[] = [];
    for (const [index, entry] of entries.entries()) files.push({ name: entry.target.name, bytes: await this.assemble(refs[index], entry) });
    return files;
  }
  async readStaged(clientId, account, { fileRef, operation, offset, limit }) {
    const entry = this.reference(await this.state.read(), clientId, account, fileRef);
    if (operation === 'text' && entry.utf8 === false) throw failure('file_is_not_utf8_text');
    if (offset > entry.bytes) throw failure('offset_past_end');
    if (operation === 'resource' && entry.bytes > 2 * 1024 * 1024) throw failure('resource_exceeds_2_mib_use_chunks');
    const end = Math.min(entry.bytes, offset + limit + (operation === 'text' ? 1 : 0));
    const bytes = operation === 'info' ? Buffer.alloc(0) : operation === 'resource' ? await this.assemble(fileRef, entry)
      : await this.assemble(fileRef, entry, offset, end);
    return fileWindow({ ...entry.result, source: 'staged' }, `lark-file://${account}/staged/${fileRef}`, operation, offset, limit, bytes, entry.utf8);
  }
  private async prepareUpload(account, target: UploadTarget, bytes: Buffer, getToken) {
    const sha256 = digest(bytes);
    const { filename, args } = uploadPlan(target, bytes);
    // Obtain/refresh credentials before reserving the irreversible write.
    const token = await getToken();
    const work = async () => {
      const result = await this.run(args, token, { timeout: 120_000, prepare: async scratch => {
        if (target.destination === 'docx') await mkdir(join(scratch, 'media'), { mode: 0o700 });
        await writeFile(join(scratch, filename), bytes, { mode: 0o600, flag: 'wx' });
      } });
      const output = JSON.parse(result.output);
      const ok = result.ok && output.ok !== false;
      const receipt = { ok, account, identity: 'user', name: target.name, bytes: bytes.length, sha256, result: output,
        destination: target.destination || 'drive',
        ...(!ok ? { instruction: 'Do not assume the upload was rolled back. Inspect the destination before using a new requestId.' } : {}) };
      if (target.destination === 'docx') return { ...receipt, ...target, ...(ok ? docxReceipt(target, output.data) : {}) };
      if (target.destination !== 'im_image') return receipt;
      const imageKey = ok ? output.data?.image_key : undefined;
      if (ok && (typeof imageKey !== 'string' || !tokenPattern.test(imageKey))) throw failure('image_upload_result_missing_key_reconcile_before_retry');
      return { ...receipt, imageType: target.imageType, ...(imageKey ? { imageKey, usage: target.imageType === 'avatar' ? 'Set im/chats/update data.avatar to this imageKey. Upload alone does not change a group.' : 'Use this imageKey in an explicitly authorized IM message. Upload alone does not send a message.' } : {}) };
    };
    return { fingerprint: uploadIntent(target, bytes.length, sha256), work };
  }
  async upload(clientId, account, requestId, target: UploadTarget, bytes: Buffer, getToken) {
    const { fingerprint, work } = await this.prepareUpload(account, target, bytes, getToken);
    return this.mutations.run(clientId, account, requestId, fingerprint, work);
  }
  async commit(clientId, account, uploadId, getToken) {
    const entry = this.record(await this.state.read(), uploadId, clientId, account);
    if (entry.result) return { ...entry.result, replayed: true };
    if (entry.committingUntil > this.now()) throw failure('upload_commit_in_progress_check_status');
    const bytes = await this.assemble(uploadId, entry);
    if (entry.target.destination === 'staged') return this.ready(clientId, account, uploadId, bytes);
    // Commit and cancel compete on the same CAS. Do not reserve a commit for
    // incomplete uploads, or hold a transaction open across the upstream call.
    const claim = await this.state.update(doc => {
      const current = this.record(doc, uploadId, clientId, account);
      if (current.result) return { result: current.result };
      if (current.committingUntil > this.now()) throw failure('upload_commit_in_progress_check_status');
      current.committingUntil = this.now() + INVOCATION_MS;
      return { until: current.committingUntil };
    });
    if (claim.result) return { ...claim.result, replayed: true };
    let result;
    try {
      result = await this.upload(clientId, account, entry.requestId, entry.target, bytes, getToken);
    } catch (error) {
      await this.state.update(doc => {
        const current = doc.records[uploadId];
        if (current?.committingUntil === claim.until) delete current.committingUntil;
      }).catch(() => {}); // The lease also expires after an interrupted invocation.
      throw error;
    }
    await this.state.update(doc => {
      const current = this.record(doc, uploadId, clientId, account);
      current.result = result;
      delete current.committingUntil;
    });
    await this.removeParts(uploadId, entry).catch(() => {}); // Cron retries cleanup if interrupted.
    return { ...result, inputRoute: 'chunked' };
  }
  async single(clientId, account, input, getToken) {
    const { requestId, name, file, data, sha256, fileRef } = input;
    this.mutations.key(clientId, account, requestId);
    if ([file, data, fileRef].filter(v => v !== undefined).length !== 1) throw failure('provide_one_native_file_or_base64_data_or_file_ref');
    if (fileRef !== undefined) {
      if (input.destination === 'staged') throw failure('reuse_staged_file_reference_directly');
      const target = uploadTarget({ ...input, name: name ?? 'attachment.bin' });
      const fingerprint = { operation: 'upload_staged', fileRef, target, name, sha256 };
      let work: () => Promise<unknown>;
      const result = await this.mutations.run(clientId, account, requestId, fingerprint, () => work(), async () => {
        const [staged] = await this.resolve(clientId, account, [fileRef], (_, bytes) => {
          if (target.destination === 'im_image' && bytes > MAX_IM_IMAGE_BYTES) throw failure('im_image_exceeds_10_mb_limit');
        });
        if (sha256 && digest(staged.bytes) !== sha256) throw failure('upload_sha256_mismatch');
        const resolved = uploadTarget({ ...input, name: name ?? staged.name });
        work = (await this.prepareUpload(account, resolved, staged.bytes, getToken)).work;
      });
      return { ...result, inputRoute: 'fileRef' };
    }
    const target = uploadTarget({ ...input, name: name || file?.file_name });
    const bytes = file ? await this.download(file.download_url, { maxBytes: target.destination === 'im_image' ? MAX_IM_IMAGE_BYTES : MAX_UPLOAD_BYTES }) : decodeChunk(data);
    if (sha256 && digest(bytes) !== sha256) throw failure('upload_sha256_mismatch');
    if (target.destination === 'staged') return this.stage(clientId, account, requestId, { name: target.name, bytes });
    const result = await this.upload(clientId, account, requestId, target, bytes, getToken);
    return { ...result, inputRoute: file ? 'native_file' : 'base64' };
  }
  async removeParts(id, entry) {
    const paths = Object.keys(entry.parts).map(index => this.path(id, index));
    if (paths.length) await this.remove(paths);
  }
  async cancel(clientId, account, id, readOnly = false) {
    const entry = await this.state.update(doc => {
      const current = this.record(doc, id, clientId, account);
      if (readOnly && !(current.result && current.target.destination === 'staged')) throw failure('insufficient_scope');
      if (current.result && current.target.destination !== 'staged') throw failure('upload_already_committed_check_status');
      if (current.committingUntil > this.now()) throw failure('upload_commit_in_progress_check_status');
      // Release both limits immediately. Keep just the reserved indices for cron
      // in case an in-flight Blob put lands after remove, or removal itself fails.
      const parts = Object.fromEntries(Object.keys(current.parts).map(index => [index, true]));
      // Do not let a still-valid requestId rebind a released fileRef.
      const ttl = current.target.destination === 'staged' ? 61 * 60_000 : INVOCATION_MS;
      doc.records[id] = { owner: current.owner, cancelled: true, parts, expires: this.now() + ttl };
      return current;
    });
    try { await this.removeParts(id, entry); }
    catch {
      return { uploadId: id, cancelled: true, cleanupPending: true,
        instruction: 'Reference revoked. Daily maintenance will retry chunk cleanup. Do not retry cancellation. No Feishu resources were deleted.' };
    }
    return { uploadId: id, cancelled: true, instruction: 'Staging cancelled. This does not undo a Drive upload, document insertion, IM image upload or group update.' };
  }
  async cleanup() {
    const saved = await this.state.read();
    let removed = 0;
    for (const [id, entry] of Object.entries(saved.records)) if (entry.expires < this.now() || (entry.result && entry.target.destination !== 'staged')) {
      await this.removeParts(id, entry);
      await this.state.update(doc => {
        if (doc.records[id]?.expires < this.now()) { delete doc.records[id]; removed++; }
        else if (doc.records[id]?.result && doc.records[id].target.destination !== 'staged') doc.records[id].parts = {};
      });
    }
    return { removed, stagingTtlHours: 24 };
  }
}
