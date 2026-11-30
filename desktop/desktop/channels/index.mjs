// ChannelManager: owns external channel connections, vault secrets, inbound security enforcement
// (DM pairing/allowlist/open/off, group rules, rate limits, daily turn cap, attachment sandbox,
// prompt-injection framing), Botkins chat routing (via workspace's existing send/queue path),
// workflow channel triggers, reply formatting/splitting/threading, typing indicators, and audit logs.
//
// All configuration mutations are strictly owner-only; no bot tool can call into this manager.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { ChannelAudit } from "./audit.mjs";
import { prepareOutboundChunks } from "./format.mjs";
import { createRemoteTurnBridge } from "./remote-bridge.mjs";
import {
  channelSystemInstructions,
  effectiveChannelApproval,
  evaluateChannelPermission,
  filterChannelTools,
  frameChannelMessage,
  saveChannelAttachment,
  scrubSecrets,
} from "./security.mjs";
import { inQuietHours, firstLine } from "../notify.mjs";
import { allowsBot } from "../link/push.mjs";
import { defaultSettings } from "../preferences.mjs";
import {
  CHANNEL_KINDS,
  cleanNotifyChannels,
  MAX_NOTIFY_TEXT,
  CHANNEL_SECRET_SPECS,
  CHANNEL_TRANSPORTS,
  cleanText,
  DEFAULT_TRANSPORT,
  defaultPolicy,
  MAX_PENDING_PAIRINGS,
  normalizeInboundEvent,
  interimSendsLive,
  normalizePolicy,
  PAIRING_TTL_MS,
  publicConnection,
} from "./types.mjs";

const PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const RATE_WINDOW_MS = 60_000;
const TYPING_INTERVAL_MS = 4_000;
const REMOTE_TURN_RETENTION_MS = 30 * 60_000;
const MAX_REMOTE_TURNS = 500;
const REMOTE_TURN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function digestValues(values) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function generatePairingCode() {
  const bytes = randomBytes(6);
  let code = "";
  for (let i = 0; i < 6; i++) code += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length];
  return code;
}

