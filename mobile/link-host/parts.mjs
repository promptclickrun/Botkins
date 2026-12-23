// Turns the desktop's whole workspace into the named parts a phone keeps in step with.
// The server versions these snapshots. An opted-in phone gets boolean stream indicators in live
// and only the missing reply and thinking text for its watched chats.

import { interned } from "./json-cache.mjs";
import { homeReceipt, isHomeTool } from "./apple-home.mjs";
import { isBackgroundStep } from "./activity-steps.mjs";
import { formatFeedWork } from "./activityModel.mjs";
import { isRoutineChat, isUnread } from "./routine-chat.mjs";
import { isSilentMessage } from "./silent-reply.mjs";

const PREVIEW = 160;
const STEP_TEXT = 4000;
export const CHAT_PAGE = 60;
const RUN_LIST = 80;

const clip = (text, limit) => (typeof text === "string" && text.length > limit ? text.slice(0, limit) + "…" : text);

/** A job's facts for a phone (desktop/jobs.mjs): never a path on the computer. */
function jobSummary(job) {
  return {
    where: job.where,
    state: job.state,
    ...(job.branch && { branch: job.branch }),
    ...(job.base && { base: job.base }),
    ...(job.baseSha && { baseSha: job.baseSha.slice(0, 7) }),
    ...(job.setup && { setup: job.setup }),
    ...(job.setupError && { setupError: clip(job.setupError, 600) }),
    ...(job.mergedSha && { mergedSha: job.mergedSha }),
    ...(job.carryFailed && { carryFailed: true }),
    createdAt: job.createdAt,
  };
}

/** A chat without its messages: what lists and headers need. */
function chatSummary(chat) {
  const messages = chat.messages ?? [];
  const last = messages.findLast((m) => m && !isSilentMessage(m) && !m.receipt && !m.answer);
  return {
    id: chat.id,
    botId: chat.botId,
    ...(chat.botIds && { botIds: chat.botIds }),
    ...(chat.topicChannel && { topicChannel: { purpose: chat.topicChannel.purpose } }),
    ...(chat.projectChat && { projectChat: true, ...(chat.lastAgent && { lastAgent: chat.lastAgent }) }),
    ...(chat.hostDispatch && { hostDispatch: true }),
    ...(chat.externalTaskRequestId && { externalTaskRequestId: chat.externalTaskRequestId }),
    ...(chat.createdBy && { createdBy: chat.createdBy }),
    title: chat.title,
    time: chat.time,
    // When the chat was made, and when its last turn ended: the Threads list's order (active chats
    // newest made first, the rest by when they last finished). An older computer sends neither.
    ...(Number.isFinite(chat.createdAt) && { createdAt: chat.createdAt }),
    ...(Number.isFinite(chat.completedAt) && { completedAt: chat.completedAt }),
    ...(chat.pinned && { pinned: true }),
    ...(chat.archived && { archived: true }),
    // How far the person has seen the chat's updates ("chat-updates-v1").
    ...(Number.isFinite(chat.updatesSeenAt) && { updatesSeenAt: chat.updatesSeenAt }),
    ...(isUnread(chat) && { unread: true, ...(isRoutineChat(chat) && { unreadFor: "interrupted" }) }),
    ...(chat.projectId && { projectId: chat.projectId }),
    ...(chat.folder && { folder: chat.folder }),
    ...(chat.mode && { mode: chat.mode }),
    ...(chat.canGoal && { canGoal: true }),
    ...(chat.chatGoal && { chatGoal: chat.chatGoal }),
    ...(chat.acceptedPlan && { acceptedPlan: {
      surfaceId: chat.acceptedPlan.surfaceId, revision: chat.acceptedPlan.revision, status: chat.acceptedPlan.status,
    } }),
    ...(chat.job && { job: jobSummary(chat.job) }),
    // Who started a project thread ("project-coordinator-v1"): the person or the project's coordinator.
    ...(chat.thread?.by && { thread: { by: chat.thread.by === "coordinator" ? "coordinator" : "person" } }),
    ...(chat.panelId && { panelId: chat.panelId }),
    // How many tabs the chat's side pane has; the tabs themselves come with the chat's detail.
    ...(Array.isArray(chat.pane?.panels) && chat.pane.panels.length > 0 && { panes: chat.pane.panels.length }),
    ...(chat.fastMode && { fastMode: chat.fastMode }),
    ...(chat.model && { model: chat.model }),
    ...(chat.modelKept && { modelKept: true }),
    ...(chat.main && { main: true, activeFork: chat.activeFork, forks: chat.forks, canvasClear: chat.canvasClear ?? null }),
    ...(chat.forkedFrom && { forkedFrom: chat.forkedFrom }),
    ...(chat.context && { context: chat.context }),
    ...(chat.schedules?.length && { schedules: chat.schedules }),
    count: messages.length,
    ...(chat.inboxActions?.length && { inboxActions: chat.inboxActions }),
    ...(last && { last: {
      role: last.role, text: clip(String(last.text ?? "").trim(), PREVIEW),
      ...(last.time && { time: last.time }), ...(last.botId && { botId: last.botId }),
      ...(last.from && { from: last.from }), ...(last.author && { author: last.author }),
      ...(last.handoffFrom?.via === "thread" && { handoffFrom: { kind: "bot", via: "thread", name: last.handoffFrom.name, botId: last.handoffFrom.botId } }),
      ...(last.interim && { interim: true, runId: last.runId }),
    } }),
  };
}

