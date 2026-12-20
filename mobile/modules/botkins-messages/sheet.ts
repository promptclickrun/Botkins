// The Messages sheet for the rest of the app: one request at a time, only from the person's own tap,
// only while Botkins is in front, with attachments staged first and used once. No React Native
// imports: index.ts supplies the native half, the platform and whether the app is active, and
// tests/message-sheet.test.ts supplies fakes.
import {
  type MessageCapabilities,
  type MessageDraftInput,
  type MessageOutcome,
  type MessageRecipient,
  type MessageType,
  type StagedAttachment,
  type StageProblem,
  attachmentNameProblem,
  MESSAGE_LIMITS,
  MESSAGE_TYPES,
  outcomeOf,
  recipientNumbers,
  requestProblem,
} from "./rules";

/** The native module's calls (ios/BotkinsMessagesModule.swift). */
export type NativeMessages = {
  capabilities(): Promise<MessageCapabilities>;
  stageData(data: Uint8Array, name: string, mime: string): Promise<{ ok: true; id: string; name: string; type: string; size: number } | { ok: false; reason: string }>;
  discard(ids: string[]): Promise<void>;
  compose(request: { recipients: string[]; body: string; attachments: string[] }): Promise<unknown>;
};

export type MessageSheetEnv = {
  native: NativeMessages | null;
  platform: string;
  /** Whether the app is in front right now (AppState "active"). */
  isActive: () => boolean;
  now?: () => number;
};

/** How long a tap's request stays good, and how long a staged file is kept (as the native half). */
export const MESSAGE_REQUEST_MS = 60_000;
export const MESSAGE_STAGED_MS = 600_000;

/** Proof that the person asked for the sheet: made in a tap's handler, good once, for a minute. */
export type MessageRequest = { readonly kind: "message-request" };

export type StageResult = { ok: true; attachment: StagedAttachment } | { ok: false; reason: StageProblem };

export type MessageSheet = {
  /** What this phone can do now, or null when there is no sheet here (Android, an older build). */
  capabilities(): Promise<MessageCapabilities | null>;
  /** Call from the handler of the person's own tap, then pass it to `compose`. */
  personRequest(): MessageRequest;
  /** Copies a file's bytes into the app's staging folder for one sheet. */
  stage(file: { data: Uint8Array; name: string; type: string }): Promise<StageResult>;
  /** Drops staged files that won't be used. */
  discard(attachments: readonly StagedAttachment[]): Promise<void>;
  /** Shows the sheet filled in with `draft` and resolves once it is gone. Never rejects. */
  compose(request: MessageRequest, draft: MessageDraftInput): Promise<MessageOutcome>;
};

