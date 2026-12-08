// Which files open as a rendered page rather than as code: HTML, by its name's ending or its type.
// The phone (features/artifacts) and the computer (SidePane's Artifacts, chat file links) both ask
// here, so one file opens the same way on both. The page is drawn in the same sandbox as a bot's view.

const HTML_EXT = /\.(html?|xhtml)$/i;
const HTML_MIME = /^(text\/html|application\/xhtml\+xml)\s*(;|$)/i;

/** Whether a file is a web page to show rendered, with its source a toggle away. A folder never is. */
export function isHtmlFile(file: { name?: string; path?: string; mime?: string; kind?: string }): boolean {
  if (file.kind === "folder") return false;
  if (HTML_MIME.test(file.mime ?? "")) return true;
  const base = (file.name || file.path || "").split(/[\\/]/).pop() ?? "";
  return HTML_EXT.test(base);
}
