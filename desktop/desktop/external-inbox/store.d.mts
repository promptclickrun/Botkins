export const INBOX_VERSION: 1;
declare const opaque: unique symbol;
type Id<Kind extends string> = string & { readonly [opaque]: Kind };
export type PrincipalId = string;
export type ConversationId = Id<"conversation">;
export type ThreadId = Id<"thread">;
export type RequestId = Id<"request">;
export type MessageId = Id<"message">;
export type ReplyId = Id<"reply">;
export type AttachmentId = Id<"attachment">;
export type EventId = Id<"event">;
export type LeaseId = Id<"lease">;
export type Cursor = Id<"cursor">;

export type Actor = "external" | "bot";
export interface Origin { chatId: string; turnId: string; unattended: boolean }
export interface CallerContext {
  principalId: PrincipalId;
  botId: string;
  actor: Actor;
  origin?: Origin;
}
export type HostContext = CallerContext & { actor: "bot" };
export interface AttachmentMetadata { name: string; mediaType: string; sizeBytes: number; sha256: string }
export interface Attachment extends AttachmentMetadata { attachmentId: AttachmentId }
export interface Message {
  messageId: MessageId;
  text: string;
  attachments: Attachment[];
  choices?: string[];
  replyTo?: MessageId;
  replyId?: ReplyId;
}
export interface RequestRef {
  conversationId: ConversationId;
  threadId: ThreadId;
  requestId: RequestId;
  requestMessageId: MessageId;
}
export type RequestState = "pending" | "claimed" | "acknowledged" | "in_progress" | "completed" | "declined" | "failed" | "cancelled";
export interface RequestStatus extends RequestRef {
  requestedBy: Actor;
  state: RequestState;
  leaseExpiresAt: number | null;
}

type Target = { requestId: RequestId };
type Leased = Target & { leaseId: LeaseId };
type NoIdentity = { [Field in keyof CallerContext | "sender"]?: never };
export type InboxCommand = NoIdentity & { version: 1; idempotencyKey: string } & (
  | { type: "request"; conversationId?: ConversationId; threadId?: ThreadId; text: string; attachments?: AttachmentMetadata[]; choices?: string[] }
  | (Target & { type: "claim"; leaseMs?: number })
  | (Leased & { type: "renew"; leaseMs?: number })
  | (Leased & { type: "acknowledge" })
  | (Leased & { type: "progress"; text: string })
  | (Leased & { type: "reply"; text: string; attachments?: AttachmentMetadata[] })
  | (Leased & { type: "complete"; text?: string; attachments?: AttachmentMetadata[] })
  | (Leased & { type: "decline" | "fail"; text?: string })
  | (Target & { type: "cancel" })
);

interface Recorded extends RequestRef { version: 1; eventId: EventId; state: RequestState }
type MessageReceipt = { messageId: MessageId; attachmentIds: AttachmentId[] };
export type Receipt<C extends InboxCommand = InboxCommand> = Recorded & (
  C extends { type: "claim" | "renew" } ? { leaseId: LeaseId; leaseExpiresAt: number } :
  C extends { type: "reply" } ? MessageReceipt & { replyId: ReplyId } :
  C extends { type: "request" | "progress" } ? MessageReceipt :
  C extends { type: "complete" } ? Partial<MessageReceipt & { replyId: ReplyId }> :
  C extends { type: "decline" | "fail" } ? Partial<MessageReceipt> : object
);
export interface InboxEvent extends Recorded {
  type: InboxCommand["type"];
  at: number;
  sender: { kind: Actor; id: string };
  message?: Message;
  leaseExpiresAt?: number;
}
export interface Batch { limit?: number }
export interface ReadOptions extends Batch { threadId?: ThreadId; cursor?: Cursor | null }
export interface Page { version: 1; events: InboxEvent[]; cursor: Cursor | null; hasMore: boolean }
export interface Wait extends RequestStatus { origin: Origin | null }
export interface Resume { origin: Origin; event: InboxEvent }

export type InboxErrorCode = "INVALID_INPUT" | "UNSUPPORTED_VERSION" | "NOT_FOUND" | "FORBIDDEN" | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE" | "CLAIMED" | "STALE_LEASE" | "CURSOR_EXPIRED";
export class InboxError extends Error {
  constructor(code: InboxErrorCode, message: string);
  readonly code: InboxErrorCode;
}

export interface Inbox {
  mutate<C extends InboxCommand>(context: CallerContext, command: C): Receipt<C>;
  get(context: CallerContext, requestId: RequestId): RequestStatus;
  available(context: CallerContext, options?: Batch): (RequestStatus & { message: Message })[];
  read(context: CallerContext, options?: ReadOptions): Page;
}
export interface InboxStore extends Inbox {}
export class InboxStore {
  constructor(file: string | import("node:sqlite").DatabaseSync, options?: { now?: () => number });
  mutate<C extends InboxCommand>(context: CallerContext, command: C, onAppend?: (receipt: Receipt<C>) => void): Receipt<C>;
  wait(context: HostContext, requestId: RequestId): Wait;
  pendingResumes(context: HostContext, options?: Batch): Resume[];
  markResumed(context: HostContext, eventId: EventId): void;
  discardResume(context: HostContext, eventId: EventId): void;
  retireInbound(context: HostContext, requestId: RequestId): EventId | null;
  endRemote(context: CallerContext, requestId: RequestId, leaseId: LeaseId, outcome: "rejected" | "canceled", record: (id: EventId) => void): EventId;
  removeConversation(context: HostContext, conversationId: ConversationId): void;
  cleanup(context: HostContext, options?: Batch): number;
  close(): void;
}