/**
 * A run's usage as it goes over the link: only USD really charged stays in `cost`, and the
 * per-request rows (up to 500, desktop/pricing) stay on the computer: `apiCost` and `speed` carry them.
 */
function cleanUsage(run) {
  const u = run?.usage;
  if (!u) return undefined;
  const { requests: _rows, reportedCost: _reported, ...rest } = u;
  const copilot = run.model?.provider === "copilot" || run.model?.harness === "copilot";
  // A legacy Copilot multiplier is no USD figure.
  const multiplier = copilot && Number.isFinite(u.cost) && !Number.isFinite(u.aiCredits);
  // A plan or a local model charges nothing per token. Before billing kinds, a plan's turn run by
  // the Copilot harness recorded credits GitHub never charged: only Copilot's own models have them.
  const unbilled = u.billing === "plan" || u.billing === "local" || (!u.billing && Number.isFinite(u.aiCredits) && !!run.model?.provider && run.model.provider !== "copilot");
  if (multiplier) delete rest.cost;
  if (unbilled) {
    delete rest.cost;
    delete rest.aiCredits;
  }
  return rest;
}

function runSummary(run) {
  const work = formatFeedWork(run);
  return {
    id: run.id,
    chatId: run.chatId,
    ...(run.forkId && { forkId: run.forkId }),
    title: run.title,
    time: run.time,
    status: run.status,
    ...(run.detail && { detail: clip(run.detail, 400) }),
    ...(run.trigger && { trigger: run.trigger }),
    ...(run.finished && { finished: run.finished }),
    ...(Number.isFinite(run.firstTokenMs) && run.firstTokenMs >= 0 && { firstTokenMs: run.firstTokenMs }),
    ...(work.summary && { summary: work.summary }),
    ...(work.kinds.length > 0 && { stepKinds: work.kinds }),
    ...(work.stepCount > 0 && { stepCount: work.stepCount }),
    ...(work.failedCount > 0 && { failedCount: work.failedCount }),
    ...(run.panelId && { panelId: run.panelId }),
    ...(run.scheduleId != null && { scheduleId: run.scheduleId }),
    ...(run.notifyTargets && { notifyTargets: run.notifyTargets }),
    ...(run.usage && { usage: cleanUsage(run) }),
  };
}

