// The Messages sheet's rules in plain TypeScript (no React Native imports), checked before anything
// reaches the native half. ios/MessageStaging.swift checks the same again: keep MESSAGE_LIMITS and
// MESSAGE_TYPES in step with MessageRules there.

export const MESSAGE_LIMITS = {
  recipients: 20,
  body: 10_000,
  attachments: 10,
  attachmentBytes: 25 * 1024 * 1024,
  totalBytes: 50 * 1024 * 1024,
  name: 100,
} as const;

/** The attachment types Botkins offers the sheet, by MIME type, with the extensions each may have. */
export const MESSAGE_TYPES = {
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "image/heic": ["heic"],
  "image/gif": ["gif"],
  "video/mp4": ["mp4"],
  "video/quicktime": ["mov"],
  "audio/mp4": ["m4a"],
  "audio/mpeg": ["mp3"],
  "application/pdf": ["pdf"],
  "text/plain": ["txt"],
  "text/vcard": ["vcf"],
} as const satisfies Record<string, readonly string[]>;

export type MessageType = keyof typeof MESSAGE_TYPES;

/**
 * Where a recipient came from. A number the person or a bot typed, or one read from a contact the
 * access policy allowed (the caller looks the contact up through its policy and passes the number it
 * got, with the contact's id for the record). Nothing here reads contacts or messages.
 */
export type MessageRecipient =
  | { kind: "number"; number: string }
  | { kind: "contact"; contactId: string; number: string };

/** A staged attachment, by the opaque id the native half gave it. */
export type StagedAttachment = { id: string; name: string; type: MessageType; size: number };

/** What the sheet opens with. The person can change all of it before sending. */
export type MessageDraftInput = {
  recipients?: readonly MessageRecipient[];
  body?: string;
  attachments?: readonly StagedAttachment[];
};

export type MessageCapabilities = {
  /** MFMessageComposeViewController.canSendText() */
  text: boolean;
  /** MFMessageComposeViewController.canSendAttachments() */
  attachments: boolean;
  /** The types in MESSAGE_TYPES the sheet takes on this phone (isSupportedAttachmentUTI). */
  types: MessageType[];
  /** False while the phone is locked (protected data unavailable). */
  protectedData: boolean;
  /** The app is in front. */
  active: boolean;
  /** A sheet is open or on its way. */
  busy: boolean;
};

/**
 * How a request ended. `submitted` means the person tapped Send in the sheet and Messages accepted the
 * message for sending; it never means delivered. Only `submitted` and `cancelled` mean the sheet was
 * shown; every other status means it never was (or, for `failed`, that the sheet reported a failure).
 * `detail` is the class of what was in the way, for a report: never text from the screen.
 */
export type MessageOutcome =
  | { status: "submitted" }
  | { status: "cancelled"; reason?: "interrupted" }
  | { status: "failed"; reason: "compose-failed" | "unknown-result" | "native-error" | "not-shown" }
  | { status: "busy"; reason: MessageBusy; detail?: string }
  | { status: "unavailable"; reason: MessageUnavailable }
  | { status: "invalid"; reason: MessageInvalid; index?: number };

export type MessageBusy =
  | "in-progress" // an earlier draft is still open
  | "moving" // the screen kept changing (a transition, a sheet on its way out)
  | "alert" // an alert is open
  | "system-sheet" // a picker, a share sheet or another sheet of iOS is open
  | "window" // a window over the app's has the keyboard
  | "no-screen" // no screen of the app is in front
  | "presenter"; // an older build, which doesn't say

export type MessageUnavailable =
  | "platform" // not an iPhone build
  | "update" // this build has no native half
  | "inactive" // Botkins is not in front
  | "locked" // the phone is locked
  | "cannot-send-text" // canSendText() is false
  | "attachments-unsupported" // canSendAttachments() is false
  | "not-requested"; // no explicit request from the person

export type MessageInvalid =
  | "recipient"
  | "body"
  | "empty"
  | "attachments"
  | "attachment-name"
  | "attachment-type"
  | "attachment-size"
  | "attachment-missing"
  | "attachment-unsupported";

