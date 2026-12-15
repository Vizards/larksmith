import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { documentUrl, imageMimeType, type invoke, type UserToken } from './cli.ts';
import { failure } from './mutations.ts';

// Optional on the shared tool. Only upload/begin can select a target.
export const docxFields = z.object({
  doc: z.string().min(1).max(2048).describe('Docx ID or HTTPS Feishu /docx/ or /wiki/ URL resolving to Docx. Appends at the end, even for links with an anchor.'),
  mediaType: z.enum(['file', 'image']).describe('Docx attachment (file, default) or embedded image.'),
  // The pinned CLI advertises inline (view_type=3), but Feishu rejects it on block creation.
  fileView: z.enum(['card', 'preview']).describe('Docx file only. Default: card.'),
  align: z.enum(['left', 'center', 'right']),
  caption: z.string().max(1024).regex(/^[^\x00]*$/),
  width: z.number().int().min(1).max(10000),
  height: z.number().int().min(1).max(10000),
}).partial();

export type DocxInput = z.infer<typeof docxFields>;
const docxKeys = docxFields.keyof().options;
export const hasDocxFields = (input: DocxInput) => docxKeys.some(key => input[key] !== undefined);

export function docxTarget(name: string, input: DocxInput) {
  const { doc, mediaType = 'file', fileView, align, caption, width, height } = docxFields.parse(input);
  if (!doc) throw failure('docx_requires_document_id_or_url');
  const ref = /^[A-Za-z0-9]{1,256}$/.test(doc) ? doc : documentUrl(doc);
  const base = { name, destination: 'docx' as const, doc: ref };
  if (mediaType === 'file') {
    if ([align, caption, width, height].some(value => value !== undefined)) throw failure('image_options_require_docx_image');
    return { ...base, mediaType, fileView: fileView ?? 'card' };
  }
  if (fileView !== undefined) throw failure('file_view_requires_docx_file');
  return { ...base, mediaType, align, caption, width, height };
}

type DocxTarget = ReturnType<typeof docxTarget>;

export function validateDocxMedia(target: DocxTarget, bytes: Buffer) {
  if (target.mediaType !== 'image') return;
  const mime = imageMimeType(bytes);
  if (mime === 'image/webp' && Boolean(target.width) !== Boolean(target.height)) throw failure('webp_requires_both_dimensions_or_neither');
}

function identifier(value: unknown, missing: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value)) throw failure(missing);
  return value;
}

