// MEDIA: attachments in a reply, drawn where they were written (the phone has the same rules:
// mobile/src/features/artifacts/logic.ts, `messageParts` and `groupGalleryParts`).
//
// - A `MEDIA:` attachment the computer knows is drawn in the reply where its line was, and the raw
//   `MEDIA:` text is not shown. Words beside it stay.
// - A picture or video is shown itself; two or more consecutive pictures/videos become a carousel.
// - An HTML page is a card with its picture. So is one whose path has a line to itself, once.
// - A sound or another file is a chip in the same place.
// - An attachment the computer does not know stays as the text it is.
// - The same file written twice in one message is drawn once, at its first place.
import type { Artifact } from "./types";
import { isGif } from "./shared/chatGif.ts";
import { isHtmlFile } from "./shared/htmlFile.ts";
import { PASTE_MAX_BYTES } from "./pasteAttach.ts";

/** The largest picture read whole to draw it in a reply. A larger one shows the small picture the computer makes, or a chip. */
export const INLINE_PICTURE_MAX = 8 * 1024 * 1024;

export type MediaSpan = { path: string; start: number; end: number; media?: boolean };
/** What stands at a `MEDIA:` place: the attachment, and `again` when an earlier place already draws it. */
export type MediaPlace = { media: Artifact; again: boolean };

/**
 * For each span, in the text's order: what is drawn there. Nothing for a path that is not a
 * `MEDIA:` attachment, and nothing for one the computer does not know (`known` has no entry).
 */
export function mediaPlaces(spans: readonly MediaSpan[], known: ReadonlyMap<string, Artifact>): (MediaPlace | undefined)[] {
  const seen = new Set<string>();
  const order = spans.map((span, index) => ({ span, index })).sort((a, b) => a.span.start - b.span.start);
  const out: (MediaPlace | undefined)[] = spans.map(() => undefined);
  for (const { span, index } of order) {
    const media = span.media ? known.get(span.path) : undefined;
    if (!media) continue;
    out[index] = { media, again: seen.has(media.id) };
    seen.add(media.id);
  }
  return out;
}

/** A picture is shown itself; everything else is a chip. */
export const isPicture = (item: Pick<Artifact, "kind">) => item.kind === "image";
/** Visual media that participates in inline previews, carousels, and the fullscreen gallery lightbox. */
export const isVisualMedia = (item: Pick<Artifact, "kind">) => item.kind === "image" || item.kind === "video";
/** Whether a picture's own file is read to draw it. */
export const readsWhole = (item: Pick<Artifact, "size"> & Partial<Pick<Artifact, "name" | "mime">>) =>
  item.size != null && item.size > 0 && (item.size <= INLINE_PICTURE_MAX ||
    (item.size <= PASTE_MAX_BYTES && isGif({ name: item.name ?? "", mime: item.mime })));

type MdNode = { type: string; value?: string; children?: MdNode[]; position?: { start: { offset?: number }; end: { offset?: number } }; data?: unknown };
export type FoundSpan = { start: number; end: number; item?: Artifact; media?: Artifact; again?: boolean };

/** Collects all unique visual media artifacts in a message's found spans, in order, with span-to-gallery index lookup. */
export function visualMediaFromFound(found: readonly FoundSpan[]): { items: Artifact[]; indexBySpan: Map<number, number> } {
  const items: Artifact[] = [];
  const indexBySpan = new Map<number, number>();
  const seen = new Set<string>();
  found.forEach((span, spanIndex) => {
    if (!span.media || span.again || !isVisualMedia(span.media) || seen.has(span.media.id)) return;
    seen.add(span.media.id);
    indexBySpan.set(spanIndex, items.length);
    items.push(span.media);
  });
  return { items, indexBySpan };
}

