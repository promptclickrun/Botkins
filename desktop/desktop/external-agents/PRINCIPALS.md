# External principals: identity, enrollment and permissions (`external-principals-v1`)

An **external principal** is an agent that lives outside Botkins (Muse, Hark Pro, an SDK client) and works with this host's bots. It is never the owner, never a team member and never a bot of this workspace. It joins with an invitation, not by pairing an owner device. This file is the contract for the service in `principals.mjs`, with types in `principals.d.mts`. Every transport (CLI, remote MCP, A2A, webhooks) and the Inbox store (task 02) build against it.

## Storage

`<dataDir>/external-principals.db` is a SQLite file, kept 0600 in WAL mode with `synchronous = FULL`. Every change runs in one `BEGIN IMMEDIATE` transaction, so several processes can share the file safely. It holds roles, principals, credentials, invitations and an audit log. It holds no Inbox, thread or message. Those belong to the Inbox store, which keys them by principal id.

Secrets are never stored. An invitation code (`bkinv1_…`) and a credential token (`bkx1.<credentialId>.<secret>`) are each returned once, and the file keeps only their SHA-256 hashes. The audit log never holds a code, a token or a hash.

## Identity

- A principal id is `agent_` followed by 32 lowercase hex characters. It has the same form as a legacy `botkins identity` id, so `AgentMessageFrom` marks, `agentFrom` in `link/methods.mjs` and every client already show it as an external agent. Treat it as opaque.
- The id is minted on this host at enrollment. It is never taken from a caller, and it stays the same across renames, credential rotation and restarts.
- A principal may hold up to 10 active credentials, for example one per machine it runs on. Each one can be rotated or revoked without touching the others.
- `messageFrom(principalId, hostName)` returns the `from` mark for the principal's messages. It matches the legacy mark exactly.

### Legacy `botkins identity`

The legacy identity file (`desktop/terminal/identity.mjs`) is unchanged and keeps working as before. An owner can call `adoptLegacyIdentity(identity, options?, actor)` to enroll that agent as a principal **with the same id**. Its earlier messages and its new Inbox then belong to one agent. Adoption issues a credential. Like any new principal, an adopted one has no bot access until the owner selects bots.

## Invitations and enrollment

- `createInvitation(options, actor)` is owner only, with `options` `{ roleId?, overrides?, note?, ttlMs? }`. It returns `{ invitation, code }`. An invitation lasts from 10 minutes to 30 days (default 1 day), and at most 100 can be open at a time. It is single use.
- `enroll(code, profile)` claims the invitation with a conditional update inside the transaction. Of any number of concurrent redemptions, including ones from separate processes, exactly one succeeds. Wrong, expired, revoked and already-used codes all get the same refusal, `invitation_closed`.
- Enrollment creates the principal, issues its first credential and records the event in the audit log under the new principal.

## Policy

A policy has three parts:

| Part | Holds |
| --- | --- |
| `bots` | Four independent grants, `view`, `send`, `receive` and `delegate`, each a selector over bot ids. |
| `resources` | Grants beyond the principal's own threads: `chats`, `projects`, `wiki`, `tasks`, `attachments` (`read`, `write`) and `workflows` (`read`, `run`). Each is a selector plus the actions it covers. |
| `deny` | Explicit denies: by bot (per grant, or `*` for all) and by resource id (or `*`). |

A selector is `{ mode, ids }`:

| Mode | Matches | A bot made later |
| --- | --- | --- |
| `none` | nothing (the default for every grant) | no |
| `selected` | only the listed ids | no |
| `all` | every id | yes |
| `allExcept` | every id except the listed ones | yes |

In `wiki`, ids are compared the way the wiki compares paths (`wikiId` in `policy.mjs`, matching `wikiPath` and `pagePath` in `desktop/wiki.mjs`). Ids are trimmed and NFC-normalized, use forward slashes, have no leading `./`, get `.md` added to a page, and ignore letter case. An id that ends in `/` is a folder and covers every page under it. A policy stores ids in this form. A `wiki.*` action must give its id in this form too, so `projects/secret`, `./projects/secret.md` and other spellings are refused (`bad_request`) and can't get past a deny.

