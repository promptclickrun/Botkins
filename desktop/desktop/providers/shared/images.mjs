/**
 * The most images one model request carries. Some models refuse a request with more (Gemini
 * through GitHub Copilot takes 10), and screenshots a bot reads pile up in its conversation until
 * every later request fails. The session keeps every image; only what is sent is trimmed.
 *
 * Eviction happens in batches down to `KEEP_IMAGES` when the count crosses `max`, and the session
 * remembers which earlier images were dropped (`evicted`). Otherwise a rolling sliding window of
 * size `max` mutates a different historical message on every single screenshot after #8, busting
 * the entire prompt cache on every turn.
 */
export const MAX_IMAGES = 8;
export const KEEP_IMAGES = 4;
export const IMAGE_LEFT_OUT = "[An earlier image was left out of this request to stay under the model's image limit. Read the file again if you need to see it.]";

/** Stable identity for an image part in a message so batch eviction stays pinned across turns. */
function imageSlotKey(message, msgIndex, partIndex) {
  if (message?.role === "toolResult" && typeof message.toolCallId === "string" && message.toolCallId) {
    return `tr:${message.toolCallId}:${partIndex}`;
  }
  const ts = typeof message?.timestamp === "number" ? message.timestamp : msgIndex;
  return `m:${message?.role ?? "?"}:${ts}:${msgIndex}:${partIndex}`;
}

/**
 * The conversation with older images replaced by `IMAGE_LEFT_OUT` once the active count exceeds
 * `max`, evicting down to `keep` in one batch. Pass a per-session `state` (`{ evicted: Set }`) so
 * evicted images stay evicted on later turns while new images accumulate up to `max` without
 * shifting the eviction boundary and busting prompt caches. Returns null when nothing changes.
 */
export function capImages(messages, max = MAX_IMAGES, { keep = Math.min(KEEP_IMAGES, max), state = null } = {}) {
  if (!Array.isArray(messages)) return null;
  const evicted = state?.evicted instanceof Set ? state.evicted : null;
  const slots = [];
  for (let i = 0; i < messages.length; i++) {
    const content = messages[i]?.content;
    if (!Array.isArray(content)) continue;
    for (let j = 0; j < content.length; j++) {
      if (content[j]?.type === "image") slots.push({ i, j, key: imageSlotKey(messages[i], i, j) });
    }
  }
  if (slots.length === 0) return null;

  const active = evicted ? slots.filter((slot) => !evicted.has(slot.key)) : slots;
  const toEvict = new Set(evicted ? slots.filter((slot) => evicted.has(slot.key)).map((s) => s.key) : []);

  if (active.length > max) {
    // Stateless callers (tests without state) keep up to `max`; stateful sessions batch-evict down to `keep`
    // so the next `max - keep` image reads reuse the exact same prompt prefix cache.
    const retain = evicted ? Math.max(0, Math.min(keep, max)) : max;
    const dropCount = active.length - retain;
    for (let k = 0; k < dropCount; k++) {
      toEvict.add(active[k].key);
      evicted?.add(active[k].key);
    }
  }
  if (toEvict.size === 0) return null;

  let changed = false;
  const out = messages.slice();
  const byMessage = new Map();
  for (const slot of slots) {
    if (!toEvict.has(slot.key)) continue;
    let set = byMessage.get(slot.i);
    if (!set) byMessage.set(slot.i, (set = new Set()));
    set.add(slot.j);
  }
  for (const [i, parts] of byMessage) {
    const message = out[i];
    const content = message.content.slice();
    for (const j of parts) {
      content[j] = { type: "text", text: IMAGE_LEFT_OUT };
      changed = true;
    }
    out[i] = { ...message, content };
  }
  return changed ? out : null;
}

/** Creates a per-session image-cap state object for cache-stable batch eviction. */
export function createImageCapState() {
  return { evicted: new Set() };
}
