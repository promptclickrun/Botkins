import { z } from "zod";

export const INBOX_VERSION = 1;

export class InboxError extends Error {
  /** @param {import("./store.mjs").InboxErrorCode} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @template T @param {z.ZodType<T>} schema @param {unknown} value */
export function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new InboxError("INVALID_INPUT", "Invalid Inbox input.");
  return result.data;
}

export const ref = z.string().min(1).max(256).regex(/^[^\s\x00-\x1f\x7f]+$/u);
export const id = z.uuidv4();
const origin = z.strictObject({ chatId: ref, turnId: ref, unattended: z.boolean() });
const context = z.object({ principalId: ref, botId: ref, actor: z.enum(["external", "bot"]), origin: origin.optional() });

/** @param {unknown} input */
export function caller(input, hostOnly = false) {
  const ctx = parse(context, input);
  if (hostOnly && ctx.actor !== "bot") throw new InboxError("FORBIDDEN", "Only the host can manage this conversation.");
  return { ...ctx, scope: JSON.stringify([ctx.principalId, ctx.botId]) };
}

const limit = z.int().min(1).max(100).default(50);
export const batch = z.strictObject({ limit });
export const page = z.strictObject({ threadId: id.optional(), cursor: z.string().max(128).nullish(), limit });
const base = { version: z.literal(INBOX_VERSION), idempotencyKey: ref.max(128) };
const target = { ...base, requestId: id };
const leased = { ...target, leaseId: id };
const leaseMs = z.int().min(1000).max(3_600_000).default(900_000);
const text = z.string().max(65536).refine((value) => value.trim().length > 0 && Buffer.byteLength(value) <= 65536);
const attachments = z.array(z.strictObject({
  name: z.string().max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/u).refine(name => !["", ".", ".."].includes(name.trim())),
  mediaType: z.string().max(127).regex(/^[\w.+-]+\/[\w.+-]+$/),
  sizeBytes: z.int().min(0).max(25 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
})).max(8).default([]);
const request = z.strictObject({
  ...base, type: z.literal("request"), conversationId: id.optional(), threadId: id.optional(), text, attachments,
  choices: z.array(z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}]+$/u)).min(2).max(6)
    .refine(values => new Set(values).size === values.length).optional(),
});
export const commands = z.discriminatedUnion("type", [
  request,
  z.strictObject({ ...target, type: z.literal("claim"), leaseMs }),
  z.strictObject({ ...leased, type: z.literal("renew"), leaseMs }),
  z.strictObject({ ...leased, type: z.literal("acknowledge") }),
  z.strictObject({ ...leased, type: z.literal("progress"), text }),
  z.strictObject({ ...leased, type: z.literal("reply"), text, attachments }),
  z.strictObject({ ...leased, type: z.literal("complete"), text: text.optional(), attachments }),
  z.strictObject({ ...leased, type: z.enum(["decline", "fail"]), text: text.optional() }),
  z.strictObject({ ...target, type: z.literal("cancel") }),
]);

/** @param {unknown} input */
export function command(input) {
  if (!input || typeof input !== "object" || !("version" in input) || input.version !== INBOX_VERSION) {
    throw new InboxError("UNSUPPORTED_VERSION", "Use Inbox version 1.");
  }
  return parse(commands, input);
}
