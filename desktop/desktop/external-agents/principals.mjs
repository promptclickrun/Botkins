// External principals: agents outside Botkins that enrolled with an invitation (PRINCIPALS.md).
//
// This is the host's own record of who they are and what they may do, kept in
// <dataDir>/external-principals.db (SQLite, WAL, this user only). It owns:
//   - one-use, expiring invitations, kept only as a hash of their code
//   - principals: a stable id (agent_ + 32 hex, the same form as a legacy `botkins identity`
//     mark), a profile it gave itself, a role and its own overrides, active or revoked
//   - credentials: several per principal, each rotated or revoked on its own, kept only as a hash
//   - roles: the owner's own policies, beside the built-in templates (policy.mjs)
//   - an audit log of every enrollment, credential and permission change, never holding a secret
//
// It owns no Inbox. Task 02's store keeps threads and messages and asks this service, on every
// operation, whether the caller may act. Nothing here is cached: each decision reads the current
// rows, so a policy change or a revocation applies to the next call, also one already queued.
//
// An external principal is never the owner and never a team member. A caller comes only from
// authenticate(token), and the object it answers is known to this service alone: a plain object
// with the same fields is refused, so no request field can name a principal.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AGENT_ID, externalAgentFrom, identityField, IDENTITY_FIELDS, IdentityError } from "../terminal/identity.mjs";
import { ACTIONS, BOT_GRANTS, botsWith, cleanPolicy, decide, DEFAULT_TEMPLATE, effectivePolicy, EMPTY_POLICY, PolicyError, templateOf, TEMPLATES } from "./policy.mjs";

export const PRINCIPALS_DB = "external-principals.db";
export const SCHEMA_VERSION = 1;
export const INVITATION_TTL = Object.freeze({ min: 10 * 60_000, default: 24 * 60 * 60_000, max: 30 * 24 * 60 * 60_000 });
export const LIMITS = Object.freeze({ activeCredentials: 10, pendingInvitations: 100, roles: 100, roleName: 40, note: 120, delegationDepth: 8, auditPage: 500 });
const INVITE_PREFIX = "bkinv1_";
const TOKEN_PREFIX = "bkx1.";
const CREDENTIAL_ID = /^xc_[0-9a-f]{24}$/;
const ROLE_ID = /^xr_[0-9a-f]{20}$/;
const INVITATION_ID = /^xi_[0-9a-f]{20}$/;

/** The calls an external agent's own transport may make. Every other call is the owner's. */
export const EXTERNAL_METHODS = Object.freeze(["enroll", "authenticate", "authorize", "botsFor", "provenanceFor", "recheck", "delegate", "rotateOwn", "setOwnProfile"]);

