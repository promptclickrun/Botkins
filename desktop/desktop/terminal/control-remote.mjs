// Remote-host helpers shared across the terminal host's control socket (control.mjs,
// control-chats.mjs, control-hosts.mjs). Keeps unified multi-host mode and single-host
// focused mode (`botkins hosts focus <host>`) consistent for bots, chats, turns and status.
import { randomUUID } from "node:crypto";
import { isSilentMessage, visibleStream } from "../link/silent-reply.mjs";
import { toolKind } from "../tool-kind.mjs";
import { parseScopedId, scopeId } from "../unified-hosts.mjs";
import { ControlError } from "./socket.mjs";

const WAIT_MS = 25_000;
const FOCUSED_CONNECT_MS = 10_000;
const SYNC_FALLBACK_MS = 6_000;
const SYNC_TIMEOUT_MS = 15_000;
const PENDING_TTL_MS = 10 * 60_000;
const FALLBACK_PAGE_TTL_MS = 60_000;
const MAX_MESSAGE_PAGES = 5;
const MAIN_RESET_RE = /^\/(?:new|clear)\s*$/i;
const RELOAD_TOOLS_RE = /^\/reload-tools\s*$/i;
const COST_COMMAND_RE = /^\/cost(?:\s+(\S+))?\s*$/i;
const PAIR_COMMAND_RE = /^\/pair(?:\s+[\s\S]*)?$/i;
const COMPACT_COMMAND_RE = /^\/compact(?:\s|$)/i;

/** Matches the exact slash commands that `workspace.mjs` handles without starting a model turn. */
export function isNoRunSlashCommand(body, isMain = false) {
  const trimmed = String(body ?? "").trim();
  return (
    (Boolean(isMain) && MAIN_RESET_RE.test(trimmed)) ||
    RELOAD_TOOLS_RE.test(trimmed) ||
    COST_COMMAND_RE.test(trimmed) ||
    PAIR_COMMAND_RE.test(trimmed) ||
    COMPACT_COMMAND_RE.test(trimmed)
  );
}

/** Raw chat IDs currently running a turn in a remote host's snapshot (from `snapshotOf`). */
export function remoteWorkingIds(snapshot) {
  const ids = new Set();
  if (!snapshot || typeof snapshot !== "object") return ids;
  for (const id of Object.keys(snapshot.streams ?? {})) ids.add(id);
  for (const id of Object.keys(snapshot.intents ?? {})) ids.add(id);
  for (const [id, entry] of Object.entries(snapshot.compactions ?? {})) {
    if (entry?.status === "compacting") ids.add(id);
  }
  for (const run of snapshot.runs ?? []) {
    if (run?.chatId && run.status === "Working") ids.add(run.chatId);
  }
  return ids;
}

/** Whether one raw chat ID is currently working in a remote host's snapshot. */
export function isRemoteChatWorking(snapshot, rawId) {
  if (!snapshot || !rawId) return false;
  if (Object.hasOwn(snapshot.streams ?? {}, rawId) || Object.hasOwn(snapshot.intents ?? {}, rawId)) return true;
  if (snapshot.compactions?.[rawId]?.status === "compacting") return true;
  return (snapshot.runs ?? []).some((run) => run?.chatId === rawId && run.status === "Working");
}

/** Live stream text for one raw chat ID in a remote host's snapshot. */
export function remoteStreamText(snapshot, rawId) {
  const raw = snapshot?.streams?.[rawId];
  return typeof raw === "string" ? visibleStream(raw) : "";
}

/** Live intent label for one raw chat ID in a remote host's snapshot, or undefined. */
export function remoteIntentText(snapshot, rawId) {
  const intent = snapshot?.intents?.[rawId];
  return typeof intent === "string" && intent ? intent : undefined;
}

