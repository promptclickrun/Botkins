/** Only the public share link travels with a message. Renditions belong to the viewing client. */
export type ChatGif = { id: string; title: string; creator: string; url: string; still: string; width: number; height: number };

const idPattern = /^[a-zA-Z0-9]{1,64}$/;
const prefix = "https://giphy.com/gifs/";
export function giphyLink(id: string) {
  if (!idPattern.test(id)) throw new Error("Invalid GIPHY identifier.");
  return prefix + id;
}

export function withGiphy(text: string, ids: readonly string[]) {
  return [text, ...ids.map(giphyLink)].filter(Boolean).join("\n\n");
}

/** Only trailing standalone share links are attachments. Leave prose and Markdown untouched. */
export function splitGiphy(text: string) {
  const ids: string[] = [];
  while (ids.length < 10) {
    const separator = text.lastIndexOf("\n\n");
    const line = separator < 0 ? text : text.slice(separator + 2);
    if (!line.startsWith(prefix)) break;
    const id = line.slice(prefix.length);
    if (!idPattern.test(id)) break;
    ids.unshift(id);
    text = separator < 0 ? "" : text.slice(0, separator);
  }
  return { text, ids };
}

export function isGif(item: { name: string; mime?: string | null }) {
  return item.mime?.toLowerCase() === "image/gif" || /\.gif$/i.test(item.name);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

function renditionUrl(value: unknown) {
  return record(value) && typeof value.url === "string" && /^https:\/\/media[0-4]?\.giphy\.com\/media\//.test(value.url) ? value.url : "";
}

/** REST returns string dimensions, the web SDK returns numbers. Keep the original URL and query. */
export function chatGif(value: unknown): ChatGif | null {
  if (!record(value) || !record(value.images) || typeof value.id !== "string" || !idPattern.test(value.id)) return null;
  const { images, id } = value;
  for (const name of ["fixed_height", "fixed_width", "original"]) {
    const image = images[name];
    const url = renditionUrl(image);
    if (!record(image) || !url) continue;
    const width = Number(image.width), height = Number(image.height);
    if (!(width > 0 && width <= 8192 && height > 0 && height <= 8192)) continue;
    const still = renditionUrl(images[name + "_still"]) || renditionUrl(images.original_still);
    const title = typeof value.alt_text === "string" && value.alt_text || typeof value.title === "string" && value.title || "GIF";
    const creator = typeof value.username === "string" && value.username ? "@" + value.username : "";
    return { id, url, width, height, still, title, creator };
  }
  return null;
}