const KEPT = ["link", "image", "linkReference", "imageReference", "definition", "code"];
/** Whether a path is all its line says. One in a sentence stays a link in it. */
export function aloneOnLine(text: string, { start, end }: { start: number; end: number }) {
  const from = text.lastIndexOf("\n", start - 1) + 1;
  const to = text.indexOf("\n", end);
  return /^[\s`*_"']*$/.test(text.slice(from, start) + text.slice(end, to < 0 ? undefined : to));
}
const fileNode = (index: number, label: string, page: boolean): MdNode => ({ type: "chatFile", data: { hName: "span", hProperties: { "data-chat-file": index, ...(page && { "data-chat-page": true }) } }, children: [{ type: "text", value: label }] });
const mediaNode = (index: number): MdNode => ({ type: "chatMedia", data: { hName: "span", hProperties: { "data-chat-media": index } }, children: [] });
const galleryNode = (nodes: MdNode[], indices: number[]): MdNode => ({
  type: "chatGallery",
  data: { hName: "div", hProperties: { "data-chat-gallery": indices.join(",") } },
  children: nodes,
});

const mediaIndexOf = (node: MdNode): number | undefined => {
  if (node.type !== "chatMedia") return undefined;
  const props = (node.data as { hProperties?: Record<string, unknown> } | undefined)?.hProperties;
  const raw = props?.["data-chat-media"];
  return typeof raw === "number" ? raw : undefined;
};

const isBlankInline = (node: MdNode) =>
  node.type === "break" || (node.type === "text" && !(node.value ?? "").trim());

const trimEdgeNewlines = (nodes: MdNode[]): MdNode[] => {
  const copy = nodes.map((n) => (n.type === "text" ? { ...n } : n));
  while (copy.length && isBlankInline(copy[0])) copy.shift();
  while (copy.length && isBlankInline(copy[copy.length - 1])) copy.pop();
  if (copy[0]?.type === "text" && copy[0].value) copy[0].value = copy[0].value.replace(/^[ \t]*\n+/, "");
  const last = copy[copy.length - 1];
  if (last?.type === "text" && last.value) last.value = last.value.replace(/\n+[ \t]*$/, "");
  return copy.filter((n) => n.type !== "text" || (n.value?.length ?? 0) > 0);
};

/**
 * A Markdown rule for a reply's file paths. A path the computer answered for becomes a link, at
 * the exact text the detector found. A `MEDIA:` attachment the computer knows becomes the
 * attachment itself in place of its text, once. Consecutive photos/videos (2+) group into a
 * `chatGallery` block. Markdown's own links keep their destinations and labels.
 */
export function pathMarkup(text: string, found: readonly FoundSpan[]) {
  const isVisualNode = (node: MdNode) => {
    const idx = mediaIndexOf(node);
    if (idx === undefined) return false;
    const item = found[idx]?.media;
    return !!item && isVisualMedia(item);
  };

  /** Splits a paragraph around runs of 2+ consecutive visual chatMedia nodes so galleries are block-level. */
  function splitParagraphGalleries(para: MdNode): MdNode[] {
    const kids = para.children ?? [];
    const blocks: MdNode[] = [];
    let pending: MdNode[] = [];
    let i = 0;

    const flushPending = () => {
      const trimmed = trimEdgeNewlines(pending);
      if (trimmed.length) blocks.push({ ...para, children: trimmed });
      pending = [];
    };

    while (i < kids.length) {
      if (!isVisualNode(kids[i])) {
        pending.push(kids[i]);
        i++;
        continue;
      }
      // Collect maximal run of visual chatMedia separated only by whitespace/breaks.
      const runNodes: MdNode[] = [kids[i]];
      const runIndices: number[] = [mediaIndexOf(kids[i])!];
      let j = i + 1;
      let lastVisualEnd = i + 1;
      while (j < kids.length) {
        if (isBlankInline(kids[j])) {
          j++;
          continue;
        }
        if (isVisualNode(kids[j])) {
          runNodes.push(kids[j]);
          runIndices.push(mediaIndexOf(kids[j])!);
          j++;
          lastVisualEnd = j;
          continue;
        }
        break;
      }
      if (runNodes.length >= 2) {
        flushPending();
        blocks.push(galleryNode(runNodes, runIndices));
        i = lastVisualEnd;
      } else {
        pending.push(kids[i]);
        i++;
      }
    }
    flushPending();
    return blocks;
  }

  /** Extracts visual media nodes from a block if it contains ONLY visual media (a 1-item paragraph or a chatGallery). */
  function visualBlockItems(node: MdNode): { nodes: MdNode[]; indices: number[] } | null {
    if (node.type === "chatGallery" && node.children?.length) {
      const indices = node.children.map(mediaIndexOf).filter((x): x is number => x !== undefined);
      if (indices.length === node.children.length) return { nodes: node.children, indices };
      return null;
    }
    if (node.type === "paragraph" && node.children?.length) {
      const nonBlank = node.children.filter((c) => !isBlankInline(c));
      if (nonBlank.length > 0 && nonBlank.every(isVisualNode)) {
        return { nodes: nonBlank, indices: nonBlank.map((c) => mediaIndexOf(c)!) };
      }
    }
    return null;
  }

  /** Merges adjacent visual-media-only paragraphs / galleries (e.g. separated by blank lines) into one chatGallery. */
  function groupBlockGalleries(node: MdNode) {
    if (!node.children || KEPT.includes(node.type)) return;
    const expanded: MdNode[] = [];
    for (const child of node.children) {
      if (child.type === "paragraph") expanded.push(...splitParagraphGalleries(child));
      else {
        groupBlockGalleries(child);
        expanded.push(child);
      }
    }
    const merged: MdNode[] = [];
    let i = 0;
    while (i < expanded.length) {
      const first = visualBlockItems(expanded[i]);
      if (!first) {
        merged.push(expanded[i]);
        i++;
        continue;
      }
      const nodes = [...first.nodes];
      const indices = [...first.indices];
      let j = i + 1;
      while (j < expanded.length) {
        const next = visualBlockItems(expanded[j]);
        if (!next) break;
        nodes.push(...next.nodes);
        indices.push(...next.indices);
        j++;
      }
      if (nodes.length >= 2) merged.push(galleryNode(nodes, indices));
      else merged.push(expanded[i]);
      i = j;
    }
    node.children = merged;
  }

  return () => (tree: MdNode) => {
    // Each page has one card in a reply: its attachment, or else the first line that is only its path.
    const pages = new Set(found.flatMap((span) => (span.media ? [span.media.path] : [])));
    const pageCard = ({ item, start, end }: FoundSpan) => {
      if (!item || !isHtmlFile(item) || pages.has(item.path) || !aloneOnLine(text, { start, end })) return false;
      pages.add(item.path);
      return true;
    };
    // MEDIA:`a path` is two nodes: the word, then the code. Both go, and the attachment stands there.
    function acrossCode(children: MdNode[]): MdNode[] {
      const out: MdNode[] = [];
      for (let i = 0; i < children.length; i++) {
        const node = children[i];
        const next = children[i + 1];
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        const nextEnd = next?.position?.end.offset;
        const index = node.type === "text" && next?.type === "inlineCode" && start != null && end != null && nextEnd != null && node.value
          ? found.findIndex((span) => !!span.media && span.start >= start && span.start < end && span.end === nextEnd)
          : -1;
        const cut = index < 0 ? -1 : node.value!.lastIndexOf("MEDIA:");
        if (cut < 0) {
          out.push(node);
          continue;
        }
        if (cut > 0) out.push({ ...node, value: node.value!.slice(0, cut) });
        if (!found[index].again) out.push(mediaNode(index));
        i++;
      }
      return out;
    }
    function replace(node: MdNode): MdNode[] {
      if (KEPT.includes(node.type)) return [node];
      if (node.type !== "text" && node.type !== "inlineCode") {
        if (node.children) node.children = acrossCode(node.children).flatMap(replace);
        return [node];
      }
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start == null || end == null || !node.value) return [node];
      const out: MdNode[] = [];
      let consumed = 0;
      let changed = false;
      found.forEach((span, index) => {
        if (span.start < start || span.end > end) return;
        const label = text.slice(span.start, span.end);
        const begin = node.value!.indexOf(label, consumed);
        if (begin < 0) return;
        if (begin > consumed) out.push({ type: "text", value: node.value!.slice(consumed, begin) });
        if (!span.media) out.push(fileNode(index, label, pageCard(span)));
        else if (!span.again) out.push(mediaNode(index));
        consumed = begin + label.length;
        changed = true;
      });
      if (!changed) return [node];
      if (consumed < node.value.length) out.push({ type: "text", value: node.value.slice(consumed) });
      return out;
    }
    replace(tree);
    groupBlockGalleries(tree);
  };
}