export function createMessageSheet(env: MessageSheetEnv): MessageSheet {
  const now = env.now ?? Date.now;
  const native = env.platform === "ios" ? env.native : null;
  const requests = new WeakMap<MessageRequest, number>();
  const staged = new Map<string, StagedAttachment & { at: number }>();
  /** The files of the request in progress: no other request, refusal or discard may touch them. */
  const reserved = new Set<string>();
  let pending = false;

  const unavailable = (): MessageOutcome => ({ status: "unavailable", reason: env.platform === "ios" ? "update" : "platform" });

  /** Forgets the files and removes them from the native staging folder, except those reserved. */
  async function release(ids: readonly string[]) {
    const free = [...new Set(ids)].filter((id) => !reserved.has(id));
    for (const id of free) staged.delete(id);
    if (!free.length || !native) return;
    try {
      await native.discard(free);
    } catch {
      // The native half sweeps what is left when the app starts again.
    }
  }

  /** The ids of staged files past their time, which then go through release like any other. */
  function expired(): string[] {
    const cutoff = now() - MESSAGE_STAGED_MS;
    return [...staged].filter(([id, item]) => item.at < cutoff && !reserved.has(id)).map(([id]) => id);
  }

  /** The native half's answer, checked: anything but a plain `true` counts as no. */
  async function nativeCapabilities(): Promise<MessageCapabilities | null> {
    if (!native) return null;
    try {
      const caps = await native.capabilities();
      const types = Array.isArray(caps?.types) ? caps.types.filter((type): type is MessageType => Object.hasOwn(MESSAGE_TYPES, type)) : [];
      return {
        text: caps?.text === true,
        attachments: caps?.attachments === true,
        types,
        protectedData: caps?.protectedData === true,
        active: caps?.active === true,
        busy: caps?.busy === true,
      };
    } catch {
      return null;
    }
  }

  async function capabilities(): Promise<MessageCapabilities | null> {
    const caps = await nativeCapabilities();
    return caps && { ...caps, busy: caps.busy || pending };
  }

  function personRequest(): MessageRequest {
    const request: MessageRequest = Object.freeze({ kind: "message-request" });
    requests.set(request, now());
    return request;
  }

  async function stage(file: { data: Uint8Array; name: string; type: string }): Promise<StageResult> {
    const problem = attachmentNameProblem(file?.name, file?.type);
    if (problem) return { ok: false, reason: problem };
    if (!(file.data instanceof Uint8Array)) return { ok: false, reason: "io" };
    if (!file.data.byteLength) return { ok: false, reason: "empty" };
    if (file.data.byteLength > MESSAGE_LIMITS.attachmentBytes) return { ok: false, reason: "too-large" };
    if (!native) return { ok: false, reason: "unavailable" };
    let answer: Awaited<ReturnType<NativeMessages["stageData"]>>;
    try {
      answer = await native.stageData(file.data, file.name, file.type);
    } catch {
      return { ok: false, reason: "io" };
    }
    if (!answer?.ok) {
      const reason = (answer as { reason?: unknown })?.reason;
      return { ok: false, reason: reason === "name" || reason === "type" || reason === "empty" || reason === "too-large" ? reason : "io" };
    }
    const attachment = { id: answer.id, name: file.name, type: file.type as MessageType, size: file.data.byteLength };
    if (typeof answer.id !== "string" || !answer.id || answer.name !== file.name || answer.type !== file.type || answer.size !== attachment.size || staged.has(answer.id)) {
      if (typeof answer.id === "string" && answer.id && !staged.has(answer.id)) await native.discard([answer.id]).catch(() => {});
      return { ok: false, reason: "io" };
    }
    staged.set(attachment.id, { ...attachment, at: now() });
    return { ok: true, attachment };
  }

  /** Removes the files from native staging even when this side already forgot them (expired). */
  async function discard(attachments: readonly StagedAttachment[]) {
    const list = Array.isArray(attachments) ? attachments : [];
    await release(list.map((item) => item?.id).filter((id): id is string => typeof id === "string" && id.length > 0));
  }

  async function compose(request: MessageRequest, draft: MessageDraftInput): Promise<MessageOutcome> {
    const given = draft?.attachments;
    const attachments = Array.isArray(given) ? given : [];
    const ids = attachments.map((item) => item?.id).filter((id): id is string => typeof id === "string");
    // Whatever happens next, each staged file is used by this request only. Files reserved by the
    // request in progress are never released here, so a second tap can't take the first one's.
    const refuse = async (outcome: MessageOutcome, also: readonly string[] = []) => {
      await release([...ids, ...also]);
      return outcome;
    };
    const tapFresh = (at: number | undefined): at is number => at !== undefined && now() >= at && now() - at <= MESSAGE_REQUEST_MS;

    // Everything up to the reservation below runs without an await.
    const at = requests.get(request);
    requests.delete(request);
    if (!tapFresh(at)) return refuse({ status: "unavailable", reason: "not-requested" });
    if (!native) return refuse(unavailable());
    if (pending) return refuse({ status: "busy", reason: "in-progress" });
    if (!env.isActive()) return refuse({ status: "unavailable", reason: "inactive" });

    if (given !== undefined && !Array.isArray(given)) return refuse({ status: "invalid", reason: "attachments" });
    const numbers = recipientNumbers(draft?.recipients ?? ([] as MessageRecipient[]));
    if (!numbers) return refuse({ status: "invalid", reason: "recipient" });
    const body = draft?.body ?? "";
    const problem = requestProblem(body, attachments, numbers.length);
    if (problem) return refuse(problem);
    const old = expired();
    for (const [index, item] of attachments.entries()) {
      const known = old.includes(item.id) ? undefined : staged.get(item.id);
      if (!known || known.name !== item.name || known.type !== item.type || known.size !== item.size) {
        return refuse({ status: "invalid", reason: "attachment-missing", index }, old);
      }
    }

    pending = true;
    for (const id of ids) reserved.add(id);
    const unreserve = () => {
      for (const id of ids) reserved.delete(id);
    };
    try {
      await release(old);
      const caps = await nativeCapabilities();
      const stop = async (outcome: MessageOutcome) => {
        unreserve();
        return refuse(outcome);
      };
      if (!caps) return await stop(unavailable());
      if (caps.busy) return await stop({ status: "busy", reason: "in-progress" });
      if (!caps.active || !env.isActive()) return await stop({ status: "unavailable", reason: "inactive" });
      if (!caps.protectedData) return await stop({ status: "unavailable", reason: "locked" });
      if (!caps.text) return await stop({ status: "unavailable", reason: "cannot-send-text" });
      if (attachments.length && !caps.attachments) return await stop({ status: "unavailable", reason: "attachments-unsupported" });
      const unsupported = attachments.findIndex((item) => !caps.types.includes(item.type));
      if (unsupported !== -1) return await stop({ status: "invalid", reason: "attachment-unsupported", index: unsupported });
      // The checks above waited on the native half: the tap must still be fresh at handoff.
      if (!tapFresh(at)) return await stop({ status: "unavailable", reason: "not-requested" });

      // From here the native half owns the staged files: it removes them as it reads them.
      for (const id of ids) staged.delete(id);
      unreserve();
      let raw: unknown;
      try {
        raw = await native.compose({ recipients: numbers, body, attachments: ids });
      } catch {
        await native.discard(ids).catch(() => {});
        return { status: "failed", reason: "native-error" };
      }
      return outcomeOf(raw);
    } finally {
      unreserve();
      pending = false;
    }
  }

  return { capabilities, personRequest, stage, discard, compose };
}