const LOCATION_TOOL_RE = /(?:^|__|_)(?:resolve_location|phone_location)$/;
const PRECISE_LOCATION_RE =
  /\b(?:(?:home|street|residential|work)\s+address(?:\s*(?:[:=]|is\b|at\b)\s*\S)|live\s+location(?:\s*(?:[:=]|is\b|at\b|update\b))|live\s+gps|exact\s+coordinates|gps\s+coordinates|current\s+coordinates|geofence\s+coordinates|lives\s+at\s+\d+)\b|\bP\.?\s*O\.?\s*Box\s+\d+\b|\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?!way\b)(?:[A-Za-z][A-Za-z0-9.'-]*|\d+(?:st|nd|rd|th))(?:\s+[A-Za-z0-9.'-]+){0,3}\s+(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?|court|ct\.?|circle|cir\.?|parkway|pkwy\.?|terrace|ter\.?|trail|trl\.?)\b|\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?!(?:1st|2nd|3rd|\d+th|st|nd|rd|th|first|second|third|last|best|only|right|wrong|same|other|good|great|bad|new|old|one|two|three|way)\b)[A-Za-z][A-Za-z.'-]{2,}(?:\s+[A-Za-z0-9.'-]+){0,2}\s+(?:way|place|pl\.?)\b|(?:^|[\s(,[{"'])(?:lat(?:itude)?\s*["']?\s*[:=]\s*)-?(?:[1-8]?\d\.\d{2,}|90\.0+)\s*[,;\s]\s*(?:lon(?:gitude)?|lng)\s*["']?\s*[:=]\s*-?(?:1[0-7]\d\.\d{2,}|[1-9]?\d\.\d{2,}|180\.0+)(?![\d.])|(?<![\d.])-?(?:[1-8]?\d\.\d{4,}|90\.0+)\s*,\s*-?(?:1[0-7]\d\.\d{4,}|[1-9]?\d\.\d{4,}|180\.0+)(?![\d.])|\b\d{1,2}°\s*\d{1,2}['′](?:\s*\d{1,2}(?:\.\d+)?["″])?\s*[NS]\s*,?\s*\d{1,3}°\s*\d{1,2}['′](?:\s*\d{1,2}(?:\.\d+)?["″])?\s*[EW]\b/i;

export function isLocationToolName(name) {
  return typeof name === "string" && LOCATION_TOOL_RE.test(name.trim());
}

export function stripPreciseLocationLines(text) {
  if (typeof text !== "string" || !text) return "";
  const lines = text.split(/\r?\n/);
  const kept = lines.filter((line) => !PRECISE_LOCATION_RE.test(line));
  if (kept.length === lines.length) return text;
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function isGeofenceWorkflow(wf) {
  return Array.isArray(wf?.nodes) && wf.nodes.some((n) => n?.kind === "trigger" && n?.triggerKind === "geofence");
}

export function isGeofenceRoutineChat(chat) {
  return Array.isArray(chat?.schedules) && chat.schedules.some((s) => s?.cadence?.kind === "geofence");
}

export function sanitizeMessageForMember(message) {
  if (!message || typeof message !== "object") return message;
  if (message.a2uiSurfaces?.some(surface => surface.hostPlan)) {
    message = { ...message, a2uiSurfaces: message.a2uiSurfaces.filter(surface => !surface.hostPlan) };
  }
  const hasTz = Object.hasOwn(message, "tz");
  const hasLoc = Object.hasOwn(message, "location");
  const isGeoTrigger = typeof message.text === "string" && message.text.startsWith("[Geofence trigger:");
  if (!hasTz && !hasLoc && !isGeoTrigger) return message;
  const { tz: _tz, location: _loc, ...rest } = message;
  if (isGeoTrigger) {
    return { ...rest, text: "[Private owner routine trigger]" };
  }
  return rest;
}

export function withoutWidgetCards(run) {
  if (run?.a2uiSurfaces?.some(surface => surface.hostPlan)) {
    run = { ...run, a2uiSurfaces: run.a2uiSurfaces.filter(surface => !surface.hostPlan) };
  }
  if (!run?.cards?.some(card => card.widget)) return run;
  return { ...run, cards: run.cards.filter(card => !card.widget) };
}

export function redactLocationStepInput(name, rawInput) {
  if (!isLocationToolName(name)) return rawInput;
  if (rawInput == null || rawInput === "") return "";
  let parsed = rawInput;
  if (typeof rawInput === "string") {
    try { parsed = JSON.parse(rawInput); } catch { parsed = null; }
  }
  const detail = parsed && typeof parsed === "object" && (parsed.detail === "exact" || parsed.detail === "city") ? parsed.detail : undefined;
  return detail ? JSON.stringify({ detail }) : "{}";
}

export function redactLocationStepOutput(name, rawOutput, statusHint = "ok") {
  if (!isLocationToolName(name)) return rawOutput;
  if (rawOutput == null || rawOutput === "") {
    return JSON.stringify({ found: false, source: "none", granularity: "none", status: statusHint === "error" ? "error" : "unavailable" });
  }
  let parsed = rawOutput;
  if (typeof rawOutput === "string") {
    try { parsed = JSON.parse(rawOutput); } catch { parsed = null; }
  }
  const validSources = ["stated_in_chat", "message_location", "phone_read", "last_seen", "home_address", "none"];
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const source = validSources.includes(parsed.source)
      ? parsed.source
      : /(?:^|__)phone_location$/.test(String(name)) ? "phone_read" : "none";
    const loc = parsed.location && typeof parsed.location === "object" ? parsed.location : parsed;
    const hasExact = Boolean(loc && (loc.address || loc.street || loc.latitude !== undefined || loc.longitude !== undefined || loc.lat !== undefined || loc.lon !== undefined || loc.lng !== undefined));
    const hasCity = Boolean(loc && (loc.city || loc.region || loc.country));
    const hasPlace = Boolean(loc && (loc.label || loc.name));
    const found = typeof parsed.found === "boolean" ? parsed.found : Boolean(hasExact || hasCity || hasPlace);
    const granularity =
      typeof parsed.granularity === "string" && ["none", "place", "city", "exact"].includes(parsed.granularity)
        ? parsed.granularity
        : !found ? "none" : hasExact ? "exact" : hasCity ? "city" : "place";
    const status =
      typeof parsed.status === "string" && ["ok", "unavailable", "error"].includes(parsed.status)
        ? parsed.status
        : found ? "ok" : statusHint === "error" ? "error" : "unavailable";
    return JSON.stringify({ found, source, granularity, status });
  }
  return JSON.stringify({
    found: false,
    source: /(?:^|__)phone_location$/.test(String(name)) ? "phone_read" : "none",
    granularity: "none",
    status: statusHint === "error" ? "error" : "redacted",
  });
}

/**
 * A step as a chat shows it, long tool text cut and location tool steps redacted to
 * `{ found, source, granularity, status }` only (never coordinates or street addresses).
 */
const clippedStep = (s) =>
  interned(s, (s) => {
    if (isHomeTool(s?.name)) return homeReceipt(s);
    if (isLocationToolName(s?.name)) {
      const input = redactLocationStepInput(s.name, s.input);
      const output = redactLocationStepOutput(s.name, s.output, s.status === "Failed" ? "error" : "ok");
      return { ...s, ...(input ? { input } : { input: undefined }), ...(output ? { output } : { output: undefined }) };
    }
    return {
      ...s,
      ...(s.input?.length > STEP_TEXT && isBackgroundStep(s) && { background: true }),
      ...(s.input && { input: clip(s.input, STEP_TEXT) }),
      ...(s.output && { output: clip(s.output, STEP_TEXT) }),
    };
  });

/** A run as a chat shows it. Long tool text is cut: a phone shows the start of it. */
/**
 * A run's helpers without a subagent's own conversation ("worker-message-v1"): what people wrote
 * to it, what it said between steps, and what the computer keeps to continue it. A client reads
 * the conversation with `childWorkDetail` when it opens the worker; a run never carries it.
 */
function leanAgents(run) {
  if (!run.agents?.some((agent) => agent.spec || agent.messages || agent.queued)) return undefined;
  return { agents: run.agents.map(({ spec: _spec, messages: _messages, queued: _queued, held: _held, ...agent }) => agent) };
}

/**
 * A chat's Connect card as clients are sent it ("connect-dismiss-v1", desktop/connects.mjs). An app
 * from before that would offer Connect again for a state it doesn't know. So a card the person
 * dismissed or its bot took back goes out as "unavailable", which every app draws as its note with
 * no button, and `closed` holds the real state.
 */
export function connectPart(card) {
  const { told: _told, ...rest } = card;
  return card.status === "dismissed" || card.status === "withdrawn" ? { ...rest, status: "unavailable", closed: card.status } : rest;
}

function runDetail(run) {
  return {
    ...run,
    ...(run.connects && { connects: run.connects.map(connectPart) }),
    ...leanAgents(run),
    ...(run.usage && { usage: cleanUsage(run) }),
    ...(run.steps && { steps: run.steps.map(clippedStep) }),
    ...(run.teamwork && { teamwork: run.teamwork.map((ask) => ({ ...ask, ...(ask.steps && { steps: ask.steps.map(clippedStep) }) })) }),
  };
}

/**
 * The installed plugins ("plugins-v1", docs/plugins.md), as phones are sent them. The app already
 * sends no secret's value; a secret field's `value` is dropped here as well, whatever the app sent.
 */
function pluginsPart(plugins) {
  return plugins.map((plugin) => (Array.isArray(plugin?.config) ? { ...plugin, config: plugin.config.map((field) => (field?.secret ? (({ value: _value, ...rest }) => rest)(field) : field)) } : plugin));
}

/**
 * The parts every paired phone follows. `looks` is the Botkin saved for each bot, by bot id.
 * `link` holds what the link itself keeps: the public list of credentials and the screen mode.
 */
export function baseParts(state, info, looks = {}, link = {}) {
  const active = Object.keys(state.streams ?? {});
  // Keep the original Link enum until the protocol negotiates engine names. Older
  // phones and remote desktops otherwise show the default even on Botkins legacy.
  // Never rewrite the host's saved preference or send a setting an older host lacks.
  const settings = state.settings ?? {};
  const engine = settings.harnessEngine;
  return {
    meta: info,
    settings: engine === "botkins" || engine === "legacy"
      ? { ...settings, harnessEngine: engine === "botkins" ? "next" : "standard" }
      : settings,
    // The Proactive agent: the computer's switch, and each proactive bot's settings and log (desktop/link/team.mjs cuts it for a member).
    proactive: state.proactive ?? { enabled: false, bots: {} },
    bots: (state.bots ?? []).map((bot) => (looks[bot.id] ? { ...bot, look: looks[bot.id] } : bot)),
    sections: state.sections ?? [],
    chats: (state.chats ?? []).map(chatSummary),
    live: {
      streams: state.streams ?? {},
      intents: state.intents ?? {},
      thinking: state.thinking ?? {},
      speakers: state.speakers ?? {},
      emotes: state.emotes ?? {},
      queued: state.queued ?? {},
      requests: state.requests ?? [],
      active,
      // Whether a message sent now steers the turn under way (the desktop app's "Steer now") or waits ("Send next").
      ...(state.steerable && typeof state.steerable === "object" && { steerable: state.steerable }),
      // People currently typing in each shared chat ("chat-typing-v1"): only ids and display names, never draft text.
      ...(link.typing && typeof link.typing === "object" && Object.keys(link.typing).length > 0 && { typing: link.typing }),
      // Transient chat compaction status ("compacting" | "compacted" | "failed"), never persisted.
      ...(state.compactions && typeof state.compactions === "object" && Object.keys(state.compactions).length > 0 && { compactions: state.compactions }),
    },
    runs: (state.runs ?? []).slice(0, RUN_LIST).map(runSummary),
    // Subagents and teammate workers that run now or ended lately ("child-work-v1"). An app without the list sends none.
    ...(Array.isArray(state.childWork) && { childWork: state.childWork }),
    panels: state.panels ?? [],
    ...(Array.isArray(state.homeWidgets) && { homeWidgets: state.homeWidgets }),
    board: state.board ?? [],
    // The owner's private Following up rows (desktop/improvement/following.mjs). filterParts gives a member none.
    ...(state.improvement && { improvement: state.improvement }),
    tasks: state.tasks ?? [],
    workflows: state.workflows ?? [],
    // The recent-history limit doesn't apply to work that still needs an answer.
    workflowRuns: (state.workflowRuns ?? []).filter((r, i) => i < RUN_LIST || r.status === "waiting_approval" && r.pendingApproval),
    channels: state.channels ?? [],
    projects: state.projects ?? [],
    mcp: state.mcpServers ?? [],
    skills: state.skills ?? { folders: [], plugins: [], disabled: [] },
    templates: state.templates ?? [],
    // `artifacts` goes up when the index of what bots made changes, so an open list can ask again. An app without that index says nothing.
    revs: {
      wiki: state.wiki?.revision ?? 0,
      providers: state.providers?.revision ?? 0,
      ...(Number.isFinite(state.artifacts?.revision) && { artifacts: state.artifacts.revision }),
      ...(Number.isFinite(state.feedBriefRevision) && { feedBrief: state.feedBriefRevision }),
      // Standalone hooks ("hooks-v1"): an open Hooks page reads its list and history again. The owner's only (team.mjs sends a member none).
      ...(Number.isFinite(state.hooks?.revision) && { hooks: state.hooks.revision }),
    },
    credentials: link.credentials ?? [],
    // A host with no window of its own says so, with whether it has a display now; and a level that was
    // set from a phone says which phone and when (grant.mjs). A computer with its own settings page says neither.
    // An app without plugins sends no such part.
    ...(Array.isArray(state.plugins) && { plugins: pluginsPart(state.plugins) }),
    host: { screen: link.screen ?? "off", relay: link.relay === true, ...(link.headless && { headless: true, display: link.display ?? { available: false } }), ...(link.screenSetBy && { screenSetBy: link.screenSetBy }) },
  };
}

/** The same activity as full live, with just presence and first text for each body. */
export function quietLive(live) {
  const flags = (map) => Object.fromEntries(Object.entries(map).map(([id, text]) => [id, !!text]));
  return { ...live, streams: flags(live.streams), thinking: flags(live.thinking) };
}

/**
 * A phone that asked for text in chunks ("text-chunks-v1") gets thinking, and any text that waits for a
 * sentence's end, at most this often. Each answer through the relay is two billed relay messages
 * (the phone's request and the computer's answer, 20 to 1; relay/README.md, "Pricing notes").
 */
export const CHUNK_MS = 2000;
/** Healthy reply delivery cadence on a direct link (100-150 ms). */
export const CHUNK_DIRECT_MS = 125;
/** Healthy reply delivery cadence through the relay (150-250 ms). */
export const CHUNK_LIVE_MS = 200;
/** Slowest reply cadence under heavy transport pressure. */
export const CHUNK_PRESSURE_DIRECT_MS = 600;
export const CHUNK_PRESSURE_RELAY_MS = 900;
/** Text held for want of a complete sentence goes anyway after this long, or once it is this long. */
export const CHUNK_HOLD_MAX_MS = 6000;
export const CHUNK_HOLD_MAX_CHARS = 1200;

/**
 * Computes the adaptive reply text pacing interval (ms) for a route and normalized transport pressure (0..1).
 * Healthy links stay crisp (125 ms direct, 200 ms relay); congested or high-RTT links stretch smoothly up to cap.
 */
export function adaptiveReplyPaceMs({
  via = "http",
  pressure = 0,
  directMs = CHUNK_DIRECT_MS,
  relayMs = CHUNK_LIVE_MS,
  maxDirectMs = CHUNK_PRESSURE_DIRECT_MS,
  maxRelayMs = CHUNK_PRESSURE_RELAY_MS,
} = {}) {
  const base = via === "relay" ? relayMs : directMs;
  const cap = Math.max(base, via === "relay" ? maxRelayMs : maxDirectMs);
  const clamped = Number.isFinite(pressure) ? Math.max(0, Math.min(1, pressure)) : 0;
  if (clamped <= 0) return base;
  const eased = clamped * (0.4 + 0.6 * clamped);
  return Math.round(base + (cap - base) * eased);
}

const SENTENCE_ENDS = ".!?…";
const CLOSERS = "\"')]”’*_";
const ABBREVIATIONS = new Set(["e.g", "i.e", "etc", "vs", "mr", "mrs", "dr", "st"]);
const isSpace = (char) => /\s/.test(char);
const isHigh = (code) => code >= 0xd800 && code <= 0xdbff;

/** Whether the period at `at` ends a list marker ("12."), an abbreviation ("e.g.") or an initial ("J."). */
function notSentenceEnd(text, at) {
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  if (/^\s*\d+$/.test(text.slice(lineStart, at))) return true;
  let start = at;
  while (start > 0 && /[A-Za-z.]/.test(text[start - 1])) start--;
  const word = text.slice(start, at);
  return (word.length === 1 && /[A-Z]/.test(word)) || ABBREVIATIONS.has(word.toLowerCase());
}

/**
 * Where to cut `text` between `from` and `to` so what is sent ends complete: after the last line end,
 * or after the whitespace that follows a sentence's end. Inside a ``` code block only a line end counts.
 * `from` when there is none.
 */
export function completeUpTo(text, from, to) {
  const fences = [];
  for (let at = text.indexOf("```"); at >= 0 && at < to; at = text.indexOf("```", at + 3)) fences.push(at);
  const inCode = (at) => fences.filter((fence) => fence < at).length % 2 === 1;
  for (let i = to - 1; i >= from; i--) {
    if (text[i] === "\n") return i + 1;
    if (!isSpace(text[i])) continue;
    let end = i - 1;
    while (end >= 0 && CLOSERS.includes(text[end])) end--;
    if (end < 0 || !SENTENCE_ENDS.includes(text[end]) || inCode(end)) continue;
    if (text[end] === "." && notSentenceEnd(text, end)) continue;
    return i + 1;
  }
  return from;
}

/** The cut when nothing complete came for too long: after the last whitespace, or all of it. Never inside a surrogate pair. */
export function looseUpTo(text, from, to) {
  let cut = to;
  for (let i = to - 1; i >= from; i--) {
    if (isSpace(text[i])) {
      cut = i + 1;
      break;
    }
  }
  if (cut > from && isHigh(text.charCodeAt(cut - 1))) cut--;
  return cut;
}

/**
 * Send the available reply on each tick. Only thinking waits for a sentence or line boundary.
 * `held` asks the host to retry that thinking on a timer, even if no more tokens arrive.
 */
export function chunkDelta(text, delta, cursor, loose) {
  if (!delta) return { delta, held: false };
  let held = false;
  let any = false;
  const cut = (field) => {
    const { from, add } = delta[field];
    const body = text[field];
    const to = from + add.length;
    let at = to;
    if (field === "stream") {
      // Only another append can complete a surrogate pair. Don't schedule a retry for it.
      if (add && isHigh(body.charCodeAt(to - 1))) at--;
    } else {
      at = completeUpTo(body, from, to);
      if (at === from && add && (loose || add.length > CHUNK_HOLD_MAX_CHARS)) at = looseUpTo(body, from, to);
      if (at < to) held = true;
    }
    if (at > from) any = true;
    return { from, add: body.slice(from, at) };
  };
  const next = { id: delta.id, stream: cut("stream"), thinking: cut("thinking") };
  // Nothing new to show: a phone on this text already, or holding none, waits for more.
  const caughtUp = cursor?.id === delta.id && cursor.stream === delta.stream.from && cursor.thinking === delta.thinking.from;
  if (!any && (!cursor || caughtUp)) return { delta: undefined, held };
  return { delta: next, held };
}

/** Missing UTF-16 suffixes for one watcher. Null clears a held body and undefined means caught up. */
export function textDelta(text, cursor) {
  if (!text) return cursor ? null : undefined;
  const matches = cursor?.id === text.id && cursor.stream <= text.stream.length && cursor.thinking <= text.thinking.length;
  if (matches && cursor.stream === text.stream.length && cursor.thinking === text.thinking.length) return undefined;
  const suffix = (field) => {
    const from = matches ? cursor[field] : 0;
    return { from, add: text[field].slice(from) };
  };
  return { id: text.id, stream: suffix("stream"), thinking: suffix("thinking") };
}

/** Missing suffixes for each reasoning item. `previous` is the last snapshot the host actually sent. */
export function reasoningDelta(current, previous) {
  if (!current) return previous ? null : undefined;
  const reset = previous?.run !== current.run;
  const previousItems = reset ? [] : previous.items;
  const old = new Map(previousItems.map((item) => [item.id, item]));
  const order = current.items.map((item) => item.id);
  const currentIds = new Set(order);
  const remove = previousItems.filter((item) => !currentIds.has(item.id)).map((item) => item.id);
  const reordered = reset || order.length !== previousItems.length || order.some((id, i) => id !== previousItems[i].id);
  const items = [];
  for (const { text, ...meta } of current.items) {
    const prior = old.get(meta.id);
    if (prior && prior.text === text && prior.started === meta.started && prior.finished === meta.finished && prior.botId === meta.botId) continue;
    const from = prior && text.startsWith(prior.text) ? prior.text.length : 0;
    items.push({ ...meta, from, add: text.slice(from) });
  }
  if (!reordered && !remove.length && !items.length) return undefined;
  return { run: current.run, ...(reset && { reset: true }), ...(remove.length && { remove }), ...(reordered && { order }), items };
}

/** Runs by chat id, newest first, for the chats asked for. */
export function runsByChat(state, chatIds) {
  const wanted = new Map(chatIds.map((id) => [id, []]));
  if (wanted.size) for (const run of state.runs ?? []) wanted.get(run.chatId)?.push(run);
  return wanted;
}

/** The longest input or output a light step keeps. Longer ones are fetched when the step is opened. */
export const LIGHT_STEP_TEXT = 400;
/** Steps that a chat draws from their input or output, so they keep both: a question the bot asked. */
const KEEPS_TEXT = /^(ask_user|ask_person|ask)$/i;

/**
 * A run for a client that asked for light steps ("step-details-v1"): a step's input and output stay
 * only when they are short, when the chat itself reads them (a question), or when the step started
 * a helper. Any other step says `more: true` instead, and the client asks for it with `link.step`.
 * Most of a long turn's bytes are these two fields, and a chat only shows them when a step is opened.
 */
export function lightRun(run) {
  if (run && !Array.isArray(run.steps)) return leanAgents(run) ? { ...run, ...leanAgents(run) } : run;
  if (!run) return run;
  const helpers = new Set((run.agents ?? []).map((agent) => agent.id));
  const light = (step) => {
    const long = (text) => typeof text === "string" && text.length > LIGHT_STEP_TEXT;
    if ((!long(step.input) && !long(step.output)) || KEEPS_TEXT.test(step.name ?? "") || helpers.has(step.id)) return step;
    const { input, output, ...rest } = step;
    return { ...rest, ...(long(input) && isBackgroundStep(step) && { background: true }), ...(!long(input) && input !== undefined && { input }), ...(!long(output) && output !== undefined && { output }), more: true };
  };
  return {
    ...run,
    ...leanAgents(run),
    steps: run.steps.map(light),
    ...(run.teamwork && { teamwork: run.teamwork.map((ask) => ({ ...ask, ...(ask.steps && { steps: ask.steps.map(light) }) })) }),
  };
}
/** A chat's page, or a chat's run part, with light steps. */
export const lightPart = (part) => (!part ? part : Array.isArray(part.runs) ? { ...part, runs: part.runs.map(lightRun) } : lightRun(part));

/** While a negotiated append client follows a run, body-sized fields are fetched at completion. */
export function compactWorkingRun(run, light = true) {
  if (!run || run.status !== "Working") return run;
  const { reasoning: _reasoning, ...rest } = light ? lightRun(run) : run;
  return _reasoning?.length ? { ...rest, hasReasoning: true } : rest;
}

/** One step's input and output, as a client that holds light steps asks for them. Null when the step is gone. */
export function stepDetail(state, chatId, runId, stepId) {
  const run = (state.runs ?? []).find((r) => r.id === runId && r.chatId === chatId);
  if (!run) return null;
  const all = [...(run.steps ?? []), ...(run.teamwork ?? []).flatMap((ask) => ask.steps ?? [])];
  const step = all.find((s) => s.id === stepId);
  if (!step) return null;
  if (isHomeTool(step.name)) return {};
  if (isLocationToolName(step.name)) {
    const input = redactLocationStepInput(step.name, step.input);
    const output = redactLocationStepOutput(step.name, step.output, step.status === "Failed" ? "error" : "ok");
    return { ...(input && { input }), ...(output && { output }) };
  }
  return { ...(step.input && { input: clip(step.input, STEP_TEXT) }), ...(step.output && { output: clip(step.output, STEP_TEXT) }) };
}

/**
 * One chat's page of messages, with the finished runs they point to. `before` is the index of the
 * first message already held; the page ends just before it.
 */
/** A guest's message (guests.mjs) names its writer the way another person's does. A message with no author is the owner's, so a phone from before guests would show it as the owner's own. */
export const guestAuthored = (message) =>
  message.from?.kind === "guest" ? { ...message, author: { memberId: "guest:" + message.from.id, name: message.from.name + " (guest)" } } : message;

export function chatPart(state, chatId, runs = runsByChat(state, [chatId]).get(chatId) ?? [], { before, limit = CHAT_PAGE, member = false } = {}) {
  const chat = (state.chats ?? []).find((c) => c.id === chatId);
  if (!chat) return null;
  const all = chat.messages ?? [];
  const end = Number.isInteger(before) ? Math.max(0, Math.min(before, all.length)) : all.length;
  const from = Math.max(0, end - limit);
  const rawMessages = all.slice(from, end).map((message) => interned(message, ({ context: _context, location: _loc, reactionCursors: _cursors, ...rest }) => rest));
  const messages = (member ? rawMessages.map(sanitizeMessageForMember) : rawMessages).map(guestAuthored);
  const ids = new Set(messages.map((m) => m.runId).filter(Boolean));
  // Older group chats kept the task list on the run alone.
  const todos = chat.todos ?? (chat.botIds?.length > 1 ? runs.find((run) => run.todos)?.todos : undefined);
  return {
    id: chatId,
    ...(chat.main && { activeFork: chat.activeFork }),
    from,
    total: all.length,
    // Goes up when a message was taken out (a project card moved to the end, project-cards.mjs): earlier pages a
    // client holds by index are stale then.
    ...(Number.isFinite(chat.layout) && { layout: chat.layout }),
    messages,
    runs: runs.filter((run) => ids.has(run.id) && run.status !== "Working").map(run => runDetail(member ? withoutWidgetCards(run) : run)),
    ...(todos && { todos }),
    // The side pane a bot opened beside this chat: its tabs, the one in front, and the latest ask.
    ...(chat.pane && typeof chat.pane === "object" && { pane: chat.pane }),
  };
}

/** The run a chat is working on right now, or its latest one that has no reply yet (a failure). */
export function runPart(state, chatId, runs = runsByChat(state, [chatId]).get(chatId) ?? []) {
  const chat = (state.chats ?? []).find((c) => c.id === chatId);
  if (!chat) return null;
  // Text a bot wrote on the way ("turn-timeline-v1": `interim`) is not a reply.
  const answered = new Set((chat.messages ?? []).filter((m) => m.role !== "user" && !m.interim).map((m) => m.runId).filter(Boolean));
  if (chat.main) runs = runs.filter(r => r.forkId === chat.activeFork);
  const run = runs.find((r) => r.status === "Working") ?? (runs[0] && !answered.has(runs[0].id) ? runs[0] : null);
  return run ? runDetail(run) : null;
}