/** Best known total message count for a remote chat summary/detail entry. */
export function remoteChatCount(chat) {
  if (!chat || typeof chat !== "object") return 0;
  const loadedTotal = Number.isFinite(chat.loaded?.total) ? chat.loaded.total : 0;
  const summaryCount = Number.isFinite(chat.count) ? chat.count : Number.isFinite(chat.messageCount) ? chat.messageCount : 0;
  const loadedLen = Array.isArray(chat.messages) ? chat.messages.length : 0;
  return Math.max(loadedTotal, summaryCount, loadedLen);
}

/** Live bot and pending-request counts for a connected remote host (unified pool or focused). */
export function remoteHostLiveStats(remote, hostId) {
  if (!remote || !hostId) return null;
  if (remote.isUnified()) {
    const slot = remote.pool?.get(hostId);
    if (!slot) return null;
    if (slot.state !== "online" && !Array.isArray(slot.parts?.bots)) return null;
    return {
      bots: Array.isArray(slot.parts?.bots) ? slot.parts.bots.filter((b) => !b.hidden).length : 0,
      requests: Array.isArray(slot.parts?.live?.requests) ? slot.parts.live.requests.length : 0,
    };
  }
  if (remote.current === hostId) {
    if (remote.state !== "online" && !Array.isArray(remote.parts?.bots)) return null;
    return {
      bots: Array.isArray(remote.parts?.bots) ? remote.parts.bots.filter((b) => !b.hidden).length : 0,
      requests: Array.isArray(remote.parts?.live?.requests) ? remote.parts.live.requests.length : 0,
    };
  }
  return null;
}

/** Runs merged by id, keeping detailed entries ahead of summary entries. */
function mergeRuns(pageRuns, snapRuns) {
  const byId = new Map();
  const ordered = [];
  for (const run of [...(Array.isArray(pageRuns) ? pageRuns : []), ...(Array.isArray(snapRuns) ? snapRuns : [])]) {
    if (!run?.id) continue;
    if (!byId.has(run.id)) ordered.push(run.id);
    const prev = byId.get(run.id);
    if (!prev || (!prev.steps && run.steps) || (prev.status === "Working" && run.status !== "Working")) {
      byId.set(run.id, run);
    }
  }
  return ordered.map((id) => byId.get(id));
}

