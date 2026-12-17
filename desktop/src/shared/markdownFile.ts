type Piece = { artifact: { version?: string; size?: number | null }; offset: number; data: string; nextOffset: number | null; markdownReadOnly?: boolean };
export const MARKDOWN_LIMIT = 2 * 1024 * 1024;

/** These constructs don't survive a trip through both rich-text serializers. Keep their source editable. */
export function needsMarkdownSource(name: string, markdown: string) {
  return /\.mdx$/i.test(name) || /^(?:\ufeff|(?:---|\+\+\+)\r?\n)/.test(markdown) ||
    /!\[|<!--|<\/?[a-zA-Z][^<>\n]*>|^ {0,3}\[[^\]\n]+\]:|^ {0,3}\$\$/m.test(markdown);
}

/** Decode only a complete snapshot. A character can span two chunks and a file can change between them. */
export async function readMarkdownFile(read: (offset: number, length: number) => Promise<Piece>, decode: (base64: string) => Uint8Array, piece = 512 * 1024) {
  let version: string | undefined;
  let readOnly = false;
  let size: number | null | undefined;
  let offset = 0;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const length = Math.min(piece, MARKDOWN_LIMIT + 1 - offset);
    const reply = await read(offset, length);
    if (!offset) {
      readOnly = !!reply.markdownReadOnly;
      version = reply.artifact.version;
      size = reply.artifact.size;
    } else if (version !== reply.artifact.version || size !== reply.artifact.size) {
      throw new Error("The file changed. Open it again.");
    }
    const bytes = decode(reply.data);
    if ((size ?? 0) > MARKDOWN_LIMIT || offset + bytes.length > MARKDOWN_LIMIT) throw new Error("This file is over 2 MB. Download it to edit it locally.");
    if (reply.offset !== offset || bytes.length > length) throw new Error("Incomplete file. Open it again.");
    chunks.push(bytes);
    offset += bytes.length;
    if (reply.nextOffset === null) break;
    if (!bytes.length || reply.nextOffset !== offset) throw new Error("Incomplete file. Open it again.");
  }
  if (size != null && offset !== size) throw new Error("Incomplete file. Open it again.");
  const data = new Uint8Array(offset);
  let at = 0;
  for (const bytes of chunks) { data.set(bytes, at); at += bytes.length; }
  const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
  const markdown = (bom ? "\ufeff" : "") + new TextDecoder().decode(bom ? data.subarray(3) : data);
  const invalid = () => new Error("This file isn't UTF-8 text. Download it to open it locally.");
  if (markdown.includes("\0")) throw invalid();
  if (markdown.includes("\ufffd")) {
    const encoded = new TextEncoder().encode(markdown);
    if (encoded.length !== data.length || encoded.some((b, i) => b !== data[i])) throw invalid();
  }
  return { markdown, version: readOnly ? undefined : version };
}
