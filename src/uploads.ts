import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StateDocument, deriveKey, seal, unseal, type StorageBackend } from './state.ts';
import type { Mutations } from './mutations.ts';
import { invoke, imageMimeType } from './cli.ts';
import { digest, failure } from './mutations.ts';
import { CHUNK_BYTES, MAX_UPLOAD_BYTES, decodeChunk, downloadInput } from './file-input.ts';
import { docxTarget, hasDocxFields, insertDocxMedia, validateDocxMedia, type DocxInput } from './docx-upload.ts';

const tokenPattern = /^[A-Za-z0-9_-]{1,256}$/;
export const MAX_IM_IMAGE_BYTES = 10_000_000;
// A crashed invocation cannot outlive the 300-second Vercel function limit.
const INVOCATION_MS = 300_000;
export interface UploadTargetInput extends DocxInput { name?: string; folderToken?: string; destination?: 'drive' | 'im_image' | 'docx'; imageType?: 'avatar' | 'message' }
export function uploadTarget(input: UploadTargetInput) {
  const { name, folderToken, destination = 'drive', imageType } = input;
  if (typeof name !== 'string' || !name.trim() || Buffer.byteLength(name) > 240 || /[\x00-\x1f\x7f/\\]/.test(name) || name === '.' || name === '..') throw failure('invalid_upload_name');
  if (destination === 'docx') {
    if (folderToken !== undefined || imageType !== undefined) throw failure('docx_does_not_accept_drive_folder_or_im_image_type');
    return docxTarget(name, input);
  }
  if (hasDocxFields(input)) throw failure('document_options_require_docx_destination');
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

type UploadTarget = ReturnType<typeof uploadTarget>;

function uploadPlan(target: UploadTarget, bytes: Buffer) {
  if (target.destination === 'docx') {
    validateDocxMedia(target, bytes);
    return { operation: 'docx_media_insert' as const, docx: target };
  }
  if (target.destination === 'im_image') {
    if (bytes.length > MAX_IM_IMAGE_BYTES) throw failure('im_image_exceeds_10_mb_limit');
    const mime = imageMimeType(bytes);
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[mime];
    const filename = `input.${extension}`;
    return { operation: 'im_image_upload', filename,
      args: ['im', 'images', 'create', `--data=${JSON.stringify({ image_type: target.imageType })}`, `--file=image=./${filename}`, '--as=user', '--json'] };
  }
  return { operation: 'drive_upload', filename: 'input.bin',
    args: ['drive', '+upload', '--file=./input.bin', `--name=${target.name}`, ...(target.folderToken ? [`--folder-token=${target.folderToken}`] : []), '--as=user', '--json'] };
}

export class Uploads {
  state: StateDocument;
  backend: StorageBackend;
  key: Buffer;
  mutations: Mutations;
  remove: (paths: string[]) => Promise<void>;
  now: () => number;
  run: typeof invoke;
  download: typeof downloadInput;
  constructor({ master, mutations, state, backend, remove, now = Date.now, run = invoke, download = downloadInput }: { master: string; mutations: Mutations; state?: StateDocument; backend: StorageBackend; remove?: (paths: string[]) => Promise<void>; now?: () => number; run?: typeof invoke; download?: typeof downloadInput }) {
    this.state = state || new StateDocument({ master, name: 'uploads', backend });
    this.backend = backend;
    this.key = deriveKey(master, 'temporary-upload-chunks');
    this.mutations = mutations;
    this.remove = remove || (paths => backend.remove(paths));
    this.now = now;
    this.run = run;
    this.download = download;
  }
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
  async begin(clientId, account, input) {
    const { requestId, bytes, sha256 } = input;
    const target = uploadTarget(input);
    this.mutations.key(clientId, account, requestId);
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_UPLOAD_BYTES) throw failure('upload_size_must_be_1_byte_to_32_mib');
    if (target.destination === 'im_image' && bytes > MAX_IM_IMAGE_BYTES) throw failure('im_image_exceeds_10_mb_limit');
    if (!/^[a-f0-9]{64}$/.test(sha256 || '')) throw failure('upload_sha256_required');
    const id = this.state.identifier(JSON.stringify([clientId, account, requestId]));
    const fingerprint = digest(JSON.stringify({ target, bytes, sha256 }));
    const record = await this.state.update(doc => {
      if (doc.records[id]) {
        const prior = this.record(doc, id, clientId, account);
        if (prior.fingerprint !== fingerprint) throw failure('request_id_reused_with_different_input');
        return prior;
      }
      const entries = Object.values(doc.records).filter(entry => !entry.cancelled);
      if (entries.length >= 32 || entries.filter(v => !v.result).reduce((sum, v) => sum + v.bytes, 0) + bytes > 96 * 1024 * 1024) throw failure('temporary_upload_capacity_reached_cancel_or_wait_for_cleanup');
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
    const hash = digest(bytes);
    await this.state.update(doc => {
      const entry = this.record(doc, uploadId, clientId, account);
      if (entry.result) throw failure('upload_already_committed');
      if (entry.committingUntil > this.now()) throw failure('upload_commit_in_progress_check_status');
      if (!Number.isInteger(index) || index < 0 || index >= Math.ceil(entry.bytes / CHUNK_BYTES) || bytes.length !== Math.min(CHUNK_BYTES, entry.bytes - index * CHUNK_BYTES)) throw failure('chunk_index_or_size_mismatch');
      if (entry.parts[index] && entry.parts[index] !== hash) throw failure('chunk_already_reserved_with_different_content');
      entry.parts[index] = hash;
    });
    const path = this.path(uploadId, index);
    let written = false;
    try { written = await this.backend.compareExchange(path, null, seal({ data }, this.key, path)); } catch { /* Reconcile an uncertain object create below. */ }
    if (!written) {
      const existing = await this.backend.read(path);
      if (!existing || digest(Buffer.from(unseal(existing.body, this.key, path).data, 'base64')) !== hash) throw failure('chunk_not_persisted_retry_same_chunk');
    }
    return { uploadId, index, bytes: bytes.length, sha256: hash, accepted: true };
  }
  async assemble(id, record) {
    const count = Math.ceil(record.bytes / CHUNK_BYTES);
    if (Object.keys(record.parts).length !== count) throw failure('upload_missing_chunks');
    const chunks: Buffer[] = [];
    for (let index = 0; index < count; index += 4) {
      chunks.push(...await Promise.all(Array.from({ length: Math.min(4, count - index) }, async (_, offset) => {
        const part = index + offset;
        const path = this.path(id, part);
        const blob = await this.backend.read(path);
        if (!blob) throw failure('upload_missing_chunks_retry_unconfirmed_chunk');
        const bytes = decodeChunk(unseal(blob.body, this.key, path).data);
        if (digest(bytes) !== record.parts[part]) throw failure('upload_chunk_integrity_failed');
        return bytes;
      })));
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== record.bytes || digest(bytes) !== record.sha256) throw failure('upload_size_or_sha256_mismatch');
    return bytes;
  }
  async upload(clientId, account, requestId, target: UploadTarget, bytes: Buffer, getToken) {
    const sha256 = digest(bytes);
    const plan = uploadPlan(target, bytes);
    // Obtain/refresh credentials before reserving the irreversible write.
    const token = await getToken();
    return this.mutations.run(clientId, account, requestId, { operation: plan.operation, target, bytes: bytes.length, sha256 }, async () => {
      if (plan.docx) return { account, identity: 'user', bytes: bytes.length, sha256, ...plan.docx,
        ...await insertDocxMedia(plan.docx, bytes, token, this.run) };
      const result = await this.run(plan.args, token, { timeout: 120_000, prepare: async scratch => {
        await writeFile(join(scratch, plan.filename), bytes, { mode: 0o600, flag: 'wx' });
      } });
      const output = JSON.parse(result.output);
      const ok = result.ok && output.ok !== false;
      const receipt = { ok, account, identity: 'user', name: target.name, bytes: bytes.length, sha256, result: output,
        destination: target.destination || 'drive',
        ...(!ok ? { instruction: 'Do not assume the upload was rolled back. Inspect the destination before using a new requestId.' } : {}) };
      if (target.destination !== 'im_image') return receipt;
      const imageKey = ok ? output.data?.image_key : undefined;
      if (ok && (typeof imageKey !== 'string' || !tokenPattern.test(imageKey))) throw failure('image_upload_result_missing_key_reconcile_before_retry');
      return { ...receipt, imageType: target.imageType, ...(imageKey ? { imageKey, usage: target.imageType === 'avatar' ? 'Set im/chats/update data.avatar to this imageKey. Upload alone does not change a group.' : 'Use this imageKey in an explicitly authorized IM message. Upload alone does not send a message.' } : {}) };
    });
  }
  async commit(clientId, account, uploadId, getToken) {
    const entry = this.record(await this.state.read(), uploadId, clientId, account);
    if (entry.result) return { ...entry.result, replayed: true };
    if (entry.committingUntil > this.now()) throw failure('upload_commit_in_progress_check_status');
    const bytes = await this.assemble(uploadId, entry);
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
    const { requestId, name, file, data, sha256 } = input;
    const target = uploadTarget({ ...input, name: name || file?.file_name });
    this.mutations.key(clientId, account, requestId);
    if (Boolean(file) === Boolean(data)) throw failure('provide_one_native_file_or_base64_data');
    const bytes = file ? await this.download(file.download_url, { maxBytes: target.destination === 'im_image' ? MAX_IM_IMAGE_BYTES : MAX_UPLOAD_BYTES }) : decodeChunk(data);
    if (sha256 && digest(bytes) !== sha256) throw failure('upload_sha256_mismatch');
    const result = await this.upload(clientId, account, requestId, target, bytes, getToken);
    return { ...result, inputRoute: file ? 'native_file' : 'base64' };
  }
  async removeParts(id, entry) {
    const paths = Object.keys(entry.parts).map(index => this.path(id, index));
    if (paths.length) await this.remove(paths);
  }
  async cancel(clientId, account, id) {
    const entry = await this.state.update(doc => {
      const current = this.record(doc, id, clientId, account);
      if (current.result) throw failure('upload_already_committed_check_status');
      if (current.committingUntil > this.now()) throw failure('upload_commit_in_progress_check_status');
      // Release both limits immediately. Keep just the reserved indices for cron
      // in case an in-flight Blob put lands after remove, or removal itself fails.
      const parts = Object.fromEntries(Object.keys(current.parts).map(index => [index, true]));
      doc.records[id] = { owner: current.owner, cancelled: true, parts, expires: this.now() + INVOCATION_MS };
      return current;
    });
    await this.removeParts(id, entry);
    return { uploadId: id, cancelled: true, instruction: 'Staging cancelled. This does not undo a Drive upload, document insertion, IM image upload or group update.' };
  }
  async cleanup() {
    const saved = await this.state.read();
    let removed = 0;
    for (const [id, entry] of Object.entries(saved.records)) if (entry.expires < this.now() || entry.result) {
      await this.removeParts(id, entry);
      await this.state.update(doc => {
        if (doc.records[id]?.expires < this.now()) { delete doc.records[id]; removed++; }
        else if (doc.records[id]?.result) doc.records[id].parts = {};
      });
    }
    return { removed, stagingTtlHours: 24 };
  }
}