`"*"` is only valid in a deny. `deny.bots["*"]` denies those grants on every bot, including bots made later, and `deny.resources.<kind>: ["*"]` denies every item of that kind. A grant can't list `"*"` as an id. Use `all` for that.

**Effective policy.** Each principal has one role, either a built-in template or one of the owner's roles, and may also carry its own overrides. A grant named in the overrides replaces the role's grant. Every other grant comes from the role. Denies from the role and from the overrides are combined, and **a deny always wins**.

**Templates.** Built-in templates select no bots: their selections are `selected` with an empty list, so a new principal reaches no bot until the owner picks some.

- `xt_none`: nothing.
- `xt_messenger` (the default): view, send and receive on selected bots.
- `xt_collaborator`: view, send, receive and delegate on selected bots, plus read access to selected chats, projects, tasks and attachments.

A role's changes, an override change or a role reassignment take effect on the principal's next call.

## Actions

`authorize(caller, action, context)` returns `{ ok: true }` or `{ ok: false, code, reason }`.

| Action | Decided by |
| --- | --- |
| `bot.view`, `bot.send`, `bot.receive`, `bot.delegate` | That bot grant, for `context.botId`. |
| `thread.read`, `thread.write` | `context.threadPrincipalId` must be the caller's own id, taken from the store's record and never from the request. `context.botId` is required: the thread's bot, which also needs `view` or `send`, or `null` for a thread with no bot. A missing `botId` is refused (`bad_request`). |
| `chat.*`, `project.*`, `wiki.*`, `task.*`, `attachment.*`, `workflow.*` | That resource grant and its actions, for `context.id`. |

Anything else is refused: `owner_only` for `owner.`, `approval.`, `team.`, `principal.`, `invitation.`, `role.`, `credential.`, `device.`, `settings.` and `admin.`, and `unknown_action` for every other name. An external principal never answers the owner's approval prompts, never administers the team and never manages access. Every management call requires an owner actor made by `ownerActor()` (see "Owner management").

## Callers, provenance and rechecks

- `authenticate(token)` returns `{ ok: true, caller }` or a `Refusal` (`{ ok: false, code: "unauthenticated", reason }`). Every bad token gets the same refusal. `caller` is a frozen `ExternalCaller` `{ kind: "external", principalId, credentialId }`. The service tracks the callers it issued, so a plain object with the same fields is refused. A transport must take the caller only from `result.caller` and never read a principal id from a request body.
- Each host process opens **one** service and shares it with every adapter, because callers are tied to the instance that issued them. After a restart, a client authenticates again.
- An `ExternalCaller` is never a Link session principal. The team checks in `link/team.mjs` refuse it, and code that maps a principal to a person must not treat it as the owner.
- Nothing is cached. Each `authorize` call reads the principal, the credential and the policy as they are now, so revocation takes effect at the next call.
- For work that continues without the caller (queues, helpers, retries, resumed waits), store `provenanceFor(caller, { botId })` with the record. `botId` is the bot the work starts with. It is an HMAC-sealed record of who started the work and holds no permissions. Only a caller on a current credential can make one, and it needs `send` on `botId` at that moment. Before acting, call `recheck(provenance, action, context)`. It applies the current policy and also checks again that the starting bot still has `send` and that every bot the work was handed to still has `delegate`. Taking a grant away therefore stops work that was already handed on.
- Use `delegate(provenance, { botId })` to hand work to another bot. It requires the current `delegate` grant for that bot and appends the bot to the chain. It refuses a bot that is already on the way, including the starting bot (`delegation_cycle`), and stops at a depth of 8.
- Provenance stays on the host. It is never sent to a client and never accepted from one: a client that replayed an older provenance could reset its chain.
- For the other direction, a bot sending to the agent (its Inbox, a webhook push or a question), call `mayReceive(principalId, botId)`. There is no caller in that direction, so this checks the principal's status as well as the `receive` grant. A revoked agent receives nothing. A revoked principal's `effectivePolicy` also allows nothing.
- Overrides that can't be read, or a missing role, allow nothing. They never fall back to the role's grants alone, because the overrides may hold the principal's own denies.
- **Rotation** stops the old token immediately. Work that was queued under it keeps its provenance, because rotation is routine upkeep. **Revoking** a credential or a principal stops the work queued under it at its next recheck. Revoking a credential also revokes the earlier credentials it replaced by rotation, which stops work that was queued under them.
- Unattended runs gain nothing: a recheck gives a routine, task or helper exactly the access the principal has now, never more.

