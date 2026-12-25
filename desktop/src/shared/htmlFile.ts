// Which files open as a rendered page rather than as code: HTML, by its name's ending or its type.
// The phone (features/artifacts) and the computer (SidePane's Artifacts, chat file links) both ask
// here, so one file opens the same way on both. The page is drawn in the same sandbox as a bot's view.

const HTML_EXT = /\.(html?|xhtml)$/i;
const HTML_MIME = /^(text\/html|application\/xhtml\+xml)\s*(;|$)/i;

/** The largest HTML file drawn as a page (the computer serves no bigger, MAX_FILE_PAGE). Pages with their
 * pictures inside are often a few megabytes. */
export const PAGE_LIMIT = 16 * 1024 * 1024;

type Piece = { data: Uint8Array; nextOffset: number | null };

/**
 * An HTML file whole, for its rendered page: piece by piece, at most `PAGE_LIMIT`. A page is never
 * drawn from part of its file: a longer one (or a read that stops making progress) is `whole: false`,
 * with the bytes read so far for its source.
 */
export async function readWholePage(read: (offset: number, length: number) => Promise<Piece>, piece = 512 * 1024): Promise<{ bytes: Uint8Array; whole: boolean }> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  let total = 0;
  let whole = false;
  for (;;) {
    // One byte past the limit tells a file of exactly PAGE_LIMIT from a longer one.
    const reply = await read(offset, Math.min(piece, PAGE_LIMIT + 1 - total));
    parts.push(reply.data);
    total += reply.data.length;
    if (total > PAGE_LIMIT) break;
    if (reply.nextOffset === null) {
      whole = true;
      break;
    }
    if (!reply.data.length || reply.nextOffset <= offset) break;
    offset = reply.nextOffset;
  }
  const size = Math.min(total, PAGE_LIMIT);
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    const take = part.subarray(0, size - at);
    bytes.set(take, at);
    at += take.length;
  }
  return { bytes, whole };
}

/** Whether a file is a web page to show rendered, with its source a toggle away. A folder never is. */
export function isHtmlFile(file: { name?: string; path?: string; mime?: string; kind?: string }): boolean {
  if (file.kind === "folder") return false;
  if (HTML_MIME.test(file.mime ?? "")) return true;
  const base = (file.name || file.path || "").split(/[\\/]/).pop() ?? "";
  return HTML_EXT.test(base);
}

const PDF_EXT = /\.pdf$/i;
const PDF_MIME = /^application\/pdf\s*(;|$)/i;

/** Whether a file opens in the in-app PDF editor. A folder and an external link (a claude.ai artifact) never do. */
export function isPdfFile(file: { name?: string; path?: string; mime?: string; kind?: string; url?: string }): boolean {
  if (file.kind === "folder" || file.mime === "inode/directory" || file.url) return false;
  if (PDF_MIME.test(file.mime ?? "")) return true;
  const base = (file.name || file.path || "").split(/[\\/]/).pop() ?? "";
  return PDF_EXT.test(base);
}

type FileHint = { name?: string; path?: string; mime?: string; kind?: string; url?: string };
const MARKDOWN_EXT = /\.(?:md|markdown|mdown|mdx|mkd|mkdn|mkdown|mdwn)$/i;

export function isMarkdownFile(file: FileHint): boolean {
  if (file.url || file.kind === "folder" || file.kind === "directory" || file.mime === "inode/directory") return false;
  return /^text\/(?:x-)?markdown\s*(;|$)/i.test(file.mime ?? "") || MARKDOWN_EXT.test(file.name ?? "") || MARKDOWN_EXT.test(file.path ?? "");
}

/** In-app documents go to their readers before any handoff to the system file opener. */
export function openRoute(item: FileHint, elsewhere: boolean): "preview" | "pdf" | "markdown" | "link" | "copy" | "path" {
  if (item.url) return "link";
  if (isPdfFile(item)) return "pdf";
  if (isMarkdownFile(item)) return "markdown";
  if (isHtmlFile(item)) return "preview";
  return elsewhere ? "copy" : "path";
}

/**
 * The artifact shown in the window's preview, and whether it is read from this computer by its path
 * (a file a chat named that isn't in Artifacts: `local`). An item keeps its origin however it is
 * picked again (a row, Open, a right-click), so a local file is never asked for by an id it lacks.
 */
export type ArtifactPick<T extends { id: string }> = { item: T | null; local: boolean; localIds: ReadonlySet<string> };

export function pickArtifact<T extends { id: string }>(now: ArtifactPick<T>, item: T | null, local?: boolean): ArtifactPick<T> {
  if (!item) return { item: null, local: false, localIds: now.localIds };
  if (local === undefined) return { item, local: now.localIds.has(item.id), localIds: now.localIds };
  const localIds = new Set(now.localIds);
  if (local) localIds.add(item.id);
  else localIds.delete(item.id);
  return { item, local, localIds };
}