function todayKey(now = Date.now()) {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export class ChannelManager {
  /**
   * @param {object} deps
   * @param {object} deps.workspace - Workspace instance (state, submit, save, notify, events, workflows, board, dir)
   * @param {object} deps.vault - Vault instance (put, get, remove, isRef)
   * @param {object} [deps.adapters] - Map or object of kind -> adapterFactory
   * @param {function} [deps.nodeBridge] - Optional bridge for node-host iMessage operations
   * @param {object} [deps.remoteTurnBridge] - Optional bridge for running iMessage turns on a paired remote host
   * @param {function} [deps.notifyOwner] - Optional callback({ title, body, connectionId }) when daily cap is hit
   * @param {function} [deps.now] - Clock override for deterministic tests
   */
  constructor({ workspace, vault, adapters = {}, nodeBridge = null, remoteTurnBridge = null, notifyOwner = null, now = () => Date.now() }) {
    this.workspace = workspace;
    this.vault = vault;
    this.nodeBridge = nodeBridge;
    this.remoteTurnBridge = remoteTurnBridge ?? (workspace ? createRemoteTurnBridge(workspace) : null);
    this.notifyOwner = notifyOwner;
    this.now = now;
    this.adapterFactories = new Map(Object.entries(adapters));
    /** @type {Map<string, { adapter: object, controller: AbortController }>} */
    this.running = new Map();
    /** @type {Map<string, object>} */
    this.statuses = new Map();
    /** @type {Map<string, number[]>} */
    this.senderRates = new Map();
    /** @type {Map<string, number[]>} */
    this.connectionRates = new Map();
    /** @type {Map<string, { timer: any, connectionId: string, conversationId: string, threadId?: string }>} */
    this.typingTimers = new Map();
    /** @type {Map<string, { connectionId: string, conversationId: string, threadId?: string, senderId: string }>} */
    this.pendingReplies = new Map();
    /** @type {Map<string, object>} Incoming remote channel turns keyed by peer-scoped turn id */
    this.remoteTurns = new Map();
    /** @type {Map<string, object[]>} FIFO queue of active incoming remote turns per chat id */
    this.remoteTurnQueue = new Map();
    /** @type {Map<string, Set<AbortController>>} Active outbound remote turn requests per connection id */
    this.activeOutboundRemoteTurns = new Map();
    /** Interim messages already sent to their channel, so the final reply doesn't send them again. */
    this.sentInterims = new WeakSet();
    /** @type {Map<string, Promise<void>>} Each chat's channel sends, in order: an interim is out before the reply after it. */
    this.sendChains = new Map();

    this.sandboxDir = workspace?.dir ? join(workspace.dir, "channel-attachments") : null;
    this.audit = new ChannelAudit(workspace?.dir ?? null, {
      getSecrets: () => this.allSecretValues(),
    });

    this._onTurn = (payload) => {
      void this.handleTurnFinished(payload).catch(() => {});
      void this.notifyRoutineFinished(payload).catch(() => {});
    };
    this.workspace?.events?.on?.("turn", this._onTurn);
  }

  /** Registers an adapter factory for a channel kind ("slack", "telegram", "discord", "imessage"). */
  registerAdapter(kind, factory) {
    this.adapterFactories.set(kind, factory);
  }

  /** Ensures workspace.state.channels exists as an array. */
  connections() {
    if (!Array.isArray(this.workspace.state.channels)) {
      this.workspace.state.channels = [];
    }
    return this.workspace.state.channels;
  }

  /** Finds a connection by id or case-insensitive label. */
  find(ref) {
    const clean = cleanText(String(ref ?? ""), 160);
    if (!clean) return null;
    const list = this.connections();
    return (
      list.find((c) => c.id === clean) ??
      list.find((c) => c.label.toLowerCase() === clean.toLowerCase()) ??
      null
    );
  }

  /** Scrubs any channel vault secret from text (defense-in-depth). */
  scrub(text) {
    return scrubSecrets(text, this.allSecretValues());
  }

  /** Collects all stored vault secret values across connections (for defense-in-depth scrubbing). */
  allSecretValues() {
    const values = [];
    if (!this.vault) return values;
    for (const conn of this.connections()) {
      for (const ref of Object.values(conn.vaultRefs ?? {})) {
        if (!ref) continue;
        try {
          const val = this.vault.get(ref);
          if (typeof val === "string" && val.length >= 4) values.push(val);
        } catch {
          // Vault may be locked or missing key.
        }
      }
    }
    return values;
  }

  /** Resolves the plaintext secrets map for a connection (in memory only, never persisted or returned). */
  resolveSecrets(conn) {
    const out = {};
    if (!this.vault) return out;
    for (const [key, ref] of Object.entries(conn.vaultRefs ?? {})) {
      if (!ref) continue;
      const val = this.vault.get(ref);
      if (val != null) out[key] = val;
    }
    return out;
  }

  /** Returns sanitized connections for UI / CLI / owner phone. */
  list() {
    return this.connections().map((conn) => publicConnection(conn, this.statuses.get(conn.id)));
  }

  /** Returns sanitized connections bound to a specific local bot (for the bot page "Published to" badge). */
  forBot(botId) {
    return this.list().filter((c) => !c.botHostId && c.botId === botId);
  }

  /** Lists paired remote computers and their available bots for iMessage remote-agent assignment. */
  async remoteBots() {
    if (typeof this.remoteTurnBridge?.listRemoteBots !== "function") return [];
    const list = await this.remoteTurnBridge.listRemoteBots();
    return Array.isArray(list) ? list : [];
  }

  /** Returns the raw local connection record for a chat with `chat.channel`, or null. */
  connectionForChat(chat) {
    if (!chat?.channel?.connectionId || chat.channel.remoteHostId) return null;
    return this.connections().find((c) => c.id === chat.channel.connectionId) ?? null;
  }

  /** Returns the effective toolProfile ("restricted" | "standard") for a channel chat (fail-closed). */
  toolProfileForChat(chat) {
    if (!chat?.channel) return null;
    if (chat.channel.remoteHostId) {
      return chat.channel.toolProfile === "standard" ? "standard" : "restricted";
    }
    const conn = this.connectionForChat(chat);
    if (!conn) return "restricted";
    return conn.policy?.toolProfile === "standard" ? "standard" : "restricted";
  }

  /** Returns the capped approval level for a channel chat, or rawApproval for ordinary chats. */
  approvalForChat(chat, rawApproval) {
    const profile = this.toolProfileForChat(chat);
    if (!profile) return rawApproval;
    return effectiveChannelApproval(rawApproval, profile);
  }

  /** System instructions injected for a channel chat. */
  systemInstructionsForChat(chat) {
    if (!chat?.channel) return "";
    const conn = this.connectionForChat(chat);
    if (conn) return channelSystemInstructions(conn) + this.imessageNotes(conn);
    if (chat.channel.remoteHostId) {
      return channelSystemInstructions({
        id: chat.channel.connectionId,
        kind: chat.channel.kind || "imessage",
        label: chat.channel.label || "iMessage",
        policy: { toolProfile: this.toolProfileForChat(chat) },
      });
    }
    return "";
  }

  /** What a bot on an iMessage channel should know: whether lines before a tool call reach the person, and what the Mac's imsg can show. */
  imessageNotes(conn) {
    if (conn?.kind !== "imessage") return "";
    const caps = this.running.get(conn.id)?.adapter?.capabilities ?? {};
    const lines = [
      interimSendsLive(conn)
        ? "- Each line you write before a tool call is sent to the person as its own iMessage right away. Keep those short, and don't repeat them in your final reply."
        : "- Only your final reply is sent to the person; lines before tool calls stay in Botkins.",
      caps.tier === "advanced"
        ? "- This Mac's iMessage runs through the IMCore bridge: the person sees a typing bubble while you work and a read receipt when you pick up their message."
        : "- This Mac's iMessage is Basic (no IMCore bridge): plain text replies only, with no typing bubble or read receipt.",
    ];
    return "\n" + lines.join("\n");
  }

  /** Filters tools for a channel chat. */
  filterToolsForChat(chat, tools) {
    const profile = this.toolProfileForChat(chat);
    if (!profile) return tools;
    return filterChannelTools(tools, profile);
  }

  /** Evaluates a permission request for a channel chat. */
  evaluatePermissionForChat(chat, request) {
    const profile = this.toolProfileForChat(chat);
    if (!profile) return null;
    return evaluateChannelPermission(request, profile);
  }

  /** Updates runtime status safely (scrubbing secrets) and notifies subscribers. */
  setStatus(connectionId, next) {
    const scrubbedDetail = scrubSecrets(next?.detail ?? "", this.allSecretValues());
    const prev = this.statuses.get(connectionId) ?? {};
    this.statuses.set(connectionId, {
      ...prev,
      ...next,
      detail: scrubbedDetail,
    });
    this.workspace?.notify?.();
  }

  /**
   * Resolves a local or remote-host bot binding for a connection.
   * Remote-host bindings (`botHostId`) are only supported on `imessage` connections.
   */
  async resolveBotBinding(kind, botRef, botHostRef, { botName = "", botHostName = "", allowEmpty = false } = {}) {
    const cleanBot = cleanText(String(botRef ?? ""), 120);
    let cleanHost = cleanText(String(botHostRef ?? ""), 160);
    const selfId = this.remoteTurnBridge?.selfHostId?.() || "";
    if (cleanHost && selfId && cleanHost === selfId) {
      cleanHost = "";
    }

    if (cleanHost) {
      if (kind !== "imessage") {
        throw new Error("Remote host agents are only supported on iMessage channels.");
      }
      if (!cleanBot) {
        throw new Error("Pick an agent on the remote computer.");
      }
      let resolvedBotId = cleanBot;
      let resolvedBotName = cleanText(String(botName ?? ""), 120);
      let resolvedHostName = cleanText(String(botHostName ?? ""), 120);
      if (typeof this.remoteTurnBridge?.checkBot === "function") {
        const check = await this.remoteTurnBridge.checkBot(cleanHost, cleanBot);
        if (!check?.ok) {
          throw new Error(check?.detail || `Could not find agent "${cleanBot}" on remote computer "${cleanHost}".`);
        }
        resolvedBotId = cleanText(String(check.botId || cleanBot), 120);
        resolvedBotName = cleanText(String(check.botName || resolvedBotName || resolvedBotId), 120);
        resolvedHostName = cleanText(String(check.hostName || resolvedHostName || cleanHost), 120);
      }
      return {
        botId: resolvedBotId,
        botHostId: cleanHost,
        botName: resolvedBotName || resolvedBotId,
        botHostName: resolvedHostName || cleanHost,
      };
    }

    if (!cleanBot) {
      if (allowEmpty) return { botId: "", botHostId: "", botName: "", botHostName: "" };
      throw new Error(`Unknown bot "${botRef}".`);
    }
    const localBot =
      this.workspace.state.bots.find((b) => b.id === cleanBot) ??
      this.workspace.state.bots.find((b) => b.name.toLowerCase() === cleanBot.toLowerCase());
    if (!localBot) throw new Error(`Unknown bot "${botRef}".`);
    return { botId: localBot.id, botHostId: "", botName: "", botHostName: "" };
  }

  /** Adds a new channel connection. Secrets are written to the vault and replaced with refs. */
  async add(input = {}) {
    const kind = cleanText(String(input.kind ?? ""), 32).toLowerCase();
    if (!CHANNEL_KINDS.includes(kind)) {
      throw new Error(`Unsupported channel kind "${kind}". Choose one of: ${CHANNEL_KINDS.join(", ")}.`);
    }
    const allowedTransports = CHANNEL_TRANSPORTS[kind];
    let transport = cleanText(String(input.transport ?? ""), 32) || DEFAULT_TRANSPORT[kind];
    if (kind === "imessage" && input.nodeHostId && !input.transport) {
      transport = "imsg_node";
    }
    if (!allowedTransports.includes(transport)) {
      throw new Error(`Unsupported transport "${transport}" for ${kind}.`);
    }
    const label = cleanText(input.label, 80) || `${kind.charAt(0).toUpperCase() + kind.slice(1)} channel`;
    const binding = await this.resolveBotBinding(kind, input.botId, input.botHostId, {
      botName: input.botName,
      botHostName: input.botHostName,
      allowEmpty: true,
    });
    const nodeHostId = kind === "imessage" && transport === "imsg_node"
      ? cleanText(input.nodeHostId, 160)
      : "";
    if (kind === "imessage" && transport === "imsg_node" && !nodeHostId) {
      throw new Error("iMessage via node requires a node host ID.");
    }

    const id = "ch_" + randomUUID().replace(/-/g, "").slice(0, 12);
    const vaultRefs = {};
    const specs = CHANNEL_SECRET_SPECS[kind] ?? [];
    const providedSecrets = input.secrets && typeof input.secrets === "object" ? input.secrets : {};

    for (const spec of specs) {
      const raw = typeof providedSecrets[spec.key] === "string" ? providedSecrets[spec.key].trim() : "";
      if (spec.required && !raw) {
        throw new Error(`Missing required credential "${spec.key}" (${spec.label}) for ${kind}.`);
      }
      if (raw) {
        if (!this.vault) throw new Error("Vault is unavailable; cannot store channel credentials.");
        vaultRefs[spec.key] = this.vault.put(raw, {
          kind: "channel",
          label: `${label} (${spec.key})`,
          owner: id,
        });
      }
    }

    const now = this.now();
    const policy = normalizePolicy(input.policy, defaultPolicy());
    const conn = {
      id,
      kind,
      label,
      transport,
      vaultRefs,
      enabled: input.enabled !== false,
      paused: Boolean(input.paused),
      botId: binding.botId || this.workspace.state.bots[0]?.id || "",
      ...(binding.botHostId && {
        botHostId: binding.botHostId,
        ...(binding.botName && { botName: binding.botName }),
        ...(binding.botHostName && { botHostName: binding.botHostName }),
      }),
      ...(nodeHostId && { nodeHostId }),
      ...(input.webhookRouteId && { webhookRouteId: cleanText(input.webhookRouteId, 80) }),
      policy,
      pendingPairings: [],
      dailyUsage: { date: todayKey(now), turns: 0, capNotified: false },
      createdAt: now,
      updatedAt: now,
    };

    this.connections().push(conn);
    this.workspace.save();
    if (conn.enabled && !conn.paused && input.autoStart !== false) {
      await this.startConnection(conn.id).catch(() => {});
    } else {
      this.setStatus(conn.id, { state: !conn.enabled ? "disabled" : "paused", detail: "" });
    }
    return publicConnection(conn, this.statuses.get(conn.id));
  }

  /** Updates a channel connection (label, botId, botHostId, secrets, nodeHostId, policy, enabled). */
  async update(ref, patch = {}) {
    const conn = this.find(ref);
    if (!conn) throw new Error(`Unknown channel "${ref}".`);
    if (patch.label !== undefined) {
      const label = cleanText(patch.label, 80);
      if (label) conn.label = label;
    }
    if (patch.botId !== undefined || patch.botHostId !== undefined) {
      const targetBot = patch.botId !== undefined ? patch.botId : conn.botId;
      const targetHost = patch.botHostId !== undefined ? patch.botHostId : "";
      const binding = await this.resolveBotBinding(conn.kind, targetBot, targetHost, {
        botName: patch.botName,
        botHostName: patch.botHostName,
        allowEmpty: !cleanText(String(targetHost ?? ""), 160),
      });
      conn.botId = binding.botId;
      if (binding.botHostId) {
        conn.botHostId = binding.botHostId;
        if (binding.botName) conn.botName = binding.botName;
        else delete conn.botName;
        if (binding.botHostName) conn.botHostName = binding.botHostName;
        else delete conn.botHostName;
      } else {
        delete conn.botHostId;
        delete conn.botName;
        delete conn.botHostName;
      }
    }
    if (patch.nodeHostId !== undefined && conn.kind === "imessage") {
      const nodeHostId = cleanText(patch.nodeHostId, 160);
      if (nodeHostId) {
        conn.nodeHostId = nodeHostId;
        conn.transport = "imsg_node";
      } else {
        delete conn.nodeHostId;
        conn.transport = "imsg_local";
      }
    }
    if (patch.policy && typeof patch.policy === "object") {
      conn.policy = normalizePolicy(patch.policy, normalizePolicy(conn.policy));
    }
    if (patch.secrets && typeof patch.secrets === "object") {
      if (!this.vault) throw new Error("Vault is unavailable.");
      const specs = CHANNEL_SECRET_SPECS[conn.kind] ?? [];
      for (const spec of specs) {
        if (typeof patch.secrets[spec.key] === "string" && patch.secrets[spec.key].trim()) {
          const oldRef = conn.vaultRefs?.[spec.key];
          if (oldRef) this.vault.remove(oldRef);
          conn.vaultRefs[spec.key] = this.vault.put(patch.secrets[spec.key].trim(), {
            kind: "channel",
            label: `${conn.label} (${spec.key})`,
            owner: conn.id,
          });
        }
      }
    }
    if (typeof patch.enabled === "boolean") conn.enabled = patch.enabled;
    conn.updatedAt = this.now();
    this.workspace.save();

    if (patch.secrets || patch.enabled !== undefined || patch.nodeHostId !== undefined) {
      await this.stopConnection(conn.id);
      if (conn.enabled && !conn.paused) {
        await this.startConnection(conn.id).catch(() => {});
      } else {
        this.setStatus(conn.id, { state: !conn.enabled ? "disabled" : "paused", detail: "" });
      }
    }
    return publicConnection(conn, this.statuses.get(conn.id));
  }

  /** Removes a connection, stops its adapter, and deletes its vault credentials. */
  async remove(ref) {
    const conn = this.find(ref);
    if (!conn) throw new Error(`Unknown channel "${ref}".`);
    await this.stopConnection(conn.id);
    if (this.vault) {
      for (const vaultRef of Object.values(conn.vaultRefs ?? {})) {
        if (vaultRef) this.vault.remove(vaultRef);
      }
    }
    this.statuses.delete(conn.id);
    const list = this.connections();
    const idx = list.findIndex((c) => c.id === conn.id);
    if (idx >= 0) list.splice(idx, 1);
    this.workspace.save();
    return { removed: true, id: conn.id };
  }

  /** Re-binds a connection to a different Botkins bot (local, or remote host for iMessage). */
  async bind(ref, botRef, options = null) {
    const conn = this.find(ref);
    if (!conn) throw new Error(`Unknown channel "${ref}".`);
    const opts = typeof options === "string"
      ? { botHostId: options }
      : options && typeof options === "object"
        ? options
        : {};
    const binding = await this.resolveBotBinding(conn.kind, botRef, opts.botHostId, {
      botName: opts.botName,
      botHostName: opts.botHostName,
      allowEmpty: false,
    });
    conn.botId = binding.botId;
    if (binding.botHostId) {
      conn.botHostId = binding.botHostId;
      if (binding.botName) conn.botName = binding.botName;
      else delete conn.botName;
      if (binding.botHostName) conn.botHostName = binding.botHostName;
      else delete conn.botHostName;
    } else {
      delete conn.botHostId;
      delete conn.botName;
      delete conn.botHostName;
    }
    conn.updatedAt = this.now();
    this.workspace.save();
    return publicConnection(conn, this.statuses.get(conn.id));
  }

  /** Updates policy on a connection. */
  setPolicy(ref, patch = {}) {
    const conn = this.find(ref);
    if (!conn) throw new Error(`Unknown channel "${ref}".`);
    const current = normalizePolicy(conn.policy);
    const merged = {
      ...current,
      ...patch,
      groups: patch.groups ? { ...current.groups, ...patch.groups } : current.groups,
      limits: patch.limits ? { ...current.limits, ...patch.limits } : current.limits,
    };
    conn.policy = normalizePolicy(merged, current);
    conn.updatedAt = this.now();
    this.workspace.save();
    return publicConnection(conn, this.statuses.get(conn.id));
  }

  /** Pauses a connection (stops inbound/outbound processing). */
  async pause(ref) {
    const conn = this.find(ref);
    if (!conn) throw new Error(`Unknown channel "${ref}".`);
    conn.paused = true;
    conn.updatedAt = this.now();
    await this.stopConnection(conn.id);
    this.setStatus(conn.id, { state: "paused", detail: "Paused by owner" });
    this.workspace.save();
    return publicConnection(conn, this.statuses.get(conn.id));
  }

  /** Resumes a paused connection. */
  async resume(ref) {
    const conn = this.find(ref);
    if (!conn) throw new Error(`Unknown channel "${ref}".`);
    conn.paused = false;
    conn.enabled = true;
    conn.updatedAt = this.now();
    this.workspace.save();
    await this.startConnection(conn.id).catch(() => {});
    return publicConnection(conn, this.statuses.get(conn.id));
  }

  /** Lists pending pairing requests across all connections or one connection. */
  pairList(ref) {
    const now = this.now();
    const list = ref ? [this.find(ref)].filter(Boolean) : this.connections();
    const results = [];
    for (const conn of list) {
      conn.pendingPairings = (conn.pendingPairings ?? []).filter((p) => !p.expiresAt || p.expiresAt > now);
      for (const p of conn.pendingPairings) {
        results.push({
          connectionId: conn.id,
          connectionLabel: conn.label,
          kind: conn.kind,
          code: p.code,
          senderId: p.senderId,
          display: p.display || p.senderId,
          conversationId: p.conversationId,
          createdAt: p.createdAt,
          expiresAt: p.expiresAt,
        });
      }
    }
    return results;
  }

  /** Approves a one-time pairing code and allowlists that sender. */
  async pairApprove(code, ref) {
    const cleanCode = cleanText(String(code ?? ""), 32).toUpperCase();
    if (!cleanCode) throw new Error("Pairing code is required.");
    const now = this.now();
    const targets = ref ? [this.find(ref)].filter(Boolean) : this.connections();
    for (const conn of targets) {
      conn.pendingPairings = (conn.pendingPairings ?? []).filter((p) => !p.expiresAt || p.expiresAt > now);
      const idx = conn.pendingPairings.findIndex((p) => p.code.toUpperCase() === cleanCode);
      if (idx < 0) continue;
      const [pending] = conn.pendingPairings.splice(idx, 1);
      conn.policy = normalizePolicy(conn.policy);
      if (!conn.policy.allowlist.some((a) => a.senderId === pending.senderId)) {
        conn.policy.allowlist.push({
          senderId: pending.senderId,
          display: pending.display || pending.senderId,
          addedAt: now,
          source: "pairing",
          ...(pending.conversationId && { conversationId: pending.conversationId }),
        });
      }
      conn.updatedAt = now;
      this.workspace.save();
      this.audit.record({
        connectionId: conn.id,
        kind: conn.kind,
        senderId: pending.senderId,
        conversationId: pending.conversationId,
        decision: "pairing_approved",
      });
      // Notify sender on the channel that pairing succeeded (best effort).
      const live = this.running.get(conn.id);
      if (live?.adapter?.send && pending.conversationId) {
        await live.adapter
          .send({
            conversationId: pending.conversationId,
            text: "You're paired! Send a message whenever you're ready.",
          })
          .catch(() => {});
      }
      return {
        approved: true,
        connectionId: conn.id,
        senderId: pending.senderId,
        display: pending.display || pending.senderId,
      };
    }
    throw new Error(`No pending pairing request matches code "${cleanCode}".`);
  }

  /** Denies and removes a pending pairing code. */
  pairDeny(code, ref) {
    const cleanCode = cleanText(String(code ?? ""), 32).toUpperCase();
    if (!cleanCode) throw new Error("Pairing code is required.");
    const targets = ref ? [this.find(ref)].filter(Boolean) : this.connections();
    for (const conn of targets) {
      const idx = (conn.pendingPairings ?? []).findIndex((p) => p.code.toUpperCase() === cleanCode);
      if (idx < 0) continue;
      const [pending] = conn.pendingPairings.splice(idx, 1);
      conn.updatedAt = this.now();
      this.workspace.save();
      this.audit.record({
        connectionId: conn.id,
        kind: conn.kind,
        senderId: pending.senderId,
        conversationId: pending.conversationId,
        decision: "pairing_denied",
      });
      return {
        denied: true,
        connectionId: conn.id,
        senderId: pending.senderId,
      };
    }
    throw new Error(`No pending pairing request matches code "${cleanCode}".`);
  }

  /** Tests a connection's adapter credentials/connectivity without sending a message to strangers. */
  async test(ref) {
    const conn = this.find(ref);
    if (!conn) throw new Error(`Unknown channel "${ref}".`);
    const factory = this.adapterFactories.get(conn.kind);
    if (!factory) {
      return { ok: false, state: "disconnected", detail: `No adapter registered for ${conn.kind}.` };
    }
    const secrets = this.resolveSecrets(conn);
    const adapter = factory({ connection: conn, nodeBridge: this.nodeBridge });
    try {
      if (typeof adapter.test === "function") {
        const result = await adapter.test({ connection: conn, secrets, nodeBridge: this.nodeBridge });
        let ok = Boolean(result?.ok);
        let state = result?.state || (ok ? "connected" : "auth_error");
        let detail = scrubSecrets(result?.detail || "", this.allSecretValues());
        if (ok && conn.botHostId && typeof this.remoteTurnBridge?.checkBot === "function") {
          const remoteCheck = await this.remoteTurnBridge.checkBot(conn.botHostId, conn.botId);
          if (!remoteCheck?.ok) {
            ok = false;
            state = "disconnected";
            detail = scrubSecrets(remoteCheck?.detail || "Assigned remote agent is unreachable.", this.allSecretValues());
          } else {
            const targetLabel = `${remoteCheck.botName || conn.botName || conn.botId} on ${remoteCheck.hostName || conn.botHostName || conn.botHostId}`;
            detail = detail ? `${detail} · Agent: ${targetLabel}` : `Agent ready: ${targetLabel}`;
          }
        }
        return {
          ok,
          state,
          detail,
          ...(result?.identity && { identity: result.identity }),
        };
      }
      const status = this.statuses.get(conn.id);
      return {
        ok: status?.state === "connected",
        state: status?.state || "disconnected",
        detail: status?.detail || "",
      };
    } catch (error) {
      return {
        ok: false,
        state: "auth_error",
        detail: scrubSecrets(error?.message || "Connection test failed.", this.allSecretValues()),
      };
    }
  }

  /** Returns metadata-only audit log entries. */
  logs(ref, { limit = 100 } = {}) {
    const conn = ref ? this.find(ref) : null;
    if (ref && !conn) throw new Error(`Unknown channel "${ref}".`);
    return this.audit.list({ connectionId: conn?.id, limit });
  }

  /** Starts all enabled, unpaused connections. */
  async startAll() {
    for (const conn of this.connections()) {
      if (conn.enabled && !conn.paused) {
        await this.startConnection(conn.id).catch(() => {});
      } else {
        this.setStatus(conn.id, { state: !conn.enabled ? "disabled" : "paused", detail: "" });
      }
    }
  }

  /** Stops all running connections and cleans up timers/listeners. */
  async stopAll() {
    this.workspace?.events?.off?.("turn", this._onTurn);
    for (const timerInfo of this.typingTimers.values()) clearInterval(timerInfo.timer);
    this.typingTimers.clear();
    for (const controllers of this.activeOutboundRemoteTurns.values()) {
      for (const ctrl of controllers) ctrl.abort();
    }
    this.activeOutboundRemoteTurns.clear();
    for (const row of this.remoteTurns.values()) {
      if (row.status === "pending" || row.status === "working") {
        row.status = "cancelled";
        this.workspace?.stop?.(row.chatId);
      }
    }
    this.remoteTurnQueue.clear();
    const ids = [...this.running.keys()];
    await Promise.allSettled(ids.map((id) => this.stopConnection(id)));
  }

  /** Starts one connection's adapter. */
  async startConnection(connectionId) {
    const conn = this.connections().find((c) => c.id === connectionId);
    if (!conn) return;
    await this.stopConnection(connectionId);
    if (!conn.enabled) {
      this.setStatus(connectionId, { state: "disabled", detail: "" });
      return;
    }
    if (conn.paused) {
      this.setStatus(connectionId, { state: "paused", detail: "" });
      return;
    }
    const factory = this.adapterFactories.get(conn.kind);
    if (!factory) {
      this.setStatus(connectionId, { state: "disconnected", detail: `No adapter registered for ${conn.kind}.` });
      return;
    }
    const controller = new AbortController();
    const adapter = factory({ connection: conn, nodeBridge: this.nodeBridge });
    this.running.set(connectionId, { adapter, controller });
    const secrets = this.resolveSecrets(conn);
    try {
      await adapter.start({
        connection: conn,
        secrets,
        signal: controller.signal,
        nodeBridge: this.nodeBridge,
        onStatus: (status) => this.setStatus(connectionId, status),
        onMessage: (event) => this.handleInbound(connectionId, event),
      });
    } catch (error) {
      this.running.delete(connectionId);
      const isAuth = error?.code === "CHANNEL_AUTH_ERROR" || /auth|token|unauthorized|401|403|disallowed intent/i.test(error?.message || "");
      this.setStatus(connectionId, {
        state: isAuth ? "auth_error" : "disconnected",
        detail: scrubSecrets(error?.message || "Failed to start channel.", this.allSecretValues()),
      });
      throw error;
    }
  }

  /** Stops one running connection's adapter. */
  async stopConnection(connectionId) {
    const activeRemote = this.activeOutboundRemoteTurns.get(connectionId);
    if (activeRemote) {
      for (const ctrl of activeRemote) ctrl.abort();
      this.activeOutboundRemoteTurns.delete(connectionId);
    }
    const entry = this.running.get(connectionId);
    if (!entry) return;
    this.running.delete(connectionId);
    entry.controller.abort();
    try {
      await entry.adapter.stop?.();
    } catch {
      // Ignore shutdown errors.
    }
  }

  /**
   * Webhook ingress hook shaped for link/server.mjs `webhooks/<routeId>`.
   * Returns `{ handled: boolean, status?: number, body?: any }`.
   */
  async handleWebhook(routeId, req) {
    const conn = this.connections().find((c) => c.webhookRouteId === routeId && c.enabled && !c.paused);
    if (!conn) return { handled: false };
    const live = this.running.get(conn.id);
    let adapter = live?.adapter;
    if (!adapter) {
      const factory = this.adapterFactories.get(conn.kind);
      if (!factory) return { handled: false };
      adapter = factory({ connection: conn, nodeBridge: this.nodeBridge });
    }
    if (typeof adapter.handleWebhook !== "function") return { handled: false };
    const secrets = this.resolveSecrets(conn);
    const outcome = await adapter.handleWebhook({ ...req, connection: conn, secrets });
    const events = Array.isArray(outcome?.events) ? outcome.events : outcome?.event ? [outcome.event] : [];
    for (const ev of events) {
      await this.handleInbound(conn.id, ev);
    }
    return {
      handled: true,
      status: outcome?.status ?? 200,
      body: outcome?.body ?? { ok: true },
    };
  }

  /** Checks sliding 1-minute rate limits for sender and connection. */
  checkRateLimit(conn, senderId) {
    const now = this.now();
    const cutoff = now - RATE_WINDOW_MS;
    const limits = normalizePolicy(conn.policy).limits;

    const senderKey = `${conn.id}:${senderId}`;
    const sList = (this.senderRates.get(senderKey) ?? []).filter((t) => t > cutoff);
    if (sList.length >= limits.senderPerMinute) {
      this.senderRates.set(senderKey, sList);
      return { ok: false, reason: "sender_rate_limit" };
    }

    const cList = (this.connectionRates.get(conn.id) ?? []).filter((t) => t > cutoff);
    if (cList.length >= limits.connectionPerMinute) {
      this.connectionRates.set(conn.id, cList);
      return { ok: false, reason: "connection_rate_limit" };
    }

    sList.push(now);
    cList.push(now);
    this.senderRates.set(senderKey, sList);
    this.connectionRates.set(conn.id, cList);
    return { ok: true };
  }

  /** Checks and updates the daily turn cap. Notifies owner once per day when hit. */
  checkDailyCap(conn) {
    const now = this.now();
    const today = todayKey(now);
    const limits = normalizePolicy(conn.policy).limits;
    if (!conn.dailyUsage || conn.dailyUsage.date !== today) {
      conn.dailyUsage = { date: today, turns: 0, capNotified: false };
    }
    if (conn.dailyUsage.turns >= limits.dailyTurnCap) {
      if (!conn.dailyUsage.capNotified) {
        conn.dailyUsage.capNotified = true;
        this.workspace.save();
        this.notifyDailyCapHit(conn, limits.dailyTurnCap);
      }
      return { ok: false };
    }
    return { ok: true };
  }

  notifyDailyCapHit(conn, cap) {
    const title = `Channel "${conn.label}" hit its daily turn cap (${cap})`;
    const body = `Inbound messages on ${conn.kind} ("${conn.label}") are paused for the rest of today after reaching ${cap} turns. Raise the daily cap or review activity in Settings › Channels.`;
    if (typeof this.notifyOwner === "function") {
      try {
        this.notifyOwner({ title, body, connectionId: conn.id, kind: conn.kind });
      } catch {
        // Best effort.
      }
    } else if (this.workspace?.board?.post) {
      try {
        const botId = conn.botId || this.workspace.state.bots[0]?.id;
        if (botId) this.workspace.board.post(botId, { kind: "feed", title, body });
      } catch {
        // Best effort.
      }
    }
  }

  /** Finds or creates the dedicated Botkins chat for (connectionId, conversationId, threadId). */
  findOrCreateChat(conn, event) {
    const threadKey = event.threadId || "";
    const existing = this.workspace.state.chats.find(
      (c) =>
        c.channel?.connectionId === conn.id &&
        c.channel?.conversationId === event.conversationId &&
        (c.channel?.threadId || "") === threadKey,
    );
    if (existing) {
      // Keep bound bot synced if owner rebound the channel.
      if (conn.botId && existing.botId !== conn.botId) {
        existing.botId = conn.botId;
        existing.restartSession = true;
      }
      return existing;
    }
    const botId = conn.botId || this.workspace.state.bots[0]?.id;
    if (!botId) throw new Error(`Channel "${conn.label}" has no bot bound.`);
    const title = `${conn.label}: ${event.sender.display || event.conversationId}`.slice(0, 80);
    const created = this.workspace.createChat(botId, title);
    const chat = typeof created === "string" ? this.workspace.chat(created) : created;
    chat.title = title;
    chat.channel = {
      connectionId: conn.id,
      kind: conn.kind,
      label: conn.label,
      conversationId: event.conversationId,
      ...(event.threadId && { threadId: event.threadId }),
    };
    this.workspace.save();
    return chat;
  }

  /** Starts periodic typing indicator on the adapter while the bot is working. */
  startTyping(chatId, connectionId, conversationId, threadId) {
    this.stopTyping(chatId);
    const live = this.running.get(connectionId);
    if (typeof live?.adapter?.typing !== "function") return;
    const ping = () => {
      live.adapter.typing({ conversationId, threadId }).catch(() => {});
    };
    ping();
    const timer = setInterval(ping, TYPING_INTERVAL_MS);
    timer.unref?.();
    this.typingTimers.set(chatId, { timer, connectionId, conversationId, threadId });
  }

  stopTyping(chatId) {
    const info = this.typingTimers.get(chatId);
    if (!info) return;
    clearInterval(info.timer);
    this.typingTimers.delete(chatId);
    // An adapter whose bubble outlives a ping (iMessage) takes it down at once.
    const live = this.running.get(info.connectionId);
    if (typeof live?.adapter?.stopTyping === "function")
      live.adapter.stopTyping({ conversationId: info.conversationId, threadId: info.threadId }).catch(() => {});
  }

  /** Marks an accepted message read on the channel (a read receipt), where the adapter can. */
  markRead(connectionId, event) {
    const live = this.running.get(connectionId);
    if (typeof live?.adapter?.markRead !== "function") return;
    live.adapter.markRead({ conversationId: event.conversationId, threadId: event.threadId }).catch(() => {});
  }

  /** Runs one send for a chat after the ones before it. */
  chainSend(chatId, send) {
    const next = (this.sendChains.get(chatId) ?? Promise.resolve()).then(send, send);
    const settled = next.catch(() => {});
    this.sendChains.set(chatId, settled);
    settled.then(() => {
      if (this.sendChains.get(chatId) === settled) this.sendChains.delete(chatId);
    });
    return next;
  }

  /**
   * Called when a turn commits an interim message (the text before a tool call). With interim
   * messages on for the connection, each goes out as its own message right away.
   */
  handleInterim(chat, run) {
    if (!chat?.channel?.connectionId || chat.channel.remoteHostId || !run || run.noOutput) return;
    const conn = this.connections().find((c) => c.id === chat.channel.connectionId);
    if (!conn || !conn.enabled || conn.paused || !interimSendsLive(conn)) return;
    const live = this.running.get(conn.id);
    if (!live?.adapter?.send) return;
    const fresh = (chat.messages ?? []).filter(
      (m) => m.role === "assistant" && m.interim && m.runId === run.id && typeof m.text === "string" && m.text.trim() && !this.sentInterims.has(m),
    );
    if (!fresh.length) return;
    for (const m of fresh) this.sentInterims.add(m);
    const meta = this.pendingReplies.get(chat.id) ?? { conversationId: chat.channel.conversationId, threadId: chat.channel.threadId, senderId: "" };
    const text = scrubSecrets(fresh.map((m) => m.text.trim()).join("\n\n"), this.allSecretValues());
    return this.chainSend(chat.id, async () => {
      const chunks = prepareOutboundChunks(text, live.adapter.capabilities);
      try {
        for (const chunk of chunks) await live.adapter.send({ conversationId: meta.conversationId, threadId: meta.threadId, text: chunk });
        this.audit.record({ connectionId: conn.id, kind: conn.kind, senderId: meta.senderId, conversationId: meta.conversationId, threadId: meta.threadId, decision: "interim_sent", turnId: run.id, replyParts: chunks.length });
      } catch (error) {
        this.audit.record({ connectionId: conn.id, kind: conn.kind, senderId: meta.senderId, conversationId: meta.conversationId, threadId: meta.threadId, decision: "error", reason: scrubSecrets(error?.message || "interim_send_failed", this.allSecretValues()), turnId: run.id });
      }
    });
  }

  /**
   * Core inbound message pipeline. Every adapter feeds normalized events here.
   */
  async handleInbound(connectionId, rawEvent) {
    const conn = this.connections().find((c) => c.id === connectionId);
    if (!conn || !conn.enabled || conn.paused) return { decision: "denied", reason: "inactive" };

    const event = normalizeInboundEvent({ ...rawEvent, channel: rawEvent?.channel || conn.kind });
    if (!event.conversationId || !event.sender.id) {
      return { decision: "denied", reason: "invalid_event" };
    }

    this.setStatus(conn.id, { lastEventAt: this.now() });
    const policy = normalizePolicy(conn.policy);

    // 1. Ignore bot's own messages and other bots' messages by default.
    if (policy.ignoreBots && (event.isSelf || event.sender.isBot)) {
      this.audit.record({
        connectionId: conn.id,
        kind: conn.kind,
        senderId: event.sender.id,
        conversationId: event.conversationId,
        threadId: event.threadId,
        decision: "ignored_bot",
        reason: event.isSelf ? "self_message" : "bot_sender",
      });
      return { decision: "ignored_bot" };
    }

    // 2. Enforce DM or Group policy BEFORE burning rate/daily quotas or starting a turn.
    if (event.isDirect) {
      if (policy.dm === "off") {
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "denied",
          reason: "dm_off",
        });
        return { decision: "denied", reason: "dm_off" };
      }
      const allowlisted = policy.allowlist.some((a) => a.senderId === event.sender.id);
      if (allowlisted) this.rememberDmConversation(conn, event.sender.id, event.conversationId);
      if (policy.dm === "allowlist" && !allowlisted) {
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "denied",
          reason: "not_allowlisted",
        });
        return { decision: "denied", reason: "not_allowlisted" };
      }
      if (policy.dm === "pairing" && !allowlisted) {
        const now = this.now();
        conn.pendingPairings = (conn.pendingPairings ?? []).filter((p) => !p.expiresAt || p.expiresAt > now);
        let pending = conn.pendingPairings.find((p) => p.senderId === event.sender.id);
        if (!pending) {
          let code = generatePairingCode();
          while (conn.pendingPairings.some((p) => p.code === code)) code = generatePairingCode();
          pending = {
            code,
            senderId: event.sender.id,
            display: event.sender.display,
            conversationId: event.conversationId,
            createdAt: now,
            expiresAt: now + PAIRING_TTL_MS,
          };
          conn.pendingPairings.push(pending);
          if (conn.pendingPairings.length > MAX_PENDING_PAIRINGS) {
            conn.pendingPairings.shift();
          }
          this.workspace.save();
        }
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "paired",
          reason: "pairing_code_issued",
        });
        const live = this.running.get(conn.id);
        if (live?.adapter?.send) {
          await live.adapter
            .send({
              conversationId: event.conversationId,
              threadId: event.threadId,
              text: `Pairing required. Ask the owner to approve code ${pending.code} in Botkins (or run \`botkins channels pair approve ${pending.code}\`).`,
            })
            .catch(() => {});
        }
        return { decision: "paired", code: pending.code };
      }
    } else {
      // Group message policy: off by default; when on, only listed channels and mention/all mode.
      if (!policy.groups.enabled) {
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "denied",
          reason: "groups_off",
        });
        return { decision: "denied", reason: "groups_off" };
      }
      if (!policy.groups.channels.includes(event.conversationId)) {
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "denied",
          reason: "channel_not_listed",
        });
        return { decision: "denied", reason: "channel_not_listed" };
      }
      if (policy.groups.mode === "mention" && !event.mentionsBot) {
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "denied",
          reason: "mention_required",
        });
        return { decision: "denied", reason: "mention_required" };
      }
    }

    // 3. Enforce maximum inbound length.
    if (event.text.length > policy.limits.maxInboundLength) {
      this.audit.record({
        connectionId: conn.id,
        kind: conn.kind,
        senderId: event.sender.id,
        conversationId: event.conversationId,
        threadId: event.threadId,
        decision: "denied",
        reason: "max_inbound_length",
      });
      return { decision: "denied", reason: "max_inbound_length" };
    }

    // 4. Enforce per-sender and per-connection rate limits.
    const rate = this.checkRateLimit(conn, event.sender.id);
    if (!rate.ok) {
      this.audit.record({
        connectionId: conn.id,
        kind: conn.kind,
        senderId: event.sender.id,
        conversationId: event.conversationId,
        threadId: event.threadId,
        decision: "rate_limited",
        reason: rate.reason,
      });
      return { decision: "rate_limited", reason: rate.reason };
    }

    // 5. Enforce daily turn cap (notifies owner when hit).
    const cap = this.checkDailyCap(conn);
    if (!cap.ok) {
      this.audit.record({
        connectionId: conn.id,
        kind: conn.kind,
        senderId: event.sender.id,
        conversationId: event.conversationId,
        threadId: event.threadId,
        decision: "rate_limited",
        reason: "daily_turn_cap",
      });
      return { decision: "rate_limited", reason: "daily_turn_cap" };
    }

    // 6. Validate and sandbox attachments (type + size limits).
    const savedAttachments = [];
    for (const att of event.attachments) {
      if (!this.sandboxDir) continue;
      try {
        const saved = await saveChannelAttachment(this.sandboxDir, conn.id, att, policy.limits);
        if (saved) savedAttachments.push(saved);
      } catch (err) {
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "denied",
          reason: err?.message || "attachment_rejected",
        });
        return { decision: "denied", reason: "attachment_rejected" };
      }
    }

    // 7. Fire workflow `channel` trigger with the exact documented fields.
    try {
      this.workspace?.workflows?.onChannelMessage?.({
        channel: conn.kind,
        connection: conn.id,
        conversation: event.conversationId,
        sender: event.sender.id,
        text: event.text,
        isDirect: event.isDirect,
        mentionsBot: event.mentionsBot,
      });
    } catch {
      // Never block inbound turn on workflow listener error.
    }

    // 8. Route through either the assigned remote host agent (iMessage) or Workspace's local send/queue path.
    if (conn.botHostId) {
      return this.dispatchRemoteTurn(conn, event, policy);
    }

    const chat = this.findOrCreateChat(conn, event);
    const safeInbound = { ...event, text: this.scrub(event.text) };
    const framed = frameChannelMessage(safeInbound, conn);
    conn.dailyUsage.turns += 1;
    this.workspace.save();

    this.audit.record({
      connectionId: conn.id,
      kind: conn.kind,
      senderId: event.sender.id,
      conversationId: event.conversationId,
      threadId: event.threadId,
      decision: "allowed",
    });

    this.pendingReplies.set(chat.id, {
      connectionId: conn.id,
      conversationId: event.conversationId,
      threadId: event.threadId,
      senderId: event.sender.id,
    });
    this.markRead(conn.id, event);
    this.startTyping(chat.id, conn.id, event.conversationId, event.threadId);

    // Submit through workspace's existing send/queue path.
    const submitPromise = this.workspace.submit(chat.id, framed, {
      attachments: savedAttachments,
      title: `${conn.label}: ${event.sender.display}`.slice(0, 100),
    });
    if (submitPromise && typeof submitPromise.catch === "function") {
      submitPromise.catch((err) => {
        this.stopTyping(chat.id);
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "error",
          reason: scrubSecrets(err?.message || "turn_failed", this.allSecretValues()),
        });
      });
    }

    return { decision: "allowed", chatId: chat.id };
  }

  /**
   * Dispatches an approved iMessage inbound event to an assigned agent on a remote paired computer,
   * waits for its reply over `remoteTurnBridge`, and sends the reply back through the local adapter.
   */
  dispatchRemoteTurn(conn, event, policy) {
    if (typeof this.remoteTurnBridge?.runTurn !== "function") {
      this.audit.record({
        connectionId: conn.id,
        kind: conn.kind,
        senderId: event.sender.id,
        conversationId: event.conversationId,
        threadId: event.threadId,
        decision: "error",
        reason: "remote_bridge_unavailable",
      });
      return { decision: "error", reason: "remote_bridge_unavailable" };
    }

    conn.dailyUsage.turns += 1;
    this.workspace.save();

    this.audit.record({
      connectionId: conn.id,
      kind: conn.kind,
      senderId: event.sender.id,
      conversationId: event.conversationId,
      threadId: event.threadId,
      decision: "allowed",
    });

    const typingKey = `remote:${conn.id}:${event.conversationId}:${event.threadId || ""}`;
    this.markRead(conn.id, event);
    this.startTyping(typingKey, conn.id, event.conversationId, event.threadId);

    const controller = new AbortController();
    let activeSet = this.activeOutboundRemoteTurns.get(conn.id);
    if (!activeSet) {
      activeSet = new Set();
      this.activeOutboundRemoteTurns.set(conn.id, activeSet);
    }
    activeSet.add(controller);

    const payload = {
      connectionId: conn.id,
      kind: conn.kind,
      label: conn.label,
      botId: conn.botId,
      conversationId: event.conversationId,
      ...(event.threadId && { threadId: event.threadId }),
      sender: {
        id: event.sender.id,
        display: event.sender.display,
      },
      text: this.scrub(event.text),
      isDirect: Boolean(event.isDirect),
      mentionsBot: Boolean(event.mentionsBot),
      toolProfile: policy.toolProfile === "standard" ? "standard" : "restricted",
      notifyPhone: policy.notifyPhone === true,
    };

    const pending = (async () => {
      try {
        const result = await this.remoteTurnBridge.runTurn(conn.botHostId, payload, { signal: controller.signal });
        if (result?.silent || !result?.reply || !result.reply.trim()) return;
        const current = this.connections().find((c) => c.id === conn.id);
        if (!current || !current.enabled || current.paused) return;
        const live = this.running.get(conn.id);
        if (!live?.adapter?.send) return;
        const safeText = scrubSecrets(result.reply.trim(), this.allSecretValues());
        const chunks = prepareOutboundChunks(safeText, live.adapter.capabilities);
        if (!chunks.length) return;
        for (const chunk of chunks) {
          await live.adapter.send({
            conversationId: event.conversationId,
            threadId: event.threadId,
            text: chunk,
          });
        }
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "reply_sent",
          turnId: result.turnId || "",
          replyParts: chunks.length,
        });
      } catch (err) {
        if (err?.name === "AbortError" && controller.signal.aborted) return;
        this.audit.record({
          connectionId: conn.id,
          kind: conn.kind,
          senderId: event.sender.id,
          conversationId: event.conversationId,
          threadId: event.threadId,
          decision: "error",
          reason: scrubSecrets(err?.message || "remote_turn_failed", this.allSecretValues()),
        });
      } finally {
        this.stopTyping(typingKey);
        activeSet.delete(controller);
        if (activeSet.size === 0) this.activeOutboundRemoteTurns.delete(conn.id);
      }
    })();

    return { decision: "allowed", remoteHostId: conn.botHostId, pending };
  }

  /** Finds or creates the dedicated Botkins chat on a remote host for a peer-bridged iMessage thread. */
  findOrCreateRemoteChat(peer, { connectionId, kind, label, botId, conversationId, threadId, senderDisplay, toolProfile, notifyPhone }) {
    const threadKey = threadId || "";
    const existing = this.workspace.state.chats.find(
      (c) =>
        c.channel?.remoteHostId === peer.serverId &&
        c.channel?.connectionId === connectionId &&
        c.channel?.conversationId === conversationId &&
        (c.channel?.threadId || "") === threadKey,
    );
    if (existing) {
      if (botId && existing.botId !== botId) {
        existing.botId = botId;
        existing.restartSession = true;
      }
      existing.channel.label = label;
      existing.channel.toolProfile = toolProfile;
      existing.channel.notifyPhone = notifyPhone;
      existing.channel.remoteHostName = peer.name || existing.channel.remoteHostName || "";
      this.workspace.save();
      return existing;
    }
    const title = `${label}: ${senderDisplay || conversationId}`.slice(0, 80);
    const created = this.workspace.createChat(botId, title);
    const chat = typeof created === "string" ? this.workspace.chat(created) : created;
    chat.title = title;
    chat.channel = {
      connectionId,
      remoteHostId: peer.serverId,
      ...(peer.name && { remoteHostName: peer.name }),
      kind,
      label,
      conversationId,
      ...(threadId && { threadId }),
      toolProfile,
      notifyPhone,
    };
    this.workspace.save();
    return chat;
  }

  pruneRemoteTurns() {
    const cutoff = this.now() - REMOTE_TURN_RETENTION_MS;
    for (const [key, row] of this.remoteTurns) {
      if (row.status !== "pending" && row.status !== "working" && row.updatedAt < cutoff) {
        this.remoteTurns.delete(key);
      }
    }
    while (this.remoteTurns.size > MAX_REMOTE_TURNS) {
      const oldestKey = this.remoteTurns.keys().next().value;
      const oldest = this.remoteTurns.get(oldestKey);
      if (!oldest || oldest.status === "pending" || oldest.status === "working") break;
      this.remoteTurns.delete(oldestKey);
    }
  }

  remoteTurnSnapshot(row) {
    return {
      status: row.status,
      ...(row.reply && { reply: row.reply }),
      ...(row.silent && { silent: true }),
      ...(row.error && { error: row.error }),
      ...(row.turnId && { turnId: row.turnId }),
    };
  }

  /**
   * Peer-transport handler for `channel.bots`, `channel.submit`, `channel.status`, and `channel.cancel`.
   * Called by `teamwork-peers.mjs` after same-owner mutual key + live directory verification.
   */
  async receiveRemoteTurn(peer, operation, payload = {}) {
    if (this.workspace?.closing) throw new Error("The destination computer is closing.");
    const identity = [peer?.profileId, peer?.serverId, peer?.serverKey, peer?.targetId, peer?.targetKey];
    if (!identity.every((v) => typeof v === "string" && v.length > 0)) {
      throw new Error("Missing host identity.");
    }

    if (operation === "channel.bots") {
      const bots = (this.workspace.state.bots ?? [])
        .filter((b) => b && !b.hidden && !b.createdBy)
        .map(({ id, name, role }) => ({
          id,
          name,
          ...(typeof role === "string" && role.trim() && { role: role.trim() }),
        }));
      return {
        hostName: peer.targetName || "",
        bots,
      };
    }

    if (!["channel.submit", "channel.status", "channel.cancel"].includes(operation)) {
      throw new Error(`Unsupported channel peer operation "${operation}".`);
    }
    if (typeof payload?.id !== "string" || !REMOTE_TURN_UUID.test(payload.id)) {
      throw new Error("Invalid remote channel turn ID.");
    }

    this.pruneRemoteTurns();
    const hostHash = digestValues(identity);
    const key = `${hostHash}:${payload.id}`;
    let row = this.remoteTurns.get(key);

    if (operation === "channel.cancel") {
      if (!row) {
        row = { id: payload.id, hostHash, status: "cancelled", updatedAt: this.now() };
        this.remoteTurns.set(key, row);
        return { status: "cancelled" };
      }
      if (row.status === "pending" || row.status === "working") {
        row.status = "cancelled";
        row.updatedAt = this.now();
        const queue = this.remoteTurnQueue.get(row.chatId);
        if (queue) {
          const idx = queue.indexOf(row);
          if (idx >= 0) queue.splice(idx, 1);
          if (queue.length === 0) this.remoteTurnQueue.delete(row.chatId);
          if (idx === 0) this.workspace?.stop?.(row.chatId);
        }
      }
      return { status: row.status };
    }

    if (operation === "channel.status") {
      if (!row) throw new Error("Unknown remote channel turn.");
      return this.remoteTurnSnapshot(row);
    }

    // operation === "channel.submit"
    if (row?.status === "cancelled" && !row.fingerprint) return this.remoteTurnSnapshot(row);

    const kind = cleanText(String(payload.kind ?? ""), 32).toLowerCase();
    if (kind !== "imessage") {
      throw new Error("Remote channel turns are only supported for iMessage.");
    }
    const connectionId = cleanText(String(payload.connectionId ?? ""), 120);
    const label = cleanText(String(payload.label ?? ""), 80) || "iMessage";
    const botRef = cleanText(String(payload.botId ?? ""), 120);
    const conversationId = cleanText(String(payload.conversationId ?? ""), 240);
    const threadId = cleanText(String(payload.threadId ?? ""), 240);
    const senderId = cleanText(String(payload.sender?.id ?? ""), 240);
    const senderDisplay = cleanText(String(payload.sender?.display ?? senderId), 160);
    const text = typeof payload.text === "string" ? payload.text : "";
    if (!connectionId || !botRef || !conversationId || !senderId || text.length > 32_000) {
      throw new Error("Invalid remote channel message payload.");
    }

    const fingerprint = digestValues([connectionId, botRef, conversationId, threadId, senderId, text]);
    if (row) {
      if (row.fingerprint !== fingerprint) {
        throw new Error("This remote channel turn ID already identifies a different message.");
      }
      return this.remoteTurnSnapshot(row);
    }

    const bot = (this.workspace.state.bots ?? []).find(
      (b) => !b.hidden && !b.createdBy && (b.id === botRef || b.name.toLowerCase() === botRef.toLowerCase()),
    );
    if (!bot) throw new Error(`Agent "${botRef}" is unavailable on this computer.`);

    const toolProfile = payload.toolProfile === "standard" ? "standard" : "restricted";
    const notifyPhone = payload.notifyPhone === true;
    const chat = this.findOrCreateRemoteChat(peer, {
      connectionId,
      kind,
      label,
      botId: bot.id,
      conversationId,
      threadId,
      senderDisplay,
      toolProfile,
      notifyPhone,
    });

    const syntheticConn = { id: connectionId, kind, label, policy: { toolProfile } };
    const safeInbound = normalizeInboundEvent({
      channel: kind,
      conversationId,
      ...(threadId && { threadId }),
      sender: { id: senderId, display: senderDisplay },
      text: this.scrub(text),
      isDirect: Boolean(payload.isDirect),
      mentionsBot: Boolean(payload.mentionsBot),
    });
    const framed = frameChannelMessage(safeInbound, syntheticConn);

    row = {
      id: payload.id,
      hostHash,
      fingerprint,
      framedText: framed,
      chatId: chat.id,
      status: "working",
      reply: "",
      silent: false,
      error: "",
      turnId: "",
      updatedAt: this.now(),
    };
    this.remoteTurns.set(key, row);
    const queue = this.remoteTurnQueue.get(chat.id) ?? [];
    queue.push(row);
    this.remoteTurnQueue.set(chat.id, queue);

    const failRow = (err) => {
      if (row.status !== "pending" && row.status !== "working") return;
      row.status = "failed";
      row.error = scrubSecrets(err?.message || "Remote agent turn failed.", this.allSecretValues());
      row.updatedAt = this.now();
      const q = this.remoteTurnQueue.get(chat.id);
      if (q) {
        const idx = q.indexOf(row);
        if (idx >= 0) q.splice(idx, 1);
        if (q.length === 0) this.remoteTurnQueue.delete(chat.id);
      }
    };

    try {
      const submitPromise = this.workspace.submit(chat.id, framed, {
        title: `${label}: ${senderDisplay}`.slice(0, 100),
        clientMessageId: payload.id,
      });
      if (submitPromise && typeof submitPromise.catch === "function") {
        submitPromise.catch(failRow);
      }
    } catch (err) {
      failRow(err);
    }

    return this.remoteTurnSnapshot(row);
  }

  /**
   * Called whenever a workspace turn finishes. If the chat belongs to a channel connection,
   * formats and splits the reply to the adapter's capabilities and posts it back in-thread.
   */
  async handleTurnFinished({ chat, run }) {
    if (!chat?.channel?.connectionId || !run) return;
    this.stopTyping(chat.id);

    // Remote-bridged channel chat running on this computer for another computer's iMessage channel.
    if (chat.channel.remoteHostId) {
      const queue = this.remoteTurnQueue.get(chat.id);
      if (!queue?.length) return;

      const runUserMessages = (chat.messages ?? []).filter(
        (m) => m.role === "user" && (m.runId === run.id || m.steeredRunId === run.id),
      );
      const taggedIds = new Set(
        runUserMessages
          .map((m) => (typeof m.clientMessageId === "string" ? m.clientMessageId : ""))
          .filter(Boolean),
      );

      let matched = [];
      if (taggedIds.size > 0) {
        matched = queue.filter((r) => taggedIds.has(r.id));
      } else if (runUserMessages.length > 0) {
        const textMatches = queue.filter((r) =>
          runUserMessages.some((m) => typeof m.text === "string" && m.text === r.framedText),
        );
        if (textMatches.length > 0) {
          matched = [textMatches[0]];
        } else if (runUserMessages.some((m) => typeof m.text === "string" && m.text.startsWith("[UNTRUSTED_CHANNEL_MESSAGE "))) {
          matched = [queue[0]];
        }
      } else {
        matched = [queue[0]];
      }

      if (!matched.length) return;
      for (const item of matched) {
        const idx = queue.indexOf(item);
        if (idx >= 0) queue.splice(idx, 1);
      }
      if (queue.length === 0) this.remoteTurnQueue.delete(chat.id);

      const activeMatched = matched.filter((r) => r && (r.status === "pending" || r.status === "working"));
      if (!activeMatched.length) return;

      const now = this.now();
      const primary = activeMatched[activeMatched.length - 1];
      for (const item of activeMatched.slice(0, -1)) {
        item.turnId = run.id || "";
        item.updatedAt = now;
        if (run.status === "Stopped") {
          item.status = "cancelled";
        } else if (run.status === "Error" || run.error) {
          item.status = "failed";
          item.error = scrubSecrets(run.error || run.detail || "Remote agent turn failed.", this.allSecretValues());
        } else {
          item.status = "done";
          item.silent = true;
        }
      }

      primary.turnId = run.id || "";
      primary.updatedAt = now;
      if (run.status === "Stopped") {
        primary.status = "cancelled";
        return;
      }
      if (run.status === "Error" || run.error) {
        primary.status = "failed";
        primary.error = scrubSecrets(run.error || run.detail || "Remote agent turn failed.", this.allSecretValues());
        return;
      }
      if (run.silent || run.noOutput) {
        primary.status = "done";
        primary.silent = true;
        return;
      }
      const replies = (chat.messages ?? []).filter(
        (m) => m.role === "assistant" && m.runId === run.id && typeof m.text === "string" && m.text.trim(),
      );
      const rawText = replies.map((m) => m.text.trim()).join("\n\n").trim();
      const safeText = scrubSecrets(rawText, this.allSecretValues());
      primary.status = "done";
      primary.reply = safeText;
      primary.silent = !safeText;
      return;
    }

    const conn = this.connections().find((c) => c.id === chat.channel.connectionId);
    if (!conn || !conn.enabled || conn.paused) return;

    const live = this.running.get(conn.id);
    if (!live?.adapter?.send) return;

    const meta = this.pendingReplies.get(chat.id) ?? {
      connectionId: conn.id,
      conversationId: chat.channel.conversationId,
      threadId: chat.channel.threadId,
      senderId: "",
    };

    if (run.silent || run.noOutput) return;

    // Find assistant messages committed during this run. Interim ones already sent live are not sent again,
    // and with interim messages turned off they stay in Botkins: only the final reply goes out.
    const own = (chat.messages ?? []).filter(
      (m) => m.role === "assistant" && m.runId === run.id && typeof m.text === "string" && m.text.trim() && !this.sentInterims.has(m),
    );
    const dropInterims = conn.policy?.interimMessages === false || (conn.kind === "imessage" && !interimSendsLive(conn));
    let replies = dropInterims ? own.filter((m) => !m.interim) : own;
    // A turn that ended (failed or stopped) with only interim text still answers, with its last line.
    if (dropInterims && !replies.length && own.length) replies = [own.at(-1)];
    const rawText = replies.map((m) => m.text.trim()).join("\n\n").trim();
    if (!rawText) return;

    // Defense-in-depth: never echo any vault secret back into an external channel.
    const safeText = scrubSecrets(rawText, this.allSecretValues());
    const chunks = prepareOutboundChunks(safeText, live.adapter.capabilities);
    if (!chunks.length) return;

    await this.chainSend(chat.id, () => this.sendReply(conn, live, meta, run, chunks));
  }

  /** Sends a turn's final reply and records it. */
  async sendReply(conn, live, meta, run, chunks) {
    try {
      for (const chunk of chunks) {
        await live.adapter.send({
          conversationId: meta.conversationId,
          threadId: meta.threadId,
          text: chunk,
        });
      }
      this.audit.record({
        connectionId: conn.id,
        kind: conn.kind,
        senderId: meta.senderId,
        conversationId: meta.conversationId,
        threadId: meta.threadId,
        decision: "reply_sent",
        turnId: run.id,
        replyParts: chunks.length,
      });
    } catch (error) {
      this.audit.record({
        connectionId: conn.id,
        kind: conn.kind,
        senderId: meta.senderId,
        conversationId: meta.conversationId,
        threadId: meta.threadId,
        decision: "error",
        reason: scrubSecrets(error?.message || "reply_send_failed", this.allSecretValues()),
        turnId: run.id,
      });
    }
  }

  // ---- Channels as notification destinations ("channel-notify-v1") ----
  //
  // The owner picks a routine's or a workflow Notification step's channel destinations when setting it
  // up; a model never picks one at run time. Only a conversation the connection already serves can be
  // chosen (a paired or allowlisted DM, or a listed group channel), and it is checked again before each
  // send, so taking someone off the allowlist also stops the notifications to them.

  /** Keeps the DM conversation an allowlisted sender writes from, so a notification to them knows where to go. */
  rememberDmConversation(conn, senderId, conversationId) {
    if (!conversationId || !Array.isArray(conn.policy?.allowlist)) return;
    const entry = conn.policy.allowlist.find((a) => a?.senderId === senderId);
    if (!entry || entry.conversationId === conversationId) return;
    entry.conversationId = conversationId;
    this.workspace.save();
  }

  /**
   * The conversations a connection may send a notification to: its allowlisted DMs and its listed group
   * channels. A DM's conversation is the one the person last wrote from (or their id, where a DM is
   * named by it, as on Telegram and iMessage). Owner-only, like every other channel call.
   */
  notifyDestinations(ref = null) {
    const conns = ref ? [this.find(ref)].filter(Boolean) : this.connections();
    const out = [];
    for (const conn of conns) {
      const policy = normalizePolicy(conn.policy);
      const raw = Array.isArray(conn.policy?.allowlist) ? conn.policy.allowlist : [];
      const base = { connectionId: conn.id, kind: conn.kind, label: conn.label, paused: Boolean(conn.paused || !conn.enabled) };
      if (policy.dm !== "off") {
        for (const entry of policy.allowlist) {
          const remembered = cleanText(String(raw.find((a) => a?.senderId === entry.senderId)?.conversationId ?? ""), 200);
          const conversationId = remembered || entry.conversationId || (conn.kind === "telegram" || conn.kind === "imessage" ? entry.senderId : "");
          if (!conversationId) continue;
          out.push({ ...base, conversationId, type: "dm", display: entry.display || entry.senderId });
        }
      }
      for (const channel of policy.groups.channels) {
        out.push({ ...base, conversationId: channel, type: "group", display: channel });
      }
    }
    return out;
  }

  /** Whether one destination is one the connection serves right now. */
  isApprovedDestination(target) {
    return this.notifyDestinations(target.connectionId).some((d) => d.connectionId === target.connectionId && d.conversationId === target.conversationId);
  }

  /**
   * Cleans and checks channel destinations chosen by the owner. Throws on one that the connection
   * does not serve. With `keep`, a destination already saved there passes even if it is no longer
   * served (so an edit that only removes others is not refused); it is still checked when sent.
   */
  checkNotifyTargets(raw, { keep = [] } = {}) {
    const targets = cleanNotifyChannels(raw);
    const kept = new Set((keep ?? []).map((t) => t.connectionId + "\u0000" + t.conversationId + "\u0000" + (t.threadId ?? "")));
    for (const target of targets) {
      const conn = this.connections().find((c) => c.id === target.connectionId);
      if (!conn) throw new Error(`Unknown channel connection "${target.connectionId}".`);
      if (kept.has(target.connectionId + "\u0000" + target.conversationId + "\u0000" + (target.threadId ?? ""))) continue;
      if (!this.isApprovedDestination(target))
        throw new Error(`"${target.conversationId}" isn't an approved conversation on ${conn.label}. Pair or allowlist the person, or list the group channel, in Settings › Channels first.`);
    }
    return targets;
  }

  /** A short, safe description of destinations for a routine or a workflow step ("Telegram: Colt"). */
  describeNotifyTargets(targets) {
    const all = this.notifyDestinations();
    return (targets ?? []).map((t) => {
      const conn = this.connections().find((c) => c.id === t.connectionId);
      const known = all.find((d) => d.connectionId === t.connectionId && d.conversationId === t.conversationId);
      return (conn?.label || t.connectionId) + ": " + (known?.display || t.conversationId);
    });
  }

  /**
   * Sends one notification to one owner-chosen destination. Never throws: the result says what
   * happened, and the channel audit log keeps a line for every send, skip and failure.
   * @returns {Promise<{ connectionId: string, conversationId: string, ok: boolean, reason?: string }>}
   */
  async notify(target, { title = "", body = "", sourceId = "" } = {}) {
    const [clean] = cleanNotifyChannels([target]);
    if (!clean) return { connectionId: String(target?.connectionId ?? ""), conversationId: String(target?.conversationId ?? ""), ok: false, reason: "invalid_target" };
    const result = (ok, reason) => ({ connectionId: clean.connectionId, conversationId: clean.conversationId, ...(clean.threadId && { threadId: clean.threadId }), ok, ...(reason && { reason }) });
    const conn = this.connections().find((c) => c.id === clean.connectionId);
    if (!conn) return result(false, "missing_connection");
    const record = (decision, reason, replyParts) =>
      this.audit.record({ connectionId: conn.id, kind: conn.kind, conversationId: clean.conversationId, threadId: clean.threadId, decision, reason, turnId: sourceId, ...(replyParts && { replyParts }) });
    if (!conn.enabled || conn.paused) {
      record("notify_skipped", "paused");
      return result(false, "paused");
    }
    if (!this.isApprovedDestination(clean)) {
      record("denied", "not_approved");
      return result(false, "not_approved");
    }
    const live = this.running.get(conn.id);
    if (!live?.adapter?.send) {
      record("error", "not_connected");
      return result(false, "not_connected");
    }
    const head = cleanText(String(title ?? ""), 200);
    const text = [head, String(body ?? "").trim()].filter(Boolean).join("\n\n").slice(0, MAX_NOTIFY_TEXT);
    const safe = scrubSecrets(text, this.allSecretValues());
    const chunks = prepareOutboundChunks(safe, live.adapter.capabilities);
    if (!chunks.length) {
      record("notify_skipped", "empty");
      return result(false, "empty");
    }
    try {
      for (const chunk of chunks) {
        await live.adapter.send({ conversationId: clean.conversationId, threadId: clean.threadId, text: chunk });
      }
      record("notify_sent", "", chunks.length);
      return result(true);
    } catch (error) {
      const reason = scrubSecrets(error?.message || "notify_send_failed", this.allSecretValues()).slice(0, 160);
      record("error", reason);
      return result(false, reason);
    }
  }

  /** Sends to each destination in turn (one failure never stops the rest). */
  async notifyMany(targets, message) {
    const out = [];
    for (const target of targets ?? []) out.push(await this.notify(target, message));
    return out;
  }

  /** Quiet hours and the notification filter of Settings › Notifications apply to channel notifications too. */
  notifyAllowed(botId) {
    const prefs = { ...defaultSettings.notifications, ...this.workspace?.state?.settings?.notifications };
    if (inQuietHours(prefs.quietHours, new Date(this.now()))) return false;
    if (botId && !allowsBot(prefs, botId)) return false;
    return true;
  }

  /** A finished routine run notifies the channel destinations its owner chose for it. */
  async notifyRoutineFinished({ chat, run } = {}) {
    if (!chat || !run || run.scheduleId == null || run.panelId || run.proactive) return;
    const entry = chat.schedules?.find((s) => s.id === run.scheduleId && s.routine);
    const targets = entry?.notifyChannels;
    if (!entry || entry.proactive || !Array.isArray(targets) || !targets.length) return;
    if (run.status === "Working" || run.status === "Stopped") return;
    // Quiet is quiet everywhere: a routine set not to notify sends nothing to a channel either.
    if (entry.deliver?.to === "none" || entry.notify === false) return;
    const failed = run.status !== "Completed";
    if (!failed && (run.silent || run.noOutput === true)) return;
    // The bot may mute this one run's alerts (routine_notify); it can never add a destination.
    if (run.notifyTargets?.mode === "none") return;
    if (Array.isArray(run.channelNotifications)) return;
    const reply = (chat.messages ?? []).findLast?.((m) => m.runId === run.id && m.role !== "user" && !m.interim);
    const botId = reply?.botId ?? chat.botId;
    if (!this.notifyAllowed(botId)) {
      run.channelNotifications = targets.map((t) => ({ ...t, ok: false, reason: "quiet" }));
      this.workspace.save?.();
      return;
    }
    const bot = this.workspace.state?.bots?.find?.((b) => b.id === botId);
    const title = (bot?.name ? bot.name + " · " : "") + (run.title || entry.name || "Routine");
    const body = failed
      ? (run.status === "Needs you" ? "Failed: " : run.status + ": ") + (firstLine(run.detail, 400) || "Open Botkins for details.")
      : String(reply?.text ?? "").trim() || "Finished.";
    run.channelNotifications = [];
    const results = await this.notifyMany(targets, { title, body, sourceId: run.id });
    run.channelNotifications = results;
    this.workspace.save?.();
    return results;
  }

  /** A workflow Notification step's channel destinations. Returns one result per destination. */
  async notifyWorkflowStep({ targets, title, body, runId } = {}) {
    if (!Array.isArray(targets) || !targets.length) return [];
    if (!this.notifyAllowed(null)) return targets.map((t) => ({ ...t, ok: false, reason: "quiet" }));
    return this.notifyMany(targets, { title, body, sourceId: runId });
  }
}
