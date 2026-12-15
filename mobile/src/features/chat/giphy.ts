import { chatGif, type ChatGif } from "../../../../desktop/src/shared/chatGif";

const PAGE = 24;

async function request(key: string, path: string, signal: AbortSignal, params: Record<string, string> = {}) {
  const query = new URLSearchParams({ api_key: key, ...params });
  const response = await fetch(`https://api.giphy.com/v1/gifs/${path}?${query}`, { signal, cache: "no-store" });
  if (!response.ok) {
    if (response.status === 429) throw new Error("GIPHY is busy. Try again later.");
    if (response.status === 404) throw new Error("This GIF is no longer available.");
    throw new Error(`GIPHY couldn't load GIFs (${response.status}).`);
  }
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("data" in body)) throw new Error("GIPHY returned an unreadable response.");
  return body;
}

export async function gifById(key: string, id: string, signal: AbortSignal) {
  const { data } = await request(key, encodeURIComponent(id), signal);
  const gif = chatGif(data);
  if (!gif || gif.id !== id) throw new Error("This GIF is unavailable.");
  return gif;
}

export async function gifPage(key: string, query: string, offset: number, signal: AbortSignal) {
  const body = await request(key, query ? "search" : "trending", signal, {
    rating: "pg", limit: String(PAGE), offset: String(offset), ...(query && { q: query }),
  });
  if (!Array.isArray(body.data)) throw new Error("GIPHY returned an unreadable list.");
  const items = body.data.map(chatGif).filter((gif): gif is ChatGif => !!gif);
  if (body.data.length && !items.length) throw new Error("GIPHY returned no playable GIFs.");
  const page = "pagination" in body ? body.pagination : null;
  const total = page && typeof page === "object" && "total_count" in page && typeof page.total_count === "number" ? page.total_count : undefined;
  const next = offset + body.data.length;
  const more = body.data.length > 0 && (total === undefined ? body.data.length === PAGE : next < total);
  return { items, next: more && next <= 4999 ? next : null };
}
