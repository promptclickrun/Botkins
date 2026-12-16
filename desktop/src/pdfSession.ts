// The PDF editor's state outside React and its wire rules (src/PdfStudio.tsx draws it). One PDF is
// open at a time, so a click anywhere in the app (chat, Files, Artifacts, projects) asks here, and
// unsaved edits are never replaced without the person's say.
import type { Artifact, Attachment, State } from "./types";
import { artifactVersion } from "./shared/artifactVersion.ts";
import { PDF_LIMIT } from "./shared/pdfEditor.ts";
export { PDF_LIMIT, editorMessage } from "./shared/pdfEditor.ts";

export const PDF_PIECE = 512 * 1024;
export const pdfHost = (state: State) => state.remote?.unified ? "unified" : state.remote?.using?.id ?? "local";

export type PdfRequest = {
  item: Artifact;
  /** Read by its path on this computer (a file a chat named that Artifacts doesn't hold), never an artifact id. */
  local: boolean;
  /** The computer the file is on, as the app names it. Reads are refused when another one is in use. */
  host: string;
  /** The chat it came from: its Studio is where the editor opens, and its draft is where Add to draft goes. */
  chatId?: string;
};

export type PdfState = {
  current: PdfRequest | null;
  /** Another PDF was asked for while this one has unsaved edits: the person decides. */
  confirm: PdfRequest | null;
  /** The open file was replaced on its computer while edits were unsaved: they are kept. */
  changed: PdfRequest | null;
  dirty: boolean;
  /** Changes whenever a Studio shows or hides, so the editor finds its place again. */
  slots: number;
};

const pdfSlot = (request: PdfRequest) => JSON.stringify([request.host, request.local, request.chatId, request.item.botId, request.item.path]);
export const pdfKey = (request: PdfRequest) => JSON.stringify([pdfSlot(request), request.item.id, artifactVersion(request.item)]);

/** What asking for `request` does to the state: the pure rule behind `openPdf`. */
export function nextOnOpen(state: PdfState, request: PdfRequest): PdfState {
  const { current } = state;
  if (!current) return { ...state, current: request, confirm: null, changed: null, dirty: false };
  if (pdfSlot(current) === pdfSlot(request)) {
    if (artifactVersion(current.item) === artifactVersion(request.item) && (current.item.version || current.item.id === request.item.id)) return state;
    return state.dirty ? { ...state, changed: request } : { ...state, current: request, changed: null };
  }
  return state.dirty ? { ...state, confirm: request } : { ...state, current: request, confirm: null, changed: null };
}

const listeners = new Set<() => void>();
let state: PdfState = { current: null, confirm: null, changed: null, dirty: false, slots: 0 };
const set = (next: PdfState) => {
  if (next === state) return;
  state = next;
  listeners.forEach((fn) => fn());
};

export const pdfStore = {
  subscribe(fn: () => void) { listeners.add(fn); return () => void listeners.delete(fn); },
  get: () => state,
  /** Test hook: back to nothing open. */
  reset() { slotElements.clear(); set({ current: null, confirm: null, changed: null, dirty: false, slots: 0 }); },
};

export function openPdf(request: PdfRequest) { set(nextOnOpen(state, request)); }
export function closePdf() { set({ ...state, current: null, confirm: null, changed: null, dirty: false }); }
export function setPdfDirty(dirty: boolean) { if (state.dirty !== dirty) set({ ...state, dirty }); }
export function answerPdfConfirm(discard: boolean) {
  if (!state.confirm) return;
  set(discard ? { ...state, current: state.confirm, confirm: null, changed: null, dirty: false } : { ...state, confirm: null });
}
export function dismissPdfChanged() { if (state.changed) set({ ...state, changed: null }); }
/** The newer version after "Save a copy" or "Open the new version": drops the edits. */
export function acceptPdfChanged() {
  if (state.changed) set({ ...state, current: state.changed, changed: null, confirm: null, dirty: false });
}

const slotElements = new Map<string, HTMLElement>();
/** A chat's Studio says it is showing, so a PDF opened from that chat covers it. */
export function registerPdfSlot(chatId: string, element: HTMLElement) {
  slotElements.set(chatId, element);
  set({ ...state, slots: state.slots + 1 });
  return () => {
    if (slotElements.get(chatId) === element) slotElements.delete(chatId);
    set({ ...state, slots: state.slots + 1 });
  };
}
export const pdfSlotFor = (chatId?: string) => (chatId ? slotElements.get(chatId) : undefined);