// +media-insert rolls back by the old child index, which can now point to
// another editor's block. Append atomically, bind by ID and never delete by index.
export async function insertDocxMedia(target: DocxTarget, bytes: Buffer, token: UserToken, run: typeof invoke) {
  const filename = `media/${target.name}`;
  const prepare = async (scratch: string) => {
    await mkdir(join(scratch, 'media'), { mode: 0o700 });
    await writeFile(join(scratch, filename), bytes, { mode: 0o600, flag: 'wx' });
  };
  const isFile = target.mediaType === 'file';
  const url = target.doc.startsWith('https://') ? new URL(target.doc) : undefined;
  const wiki = url?.pathname.startsWith('/wiki/');
  const ref = url ? url.pathname.split('/')[2] : target.doc;
  let documentId = wiki ? undefined : ref;
  let blockId: string | undefined;
  let mediaBlockId: string | undefined;
  let fileToken: string | undefined;
  let stage = 'prepare';
  let upstreamError: { code: string | number; message?: string } | undefined;

  async function call(args: string[], upload = false) {
    const result = await run([...args, '--as=user', '--json'], token, upload ? { prepare, timeout: 120_000 } : {});
    const out = JSON.parse(result.output);
    if (!result.ok || out.ok === false || (out.code !== undefined && out.code !== 0)) {
      const error = out.error ?? out;
      const message = error.message ?? error.msg;
      upstreamError = { code: error.code ?? 'docx_command_failed', message: typeof message === 'string' ? message.slice(0, 1024) : undefined };
      throw failure('docx_command_failed');
    }
    return out.data;
  }

  try {
    let width = isFile ? undefined : target.width;
    let height = isFile ? undefined : target.height;
    if (Boolean(width) !== Boolean(height)) {
      // The offline planner needs a configured profile, but not the live user token.
      const dry = await run(['docs', '+media-insert', '--dry-run', '--type=image', `--doc=${target.doc}`, `--file=./${filename}`,
        width ? `--width=${width}` : `--height=${height}`, '--as=user', '--json'], { appId: token.appId, accessToken: 'dry-run' }, { prepare });
      const plan = JSON.parse(dry.output);
      const size = plan.data?.api?.find(step => step.method === 'PATCH')?.body?.requests?.[0]?.replace_image;
      if (!dry.ok || !plan.dry_run || ![size?.width, size?.height].every(v => Number.isInteger(v) && v > 0 && v <= 10000)) {
        throw failure('image_dimensions_unavailable_supply_both');
      }
      ({ width, height } = size);
    }
    if (wiki) {
      stage = 'resolve_wiki';
      const data = await call(['api', 'GET', '/open-apis/wiki/v2/spaces/node_by_token', `--params=${JSON.stringify({ token: ref })}`]);
      if (data?.node?.obj_type !== 'docx') throw failure('wiki_target_must_be_docx');
      documentId = identifier(data.node.obj_token, 'wiki_document_id_missing');
    }
    const blocks = `/open-apis/docx/v1/documents/${documentId}/blocks`;
    const child = isFile ? { block_type: 23, file: { view_type: target.fileView === 'preview' ? 2 : 1 } } : { block_type: 27, image: {} };
    stage = 'create_block';
    const created = await call(['api', 'POST', `${blocks}/${documentId}/children`,
      `--params=${JSON.stringify({ client_token: randomUUID() })}`, `--data=${JSON.stringify({ index: -1, children: [child] })}`]);
    const block = created?.children?.[0];
    blockId = identifier(block?.block_id, 'created_block_id_missing');
    // Feishu wraps file blocks. Both upload and replace use the nested block.
    mediaBlockId = isFile && block.children?.length ? identifier(block.children[0], 'file_child_id_invalid') : blockId;
    stage = 'upload_media';
    const media = await call(['docs', '+media-upload', `--file=./${filename}`, `--parent-type=docx_${target.mediaType}`,
      `--parent-node=${mediaBlockId}`, `--doc-id=${documentId}`], true);
    fileToken = identifier(media?.file_token, 'uploaded_file_token_missing');
    stage = 'bind_media';
    const replace = isFile ? { replace_file: { token: fileToken } } : { replace_image: {
      token: fileToken, width, height,
      align: target.align ? { left: 1, center: 2, right: 3 }[target.align] : undefined,
      caption: target.caption ? { content: target.caption } : undefined,
    } };
    await call(['api', 'PATCH', `${blocks}/batch_update`, `--params=${JSON.stringify({ client_token: randomUUID() })}`,
      `--data=${JSON.stringify({ requests: [{ block_id: mediaBlockId, ...replace }] })}`]);
    const data = { document_id: documentId, block_id: blockId, file_token: fileToken, type: target.mediaType, width, height };
    return { ok: true, documentId, blockId, fileToken, result: { ok: true, identity: 'user', data } };
  } catch (error) {
    const beforeWrite = stage === 'prepare' || stage === 'resolve_wiki';
    return { ok: false, stage, documentId, blockId, mediaBlockId, fileToken,
      result: { ok: false, error: upstreamError ?? { code: error.code || 'docx_insert_failed' } },
      writeDisposition: beforeWrite ? 'not_dispatched' : 'outcome_unknown',
      instruction: beforeWrite ? 'Document unchanged. Correct the input or access before starting a new request.'
        : 'No automatic deletion. Inspect the document and any returned block IDs for an empty or already bound block before retrying. Never delete by the old position.' };
  }
}
