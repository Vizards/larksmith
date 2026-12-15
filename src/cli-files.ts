import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_UPLOAD_BYTES, type FileBytes } from './file-input.ts';
import { failure } from './mutations.ts';

const MAX_FILES = 8;
type InputKind = 'single' | 'repeat' | 'multipart';
type Inputs = Record<string, InputKind>;
export interface FileArgument { flag: string; fileRef: string; multipart: boolean }

// Only direct byte carriers. Never rewrite arbitrary JSON, XML, HTML, @file or
// clipboard inputs: those can make the CLI resolve additional paths itself.
const messageCommands = ['im/+messages-send', 'im/+messages-reply'];
const messageImageBytes = 5 * 1024 * 1024;
const message: Inputs = { file: 'single', image: 'single', audio: 'single', video: 'single', 'video-cover': 'single' };
const inputs = new Map<string, Inputs>([
  ...['docs/+resource-update', 'drive/+import', 'drive/+upload', 'markdown/+create', 'markdown/+diff',
    'markdown/+overwrite', 'okr/+upload-image', 'sheets/+workbook-import', 'slides/+media-upload',
    'task/+upload-attachment'].map(id => [id, { file: 'single' }] as const),
  ['base/+record-upload-attachment', { file: 'repeat' }],
  ['im/files/create', { file: 'multipart' }],
  ...messageCommands.map(id => [id, message] as const),
  ['sheets/+cells-set-image', { image: 'single' }], ['sheets/+float-image-create', { image: 'single' }],
  ...['draft-create', 'forward', 'reply', 'reply-all', 'send', 'template-create', 'template-update']
    .map(name => ['mail/+' + name, { attach: 'repeat' }] as const),
]);

// Every destination is generated here. Even a caller-supplied filename can
// escape the capture directory on commands which join it to --output-dir.
const outputs = new Map<string, string>([
  ...['docs/+media-download', 'docs/+media-preview', 'docs/+resource-download', 'drive/+cover',
    'drive/+download', 'drive/+preview', 'drive/+version-get'].map(id => [id, 'output=result'] as const),
  ...['drive/+export', 'drive/+export-download', 'minutes/+download',
    'slides/+media-download', 'slides/+screenshot'].map(id => [id, 'output-dir='] as const),
  ['base/+record-download-attachment', 'output='],
  ['markdown/+fetch', 'output=result.md'], ['slides/+xml-get', 'output=result.xml'],
  ['note/+transcript', 'output=transcript'], ['whiteboard/+export', 'output=board'],
  ['sheets/+workbook-export', 'output-path=workbook'],
  ...['cells-get', 'csv-get', 'table-get'].map(name => ['sheets/+' + name, 'output-path=result.json'] as const),
]);

// The CLI downloads these even when no output flag is supplied. Other
// commands require an explicit path or default to JSON/task metadata.
const automatic = new Set(['drive/+download', 'drive/+export', 'drive/+export-download', 'drive/+version-get',
  'minutes/+download', 'note/+transcript', 'slides/+media-download', 'slides/+screenshot']);

export function downloadsByDefault(id: string, flags: Record<string, unknown>) {
  return automatic.has(id) && !flags['dry-run'] && !flags['url-only'];
}

export function checkFileInput(id: string, binding: FileArgument, name: string, bytes: number) {
  // Only mail uses --attach; its parser splits on commas and trims the path.
  if (binding.flag === 'attach' && /,|\s$/u.test(name)) throw failure('mail_attachment_rename_without_comma_or_trailing_space');
  // The IM shortcuts have a stricter cap than the dedicated image upload.
  if (messageCommands.includes(id) && bytes > messageImageBytes) {
    if (binding.flag === 'video-cover') throw failure('video_cover_exceeds_5_mib_limit');
    if (binding.flag === 'image') throw Object.assign(failure('message_image_exceeds_5_mib_limit'), {
      instruction: 'Compress the image to 5 MiB or less, stage the smaller file and use its fileRef with a new requestId.',
    });
  }
}

