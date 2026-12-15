import { z } from 'zod';
import { documentUrl, imageMimeType } from './cli.ts';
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

export function docxUploadPlan(target: DocxTarget, bytes: Buffer) {
  // The CLI takes the displayed filename from the basename of --file.
  const filename = `media/${target.name}`;
  const args = ['docs', '+media-insert', `--doc=${target.doc}`, `--file=./${filename}`, `--type=${target.mediaType}`];
  if (target.mediaType === 'file') {
    args.push(`--file-view=${target.fileView}`);
  } else {
    const mime = imageMimeType(bytes);
    if (mime === 'image/webp' && Boolean(target.width) !== Boolean(target.height)) throw failure('webp_requires_both_dimensions_or_neither');
    if (target.align) args.push(`--align=${target.align}`);
    if (target.caption) args.push(`--caption=${target.caption}`);
    if (target.width) args.push(`--width=${target.width}`);
    if (target.height) args.push(`--height=${target.height}`);
  }
  return { operation: 'docx_media_insert', filename, args: [...args, '--as=user', '--json'] };
}

export function docxReceipt(target: DocxTarget, data: Record<string, unknown> | undefined) {
  const { document_id: documentId, block_id: blockId, file_token: fileToken, type } = data ?? {};
  if (type !== target.mediaType || ![documentId, blockId, fileToken].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id))) {
    throw failure('docx_insert_result_incomplete_reconcile_before_retry');
  }
  return { documentId, blockId, fileToken };
}
