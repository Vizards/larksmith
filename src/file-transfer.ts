import type { IncomingMessage } from 'node:http';
import { EncryptJWT, jwtDecrypt } from 'jose';
import { CHUNK_BYTES, MAX_UPLOAD_BYTES } from './file-input.ts';
import { digest, failure, validateWriteRequest } from './mutations.ts';
import { deriveKey, isStateFailure } from './state.ts';
import type { Uploads, UploadTarget } from './uploads.ts';

// Leave headroom under the Vercel Function body limit. A transfer part
// consists of whole storage chunks except for the final short chunk.
export const PART_BYTES = 16 * CHUNK_BYTES;
export const TRANSFER_PATH = '/file-transfer';
export const TICKET_SECONDS = 600;
const TYPE = 'larksmith-file+jwt';
interface Access { grantId: string; clientId: string; expiresAt: number; scopes: string[] }
interface Ticket {
  clientId: string; grantId: string; account: string; requestId: string; bytes: number; sha256: string;
  exp: number; target?: UploadTarget; uploadId?: string;
}

async function readPart(req: IncomingMessage, expected: number) {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) !== expected) throw failure('transfer_length_mismatch');
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > expected) throw failure('transfer_length_mismatch');
    chunks.push(chunk);
  }
  if (length !== expected) throw failure('transfer_length_mismatch');
  return Buffer.concat(chunks, length);
}

export function fileTransfer(issuer: string, master: string, uploads: Uploads,
  hasGrant: (grantId: string, clientId: string) => Promise<boolean>, userToken: (account: string) => Promise<unknown>) {
  const key = deriveKey(master, 'file-transfer-ticket-v1');
  const url = issuer + TRANSFER_PATH;

  async function prepare(auth: Access, account: string, input) {
    if (!auth.scopes.includes('lark:write')) throw failure('insufficient_scope');
    if (!input.destination || [input.file, input.data, input.fileRef, input.uploadId, input.index].some(v => v !== undefined)) {
      throw failure('prepare_requires_explicit_destination_and_metadata_only');
    }
    const { requestId, bytes, sha256 } = input;
    const deadline = Math.floor(validateWriteRequest(requestId) / 1000);
    const now = Math.floor(Date.now() / 1000);
    const exp = Math.min(now + TICKET_SECONDS, auth.expiresAt, deadline);
    if (!Number.isSafeInteger(exp) || exp <= now) throw failure('transfer_window_closed');
    const { clientId, grantId } = auth;
    const direct = input.destination !== 'staged' && bytes <= PART_BYTES;
    const ticket: Ticket = { grantId, clientId, account, requestId, bytes, sha256, exp };
    // The write receipt can be durable even if the final manifest update failed.
    // Check it before opening a manifest or issuing a replacement ticket.
    const { target, receipt, openManifest } = await uploads.reserve(clientId, account, input);
    if (receipt) return { ...receipt, replayed: true };
    let staged;
    if (direct) {
      ticket.target = target;
    } else {
      staged = await openManifest();
      if (staged.result) return { ...staged.result, replayed: true };
      ticket.uploadId = staged.uploadId;
    }
    // Never delegate the caller's OAuth token. The ticket authenticates one
    // fixed payload and target, or only the parts of one existing manifest.
    const bearer = await new EncryptJWT({ ...ticket }).setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: TYPE })
      .setIssuer(issuer).setAudience(url).setIssuedAt().encrypt(key);
    return { account, requestId, destination: input.destination, name: input.name, bytes, sha256,
      mode: direct ? 'direct' : 'parts', method: 'POST', uploadUrl: url, expiresAt: new Date(exp * 1000).toISOString(),
      headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/octet-stream' },
      ...(direct ? {} : { uploadId: ticket.uploadId, partBytes: PART_BYTES, parts: Math.ceil(bytes / PART_BYTES),
        partHeader: 'X-Upload-Index', reservedChunkIndices: staged.stagedIndices, chunkBytes: CHUNK_BYTES }),
      instruction: 'Use a trusted binary HTTP sender. Keep Authorization private, use only the returned same-origin URL, never follow redirects. ' +
        (direct ? 'POST the original bytes once. This writes to Feishu. Repeat prepare with identical inputs to recover the receipt.'
          : 'POST consecutive raw parts with zero-based X-Upload-Index, final part may be shorter. Wait for each acknowledgment. Then call lark_files_upload(action=commit, account, uploadId) over MCP. Reserved chunks do not prove delivery.') };
  }

  async function receive(req: IncomingMessage) {
    const reply = (status: number, data: unknown) => ({ status, data });
    if (req.method !== 'POST') return reply(405, { error: 'method_not_allowed' });
    if (req.headers.origin && req.headers.origin !== issuer) return reply(403, { error: 'invalid_origin' });
    if (req.headers['content-type'] !== 'application/octet-stream' || req.headers['content-encoding']) return reply(415, { error: 'raw_bytes_required' });
    const match = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '');
    let ticket: Ticket;
    try {
      if (!match) throw failure('missing_ticket');
      const { payload } = await jwtDecrypt(match[1], key, { issuer, audience: url, typ: TYPE,
        keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM'], requiredClaims: ['exp', 'iat'], maxTokenAge: TICKET_SECONDS });
      ticket = payload as unknown as Ticket;
    } catch { return reply(401, { error: 'invalid_or_expired_transfer_ticket' }); }
    const { account, clientId, grantId, requestId, target, bytes, sha256, uploadId } = ticket;
    const header = req.headers['x-upload-index'];
    if (target ? header !== undefined : typeof header !== 'string' || !/^(0|[1-9]\d?)$/.test(header)) {
      return reply(400, { error: 'invalid_transfer_index' });
    }
    const index = Number(header ?? 0);
    const start = index * PART_BYTES;
    if (start >= bytes || bytes > MAX_UPLOAD_BYTES) return reply(400, { error: 'invalid_transfer_index' });
    try {
      const body = await readPart(req, Math.min(bytes - start, PART_BYTES));
      if (bytes <= PART_BYTES && digest(body) !== sha256) return reply(400, { error: 'upload_sha256_mismatch' });
      if (Date.now() >= ticket.exp * 1000 || !await hasGrant(grantId, clientId)) return reply(401, { error: 'invalid_or_expired_transfer_ticket' });
      validateWriteRequest(requestId);
      if (target) {
        const receipt = await uploads.upload(clientId, account, requestId, target, body, () => userToken(account));
        // The authenticated MCP caller can retrieve full details via prepare.
        return reply(200, { ok: receipt.ok, requestId, bytes, sha256, imageKey: receipt.imageKey,
          fileToken: receipt.fileToken ?? receipt.result?.data?.file_token, blockId: receipt.blockId, replayed: !!receipt.replayed,
          instruction: receipt.instruction ?? receipt.usage });
      }
      await uploads.putBytes(clientId, account, uploadId, start / CHUNK_BYTES, body);
      return reply(200, { accepted: true, uploadId, index, bytes: body.length, sha256: digest(body) });
    } catch (error) {
      if (isStateFailure(error)) throw error;
      const code = /^[a-z][a-z0-9_]{1,100}$/.test(error.code ?? '') ? error.code : 'transfer_failed';
      return reply(400, { error: code, writeDisposition: error.writeDisposition,
        instruction: 'Retain the original requestId. Check the receipt and destination before starting any replacement write.' });
    }
  }
  return { prepare, receive };
}