function toolsFromRuns(runs, chatId) {
  const runById = new Map((runs ?? []).filter((run) => !chatId || run?.chatId === chatId).map((run) => [run.id, run]));
  return (runId) => {
    if (!runId) return [];
    const run = runById.get(runId);
    if (!run) return [];
    const seen = new Set();
    const names = [];
    for (const step of run.steps ?? []) {
      const name = String(step?.name ?? "").trim();
      if (!name || toolKind(name) === null || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    if (!names.length && Array.isArray(run.usedTools)) {
      for (const raw of run.usedTools) {
        const name = String(raw ?? "").trim();
        if (!name || toolKind(name) === null || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
    }
    return names;
  };
}

/** Change fingerprint for `chat.read` long-polling (`wait: true`). */
export function chatViewMark(view) {
  return [
    view.stream.length,
    view.count,
    view.messages.length,
    view.working,
    view.compaction?.status ?? "",
    view.compaction?.startedAt ?? "",
    view.request?.id ?? "",
    view.run?.id ?? "",
    view.run?.status ?? "",
  ].join(":");
}

/**
 * Shared remote-host state and routing context for the terminal control socket.
 */
export function createRemoteControl({ service, workspace, link }) {
  const pendingById = new Map();
  const latestPendingByChat = new Map();
  const fallbackPages = new Map();
  const pageWaitStart = new Map();

  const remote = () => service.remote ?? null;
  const isUnified = () => remote()?.isUnified() === true;
  // Focus is the terminal host's own (`botkins hosts focus`). In the app the same RemoteHosts backs the
  // window's computer switcher: a bot's shell or a routine script there always means this computer, so
  // picking another computer in the window never sends its `botkins` calls there.
  const focusedHost = () => (!service.inApp && !isUnified() ? remote()?.inUse() ?? null : null);
  /** Whether a chat id is one of this computer's own (exact id): it stays here even while focused. */
  const isLocalChatId = (id) => typeof id === "string" && !!id && (workspace.state.chats ?? []).some((chat) => chat.id === id);
  /** Whether a request id is one waiting on this computer (exact id). */
  const isLocalRequestId = (id) => typeof id === "string" && !!id && (workspace.interactions?.snapshot?.() ?? []).some((request) => request.id === id);
  const localHostName = () => link.status().name || "This computer";
  const ownSettings = () => workspace.state.settings ?? {};
  const remoteEntries = () => (isUnified() ? remote().unifiedEntries(ownSettings()) : []);

  const focusedEntry = () => {
    const host = focusedHost();
    if (!host) return null;
    return { host, snapshot: remote().snapshot(ownSettings()), parts: remote().parts ?? {}, scoped: false };
  };

  const hostEntryFor = (hostId) => {
    if (!hostId) return null;
    if (isUnified()) {
      const found = remoteEntries().find((item) => item.host.id === hostId);
      return found ? { ...found, scoped: true } : null;
    }
    const focused = focusedEntry();
    return focused && focused.host.id === hostId ? focused : null;
  };

  const assertHostReachable = (host, { duringTurn = false } = {}) => {
    if (!host) throw new ControlError("That computer is not connected.", "UNAVAILABLE");
    if (host.state === "revoked") {
      throw new ControlError(host.name + " no longer knows this computer. Pair again to use it.", "UNAVAILABLE");
    }
    if (host.state === "offline") {
      throw new ControlError(duringTurn ? host.name + " went offline before the turn finished." : host.name + " is offline.", "OFFLINE");
    }
  };

  /** Waits briefly for a focused remote host to finish its initial sync when still connecting. */
  const ensureFocusedReady = async (signal, timeoutMs = FOCUSED_CONNECT_MS) => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const host = focusedHost();
      if (!host) {
        throw new ControlError("This terminal is no longer focused on that computer. Try again.", "UNAVAILABLE");
      }
      assertHostReachable(host);
      const parts = remote()?.parts ?? {};
      const ready = host.state === "online" && (Array.isArray(parts.bots) || Array.isArray(parts.chats) || parts.live != null);
      if (ready) return { host, snapshot: remote().snapshot(ownSettings()), parts, scoped: false };
      if (Date.now() >= until || signal?.aborted) {
        throw new ControlError(host.name + " is still connecting. Try again in a moment.", "UNAVAILABLE");
      }
      await service.waitForChange({ after: service.revision(), ms: Math.max(1, until - Date.now()), signal });
    }
  };

  const followChat = (hostId, rawId) => {
    const r = remote();
    if (!r || !hostId || !rawId) return;
    if (typeof r.followChat === "function") r.followChat(hostId, rawId);
    else if (r.isUnified()) r.watchUnified([scopeId(hostId, rawId)]);
    else if (r.current === hostId) r.watch([rawId]);
  };

  /** Resolves a bot on remote hosts (in unified mode across all included hosts, or in focused mode on the focused host). */
  const findRemoteBot = (ref, entries = remoteEntries()) => {
    const wanted = String(ref ?? "").trim();
    if (!wanted) return null;
    const parsed = parseScopedId(wanted);
    if (parsed) {
      const entry = entries.find((item) => item.host.id === parsed.hostId);
      const found = entry?.snapshot.bots?.find((b) => b.id === parsed.rawId);
      return found ? { host: entry.host, bot: found } : null;
    }
    // Raw ID match (used in focused mode).
    if (entries.length === 1) {
      const byId = entries[0].snapshot.bots?.find((b) => b.id === wanted);
      if (byId) return { host: entries[0].host, bot: byId };
    }
    const lower = wanted.toLowerCase();
    const matches = [];
    for (const entry of entries) {
      for (const b of entry.snapshot.bots ?? []) {
        if (b.hidden) continue;
        if (b.name.toLowerCase() === lower) matches.push({ host: entry.host, bot: b });
      }
    }
    if (matches.length > 1) {
      throw new ControlError("More than one bot is called " + wanted + " across your computers. Use its id (see `botkins bots list`).", "AMBIGUOUS");
    }
    return matches[0] ?? null;
  };

  /** Explains clearly when a caller passes a scoped `rh~...` id that is not active in the current view. */
  const refuseInactiveScopedId = (ref, kind = "item") => {
    const parsed = parseScopedId(String(ref ?? "").trim());
    if (!parsed) return;
    const focused = focusedHost();
    if (focused && focused.id !== parsed.hostId) {
      throw new ControlError(
        "That " + kind + " is on another computer, and this terminal is focused on " + focused.name + ". Run `botkins hosts unified on` or `botkins hosts focus` to switch.",
        "NOT_FOUND",
      );
    }
    if (!isUnified() && !focused) {
      throw new ControlError(
        "Unified view is off, so remote " + kind + " " + JSON.stringify(String(ref).trim()) + " isn't active. Run `botkins hosts unified on` or `botkins hosts focus <host>`.",
        "NOT_FOUND",
      );
    }
  };

  /** Maps a remote chat target from a chat id argument (`rh~...` in unified mode, or raw/matching-scoped id in focused mode). */
  const resolveChatTarget = async (chatId, signal) => {
    const wanted = String(chatId ?? "").trim();
    const parsed = parseScopedId(wanted);
    if (isUnified()) {
      if (!parsed) return null;
      const entry = hostEntryFor(parsed.hostId);
      if (!entry) {
        const known = remote()?.list().find((h) => h.id === parsed.hostId);
        if (known && known.included === false) {
          throw new ControlError(known.name + " is excluded from unified view. Include it with `botkins hosts include " + JSON.stringify(known.name) + " on`.", "UNAVAILABLE");
        }
        throw new ControlError("No connected computer matches " + JSON.stringify(wanted) + ". See `botkins hosts list`.", "NOT_FOUND");
      }
      assertHostReachable(entry.host, { duringTurn: Boolean(getPendingSend(entry.host.id, parsed.rawId)) });
      return { hostId: entry.host.id, host: entry.host, rawId: parsed.rawId, chatId: wanted, scoped: true, entry };
    }
    const focused = focusedHost();
    // This computer's own chat, by its exact id: a local routine's own chat stays local while focused.
    if (focused && !parsed && isLocalChatId(wanted)) return null;
    if (focused) {
      if (parsed && parsed.hostId !== focused.id) {
        refuseInactiveScopedId(wanted, "chat");
      }
      const entry = await ensureFocusedReady(signal);
      const rawId = parsed ? parsed.rawId : wanted;
      return { hostId: entry.host.id, host: entry.host, rawId, chatId: rawId, scoped: false, entry };
    }
    if (parsed) refuseInactiveScopedId(wanted, "chat");
    return null;
  };

  const prunePending = () => {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [id, entry] of pendingById) {
      if (entry.sentAt < cutoff) {
        pendingById.delete(id);
        if (latestPendingByChat.get(entry.chatKey) === id) latestPendingByChat.delete(entry.chatKey);
      }
    }
    const pageCutoff = Date.now() - FALLBACK_PAGE_TTL_MS;
    for (const [key, cached] of fallbackPages) {
      if (cached.fetchedAt < pageCutoff) fallbackPages.delete(key);
    }
    for (const [key, since] of pageWaitStart) {
      if (since < pageCutoff) pageWaitStart.delete(key);
    }
  };

  const pendingKey = (hostId, rawId) => hostId + "\0" + rawId;

  const newClientMessageId = () => "cli_" + randomUUID().replace(/-/g, "").slice(0, 16);

  const recordPendingSend = (hostId, rawId, { clientMessageId, text, beforeCount, isMain = false, from }) => {
    prunePending();
    const chatKey = pendingKey(hostId, rawId);
    fallbackPages.delete(chatKey);
    pageWaitStart.delete(chatKey);
    pendingById.set(clientMessageId, {
      chatKey,
      clientMessageId,
      text: String(text ?? ""),
      beforeCount: Number.isFinite(beforeCount) ? beforeCount : 0,
      isSlash: !from && isNoRunSlashCommand(text, isMain),
      sentAt: Date.now(),
    });
    latestPendingByChat.set(chatKey, clientMessageId);
  };

  const getPendingSend = (hostId, rawId, explicitId) => {
    const chatKey = pendingKey(hostId, rawId);
    if (explicitId) {
      const id = String(explicitId);
      let stored = pendingById.get(id);
      if (!stored) {
        prunePending();
        stored = { chatKey, clientMessageId: id, text: null, beforeCount: 0, isSlash: false, sentAt: Date.now() };
        pendingById.set(id, stored);
      }
      return stored;
    }
    const latestId = latestPendingByChat.get(chatKey);
    return latestId ? (pendingById.get(latestId) ?? null) : null;
  };

  const clearPendingSend = (hostId, rawId, clientMessageId) => {
    const chatKey = pendingKey(hostId, rawId);
    if (clientMessageId) {
      pendingById.delete(clientMessageId);
      if (latestPendingByChat.get(chatKey) === clientMessageId) latestPendingByChat.delete(chatKey);
      return;
    }
    const latestId = latestPendingByChat.get(chatKey);
    if (latestId) pendingById.delete(latestId);
    latestPendingByChat.delete(chatKey);
  };

  /** Fetches a remote chat's latest messages via `link.messages` (handles unwatched chats and role pagination). */
  const fetchRemoteMessages = async (hostId, rawId, { last = 10, role } = {}) => {
    const pageSize = Math.max(60, Math.min(200, last * 4));
    let before = Number.MAX_SAFE_INTEGER;
    let total = 0;
    const collected = [];
    const collectedRuns = [];
    for (let pages = 0; pages < MAX_MESSAGE_PAGES; pages++) {
      const page = await remote().callHost(hostId, "link.messages", [rawId, before, pageSize]);
      if (!page || typeof page !== "object") {
        throw new ControlError("That chat is no longer available on the remote computer.", "NOT_FOUND");
      }
      if (pages === 0) total = Number.isFinite(page.total) ? page.total : (page.messages?.length ?? 0);
      const from = Number.isFinite(page.from) ? page.from : 0;
      const items = Array.isArray(page.messages) ? page.messages : [];
      if (Array.isArray(page.runs)) collectedRuns.push(...page.runs);
      const mapped = items.map((message, idx) => ({ index: from + idx, message }));
      collected.unshift(...mapped);
      const matching = collected.filter(({ message }) => !message.interim && !isSilentMessage(message) && (message.role === "user" || message.role === "assistant") && (!role || message.role === role));
      if (matching.length >= last || from <= 0 || !items.length) break;
      before = from;
    }
    const entry = hostEntryFor(hostId);
    const toolsOf = toolsFromRuns(mergeRuns(collectedRuns, entry?.snapshot?.runs), rawId);
    const messages = collected
      .map(({ index, message }) => {
        const tools = message.role === "assistant" ? toolsOf(message.runId) : [];
        return {
          index,
          role: message.role,
          text: message.text ?? "",
          ...(message.time && { time: new Date(message.time).toISOString() }),
          ...(tools.length && { tools }),
          ...(message.router && { router: message.router }),
          ...(message.from && { from: message.from }),
          ...(message.author && { author: message.author }),
          interim: message.interim,
        };
      })
      .filter((message) => !message.interim && !isSilentMessage(message) && (message.role === "user" || message.role === "assistant") && (!role || message.role === role))
      .slice(-last)
      .map(({ interim, ...message }) => message);
    return { count: total, messages };
  };

  /**
   * Reads a remote chat's live status and messages, waiting for state changes when `options.wait` is true.
   * Correlates the in-flight send by `clientMessageId` so `chat -m` never returns an empty `Completed`
   * before the remote host syncs the turn and its final reply.
   */
  const readRemoteChat = async (hostId, rawId, options = {}, { signal } = {}) => {
    const scoped = options.scoped !== false && isUnified();
    const displayChatId = scoped ? scopeId(hostId, rawId) : rawId;
    const displayId = (id) => (scoped ? scopeId(hostId, id) : id);
    const chatKey = pendingKey(hostId, rawId);
    const explicitClientMessageId = typeof options.clientMessageId === "string" && options.clientMessageId ? options.clientMessageId : null;
    const pending = getPendingSend(hostId, rawId, explicitClientMessageId);
    const after = Number.isInteger(options.after) ? options.after : 0;

    followChat(hostId, rawId);

    const buildView = (overridePage = null) => {
      const entry = hostEntryFor(hostId);
      if (!entry) {
        const known = remote()?.list().find((h) => h.id === hostId);
        throw new ControlError((known?.name ?? hostId) + " is no longer connected in the current view.", "UNAVAILABLE");
      }
      assertHostReachable(entry.host, { duringTurn: Boolean(pending) });
      const snap = entry.snapshot;
      const chat = snap.chats?.find((c) => c.id === rawId) ?? null;

      const cached = fallbackPages.get(chatKey);
      if (
        cached?.page &&
        chat?.loaded &&
        Number.isFinite(chat.loaded.total) &&
        chat.loaded.total >= (cached.page.total ?? cached.page.messages?.length ?? 0)
      ) {
        fallbackPages.delete(chatKey);
      }
      const fallbackPage = overridePage ?? fallbackPages.get(chatKey)?.page ?? null;

      if (!chat && !fallbackPage) {
        if (pending || entry.host.state === "connecting") {
          return {
            chatId: displayChatId,
            hostId,
            hostName: entry.host.name,
            working: true,
            stream: "",
            messages: [],
            count: 0,
            run: null,
            _awaitingSync: true,
            _waitingForPage: false,
          };
        }
        throw new ControlError("No chat " + displayChatId + " is available on " + entry.host.name + ".", "NOT_FOUND");
      }

      const useFallback = Boolean(
        fallbackPage &&
          (!chat?.loaded ||
            (Number.isFinite(fallbackPage.total) && fallbackPage.total >= (chat.loaded.total ?? 0))),
      );
      const pageLoaded = useFallback
        ? { from: fallbackPage.from ?? 0, total: fallbackPage.total ?? fallbackPage.messages?.length ?? 0 }
        : (chat?.loaded ?? null);
      const rawMessages = useFallback
        ? (Array.isArray(fallbackPage.messages) ? fallbackPage.messages : [])
        : (Array.isArray(chat?.messages) ? chat.messages : []);
      const from = Number.isFinite(pageLoaded?.from) ? pageLoaded.from : 0;
      const summaryCount = Number.isFinite(chat?.count) ? chat.count : 0;
      const count = Math.max(pageLoaded?.total ?? 0, summaryCount, from + rawMessages.length);
      const pageStale = !pageLoaded || (summaryCount > 0 && pageLoaded.total < summaryCount);
      const runs = mergeRuns(useFallback ? fallbackPage?.runs : null, snap.runs);

      const cid = pending?.clientMessageId ?? null;
      const queuedList = Array.isArray(snap.queued?.[rawId]) ? snap.queued[rawId] : [];
      const queuedForMe = Boolean(
        cid &&
          queuedList.some(
            (item) =>
              item?.clientMessageId === cid ||
              (!item?.clientMessageId && pending?.text != null && item?.text === pending.text),
          ),
      );

      let heardIdx = cid ? rawMessages.findIndex((m) => m.role === "user" && m.clientMessageId === cid) : -1;
      if (cid && heardIdx < 0 && pageLoaded && !pageStale && pending?.text != null) {
        // Fallback for older remote hosts that do not persist `clientMessageId` on user messages.
        for (let i = rawMessages.length - 1; i >= 0; i--) {
          const m = rawMessages[i];
          if (from + i < pending.beforeCount) break;
          if (m.role === "user" && !m.clientMessageId && m.text === pending.text) {
            heardIdx = i;
            break;
          }
        }
      }
      const heard = heardIdx >= 0 ? rawMessages[heardIdx] : null;
      const heardAbsIndex = heardIdx >= 0 ? from + heardIdx : -1;
      const heardRunId = heard?.runId ?? heard?.steeredRunId ?? null;
      const awaitingSendSync = Boolean(pending && !pending.isSlash && !heard && !queuedForMe);

      const streamWorking = Object.hasOwn(snap.streams ?? {}, rawId) || Object.hasOwn(snap.intents ?? {}, rawId);
      const activeRun = runs.find((r) => r.chatId === rawId && (!chat?.main || r.forkId === chat.activeFork) && r.status === "Working") ?? null;
      const run = heardRunId
        ? (runs.find((r) => r.id === heardRunId) ?? null)
        : (runs.find((r) => r.chatId === rawId && (!chat?.main || r.forkId === chat.activeFork)) ?? null);
      const hasFinalReply = Boolean(
        heardRunId && rawMessages.some((m) => m.role !== "user" && !m.interim && m.runId === heardRunId),
      );
      // `link.messages` omits Working runs from `page.runs`; if our user message already has a `runId`
      // with neither a run record nor a final assistant reply yet, the run is still active or syncing.
      const awaitingRunSync = Boolean(pending && heardRunId && !run && !hasFinalReply);
      const compaction = snap.compactions?.[rawId];
      const compacting = compaction?.status === "compacting";
      const turnWorking = heardRunId ? (run ? run.status === "Working" : streamWorking || awaitingRunSync) : (streamWorking || !!activeRun);
      const waitingForPage = Boolean(!turnWorking && !compacting && !queuedForMe && pageStale);
      const working = awaitingSendSync || awaitingRunSync || queuedForMe || turnWorking || compacting || waitingForPage || entry.host.state === "connecting";

      const mapped = rawMessages
        .map((message, i) => ({
          index: from + i,
          role: message.role,
          text: message.text ?? "",
          ...(message.from && { from: message.from }),
          ...(message.runId && { runId: message.runId }),
          ...(message.interim && { interim: true }),
        }))
        .filter((message) => !message.interim && !isSilentMessage(message));

      // Filter to the single turn's assistant messages only when the caller explicitly passes `clientMessageId`
      // (e.g. `botkins chat -m`); TUI transcript polls omit it and need full user + assistant history.
      const filterToTurn = Boolean(explicitClientMessageId && heardRunId);
      const messages = (filterToTurn
        ? mapped.filter((message) => message.role !== "user" && (message.runId === heardRunId || (!message.runId && message.index > heardAbsIndex)))
        : mapped.filter((message) => message.index >= after)
      ).map(({ runId: _runId, ...rest }) => rest);

      const request = (snap.requests ?? []).find((r) => r.chatId === rawId);
      const stream = turnWorking ? remoteStreamText(snap, rawId) : "";
      const intent = turnWorking ? remoteIntentText(snap, rawId) : undefined;

      return {
        chatId: displayChatId,
        hostId,
        hostName: entry.host.name,
        working,
        stream,
        ...(intent && { intent }),
        ...(compaction && { compaction }),
        messages,
        count,
        ...(request && {
          request: {
            id: displayId(request.id),
            kind: request.kind,
            title: request.title,
            ...(request.group && { group: request.group }),
            ...(request.external === true && { external: true }),
            ...(request.dispatch && { dispatch: true }),
            ...(request.review && { review: true }),
            ...((request.dispatch || request.review) && { detail: request.detail, label: request.label }),
          },
        }),
        run,
        _awaitingSync: awaitingSendSync || awaitingRunSync,
        _waitingForPage: waitingForPage,
      };
    };

    const stripInternal = ({ _awaitingSync, _waitingForPage, ...publicView }) => publicView;

    const notePageWait = (view) => {
      if (view._waitingForPage) {
        if (!pageWaitStart.has(chatKey)) pageWaitStart.set(chatKey, Date.now());
      } else {
        pageWaitStart.delete(chatKey);
      }
    };

    const checkSyncTimeout = (view) => {
      const now = Date.now();
      const sendTimedOut = Boolean(view._awaitingSync && pending && now - pending.sentAt >= SYNC_TIMEOUT_MS);
      const pageSince = pageWaitStart.get(chatKey);
      const pageTimedOut = Boolean(view._waitingForPage && pageSince !== undefined && now - pageSince >= SYNC_TIMEOUT_MS);
      if (sendTimedOut || pageTimedOut) {
        if (pending) clearPendingSend(hostId, rawId, pending.clientMessageId);
        fallbackPages.delete(chatKey);
        pageWaitStart.delete(chatKey);
        throw new ControlError("Timed out waiting for " + view.hostName + " to sync this chat.", "TIMEOUT");
      }
    };

    let view = buildView();
    notePageWait(view);
    if (options.wait && typeof options.seen === "string") {
      const until = Date.now() + WAIT_MS;
      let revision = service.revision();
      while (chatViewMark(view) === options.seen && Date.now() < until && !signal?.aborted) {
        const now = Date.now();
        const lastFallbackAt = fallbackPages.get(chatKey)?.fetchedAt ?? 0;
        const needFallback =
          view._waitingForPage ||
          (view._awaitingSync && pending && now - pending.sentAt >= SYNC_FALLBACK_MS);
        if (needFallback && now - lastFallbackAt >= 1500) {
          const prevCached = fallbackPages.get(chatKey);
          fallbackPages.set(chatKey, { page: prevCached?.page ?? null, fetchedAt: now });
          try {
            const page = await remote().callHost(hostId, "link.messages", [rawId, Number.MAX_SAFE_INTEGER, 60]);
            if (page === null) {
              if (pending) clearPendingSend(hostId, rawId, pending.clientMessageId);
              fallbackPages.delete(chatKey);
              pageWaitStart.delete(chatKey);
              throw new ControlError("No chat " + displayChatId + " is available on " + view.hostName + ".", "NOT_FOUND");
            }
            if (page && typeof page === "object") {
              fallbackPages.set(chatKey, { page, fetchedAt: Date.now() });
              view = buildView(page);
            }
          } catch (error) {
            if (error instanceof ControlError && error.code === "NOT_FOUND") throw error;
            // Re-evaluate live host state below (throws immediately if offline/revoked).
            view = buildView();
          }
          notePageWait(view);
          if (chatViewMark(view) !== options.seen) break;
          checkSyncTimeout(view);
        } else {
          checkSyncTimeout(view);
        }
        const remaining = until - Date.now();
        if (remaining <= 0) break;
        const stepMs = view._waitingForPage || view._awaitingSync ? Math.min(remaining, 1500) : remaining;
        ({ revision } = await service.waitForChange({ after: revision, ms: Math.max(1, stepMs), signal }));
        view = buildView();
        notePageWait(view);
      }
    }

    if (!view.working) {
      pageWaitStart.delete(chatKey);
      if (pending) clearPendingSend(hostId, rawId, pending.clientMessageId);
    }

    const publicView = stripInternal(view);
    return { ...publicView, seen: chatViewMark(publicView) };
  };

  return {
    remote,
    isUnified,
    focusedHost,
    isLocalChatId,
    isLocalRequestId,
    localHostName,
    ownSettings,
    remoteEntries,
    focusedEntry,
    hostEntryFor,
    assertHostReachable,
    ensureFocusedReady,
    followChat,
    findRemoteBot,
    refuseInactiveScopedId,
    resolveChatTarget,
    newClientMessageId,
    recordPendingSend,
    getPendingSend,
    clearPendingSend,
    fetchRemoteMessages,
    readRemoteChat,
  };
}