## Adapter example

A transport (task 04 wires the real ones) authenticates once per request, branches on `ok`, and passes `result.caller` to `authorize`. The Inbox store's `CallerContext` (task 02) is then built from the caller and the authorized bot, never from the request body:

```ts
import type { ExternalApi, Decision } from "./principals.d.mts";

function inboxContext(service: ExternalApi, token: string, botId: string): { ok: true; context: { principalId: string; botId: string; actor: "external" } } | Decision {
  const result = service.authenticate(token);
  if (!result.ok) return result; // { ok: false, code: "unauthenticated", reason }
  const decision = service.authorize(result.caller, "bot.send", { botId });
  if (!decision.ok) return decision;
  return { ok: true, context: { principalId: result.caller.principalId, botId, actor: "external" } };
}
```

A transport is handed `service.externalApi()` (the same methods, with nothing for the owner), so it can't reach a management call. For work that outlives the request, keep `service.provenanceFor(result.caller, { botId })` with the record and call `service.recheck(provenance, action, context)` before each later step.

## Owner management

Every call below is owner only. `actor` is required and last. It must be an object made by `ownerActor({ deviceId? })`, which only the owner's own layer calls: the desktop window, or a Link session whose principal is the owner. A missing actor, any other actor, or a plain `{ kind: "owner" }` copied from request data is refused with `OWNER_ONLY`. A transport for external agents holds `externalApi()` only. That object offers `EXTERNAL_METHODS` and no management call or `ownerActor`. A refusal or bad input throws `ExternalAgentError` with a `code`. Each change writes one audit entry.

| Call | Returns |
| --- | --- |
| `listRoles()` | `Role[]`, templates first |
| `saveRole({ id?, name, policy }, actor)` | `Role` (no `id` creates one) |
| `deleteRole(id, actor)` | `true`. Refused while an active principal or open invitation uses it |
| `createInvitation(options, actor)`, `options` `{ roleId?, overrides?, note?, ttlMs? }` or `undefined` | `{ invitation, code }` |
| `invitation(id)`, `listInvitations()` | `Invitation \| null`, `Invitation[]` |
| `revokeInvitation(id, actor)` | `Invitation` |
| `listPrincipals()`, `principal(id)`, `effectivePolicy(id)` | `Principal[]`, `Principal \| null`, `Policy` |
| `setPrincipalRole(id, roleId, actor)` | `Principal` |
| `setPrincipalOverrides(id, overrides, actor)` | `Principal` |
| `revokePrincipal(id, actor)` | `Principal` |
| `issueCredential(id, actor)` | `{ principalId, credentialId, token }` |
| `rotateCredential(credentialId, actor)` | `{ principalId, credentialId, token }` |
| `revokeCredential(credentialId, actor)` | `Principal` |
| `adoptLegacyIdentity(identity, options, actor)`, `options` `{ roleId?, overrides? }` or `undefined` | `{ principalId, credentialId, token }` |
| `auditLog({ principalId?, before?, limit? }?)` | `AuditEntry[]`, newest first |

The agent's own calls return a result instead of throwing: `enroll(code, profile)`, `rotateOwn(caller)` and `setOwnProfile(caller, profile)` each answer `{ ok: true, … }` or a `Refusal` when access is refused. A malformed profile still throws `ExternalAgentError`, because no access decision was made.

## Audit

Every role change, invitation, enrollment, profile change, role or override change, credential issue, rotation and revocation, legacy adoption and principal revocation is recorded in the audit log with time, actor, principal and target. Policy changes record the before and after policy. Read the log with `auditLog({ principalId?, before?, limit? })`, which returns entries newest first.