/** A draft is offered only while its composer accepts attachments. */
const drafts = new Map<string, (files: Attachment[]) => void>();
export function registerPdfDraft(chatId: string, add: (files: Attachment[]) => void) {
  drafts.set(chatId, add);
  return () => { if (drafts.get(chatId) === add) drafts.delete(chatId); };
}
export const pdfDraft = (chatId?: string) => chatId ? drafts.get(chatId) : undefined;

/** Whole base64 pieces of a PDF, each decodable alone, read with the authorised, version-checked chunked read. */
export type PdfRead = { pieces: string[]; size: number };
type Reply = { artifact: { version?: string; size?: number | null }; offset: number; data: string; nextOffset: number | null };

export async function readPdf(
  read: (offset: number, length: number) => Promise<Reply>,
  options: { version?: string; size?: number | null; valid?: () => boolean } = {},
): Promise<PdfRead> {
  if (options.size != null && options.size > PDF_LIMIT) throw new Error("This PDF is too large to open here (over 128 MB).");
  const pieces: string[] = [];
  let version = options.version;
  let expected = options.size;
  let offset = 0;
  let size = 0;
  for (;;) {
    if (options.valid && !options.valid()) throw new Error("The computer changed. Open the PDF again.");
    const reply = await read(offset, PDF_PIECE);
    if (options.valid && !options.valid()) throw new Error("The computer changed. Open the PDF again.");
    // A file with no version yet is pinned to its first piece, so a rewrite midway never gives a torn PDF.
    if (!offset) {
      version ??= reply.artifact.version;
      expected ??= reply.artifact.size;
    }
    if (version !== reply.artifact.version || (expected != null && reply.artifact.size !== expected)) throw new Error("The file changed. Open it again.");
    if (reply.offset !== offset) throw new Error("The PDF arrived out of order.");
    const length = atob(reply.data).length;
    if (length) pieces.push(reply.data);
    size += length;
    if (size > PDF_LIMIT) throw new Error("This PDF is too large to open here (over 128 MB).");
    if (reply.nextOffset == null) break;
    if (!length || reply.nextOffset !== size) throw new Error("Couldn't read this file.");
    offset = reply.nextOffset;
  }
  if (!size) throw new Error("This PDF is empty.");
  if (expected != null && expected !== size) throw new Error("The PDF download is incomplete.");
  return { pieces, size };
}

/** An editor message really from this item's frame: its window, and the null origin a sandbox without same-origin has. */
export function fromFrame(event: { source: unknown; origin: string }, frame: unknown) {
  return !!frame && event.source === frame && event.origin === "null";
}

/**
 * The bytes of one export the person asked for. Nothing is accepted before `begin`, a declared size
 * past the limit is refused, and an end that falls short of or past its declared size is an error.
 */
export class PdfExport {
  private bytes?: Uint8Array;
  private at = 0;
  private begun = false;
  readonly action: "save" | "share" | "draft";
  constructor(action: "save" | "share" | "draft") { this.action = action; }

  start(size: unknown) {
    if (this.begun) throw new Error("The editor started the export twice.");
    if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) throw new Error("The editor sent no PDF.");
    if (size > PDF_LIMIT) throw new Error("This PDF is too large to export here (over 128 MB).");
    this.begun = true;
    this.bytes = new Uint8Array(size);
  }

  chunk(data: unknown) {
    if (!this.bytes || typeof data !== "string") throw new Error("The editor sent an unexpected piece.");
    let text: string;
    try { text = atob(data); } catch { throw new Error("The editor sent a damaged piece."); }
    if (this.at + text.length > this.bytes.length) throw new Error("The editor sent more than it declared.");
    for (let i = 0; i < text.length; i++) this.bytes[this.at + i] = text.charCodeAt(i);
    this.at += text.length;
  }

  end() {
    if (!this.bytes || this.at !== this.bytes.length) throw new Error("The editor sent less than it declared.");
    return this.bytes;
  }
}
