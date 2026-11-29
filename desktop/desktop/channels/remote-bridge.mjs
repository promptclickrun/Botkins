// Bridges an iMessage channel connection on one computer (e.g. a Mac running `imsg`)
// to an assigned primary agent on another same-owner computer over the encrypted
// `teamwork-peers` transport.

import { randomUUID } from "node:crypto";

const DEFAULT_POLL_MS = 350;
const MAX_POLL_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || Object.assign(new Error("Aborted"), { name: "AbortError" }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || Object.assign(new Error("Aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function normalizeBotRow(bot) {
  if (!bot || typeof bot.id !== "string" || !bot.id.trim()) return null;
  return {
    id: bot.id.trim(),
    name: typeof bot.name === "string" && bot.name.trim() ? bot.name.trim() : bot.id.trim(),
    ...(typeof bot.role === "string" && bot.role.trim() && { role: bot.role.trim() }),
  };
}

async function fetchBotsFromHost(peers, host) {
  try {
    const res = await peers.call(host.serverId, "channel.bots", {}, host.pin);
    const bots = Array.isArray(res?.bots) ? res.bots.map(normalizeBotRow).filter(Boolean) : [];
    return {
      hostId: host.serverId,
      hostName: (typeof res?.hostName === "string" && res.hostName.trim()) || host.name || host.serverId,
      online: true,
      bots,
    };
  } catch (err) {
    // Graceful fallback if the remote computer has not upgraded to `channel.bots` yet.
    const msg = String(err?.message || "");
    if (/unknown|unsupported|denied|operation/i.test(msg)) {
      try {
        const list = await peers.call(host.serverId, "list", {}, host.pin);
        const bots = Array.isArray(list) ? list.map(normalizeBotRow).filter(Boolean) : [];
        return {
          hostId: host.serverId,
          hostName: host.name || host.serverId,
          online: true,
          bots,
        };
      } catch {
        // Fall through to offline entry.
      }
    }
    return {
      hostId: host.serverId,
      hostName: host.name || host.serverId,
      online: false,
      bots: [],
    };
  }
}

/**
 * Builds the remote-turn bridge over `workspace.teamworkPeers`.
 */
export function createRemoteTurnBridge(workspace, { pollMs = DEFAULT_POLL_MS, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const getPeers = () => workspace?.teamworkPeers ?? null;

  return {
    selfHostId() {
      return getPeers()?.selfId?.() || "";
    },

    async listRemoteBots() {
      const peers = getPeers();
      if (!peers?.available?.()) return [];
      let hosts;
      try {
        hosts = await peers.hosts(true);
      } catch {
        return [];
      }
      if (!Array.isArray(hosts) || !hosts.length) return [];
      return Promise.all(hosts.map((host) => fetchBotsFromHost(peers, host)));
    },

    async checkBot(hostId, botId) {
      const peers = getPeers();
      if (!peers?.available?.()) {
        return { ok: false, detail: "Sign in to a Botkins profile on both computers to use a remote agent." };
      }
      let hosts;
      try {
        hosts = await peers.hosts(true);
      } catch (err) {
        return { ok: false, detail: err?.message || "Could not reach paired computers." };
      }
      const host = hosts.find((h) => h.serverId === hostId);
      if (!host) {
        return { ok: false, detail: `Remote computer "${hostId}" is not linked to this account.` };
      }
      const info = await fetchBotsFromHost(peers, host);
      if (!info.online) {
        return { ok: false, detail: `Remote computer "${info.hostName}" is offline or unreachable.` };
      }
      const bot = info.bots.find((b) => b.id === botId || b.name.toLowerCase() === String(botId || "").toLowerCase());
      if (!bot) {
        return { ok: false, detail: `Agent "${botId}" was not found on ${info.hostName}.` };
      }
      return {
        ok: true,
        hostId: info.hostId,
        hostName: info.hostName,
        botId: bot.id,
        botName: bot.name,
      };
    },

    async runTurn(hostId, payload, { signal } = {}) {
      const peers = getPeers();
      if (!peers?.available?.()) {
        throw new Error("Remote host teamwork transport is unavailable on this computer.");
      }
      const hosts = await peers.hosts(true);
      const host = hosts.find((h) => h.serverId === hostId);
      if (!host) {
        throw new Error(`Remote computer "${hostId}" is not linked to this account.`);
      }
      const id = randomUUID();
      let state = await peers.call(host.serverId, "channel.submit", { id, ...payload }, host.pin);
      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;

      while (state?.status === "pending" || state?.status === "working") {
        if (Date.now() >= deadline) {
          await peers.call(host.serverId, "channel.cancel", { id }, host.pin).catch(() => {});
          throw new Error(`Remote agent on ${host.name || hostId} timed out before replying.`);
        }
        const waitMs = Date.now() - startedAt > 5_000 ? MAX_POLL_MS : pollMs;
        try {
          await sleep(waitMs, signal);
        } catch (err) {
          await peers.call(host.serverId, "channel.cancel", { id }, host.pin).catch(() => {});
          throw err;
        }
        state = await peers.call(host.serverId, "channel.status", { id }, host.pin);
      }

      if (state?.status === "failed") {
        throw new Error(state.error || `Remote agent on ${host.name || hostId} failed to reply.`);
      }
      if (state?.status === "cancelled") {
        const err = new Error("Remote channel turn was cancelled.");
        err.name = "AbortError";
        throw err;
      }
      return {
        status: state?.status || "done",
        reply: typeof state?.reply === "string" ? state.reply : "",
        silent: Boolean(state?.silent),
        turnId: typeof state?.turnId === "string" ? state.turnId : id,
      };
    },
  };
}