/** Why staging refused a file. */
export type StageProblem = "name" | "type" | "empty" | "too-large" | "io" | "unavailable";

/** One plain sentence for each outcome, for a bot or a toast. Never claims the message was delivered. */
export function describeOutcome(outcome: MessageOutcome): string {
  switch (outcome.status) {
    case "submitted":
      return "The person sent the message from the Messages sheet. Delivery isn't confirmed.";
    case "cancelled":
      return outcome.reason === "interrupted" ? "The Messages sheet closed before the person sent the message." : "The person closed the Messages sheet without sending.";
    case "failed":
      return outcome.reason === "not-shown" ? "The Messages sheet didn't open on the phone. Nothing was sent." : "Messages couldn't send that message.";
    case "busy":
      return BUSY[outcome.reason] + (outcome.detail ? " (" + outcome.detail + ")" : "");
    case "unavailable":
      return UNAVAILABLE[outcome.reason];
    case "invalid":
      return INVALID[outcome.reason] + (outcome.index === undefined ? "" : " (attachment " + (outcome.index + 1) + ")");
  }
}

const BUSY: Record<MessageBusy, string> = {
  "in-progress": "An earlier text draft is still open on the phone. The person needs to send or close it first.",
  moving: "The phone's screen kept changing, so the draft didn't open. Try once more.",
  alert: "An alert is open on the phone. The person needs to answer it first.",
  "system-sheet": "Another sheet is open on the phone. The person needs to close it first.",
  window: "Something is open over Botkins on the phone. The person needs to close it first.",
  "no-screen": "Botkins had no screen ready on the phone. Try once more.",
  presenter: "The phone is showing something else. Close it and try again.",
};

const UNAVAILABLE: Record<MessageUnavailable, string> = {
  platform: "The Messages sheet is only on iPhone.",
  update: "This needs the newest Botkins app on the phone.",
  inactive: "The person needs to open Botkins on their phone to see this message.",
  locked: "The phone is locked.",
  "cannot-send-text": "This phone can't send text messages.",
  "attachments-unsupported": "This phone can't add attachments to a message.",
  "not-requested": "The Messages sheet opens only when the person asks for it.",
};

const INVALID: Record<MessageInvalid, string> = {
  recipient: "One of the recipients isn't a phone number.",
  body: "The message text is too long.",
  empty: "Give a recipient, some text or an attachment.",
  attachments: "Too many attachments, or they are too large together.",
  "attachment-name": "An attachment's name can't be used.",
  "attachment-type": "Messages can't take that kind of file.",
  "attachment-size": "An attachment is empty or too large.",
  "attachment-missing": "An attachment is no longer on the phone.",
  "attachment-unsupported": "Messages on this phone can't take that attachment.",
};

/**
 * A phone number as the sheet receives it: an optional "+" then 3 to 15 digits. Spaces, dots, dashes
 * and brackets the person typed are dropped; letters, short codes with words, emails and anything
 * else are refused, so a recipient is always a number.
 */
export function normalizeNumber(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 40) return null;
  const trimmed = raw.trim();
  if (!/^\+?[0-9 ().\-\u00a0]+$/.test(trimmed)) return null;
  const plus = trimmed.startsWith("+");
  if (trimmed.indexOf("+", 1) !== -1) return null;
  const digits = trimmed.replace(/[^0-9]/g, "");
  if (digits.length < 3 || digits.length > 15) return null;
  return (plus ? "+" : "") + digits;
}

/** The numbers for the sheet, in order and without repeats, or null when any one isn't a number. */
export function recipientNumbers(list: readonly MessageRecipient[]): string[] | null {
  if (!Array.isArray(list) || list.length > MESSAGE_LIMITS.recipients) return null;
  const out: string[] = [];
  for (const recipient of list) {
    if (!recipient || typeof recipient !== "object") return null;
    if (recipient.kind === "contact" && (typeof recipient.contactId !== "string" || !recipient.contactId)) return null;
    if (recipient.kind !== "number" && recipient.kind !== "contact") return null;
    const number = normalizeNumber(recipient.number);
    if (!number) return null;
    if (!out.includes(number)) out.push(number);
  }
  return out;
}

