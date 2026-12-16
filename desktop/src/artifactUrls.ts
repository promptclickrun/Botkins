// Chat, gallery and side-pane previews share bounded caches. Local file reads and
// artifact RPCs stay separate, including when the same path exists on two computers.
import type { Artifact } from "./types";
import { artifactKey, artifactSlot, artifactVersion } from "./shared/artifactVersion.ts";

export const mediaKey = (item: Artifact, host: string, local: boolean) =>
  [host, local, artifactKey(item)].join("\u0000");

const KEPT = 64;
type Entry = { version: string; result: Promise<string | null> };
// Scrolling through a list of thumbnails shouldn't revoke a chat's full-size blob URLs.
const originals = new Map<string, Entry>();
const thumbnails = new Map<string, Entry>();

function evict(held: Map<string, Entry>, slot: string) {
  const entry = held.get(slot);
  held.delete(slot);
  void entry?.result.then((url) => { if (url?.startsWith("blob:")) URL.revokeObjectURL(url); });
}

function cachedUrl(item: Artifact, host: string, local: boolean, size: number | "whole", read: () => Promise<string | null>) {
  const held = size === "whole" ? originals : thumbnails;
  const slot = [host, local, artifactSlot(item), size].join("\u0000");
  const version = artifactVersion(item);
  const entry = held.get(slot);
  if (entry?.version === version) {
    held.delete(slot);
    held.set(slot, entry);
    return entry.result;
  }
  if (entry) evict(held, slot);
  const result = read().catch(() => null);
  held.set(slot, { version, result });
  void result.then((url) => { if (!url && held.get(slot)?.result === result) held.delete(slot); });
  if (held.size > KEPT) evict(held, held.keys().next().value!);
  return result;
}

export function loadPictureUrl(item: Artifact, host: string, local = false, whole = true) {
  if (!whole) return loadThumbnailUrl(item, host, local);
  return cachedUrl(item, host, local, "whole", async () => {
    const chunks: Uint8Array[] = [];
    const limit = item.size ?? 0;
    let offset = 0;
    while (offset < limit) {
      const length = Math.min(512 * 1024, limit - offset);
      const reply = local
        ? await window.botkins.previewChatPath(item.path, { offset, length })
        : await window.botkins["artifacts.read"](item.id, { offset, length });
      if (item.version && reply.artifact.version !== item.version) return null;
      const bytes = Uint8Array.from(atob(reply.data), (character) => character.charCodeAt(0));
      if (!bytes.length || bytes.length > length) return null;
      chunks.push(bytes);
      offset += bytes.length;
      if (reply.nextOffset !== (offset < limit ? offset : null)) return null;
    }
    return offset ? URL.createObjectURL(new Blob(chunks as BlobPart[], { type: item.mime })) : null;
  });
}

export function loadThumbnailUrl(item: Artifact, host: string, local = false, size = 512) {
  return cachedUrl(item, host, local, size, async () => {
    const image = local
      ? await window.botkins.thumbnailChatPath(item.path, size)
      : await window.botkins["artifacts.thumbnail"](item.id, { size });
    return image ? `data:${image.mime};base64,${image.data}` : null;
  });
}
