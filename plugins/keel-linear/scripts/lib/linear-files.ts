/**
 * Files uploaded to Linear (images, video, PDFs, any file a person dropped into
 * a description, a comment, a document or a project update, or attached to an
 * issue) live on uploads.linear.app, which answers only with the workspace's API
 * key. These helpers find those links in Linear's markdown and download them
 * with the CLI's own key, so an agent can open them as local files and never
 * handles the key itself (`linear issue|project|document files`, `linear file
 * download`).
 *
 * The key is sent to uploads.linear.app only: never to another host, and never
 * along a redirect that leaves that host.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const UPLOAD_HOST = 'uploads.linear.app';

/** What a file is, from its content type, else its name, else the markdown image syntax. */
export const KINDS = ['image', 'video', 'audio', 'pdf', 'document', 'other'] as const;
export type Kind = (typeof KINDS)[number];

/** Which part of the item a file came from (`--from`). */
export const AREAS = ['description', 'comments', 'attachments', 'documents', 'updates'] as const;
export type Area = (typeof AREAS)[number];

/** One upload link found in Linear's text, and where it was found. */
export interface FoundFile {
  url: string;
  /** The file's id: the URL's last path segment. */
  id: string;
  /** The link text (`![name.png](…)`, `[report.pdf](…)`) or an attachment's title, when there is one. */
  name?: string;
  /** Known before downloading only from the name's extension or `![…]`; else undefined until fetched. */
  kind?: Kind;
  area: Area;
  /** Where it was found: `description`, `comment by Ana (2026-12-03)`, `document "Spec"`, … */
  source: string;
}

/** A link on the item that points outside Linear (GitHub, Slack, Figma, …): listed, never fetched. */
export interface ExternalLink {
  title: string;
  url: string;
  source: string;
}

export interface DownloadResult {
  n?: number;
  url: string;
  id: string;
  source: string;
  kind?: Kind;
  /** Set when `types` ruled the file out once its content type was known: nothing was written. */
  skipped?: string;
  path?: string;
  contentType?: string;
  bytes?: number;
  error?: string;
}

/** True for an https URL on uploads.linear.app, the only host the key is sent to. */
export function isUploadUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === UPLOAD_HOST;
  } catch {
    return false;
  }
}

const URL_CHARS = String.raw`[^\s)\]>"'<]+`;

/**
 * Every uploads.linear.app link in `text`, in order, each once. A markdown link
 * or image gives its text as the file's name; a bare URL has none.
 */
export function findUploads(text: string | null | undefined, area: Area, source: string): FoundFile[] {
  if (!text) return [];
  const found: FoundFile[] = [];
  const seen = new Set<string>();
  const add = (url: string, name?: string, image = false): void => {
    if (!isUploadUrl(url) || seen.has(url)) return;
    seen.add(url);
    found.push(uploadFile(url, area, source, name, image));
  };
  const md = new RegExp(String.raw`(!?)\[([^\]]*)\]\((https://${UPLOAD_HOST.replace(/\./g, '\\.')}/${URL_CHARS})\)`, 'g');
  for (const m of text.matchAll(md)) add(m[3], m[2], m[1] === '!');
  const bare = new RegExp(String.raw`https://${UPLOAD_HOST.replace(/\./g, '\\.')}/${URL_CHARS}`, 'g');
  for (const m of text.matchAll(bare)) add(m[0]);
  return found;
}

/** A FoundFile for one upload URL (an attachment's, or one found in text). */
export function uploadFile(url: string, area: Area, source: string, name?: string, image = false): FoundFile {
  const id = new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
  const n = name?.trim() || undefined;
  const kind = (n ? kindOfName(n) : undefined) ?? (image ? 'image' : undefined);
  return { url, id, area, source, ...(n ? { name: n } : {}), ...(kind ? { kind } : {}) };
}

/** The same URL found in several places is downloaded once, under its first source. */
export function dedupe(files: FoundFile[]): FoundFile[] {
  const seen = new Set<string>();
  return files.filter(f => (seen.has(f.url) ? false : (seen.add(f.url), true)));
}

/** A name safe for one path segment: no separators, no control characters, at most 100 characters. */
export function safeName(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f/\\:]/g, '_')
    .replace(/[^\w.\- ()+,@=]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return cleaned.slice(0, 100) || 'file';
}

const EXT: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/svg+xml': 'svg', 'image/heic': 'heic', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/tiff': 'tiff',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/wav': 'wav',
  'application/pdf': 'pdf', 'application/zip': 'zip', 'application/json': 'json',
  'text/plain': 'txt', 'text/csv': 'csv', 'text/markdown': 'md', 'text/html': 'html',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.ms-excel': 'xls', 'application/msword': 'doc',
};

/** The usual extension for a content type, or '' when it isn't a known one. */
export function extFor(contentType: string | null | undefined): string {
  return EXT[(contentType ?? '').split(';')[0].trim().toLowerCase()] ?? '';
}

/** The file name a Content-Disposition header gives, if any. */
export function dispositionName(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  const star = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (star) {
    try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ }
  }
  const plain = header.match(/filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/);
  return (plain?.[1] ?? plain?.[2])?.trim() || undefined;
}

/** The kind a content type names (`image/png` → image, a spreadsheet → document). */
export function kindOfType(contentType: string | null | undefined): Kind {
  const t = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  if (t === 'application/pdf') return 'pdf';
  if (t.startsWith('text/') || /officedocument|msword|ms-excel|ms-powerpoint|opendocument|rtf|json/.test(t)) return 'document';
  return 'other';
}

