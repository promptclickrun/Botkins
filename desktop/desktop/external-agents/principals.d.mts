// The typed interface of the external principal service (principals.mjs, PRINCIPALS.md).
// Adapters (the Inbox store, CLI, remote MCP, A2A, webhooks) build against this file only.

/** Opaque: "agent_" + 32 lowercase hex. The same form as a legacy `botkins identity` id. Never parse it. */
export type PrincipalId = string & { readonly __principal: unique symbol };
/** Opaque: "xc_" + 24 lowercase hex. */
export type CredentialId = string;
/** Opaque sealed text. Store it with work that outlives the call; only this host can read it. */
export type Provenance = string & { readonly __provenance: unique symbol };

/** Who called. Only `authenticate` makes one: a plain object with these fields is refused. */
export type ExternalCaller = Readonly<{ kind: "external"; principalId: PrincipalId; credentialId: CredentialId }>;

export type Refusal = Readonly<{
  ok: false;
  code: "unauthenticated" | "revoked" | "owner_only" | "unknown_action" | "not_own_thread" | "not_granted" | "denied" | "bad_request" | "bad_provenance" | "delegation_cycle" | "delegation_depth" | "invitation_closed";
  reason: string;
}>;
export type Decision = Readonly<{ ok: true }> | Refusal;

export type BotGrant = "view" | "send" | "receive" | "delegate";
export type ResourceKind = "chats" | "projects" | "wiki" | "tasks" | "attachments" | "workflows";
export type Action =
  | "bot.view" | "bot.send" | "bot.receive" | "bot.delegate"
  | "thread.read" | "thread.write"
  | "chat.read" | "chat.write" | "project.read" | "project.write" | "wiki.read" | "wiki.write"
  | "task.read" | "task.write" | "attachment.read" | "attachment.write" | "workflow.read" | "workflow.run";
export type ActionContext = {
  /** The bot an action is about. Required for bot.*; optional for thread.*. */
  botId?: string;
  /** The resource id for chat/project/wiki/task/attachment/workflow actions. */
  id?: string;
  /** The principal that owns the thread, from the store's own record, never from the request. */
  threadPrincipalId?: string;
};

export type Selector = { mode: "none" | "all"; ids?: [] } | { mode: "selected" | "allExcept"; ids: string[] };
export type ResourceGrant = Selector & { actions: string[] };
export type Policy = {
  bots: Record<BotGrant, Selector>;
  resources: Record<ResourceKind, ResourceGrant>;
  deny: { bots: Record<string, (BotGrant | "*")[]>; resources: Partial<Record<ResourceKind, string[]>> };
};
export type PolicyOverrides = { bots?: Partial<Record<BotGrant, Selector>>; resources?: Partial<Record<ResourceKind, ResourceGrant>>; deny?: Partial<Policy["deny"]> };

export type Profile = { name: string; role?: string; about?: string; source?: string; emoji?: string };
export type Role = { id: string; name: string; policy: Policy; template?: true; createdAt?: number; updatedAt?: number };
export type Principal = {
  id: PrincipalId;
  profile: Profile;
  roleId: string;
  overrides: PolicyOverrides;
  status: "active" | "revoked";
  origin: string;
  createdAt: number;
  updatedAt: number;
  revokedAt?: number;
  credentials: { id: CredentialId; status: "active" | "rotated" | "revoked"; createdAt: number; replacedBy?: CredentialId; endedAt?: number }[];
};
export type Invitation = { id: string; roleId: string; overrides: PolicyOverrides; note?: string; createdAt: number; expiresAt: number; state: "open" | "redeemed" | "expired" | "revoked"; principalId?: PrincipalId };
export type AuditEntry = { seq: number; at: number; actor: { kind: "owner"; deviceId?: string } | { kind: "external"; principalId: PrincipalId }; action: string; principalId?: PrincipalId; target?: string; detail: Record<string, unknown> };
/** The owner, the only actor that manages external agents. */
export type OwnerActor = { kind: "owner"; deviceId?: string };
/** A token is answered once and never stored or shown again. */
export type Issued = { principalId: PrincipalId; credentialId: CredentialId; token: string };
/** The `from` a message from an external agent carries (src/types.ts AgentMessageFrom). */
export type AgentMessageFrom = { kind: "agent"; agentId: string; name: string; role?: string; about?: string; source?: string; emoji?: string; hostName?: string; via: "external" };

export interface ExternalPrincipals {
  readonly path: string;
  // Owner management. Every one writes an audit entry.
  listRoles(): Role[];
  saveRole(role: { id?: string; name: string; policy: unknown }, actor?: OwnerActor): Role;
  deleteRole(id: string, actor?: OwnerActor): true;
  createInvitation(options?: { roleId?: string; overrides?: PolicyOverrides; note?: string; ttlMs?: number }, actor?: OwnerActor): { invitation: Invitation; code: string };
  invitation(id: string): Invitation | null;
  listInvitations(): Invitation[];
  revokeInvitation(id: string, actor?: OwnerActor): Invitation;
  listPrincipals(): Principal[];
  principal(id: string): Principal | null;
  effectivePolicy(id: string): Policy;
  setPrincipalRole(id: string, roleId: string, actor?: OwnerActor): Principal;
  setPrincipalOverrides(id: string, overrides: PolicyOverrides, actor?: OwnerActor): Principal;
  revokePrincipal(id: string, actor?: OwnerActor): Principal;
  issueCredential(id: string, actor?: OwnerActor): Issued;
  revokeCredential(credentialId: string, actor?: OwnerActor): Principal;
  rotateCredential(credentialId: string, actor?: OwnerActor): Issued;
  adoptLegacyIdentity(identity: { agentId: string } & Partial<Profile>, options?: { roleId?: string; overrides?: PolicyOverrides }, actor?: OwnerActor): Issued;
  auditLog(options?: { principalId?: string; before?: number; limit?: number }): AuditEntry[];
  // The external agent's own calls.
  enroll(code: string, profile: Profile): ({ ok: true } & Issued) | Refusal;
  rotateOwn(caller: ExternalCaller): ({ ok: true } & Issued) | Refusal;
  setOwnProfile(caller: ExternalCaller, profile: Profile): { ok: true; profile: Profile } | Refusal;
  // Every operation. Nothing is cached: each call reads the current policy and revocations.
  authenticate(token: string): { ok: true; caller: ExternalCaller } | Refusal;
  authorize(caller: ExternalCaller, action: Action, context?: ActionContext): Decision;
  botsFor(caller: ExternalCaller, grant: BotGrant, botIds: string[]): string[];
  // Work that continues without the caller: queues, helpers, retries and handoffs.
  provenanceFor(caller: ExternalCaller): Provenance;
  readProvenance(provenance: string): { principalId: PrincipalId; credentialId: CredentialId; chain: string[]; at: number } | null;
  recheck(provenance: string, action: Action, context?: ActionContext): Decision;
  delegate(provenance: string, target: { botId: string }): { ok: true; provenance: Provenance } | Refusal;
  messageFrom(principalId: string, hostName?: string): AgentMessageFrom | null;
  close(): void;
}

export const PRINCIPALS_DB: "external-principals.db";
export const SCHEMA_VERSION: number;
export const INVITATION_TTL: Readonly<{ min: number; default: number; max: number }>;
export const LIMITS: Readonly<{ activeCredentials: number; pendingInvitations: number; roles: number; roleName: number; note: number; delegationDepth: number; auditPage: number }>;
export class ExternalAgentError extends Error {
  code: string;
}
export function createExternalPrincipals(options: { dataDir: string | (() => string); now?: () => number; log?: (line: string) => void }): ExternalPrincipals;