export class ExternalAgentError extends Error {
  constructor(message, code = "BAD_REQUEST") {
    super(message);
    this.name = "ExternalAgentError";
    this.code = code;
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  policy TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  profile TEXT NOT NULL,
  role_id TEXT NOT NULL,
  overrides TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  origin TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'rotated', 'revoked')),
  created_at INTEGER NOT NULL,
  replaced_by TEXT,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS credentials_principal ON credentials(principal_id);
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  role_id TEXT NOT NULL,
  overrides TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  principal_id TEXT,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  principal_id TEXT,
  target TEXT,
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_principal ON audit(principal_id, seq);
`;

const hex = (bytes) => randomBytes(bytes).toString("hex");
const sha256 = (label, value) => createHash("sha256").update(label + value).digest("hex");
const inviteHash = (code) => sha256("botkins-external-invite-v1:", code);
const secretHash = (secret) => sha256("botkins-external-credential-v1:", secret);
const refuse = (code, reason) => Object.freeze({ ok: false, code, reason });
const parse = (text, fallback) => {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

function cleanProfile(fields, { requireName = true } = {}) {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) throw new ExternalAgentError("Give the agent's profile as an object with a name, and a role, an about, a source or an emoji if you like.");
  if (Object.keys(fields).some((key) => !IDENTITY_FIELDS.includes(key))) throw new ExternalAgentError("A profile holds a name, a role, an about, a source and an emoji, and nothing else. The id is minted by this computer.");
  const profile = {};
  try {
    for (const field of IDENTITY_FIELDS) {
      const value = identityField(field, fields[field]);
      if (value) profile[field] = value;
    }
  } catch (error) {
    if (error instanceof IdentityError) throw new ExternalAgentError(error.message);
    throw error;
  }
  if (requireName && !profile.name) throw new ExternalAgentError("Give the agent a name. It is the name its messages go out under.");
  return profile;
}

// The owner actors ownerActor() made, across every service in this process. A missing actor, or a
// plain { kind: "owner" } that came from request data, is refused, so a transport that passes the
// wrong thing through fails closed instead of running as the owner.
const OWNER_ACTORS = new WeakSet();
/**
 * The owner, as an actor for the management calls. Only the owner's own layer calls this: the
 * desktop window, or a Link session whose principal is the owner. It is never built from request
 * data, and externalApi() does not offer it.
 */
export function ownerActor({ deviceId } = {}) {
  const actor = Object.freeze(typeof deviceId === "string" && deviceId && deviceId.length <= 80 ? { kind: "owner", deviceId } : { kind: "owner" });
  OWNER_ACTORS.add(actor);
  return actor;
}
function cleanActor(actor) {
  if (!OWNER_ACTORS.has(actor)) throw new ExternalAgentError("Only the owner manages external agents.", "OWNER_ONLY");
  return actor.deviceId ? { kind: "owner", deviceId: actor.deviceId } : { kind: "owner" };
}

function asPolicy(value, options) {
  try {
    return cleanPolicy(value, options);
  } catch (error) {
    if (error instanceof PolicyError) throw new ExternalAgentError(error.message, "BAD_POLICY");
    throw error;
  }
}

/**
 * Opens (or creates) the principal store for one data folder.
 *
 * @param options.dataDir  the service's data folder, or a function that answers it
 * @param options.now      () → milliseconds, for tests
 * @param options.log      (line) → one line in the service's log
 * @param options.onChange Called after a committed change, so the host can recheck pending work.
 */
export function createExternalPrincipals({ dataDir, now = Date.now, log, onChange } = {}) {
  const dir = typeof dataDir === "function" ? dataDir() : dataDir;
  if (typeof dir !== "string" || !dir) throw new ExternalAgentError("This copy of Botkins has no data folder to keep external agents in.", "UNSUPPORTED");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, PRINCIPALS_DB);
  const fresh = !existsSync(path);
  const db = new DatabaseSync(path, { allowExtension: false, timeout: 5000 });
  if (fresh) {
    try {
      chmodSync(path, 0o600);
    } catch {
      // Windows keeps its own ACLs; the data folder is already this user's.
    }
  }
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");

  const listeners = new Set();
  const tx = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    let result;
    try {
      result = fn();
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The first error is the one to report.
      }
      throw error;
    }
    // A second policy edit in the same turn must not hide a committed revocation.
    for (const listener of listeners) {
      try { listener(); }
      catch (error) { console.error("External agent change listener:", error.message); }
    }
    return result;
  };

  const provenanceKey = tx(() => {
    db.exec(SCHEMA_SQL);
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value;
    if (version && Number(version) > SCHEMA_VERSION) throw new ExternalAgentError(path + " was written by a newer Botkins. Update Botkins to use it.", "NEWER_SCHEMA");
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema', ?)").run(String(SCHEMA_VERSION));
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('provenance_key', ?)").run(hex(32));
    return Buffer.from(db.prepare("SELECT value FROM meta WHERE key = 'provenance_key'").get().value, "hex");
  });

  const audit = (actor, action, principalId, target, detail = {}) =>
    db.prepare("INSERT INTO audit (at, actor, action, principal_id, target, detail) VALUES (?, ?, ?, ?, ?, ?)").run(now(), JSON.stringify(actor), action, principalId ?? null, target ?? null, JSON.stringify(detail));

  // Roles ----------------------------------------------------------------------------------

  const customRole = (id) => {
    const row = db.prepare("SELECT * FROM roles WHERE id = ?").get(id);
    return row ? { id: row.id, name: row.name, policy: asPolicy(parse(row.policy, {})), createdAt: row.created_at, updatedAt: row.updated_at } : null;
  };
  const roleById = (id) => templateOf(id) ?? (typeof id === "string" && ROLE_ID.test(id) ? customRole(id) : null);
  const requireRole = (id) => {
    const role = roleById(id ?? DEFAULT_TEMPLATE);
    if (!role) throw new ExternalAgentError("There is no role " + String(id) + ".", "NO_ROLE");
    return role;
  };

  // Principals -------------------------------------------------------------------------------

  const principalRow = (id) => (typeof id === "string" && AGENT_ID.test(id) ? db.prepare("SELECT * FROM principals WHERE id = ?").get(id) : undefined);
  const credentialRows = (principalId) => db.prepare("SELECT id, status, created_at, replaced_by, ended_at FROM credentials WHERE principal_id = ? ORDER BY created_at, id").all(principalId);
  const view = (row) => ({
    id: row.id,
    profile: parse(row.profile, {}),
    roleId: row.role_id,
    overrides: parse(row.overrides, {}),
    status: row.status,
    origin: row.origin,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.revoked_at != null && { revokedAt: row.revoked_at }),
    credentials: credentialRows(row.id).map((credential) => ({
      id: credential.id,
      status: credential.status,
      createdAt: credential.created_at,
      ...(credential.replaced_by && { replacedBy: credential.replaced_by }),
      ...(credential.ended_at != null && { endedAt: credential.ended_at }),
    })),
  });
  const requirePrincipal = (id) => {
    const row = principalRow(id);
    if (!row) throw new ExternalAgentError("There is no external agent " + String(id) + ".", "NO_PRINCIPAL");
    return row;
  };
  const requireActive = (id) => {
    const row = requirePrincipal(id);
    if (row.status !== "active") throw new ExternalAgentError("That external agent was revoked. Enroll it again with a new invitation.", "REVOKED");
    return row;
  };
  // A revoked principal, a role that was deleted, or a file somebody edited badly allows nothing:
  // never fail open. Overrides that can't be read are not dropped in favour of the role, because
  // they may hold the principal's own denies.
  const NOTHING = effectivePolicy(EMPTY_POLICY, {});
  const policyOfRow = (row) => {
    if (row?.status !== "active") return NOTHING;
    const overrides = parse(row.overrides, null);
    if (overrides === null) return NOTHING;
    try {
      return effectivePolicy(roleById(row.role_id)?.policy ?? EMPTY_POLICY, overrides);
    } catch {
      return NOTHING;
    }
  };

  const mintCredential = (principalId, replacing = null) => {
    const active = db.prepare("SELECT COUNT(*) AS n FROM credentials WHERE principal_id = ? AND status = 'active'").get(principalId).n;
    if (active - (replacing ? 1 : 0) >= LIMITS.activeCredentials) throw new ExternalAgentError("That agent already has " + LIMITS.activeCredentials + " credentials. Revoke one first.", "TOO_MANY");
    const id = "xc_" + hex(12);
    const secret = randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO credentials (id, principal_id, hash, status, created_at) VALUES (?, ?, ?, 'active', ?)").run(id, principalId, secretHash(secret), now());
    return { credentialId: id, token: TOKEN_PREFIX + id + "." + secret };
  };

  // Callers and provenance -----------------------------------------------------------------

  const issued = new WeakSet();
  const callerFor = (principalId, credentialId) => {
    const caller = Object.freeze({ kind: "external", principalId, credentialId });
    issued.add(caller);
    return caller;
  };

  const seal = (payload) => {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return "xprov1." + body + "." + createHmac("sha256", provenanceKey).update(body).digest("base64url");
  };
  const unseal = (value) => {
    if (typeof value !== "string" || value.length > 4096) return null;
    const [tag, body, mac, ...rest] = value.split(".");
    if (tag !== "xprov1" || !body || !mac || rest.length) return null;
    const expected = createHmac("sha256", provenanceKey).update(body).digest();
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const payload = parse(Buffer.from(body, "base64url").toString("utf8"), null);
    if (!payload || payload.v !== 1 || !AGENT_ID.test(payload.principalId ?? "") || !CREDENTIAL_ID.test(payload.credentialId ?? "") || !Array.isArray(payload.chain)) return null;
    if (payload.origin !== null && typeof payload.origin !== "string") return null;
    return payload;
  };

  /**
   * The principal behind a provenance, checked as it stands now: the principal and credential are
   * still good, the bot the work started with still takes its messages, and every bot it was
   * handed to still holds the delegate grant. So taking a grant away stops work already handed on.
   */
  const provenanceStanding = (payload) => {
    const { row, refusal } = standing(payload.principalId, payload.credentialId, { allowRotated: true });
    if (refusal) return { refusal };
    const policy = policyOfRow(row);
    if (payload.origin) {
      const decision = decide(policy, payload.principalId, "bot.send", { botId: payload.origin });
      if (!decision.ok) return { refusal: decision };
    }
    for (const botId of payload.chain) {
      const decision = decide(policy, payload.principalId, "bot.delegate", { botId });
      if (!decision.ok) return { refusal: decision };
    }
    return { policy };
  };

  /** The live state behind a principal: refused when it or the credential is no longer good. */
  const standing = (principalId, credentialId, { allowRotated }) => {
    const row = principalRow(principalId);
    if (!row || row.status !== "active") return { refusal: refuse("revoked", "This external agent's access was revoked.") };
    const credential = db.prepare("SELECT status, principal_id FROM credentials WHERE id = ?").get(credentialId);
    if (!credential || credential.principal_id !== principalId) return { refusal: refuse("revoked", "That credential is not this agent's.") };
    if (credential.status === "revoked" || (credential.status === "rotated" && !allowRotated)) return { refusal: refuse("revoked", "That credential is no longer valid.") };
    return { row };
  };

  const service = {
    path,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    // Owner: roles ------------------------------------------------------------------------

    /** The built-in templates, then the owner's roles. */
    listRoles() {
      const custom = db.prepare("SELECT id FROM roles ORDER BY created_at, id").all().map((row) => customRole(row.id));
      return [...TEMPLATES.map((template) => ({ ...template })), ...custom];
    },
    /** Creates a role (no id) or replaces one. Every principal on it is governed by the new policy at its next call. */
    saveRole(role, actor) {
      const who = cleanActor(actor);
      if (role === null || typeof role !== "object") throw new ExternalAgentError("Give the role as { id?, name, policy }.");
      if (templateOf(role.id)) throw new ExternalAgentError("A built-in template can't be changed. Save a role of your own instead.", "BUILTIN");
      const name = typeof role.name === "string" ? role.name.trim() : "";
      if (!name || name.length > LIMITS.roleName || /[\p{Cc}\p{Cf}]/u.test(name)) throw new ExternalAgentError("Give the role a name of up to " + LIMITS.roleName + " characters.");
      const policy = asPolicy(role.policy ?? {});
      return tx(() => {
        const time = now();
        if (role.id === undefined) {
          if (db.prepare("SELECT COUNT(*) AS n FROM roles").get().n >= LIMITS.roles) throw new ExternalAgentError("There are already " + LIMITS.roles + " roles.", "TOO_MANY");
          const id = "xr_" + hex(10);
          db.prepare("INSERT INTO roles (id, name, policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, name, JSON.stringify(policy), time, time);
          audit(who, "role.create", null, id, { name, policy });
          return customRole(id);
        }
        const before = customRole(role.id);
        if (!before) throw new ExternalAgentError("There is no role " + String(role.id) + ".", "NO_ROLE");
        db.prepare("UPDATE roles SET name = ?, policy = ?, updated_at = ? WHERE id = ?").run(name, JSON.stringify(policy), time, role.id);
        audit(who, "role.update", null, role.id, { name, before: before.policy, after: policy });
        return customRole(role.id);
      });
    },
    /** Deletes a role nobody uses: not an active principal and not an open invitation. */
    deleteRole(id, actor) {
      const who = cleanActor(actor);
      if (templateOf(id)) throw new ExternalAgentError("A built-in template can't be deleted.", "BUILTIN");
      return tx(() => {
        if (!customRole(id)) throw new ExternalAgentError("There is no role " + String(id) + ".", "NO_ROLE");
        const users = db.prepare("SELECT COUNT(*) AS n FROM principals WHERE role_id = ? AND status = 'active'").get(id).n;
        const open = db.prepare("SELECT COUNT(*) AS n FROM invitations WHERE role_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?").get(id, now()).n;
        if (users || open) throw new ExternalAgentError("That role is in use by " + users + " agent(s) and " + open + " open invitation(s). Move them to another role first.", "IN_USE");
        db.prepare("DELETE FROM roles WHERE id = ?").run(id);
        audit(who, "role.delete", null, id, {});
        return true;
      });
    },

    // Owner: invitations ------------------------------------------------------------------

    /**
     * A one-use invitation. The code is answered here once and kept only as a hash, so it can't be
     * read back: lose it and make another. `overrides` pre-selects the new agent's bots; without
     * them a template's selections are empty, so the agent starts with no bot at all.
     */
    createInvitation({ roleId = DEFAULT_TEMPLATE, overrides = {}, note, ttlMs = INVITATION_TTL.default } = {}, actor) {
      const who = cleanActor(actor);
      requireRole(roleId);
      const own = asPolicy(overrides, { partial: true });
      if (!Number.isInteger(ttlMs) || ttlMs < INVITATION_TTL.min || ttlMs > INVITATION_TTL.max) throw new ExternalAgentError("An invitation lasts from 10 minutes to 30 days.");
      const text = note === undefined || note === null ? null : String(note).trim();
      if (text && (text.length > LIMITS.note || /[\p{Cc}\p{Cf}]/u.test(text))) throw new ExternalAgentError("A note is one line of up to " + LIMITS.note + " characters.");
      return tx(() => {
        const time = now();
        if (db.prepare("SELECT COUNT(*) AS n FROM invitations WHERE redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?").get(time).n >= LIMITS.pendingInvitations) throw new ExternalAgentError("There are already " + LIMITS.pendingInvitations + " open invitations. Revoke some first.", "TOO_MANY");
        const id = "xi_" + hex(10);
        const code = INVITE_PREFIX + randomBytes(24).toString("base64url");
        db.prepare("INSERT INTO invitations (id, hash, role_id, overrides, note, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, inviteHash(code), roleId, JSON.stringify(own), text || null, time, time + ttlMs);
        audit(who, "invitation.create", null, id, { roleId, overrides: own, expiresAt: time + ttlMs });
        return { invitation: service.invitation(id), code };
      });
    },
    invitation(id) {
      const row = typeof id === "string" && INVITATION_ID.test(id) ? db.prepare("SELECT * FROM invitations WHERE id = ?").get(id) : undefined;
      if (!row) return null;
      const time = now();
      const state = row.revoked_at != null ? "revoked" : row.redeemed_at != null ? "redeemed" : row.expires_at <= time ? "expired" : "open";
      return { id: row.id, roleId: row.role_id, overrides: parse(row.overrides, {}), ...(row.note && { note: row.note }), createdAt: row.created_at, expiresAt: row.expires_at, state, ...(row.principal_id && { principalId: row.principal_id }) };
    },
    listInvitations() {
      return db.prepare("SELECT id FROM invitations ORDER BY created_at, id").all().map((row) => service.invitation(row.id));
    },
    revokeInvitation(id, actor) {
      const who = cleanActor(actor);
      return tx(() => {
        const changed = db.prepare("UPDATE invitations SET revoked_at = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL").run(now(), id).changes;
        if (!changed) throw new ExternalAgentError("That invitation is not open.", "NOT_OPEN");
        audit(who, "invitation.revoke", null, id, {});
        return service.invitation(id);
      });
    },

    // Enrollment (the external agent's side) ---------------------------------------------

    /**
     * Redeems an invitation: a new principal with its own id and first credential. Exactly one
     * redemption of a code succeeds, also across processes sharing this file. Every other answer
     * is the same refusal, so a caller can't tell an expired code from a used or unknown one.
     * The token is answered here once and never stored.
     *
     * @returns { ok: true, principalId, credentialId, token } | { ok: false, code, reason }
     */
    enroll(code, fields) {
      const profile = cleanProfile(fields);
      if (typeof code !== "string" || !code.startsWith(INVITE_PREFIX) || code.length > 80) return refuse("invitation_closed", "That invitation is not valid, has expired, or was already used.");
      return tx(() => {
        const time = now();
        const row = db.prepare("SELECT * FROM invitations WHERE hash = ?").get(inviteHash(code));
        if (!row || row.redeemed_at != null || row.revoked_at != null || row.expires_at <= time) return refuse("invitation_closed", "That invitation is not valid, has expired, or was already used.");
        const roleId = roleById(row.role_id) ? row.role_id : "xt_none";
        let principalId;
        do principalId = "agent_" + hex(16);
        while (principalRow(principalId));
        const claimed = db.prepare("UPDATE invitations SET redeemed_at = ?, principal_id = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL").run(time, principalId, row.id).changes;
        if (claimed !== 1) return refuse("invitation_closed", "That invitation is not valid, has expired, or was already used.");
        db.prepare("INSERT INTO principals (id, profile, role_id, overrides, status, origin, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)").run(principalId, JSON.stringify(profile), roleId, row.overrides, "invitation:" + row.id, time, time);
        const { credentialId, token } = mintCredential(principalId);
        audit({ kind: "external", principalId }, "principal.enroll", principalId, row.id, { profile, roleId, credentialId });
        return { ok: true, principalId, credentialId, token };
      });
    },

    // Owner: principals -------------------------------------------------------------------

    listPrincipals() {
      return db.prepare("SELECT * FROM principals ORDER BY created_at, id").all().map(view);
    },
    principal(id) {
      const row = principalRow(id);
      return row ? view(row) : null;
    },
    /** The policy that applies to the principal now: its role, its overrides and every deny. Nothing once revoked. */
    effectivePolicy(id) {
      return policyOfRow(requirePrincipal(id));
    },
    setPrincipalRole(id, roleId, actor) {
      const who = cleanActor(actor);
      requireRole(roleId);
      return tx(() => {
        const row = requireActive(id);
        db.prepare("UPDATE principals SET role_id = ?, updated_at = ? WHERE id = ?").run(roleId, now(), id);
        audit(who, "principal.role", id, roleId, { from: row.role_id, to: roleId });
        return service.principal(id);
      });
    },
    /** Replaces the principal's own overrides. `{}` takes them all away, so the role alone applies. */
    setPrincipalOverrides(id, overrides, actor) {
      const who = cleanActor(actor);
      const own = asPolicy(overrides ?? {}, { partial: true });
      return tx(() => {
        const row = requireActive(id);
        db.prepare("UPDATE principals SET overrides = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(own), now(), id);
        audit(who, "principal.overrides", id, null, { before: parse(row.overrides, {}), after: own });
        return service.principal(id);
      });
    },
    /** Ends the principal for good: every credential stops and every queued piece of its work is refused at its next check. */
    revokePrincipal(id, actor) {
      const who = cleanActor(actor);
      return tx(() => {
        const row = requirePrincipal(id);
        if (row.status === "revoked") return service.principal(id);
        const time = now();
        db.prepare("UPDATE principals SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?").run(time, time, id);
        const ended = db.prepare("UPDATE credentials SET status = 'revoked', ended_at = ? WHERE principal_id = ? AND status != 'revoked'").run(time, id).changes;
        audit(who, "principal.revoke", id, null, { credentials: ended });
        return service.principal(id);
      });
    },
    /** Another credential for the same principal, say for a second machine it runs on. */
    issueCredential(id, actor) {
      const who = cleanActor(actor);
      return tx(() => {
        requireActive(id);
        const { credentialId, token } = mintCredential(id);
        audit(who, "credential.issue", id, credentialId, {});
        return { principalId: id, credentialId, token };
      });
    },
    /** Revokes one credential: callers using it stop now, and so does work it queued. */
    revokeCredential(credentialId, actor) {
      const who = cleanActor(actor);
      return tx(() => {
        const credential = typeof credentialId === "string" && CREDENTIAL_ID.test(credentialId) ? db.prepare("SELECT * FROM credentials WHERE id = ?").get(credentialId) : undefined;
        if (!credential) throw new ExternalAgentError("There is no credential " + String(credentialId) + ".", "NO_CREDENTIAL");
        if (credential.status === "revoked") return service.principal(credential.principal_id);
        // A credential this one replaced is the same line of access: work queued under it stops too.
        const ended = [credentialId];
        for (let i = 0; i < ended.length; i++) {
          for (const row of db.prepare("SELECT id FROM credentials WHERE replaced_by = ? AND status = 'rotated'").all(ended[i])) ended.push(row.id);
        }
        const time = now();
        for (const id of ended) db.prepare("UPDATE credentials SET status = 'revoked', ended_at = COALESCE(ended_at, ?) WHERE id = ?").run(time, id);
        audit(who, "credential.revoke", credential.principal_id, credentialId, { predecessors: ended.slice(1) });
        return service.principal(credential.principal_id);
      });
    },
    /**
     * Replaces one credential with a new one. The old token stops at once; work it queued before
     * keeps its provenance, because rotating is upkeep and not a sign of misuse (revoke for that).
     * The owner may rotate any credential; an agent rotates the one it called with (rotateOwn).
     */
    rotateCredential(credentialId, actor) {
      const who = cleanActor(actor);
      return tx(() => rotate(credentialId, who));
    },
    rotateOwn(caller) {
      if (!issued.has(caller)) return refuse("unauthenticated", "Sign in with a credential first.");
      return tx(() => {
        const { refusal } = standing(caller.principalId, caller.credentialId, { allowRotated: false });
        if (refusal) return refusal;
        return { ok: true, ...rotate(caller.credentialId, { kind: "external", principalId: caller.principalId }) };
      });
    },
    /** An agent changes its own profile (name, role, about, source, emoji). Its id and access stay. */
    setOwnProfile(caller, fields) {
      if (!issued.has(caller)) return refuse("unauthenticated", "Sign in with a credential first.");
      const profile = cleanProfile(fields);
      return tx(() => {
        const { refusal } = standing(caller.principalId, caller.credentialId, { allowRotated: false });
        if (refusal) return refusal;
        db.prepare("UPDATE principals SET profile = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(profile), now(), caller.principalId);
        audit({ kind: "external", principalId: caller.principalId }, "principal.profile", caller.principalId, null, { profile });
        return { ok: true, profile };
      });
    },
    /**
     * Brings a legacy `botkins identity` (desktop/terminal/identity.mjs) in as a principal with the
     * same id, so its earlier messages and this principal are one agent. The owner does this; the
     * legacy identity file is left as it is and keeps working as before.
     */
    adoptLegacyIdentity(identity, { roleId = DEFAULT_TEMPLATE, overrides = {} } = {}, actor) {
      const who = cleanActor(actor);
      if (typeof identity?.agentId !== "string" || !AGENT_ID.test(identity.agentId)) throw new ExternalAgentError("That is not a Botkins agent identity.");
      const profile = cleanProfile(Object.fromEntries(IDENTITY_FIELDS.filter((field) => identity[field] !== undefined).map((field) => [field, identity[field]])));
      requireRole(roleId);
      const own = asPolicy(overrides, { partial: true });
      return tx(() => {
        if (principalRow(identity.agentId)) throw new ExternalAgentError("That agent is already enrolled.", "EXISTS");
        const time = now();
        db.prepare("INSERT INTO principals (id, profile, role_id, overrides, status, origin, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 'legacy-identity', ?, ?)").run(identity.agentId, JSON.stringify(profile), roleId, JSON.stringify(own), time, time);
        const { credentialId, token } = mintCredential(identity.agentId);
        audit(who, "principal.adopt", identity.agentId, null, { profile, roleId, credentialId });
        return { principalId: identity.agentId, credentialId, token };
      });
    },

    /** The audit log, newest first. Never holds a code, a token or a hash. */
    auditLog({ principalId, before, limit = 100 } = {}) {
      const size = Math.max(1, Math.min(LIMITS.auditPage, Number.isInteger(limit) ? limit : 100));
      const rows = db
        .prepare("SELECT * FROM audit WHERE (?1 IS NULL OR principal_id = ?1) AND (?2 IS NULL OR seq < ?2) ORDER BY seq DESC LIMIT ?3")
        .all(principalId ?? null, Number.isInteger(before) ? before : null, size);
      return rows.map((row) => ({ seq: row.seq, at: row.at, actor: parse(row.actor, {}), action: row.action, ...(row.principal_id && { principalId: row.principal_id }), ...(row.target && { target: row.target }), detail: parse(row.detail, {}) }));
    },

    // Runtime: every operation ------------------------------------------------------------

    /**
     * The caller behind a token, or a refusal. The answer is the only form of caller that
     * authorize, provenanceFor and rotateOwn accept.
     */
    authenticate(token) {
      if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX) || token.length > 200) return refuse("unauthenticated", "That credential is not valid.");
      const [credentialId, secret, ...rest] = token.slice(TOKEN_PREFIX.length).split(".");
      if (!CREDENTIAL_ID.test(credentialId ?? "") || !secret || rest.length) return refuse("unauthenticated", "That credential is not valid.");
      const row = db.prepare("SELECT principal_id, hash, status FROM credentials WHERE id = ?").get(credentialId);
      const given = Buffer.from(secretHash(secret), "hex");
      const stored = Buffer.from(row?.hash ?? "0".repeat(64), "hex");
      if (!row || !timingSafeEqual(given, stored) || row.status !== "active") return refuse("unauthenticated", "That credential is not valid.");
      const { refusal } = standing(row.principal_id, credentialId, { allowRotated: false });
      if (refusal) return refuse("unauthenticated", "That credential is not valid.");
      return { ok: true, caller: callerFor(row.principal_id, credentialId) };
    },
    /** Whether `caller` may do `action` now (policy.mjs ACTIONS). Reads the current state every time. */
    authorize(caller, action, context) {
      if (!issued.has(caller)) return refuse("unauthenticated", "Sign in with a credential first.");
      const { row, refusal } = standing(caller.principalId, caller.credentialId, { allowRotated: false });
      return refusal ?? decide(policyOfRow(row), caller.principalId, action, context);
    },
    /** Of `botIds` (the bots that exist now), those `caller` holds `grant` for. */
    botsFor(caller, grant, botIds) {
      if (!issued.has(caller) || !BOT_GRANTS.includes(grant)) return [];
      const { row, refusal } = standing(caller.principalId, caller.credentialId, { allowRotated: false });
      return refusal ? [] : botsWith(policyOfRow(row), grant, botIds);
    },
    /**
     * A sealed record of who started a piece of work, to keep with it in queues, helpers and
     * retries. It holds who, never what they may do: recheck reads the current policy. `botId` is
     * the bot the work starts with: it needs the send grant now, and it counts as part of the chain
     * so the work can't be handed back to it. Only a caller on a current credential can make one.
     */
    provenanceFor(caller, { botId } = {}) {
      if (!issued.has(caller)) throw new ExternalAgentError("Sign in with a credential first.", "UNAUTHENTICATED");
      const { row, refusal } = standing(caller.principalId, caller.credentialId, { allowRotated: false });
      if (refusal) throw new ExternalAgentError(refusal.reason, "REVOKED");
      if (botId !== undefined) {
        const decision = decide(policyOfRow(row), caller.principalId, "bot.send", { botId });
        if (!decision.ok) throw new ExternalAgentError(decision.reason, decision.code === "denied" ? "DENIED" : "NOT_GRANTED");
      }
      return seal({ v: 1, principalId: caller.principalId, credentialId: caller.credentialId, origin: botId ?? null, chain: [], at: now() });
    },
    /** Who a provenance names, or null when it is not one this host sealed. */
    readProvenance(provenance) {
      const payload = unseal(provenance);
      return payload ? { principalId: payload.principalId, credentialId: payload.credentialId, origin: payload.origin, chain: [...payload.chain], at: payload.at } : null;
    },
    /** authorize, for work that continues without the caller. Revocation, or a grant taken from any bot on the way, stops it. */
    recheck(provenance, action, context) {
      const payload = unseal(provenance);
      if (!payload) return refuse("bad_provenance", "That work's origin can't be verified.");
      const { policy, refusal } = provenanceStanding(payload);
      return refusal ?? decide(policy, payload.principalId, action, context);
    },
    /**
     * Hands work on to another bot, keeping who started it. Needs that bot's delegate grant now.
     * A bot already on the way (the one the work started with included) is refused, so work can't
     * loop, and so is a chain deeper than LIMITS.delegationDepth.
     */
    delegate(provenance, { botId } = {}) {
      const payload = unseal(provenance);
      if (!payload) return refuse("bad_provenance", "That work's origin can't be verified.");
      const { policy, refusal } = provenanceStanding(payload);
      if (refusal) return refusal;
      const decision = decide(policy, payload.principalId, "bot.delegate", { botId });
      if (!decision.ok) return decision;
      if (payload.origin === botId || payload.chain.includes(botId)) return refuse("delegation_cycle", "That bot is already working on this.");
      if (payload.chain.length >= LIMITS.delegationDepth) return refuse("delegation_depth", "This work has been handed on too many times.");
      return { ok: true, provenance: seal({ ...payload, chain: [...payload.chain, botId] }) };
    },
    /**
     * The `from` mark a message from this principal carries (types.ts AgentMessageFrom): the same
     * mark a legacy identity sends, so every client shows it the same way, as an external agent.
     */
    messageFrom(principalId, hostName) {
      const row = principalRow(principalId);
      if (!row) return null;
      return externalAgentFrom({ agentId: row.id, ...parse(row.profile, {}) }, hostName);
    },
    /**
     * Whether a bot may send to the principal now (its Inbox, a webhook push, a question). The
     * host's own direction: there is no caller, so the principal's status is checked here.
     */
    mayReceive(principalId, botId) {
      const row = principalRow(principalId);
      if (!row || row.status !== "active") return refuse("revoked", "This external agent's access was revoked.");
      return decide(policyOfRow(row), principalId, "bot.receive", { botId });
    },
    /** Also exported from this file. See ownerActor above. */
    ownerActor,
    /** What a transport for external agents (CLI, MCP, A2A, webhooks) may reach: no management and no owner actor. */
    externalApi() {
      return EXTERNAL;
    },
    close() {
      listeners.clear();
      db.close();
    },
  };
  const EXTERNAL = Object.freeze(Object.fromEntries(EXTERNAL_METHODS.map((name) => [name, service[name].bind(service)])));

  function rotate(credentialId, who) {
    const credential = typeof credentialId === "string" && CREDENTIAL_ID.test(credentialId) ? db.prepare("SELECT * FROM credentials WHERE id = ?").get(credentialId) : undefined;
    if (!credential) throw new ExternalAgentError("There is no credential " + String(credentialId) + ".", "NO_CREDENTIAL");
    if (credential.status !== "active") throw new ExternalAgentError("Only an active credential can be rotated.", "NOT_ACTIVE");
    requireActive(credential.principal_id);
    const next = mintCredential(credential.principal_id, credentialId);
    db.prepare("UPDATE credentials SET status = 'rotated', replaced_by = ?, ended_at = ? WHERE id = ?").run(next.credentialId, now(), credentialId);
    audit(who, "credential.rotate", credential.principal_id, credentialId, { replacedBy: next.credentialId });
    return { principalId: credential.principal_id, credentialId: next.credentialId, token: next.token };
  }

  log?.("External agents: " + path);
  if (onChange) listeners.add(onChange);
  return service;
}

export { ACTIONS };