// Characters a name may not hold: controls, path separators, and the marks that reverse text.
const BAD_NAME = /[\u0000-\u001f\u007f-\u009f\ufeff/\\:\u202a-\u202e\u2066-\u2069]/;

/** Whether a file name suits the type: a plain name whose extension is one the type has. */
export function attachmentNameProblem(name: unknown, type: unknown): "name" | "type" | null {
  if (typeof type !== "string" || !Object.hasOwn(MESSAGE_TYPES, type)) return "type";
  if (typeof name !== "string" || !name.length || name.length > MESSAGE_LIMITS.name) return "name";
  if (name.trim() !== name || name.startsWith(".") || BAD_NAME.test(name)) return "name";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "type";
  const extension = name.slice(dot + 1).toLowerCase();
  return (MESSAGE_TYPES[type as MessageType] as readonly string[]).includes(extension) ? null : "type";
}

/** Checks a request's text and attachments before the native half sees it. */
export function requestProblem(body: unknown, attachments: readonly StagedAttachment[], recipients: number): Extract<MessageOutcome, { status: "invalid" }> | null {
  if (typeof body !== "string" || body.length > MESSAGE_LIMITS.body || body.includes("\u0000")) return { status: "invalid", reason: "body" };
  if (!Array.isArray(attachments) || attachments.length > MESSAGE_LIMITS.attachments) return { status: "invalid", reason: "attachments" };
  if (!recipients && !body.trim() && !attachments.length) return { status: "invalid", reason: "empty" };
  const ids = new Set<string>();
  let total = 0;
  for (const [index, file] of attachments.entries()) {
    if (!file || typeof file.id !== "string" || !file.id || ids.has(file.id)) return { status: "invalid", reason: "attachment-missing", index };
    ids.add(file.id);
    const problem = attachmentNameProblem(file.name, file.type);
    if (problem) return { status: "invalid", reason: problem === "name" ? "attachment-name" : "attachment-type", index };
    if (!Number.isInteger(file.size) || file.size <= 0 || file.size > MESSAGE_LIMITS.attachmentBytes) return { status: "invalid", reason: "attachment-size", index };
    total += file.size;
  }
  if (total > MESSAGE_LIMITS.totalBytes) return { status: "invalid", reason: "attachments" };
  return null;
}

const STATUSES = new Set(["submitted", "cancelled", "failed", "busy", "unavailable", "invalid"]);

/** What the native half answered, checked; anything unexpected is a failure, never a success. */
export function outcomeOf(raw: unknown): MessageOutcome {
  if (!raw || typeof raw !== "object") return { status: "failed", reason: "native-error" };
  const { status, reason, index, detail } = raw as { status?: unknown; reason?: unknown; index?: unknown; detail?: unknown };
  if (typeof status !== "string" || !STATUSES.has(status)) return { status: "failed", reason: "native-error" };
  const out: Record<string, unknown> = { status };
  if (typeof reason === "string") out.reason = reason;
  if (typeof index === "number" && Number.isInteger(index) && index >= 0) out.index = index;
  if (status === "submitted") return { status: "submitted" };
  if (status === "cancelled") return reason === "interrupted" ? { status, reason } : { status };
  if (status === "failed") return { status, reason: reason === "compose-failed" || reason === "unknown-result" || reason === "not-shown" ? reason : "native-error" };
  if (status === "busy") {
    const known = Object.hasOwn(BUSY, String(reason)) ? (reason as MessageBusy) : "presenter";
    return { status, reason: known, ...(typeof detail === "string" && /^[A-Za-z_][\w.<>]{0,79}$/.test(detail) && { detail }) };
  }
  if (status === "unavailable") return Object.hasOwn(UNAVAILABLE, String(reason)) ? (out as MessageOutcome) : { status: "failed", reason: "native-error" };
  return Object.hasOwn(INVALID, String(reason)) ? (out as MessageOutcome) : { status: "failed", reason: "native-error" };
}
