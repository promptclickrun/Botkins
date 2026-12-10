// What a paste or a drop into the message box turns into (plain logic: no React, no Electron, no DOM,
// so test/paste-attach.test.mjs runs it). Composer.tsx does the work this plans.
//
// A file with a path on this computer (a file copied in Finder or Explorer, or dropped from there)
// is attached as it is, like the attachments menu does. Data with no file behind it (a screenshot,
// "Copy image" in a browser, an image dragged out of a web page) is saved by the main process and
// attached from there (desktop/pasted-files.mjs). The words of every refusal are the menu's own.

/** The most files a message takes (desktop/canvas.mjs MAX_ATTACHMENTS). */
export const PASTE_MAX_FILES = 10;
/** The most one pasted file may hold: the room the app gives one file it keeps (link/uploads.mjs). */
export const PASTE_MAX_BYTES = 25 * 1024 * 1024;

export const TOO_MANY_FILES = "Attach up to " + PASTE_MAX_FILES + " files at a time.";
export const EMPTY_FILE = "That file is empty, so there is nothing to attach.";
export const TOO_BIG = "A pasted file can be up to 25 MB. Save it as a file and attach it with the paperclip.";

/** Why this message box takes no files at all, in the attachments menu's words, or "". */
export function noFilesWhy(options: { textOnly?: boolean; group?: boolean }): string {
  if (options.textOnly) return "The project chat takes text only. Send files in a thread.";
  if (options.group) return "Group chats take text only.";
  return "";
}

export interface PastedFile {
  name: string;
  type: string;
  size: number;
  /** Where the file is on this computer, or "" for data that is only in memory. */
  path: string;
}

export interface PasteInput {
  files: PastedFile[];
  /** The plain text on the clipboard (or the dropped data), "" when there is none. */
  text: string;
  /** The clipboard says it holds files (its types name "Files"), even when the list is empty. */
  listsFiles: boolean;
}

export type PasteStep =
  /** A file that is already on this computer: attach it by its path. */
  | { kind: "path"; name: string; path: string }
  /** Data in memory: `index` is its place in `input.files`. Save it, then attach what was saved. */
  | { kind: "data"; index: number };

export interface PastePlan {
  /** True when the window takes this paste (its default is stopped); false leaves it to the browser: text. */
  handle: boolean;
  steps: PasteStep[];
  /** A sentence for what was refused or cut, or "". */
  message: string;
  /** The window got no usable file but the clipboard lists some: ask the main process which ones are copied. */
  fromClipboard: boolean;
}

const LEAVE: PastePlan = { handle: false, steps: [], message: "", fromClipboard: false };

/**
 * Plans a paste. `room` is how many more files the message takes.
 *
 * - Text stays text: a paste with text and only in-memory pictures (an app that puts a rendered image
 *   of the text beside it) pastes the text. A copied file that has a path is still a file, though a
 *   file manager also puts its name on the clipboard as text.
 * - Several files attach in the order they came.
 * - What does not fit is refused in the menu's words, and the rest still attach.
 */
export function planPaste(input: PasteInput, room: number): PastePlan {
  const files = input.files;
  if (!files.length) return input.listsFiles ? { handle: true, steps: [], message: "", fromClipboard: true } : LEAVE;
  const hasText = input.text.trim().length > 0;
  const withPath = files.some((file) => file.path);
  if (hasText && !withPath) return LEAVE;
  const steps: PasteStep[] = [];
  let message = "";
  files.forEach((file, index) => {
    if (file.path) steps.push({ kind: "path", name: file.name, path: file.path });
    // With a path and text on the clipboard, in-memory pieces are only previews of the files.
    else if (hasText) return;
    else if (file.size <= 0) message = message || EMPTY_FILE;
    else if (file.size > PASTE_MAX_BYTES) message = message || TOO_BIG;
    else steps.push({ kind: "data", index });
  });
  const take = Math.max(0, room);
  if (steps.length > take) {
    steps.length = take;
    message = TOO_MANY_FILES;
  }
  return { handle: true, steps, message, fromClipboard: false };
}

/** The slice of an element this needs, so a test needs no DOM. */
export interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

const FIELD = /^(input|textarea|select)$/i;
const BLOCKING = '[role="dialog"], [role="alertdialog"], dialog, [aria-modal="true"]';

/** A field the person types into: a paste there is theirs. */
export function isTextField(element: ElementLike | null | undefined): boolean {
  if (!element) return false;
  if (element.isContentEditable) return true;
  if (element.tagName && FIELD.test(element.tagName)) return true;
  return !!element.closest?.('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]');
}

/**
 * Whether a paste that landed outside the message box goes to it: the box is on screen, nothing
 * else is taking the paste (a text field, a dialog or sheet), and it carries something to attach.
 */
export function takesLoosePaste(state: {
  target: ElementLike | null | undefined;
  /** What has the keyboard focus (document.activeElement), when it differs from the target. */
  active?: ElementLike | null;
  /** An open dialog or sheet anywhere on the page. */
  dialogOpen: boolean;
  boxShown: boolean;
  carriesFiles: boolean;
  defaultPrevented: boolean;
}): boolean {
  if (state.defaultPrevented || !state.boxShown || !state.carriesFiles || state.dialogOpen) return false;
  if (isTextField(state.target) || isTextField(state.active)) return false;
  if (state.target?.closest?.(BLOCKING) || state.active?.closest?.(BLOCKING)) return false;
  return true;
}

/** The selector of a dialog or sheet, to look for one anywhere on the page. */
export const OPEN_DIALOG = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