const KIND_BY_EXT: Record<string, Kind> = {};
for (const [type, ext] of Object.entries(EXT)) KIND_BY_EXT[ext] = kindOfType(type);
Object.assign(KIND_BY_EXT, { jpeg: 'image', m4v: 'video', m4a: 'audio', ogg: 'audio', key: 'document', pages: 'document', numbers: 'document', ppt: 'document', odt: 'document', ods: 'document', rtf: 'document' });

/** The kind a file name's extension says, or undefined when it has none or an unknown one. */
export function kindOfName(name: string): Kind | undefined {
  const ext = name.match(/\.([A-Za-z0-9]{1,8})$/)?.[1]?.toLowerCase();
  return ext ? KIND_BY_EXT[ext] : undefined;
}

export interface FileFilter {
  types?: Kind[];
  from?: Area[];
  /** Case-insensitive part of the name (or the id, when a file has no name). */
  name?: string;
  ids?: string[];
  /** 1-based positions in the full list (`--list` prints them). */
  pick?: number[];
}

/**
 * The files the filter keeps, each with its position in the full list (`n`).
 * A file whose kind isn't known yet passes a `types` filter here; the download
 * checks it again once the content type is known.
 */
export function selectFiles(files: FoundFile[], f: FileFilter): Array<FoundFile & { n: number }> {
  const name = f.name?.toLowerCase();
  return files
    .map((file, i) => ({ ...file, n: i + 1 }))
    .filter(file =>
      (!f.pick?.length || f.pick.includes(file.n)) &&
      (!f.ids?.length || f.ids.some(id => file.id === id || file.url.includes(id))) &&
      (!f.from?.length || f.from.includes(file.area)) &&
      (!name || (file.name ?? file.id).toLowerCase().includes(name)) &&
      (!f.types?.length || !file.kind || f.types.includes(file.kind)));
}

const hasExt = (name: string): boolean => /\.[A-Za-z0-9]{1,8}$/.test(name);

/**
 * The local file name: `NN-<name>`, NN its position (so two files never share a
 * name). The name is the link text when it looks like a file name, else the
 * server's, else the URL's last segment; an extension from the content type is
 * added when the name has none.
 */
export function fileNameFor(file: FoundFile, index: number, contentType?: string | null, disposition?: string | null): string {
  const lastSegment = new URL(file.url).pathname.split('/').filter(Boolean).pop() ?? 'file';
  const fromServer = dispositionName(disposition);
  const base = file.name && hasExt(file.name) ? file.name : fromServer ?? file.name ?? lastSegment;
  let name = safeName(base);
  const ext = extFor(contentType);
  if (!hasExt(name) && ext) name = `${name}.${ext}`;
  return `${String(index + 1).padStart(2, '0')}-${name}`;
}

type FetchLike = (url: string, init?: { headers?: Record<string, string>; redirect?: 'manual' }) => Promise<Response>;

/**
 * GET one upload with the key, following redirects by hand so the key goes to
 * uploads.linear.app only. A 401/403 with the bare key is tried once more as a
 * Bearer token (personal keys are bare; OAuth tokens are Bearer).
 */
async function fetchUpload(url: string, apiKey: string, fetchImpl: FetchLike): Promise<Response> {
  const auths = [apiKey, apiKey.startsWith('Bearer ') ? null : `Bearer ${apiKey}`].filter((a): a is string => !!a);
  let res: Response | undefined;
  for (const auth of auths) {
    let target = url;
    for (let hop = 0; hop < 5; hop++) {
      const headers: Record<string, string> = isUploadUrl(target) ? { Authorization: auth } : {};
      res = await fetchImpl(target, { headers, redirect: 'manual' });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!location) break;
      target = new URL(location, target).toString();
    }
    if (res && res.status !== 401 && res.status !== 403) return res;
  }
  return res!;
}

/** Download each upload into `outDir` (created if missing); one result per file, errors kept per file. */
export async function downloadUploads(
  files: Array<FoundFile & { n?: number }>,
  outDir: string,
  apiKey: string,
  opts: { types?: Kind[]; fetchImpl?: FetchLike; beforeWrite?: (path: string) => void } = {},
): Promise<DownloadResult[]> {
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  const results: DownloadResult[] = [];
  for (const [i, file] of files.entries()) {
    const base = { ...(file.n ? { n: file.n } : {}), url: file.url, id: file.id, source: file.source };
    if (!isUploadUrl(file.url)) {
      results.push({ ...base, error: `not an ${UPLOAD_HOST} link: not fetched` });
      continue;
    }
    try {
      const res = await fetchUpload(file.url, apiKey, fetchImpl);
      if (!res.ok) {
        results.push({ ...base, error: `HTTP ${res.status}` });
        continue;
      }
      const contentType = res.headers.get('content-type') ?? undefined;
      const kind = contentType && kindOfType(contentType) !== 'other' ? kindOfType(contentType) : file.kind ?? kindOfType(contentType);
      if (opts.types?.length && !opts.types.includes(kind)) {
        await res.arrayBuffer().catch(() => undefined);
        results.push({ ...base, kind, contentType, skipped: `${kind}, not ${opts.types.join('/')}` });
        continue;
      }
      const body = Buffer.from(await res.arrayBuffer());
      mkdirSync(outDir, { recursive: true });
      const path = join(outDir, fileNameFor(file, (file.n ?? i + 1) - 1, contentType, res.headers.get('content-disposition')));
      opts.beforeWrite?.(path); // the final path (a link planted in the folder is followed by the write)
      writeFileSync(path, body);
      results.push({ ...base, kind, path, contentType, bytes: body.length });
    } catch (e) {
      results.push({ ...base, error: (e as Error).message });
    }
  }
  return results;
}