export function fileTransport(id: string) {
  const flags = inputs.get(id);
  const capture = outputs.has(id);
  if (!flags && !capture) return {};
  const reuse = id === 'drive/+download'
    ? 'The captured name is "result". For forwarding or format-sensitive reuse, use lark_files_read(source=drive, operation=stage, fileToken=..., name=...) instead. Supply the known filename with extension.'
    : 'Reuse the reference as input where supported.';
  return { fileTransport: {
    ...(flags ? { inputs: flags, usage: 'Use lark_files_upload(destination=staged) first. Pass {fileRef} as the flag value, or an array of these objects for repeat flags. Multipart fields are added by the bridge. No paths.' } : {}),
    ...(messageCommands.includes(id) ? { maxBytesByFlag: { image: messageImageBytes, 'video-cover': messageImageBytes } } : {}),
    ...(capture ? { captureOutput: 'Set captureOutput=true on lark_cli_read outside parameters. Read files[].fileRef via lark_files_read(source=staged). Omit output paths and names. ' + reuse } : {}),
    ...(automatic.has(id) ? { downloadsByDefault: 'CLI downloads even without capture. Omit captureOutput to discard files after validation.' } : {}),
    maxFiles: MAX_FILES, maxTotalBytes: MAX_UPLOAD_BYTES, ttlHours: 24,
  } };
}

export function fileInput(id: string, flag: string) {
  const allowed = inputs.get(id);
  return allowed && Object.hasOwn(allowed, flag) ? allowed[flag] : undefined;
}

export function fileArguments(flag: string, kind: InputKind, value: unknown): FileArgument[] {
  const values = kind === 'repeat' && Array.isArray(value) ? value : [value];
  if (values.length === 0 || values.length > MAX_FILES) throw failure('file_transport_requires_1_to_8_files');
  return values.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 1 ||
        !('fileRef' in item) || typeof item.fileRef !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(item.fileRef)) {
      throw failure('file_transport_requires_staged_file_ref');
    }
    return { flag, multipart: kind === 'multipart', fileRef: item.fileRef };
  });
}

export function fileOption(id: string, flag: string): string[] | undefined {
  if (flag === 'file-extension') {
    if (id === 'drive/+export') return ['docx', 'pdf', 'xlsx', 'csv', 'markdown', 'base', 'pptx'];
    if (id === 'sheets/+workbook-export') return ['xlsx', 'csv'];
  }
  if (id === 'whiteboard/+export' && flag === 'output-type') return ['preview', 'svg', 'source', 'raw'];
}

export function reservedOutputFlags(id: string) {
  if (id === 'minutes/+detail') return ['output-dir'];
  if (!outputs.has(id)) return [];
  return ['output-dir', 'output-name', 'output-path', 'file-name'];
}

export function captureArguments(id: string, flags: Record<string, unknown>) {
  const output = outputs.get(id);
  if (!output || flags['dry-run'] || flags['url-only'] || flags['list-only']) throw failure('file_capture_unavailable_for_command_or_mode');
  const [flag, base] = output.split('=');
  const args = ['--' + flag + '=./out/' + base];
  if (id === 'drive/+export') {
    const ext = flags['file-extension'];
    if (!ext) throw failure('file_extension_required');
    // For export-download, leave the server filename and extension to the CLI.
    args.push('--file-name=export.' + (ext === 'markdown' ? 'md' : ext));
  } else if (id === 'sheets/+workbook-export') args[0] += '.' + (flags['file-extension'] || 'xlsx');
  else if (id === 'note/+transcript') args[0] += flags['transcript-format'] === 'plain_text' ? '.txt' : '.md';
  else if (id === 'whiteboard/+export') {
    const format = flags['output-type'];
    args[0] += format === 'preview' ? '' : format === 'svg' ? '.svg' : '.json';
  }
  return args;
}

export async function writeInputs(scratch: string, bindings: FileArgument[], files: FileBytes[]) {
  if (files.length !== bindings.length || files.length > MAX_FILES) throw failure('file_transport_input_mismatch');
  const args: string[] = [];
  for (const [i, { name, bytes }] of files.entries()) {
    const { flag, multipart } = bindings[i];
    // Names have already passed uploadTarget. Keep each basename (and its
    // extension) in a different directory, even for two identical names.
    if (!name || /[\x00-\x1f\x7f/\\]/.test(name) || name === '.' || name === '..') throw failure('invalid_upload_name');
    const dir = 'input-' + i;
    await mkdir(join(scratch, dir), { mode: 0o700 });
    await writeFile(join(scratch, dir, name), bytes, { mode: 0o600, flag: 'wx' });
    args.push('--' + flag + '=' + (multipart ? 'file=' : '') + './' + dir + '/' + name);
  }
  return args;
}

export { MAX_FILES };
