// A page a bot sent, shown full size ("page-preview-v1"). What both apps ask the computer for, and how
// they read its answers. The calls are the ones "artifacts-v1" already has, with more options:
//
//   artifacts.read(id, { versions: true })      → { versions: [{ version, time, size }] }, newest first
//   artifacts.read(id, { at: n, offset, length }) → a part of saved version n
//   artifacts.read(id, { offset, length, screen }) → the file as always; the computer notes `screen`
//   artifacts.thumbnail(id, { size, screen })    → { data, mime } a picture of the page, or null
//
// An artifact that has saved versions says how many in `pageVersions`. A computer without the
// capability is asked none of this: the page is read as before, and there are no versions.

/** The computer keeps a page's versions and can draw its picture. */
export const PAGE_PREVIEW = "page-preview-v1";

export type PageVersion = { version: number; time: number; size: number };

/**
 * The box this device draws a page in, in CSS pixels, so a bot can check its page at the person's sizes
 * (`page_check`). `top` is the room above the page's start, under the floating controls.
 */
export type PageScreen = { label: string; width: number; height: number; top: number };

/** A screen as the computer takes it: whole numbers within what a device can be, or none. */
export function pageScreen(label: string, width: number, height: number, top = 0): PageScreen | undefined {
  const whole = (value: number) => (Number.isFinite(value) ? Math.round(value) : 0);
  const [w, h, t] = [whole(width), whole(height), Math.max(0, whole(top))];
  if (w < 200 || w > 4000 || h < 200 || h > 4000 || t > 400) return undefined;
  return { label: label.slice(0, 40), width: w, height: h, top: t };
}

/** The versions in an `artifacts.read(id, { versions: true })` answer, newest first. Anything else is left out. */
export function readVersions(reply: unknown): PageVersion[] {
  const list = (reply as { versions?: unknown } | null)?.versions;
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is PageVersion =>
      !!item && Number.isSafeInteger(item.version) && item.version > 0 && Number.isFinite(item.time) && Number.isFinite(item.size))
    .map(({ version, time, size }) => ({ version, time, size }))
    .sort((a, b) => b.version - a.version);
}

/** A version's name in the list. The newest one is the file as it is now. */
export const versionName = (item: PageVersion, newest: number) =>
  "Version " + item.version + (item.version === newest ? " · newest" : "");

/** The line under a page's card: what it is and which version. */
export const pageLine = (versions: number | undefined) => (versions && versions > 1 ? "Page · version " + versions : "Page");

/** A page's title on its card and header: the file's name without its ending. */
export const pageTitle = (name: string) => name.replace(/\.(html?|xhtml)$/i, "").trim() || name;
