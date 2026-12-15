export function isGif(item: { name: string; mime?: string | null }) {
  return item.mime?.toLowerCase() === "image/gif" || /\.gif$/i.test(item.name);
}
