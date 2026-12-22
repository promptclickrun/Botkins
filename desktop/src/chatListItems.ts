// What a chat's row shows: its last line and its time.
/** A message as one quiet preview line: its first lines of prose, without markdown marks. Tables and code are left out. */
export const previewOf = (text: string) =>
  text
    .slice(0, 600)
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .split("\n")
    .filter((line) => !/^\s*\|/.test(line))
    .join(" ")
    .replace(/(^|\s)[-+*]\s+(\[[ xX]\]\s+)?/g, " ")
    .replace(/[`*#>]+/g, "")
    .replace(/-{3,}/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

const previews = new WeakMap<object, string>();
/** `previewOf` for a message, worked out once per message object (the window keeps unchanged ones). */
export function previewOfMessage(message: { text?: string }): string {
  let preview = previews.get(message);
  if (preview === undefined) {
    preview = typeof message.text === "string" ? previewOf(message.text) : "";
    previews.set(message, preview);
  }
  return preview;
}

/** The start of the day `now` is in, by this computer's clock. */
export function startOfDay(now = Date.now()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start.getTime();
}

/** A list's time: the hour today, "Yesterday", the weekday this week, else the date. `today` is the start of today. */
export function shortTimeFrom(time: number, today: number) {
  if (!time) return "";
  if (time >= today) return new Date(time).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (time >= today - 86400000) return "Yesterday";
  if (time >= today - 6 * 86400000) return new Date(time).toLocaleDateString(undefined, { weekday: "long" });
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
