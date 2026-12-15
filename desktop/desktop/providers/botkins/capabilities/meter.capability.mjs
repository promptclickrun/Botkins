import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineCapability } from './index.mjs';
import { Pricer, parseRateTable, shippedTable } from '../../../pricing/index.mjs';
import { computeCacheWindowRow, meterCacheText, stateFromRow } from '../../../cache-windows.mjs';

// The model meter (Botkins harness only): after each tool round the model reads one line about the
// turn at the end of the newest tool result it is sent:
//   [meter] context 76k/200k (38%) · turn 4 requests · 80.4k in (92% cached) · 2.0k out · $0.08 API · chat $1.94 · 1m12s
//
// It is added in the `context` hook, which changes only what goes to the model for that request:
// the session's own messages (its file), the transcript the person sees and the run's steps never
// hold it. A line, once sent, is remembered by its tool call and sent again with the same result on
// every later request of the session, so what was sent before stays byte-identical and the prompt
// cache's prefix is kept. Nothing earlier is ever changed or taken away. With the meter off no new
// line is added; the ones already sent stay, for the same reason.
//
// The lines are kept in a file beside the session's own (`<session file>.meter.json`, METER_FILE),
// not only with the session object: the pool lets an idle session go after fifteen minutes and
// Botkins restarts, and the chat's next request would otherwise send every earlier result without
// its line, so the model's cache of the conversation would be lost from the first tool round on.
// A one-off session has no file and keeps none. The Botkins harness keeps its lines the same way, in
// harness/botkins-context.mjs.
//
// The turn's message carries `meter` = { on, chatApi, chatPriced, overrides? } from the workspace
// (Workspace.meterFor): whether Settings › General › Model meter is on for this model, the chat's API
// price before this turn, and the person's price overrides (settings.pricing.overrides).

// The spec's figures: "76k", "80.4k", "2.0k", "1.62M"; "$0.08", "$1.94", "$0.004".
const k = n => (n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 1 : 2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e5 || n % 1000 === 0 && n >= 1e4 ? 0 : 1) + 'k' : String(Math.round(n)));
const usd = v => (v < 0.01 ? '$' + v.toFixed(3) : v < 100 ? '$' + v.toFixed(2) : '$' + Math.round(v));
const time = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? s + 's' : Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0') + 's'; };
/** Most lines a session remembers. One whose tool result has left the context (compaction) is forgotten first. */
const KEEP = 2000;

/** What a session's meter lines file is named after its own file (pool.mjs deleteSession removes both). */
export const METER_FILE = '.meter.json';
/** How long a new line waits to be written (one comes with every tool round). */
const WRITE_MS = 10_000;

/** The file a session's lines are kept in, or null for a session with no file (a one-off). */
const linesFile = session => {
  const file = session?.agentSession?.sessionManager?.getSessionFile?.();
  return typeof file === 'string' && file ? file + METER_FILE : null;
};
/** A session's lines as its file holds them (toolCallId → line); empty with no file or a damaged one. */
export function readLines(file) {
  const lines = new Map();
  if (!file || !existsSync(file)) return lines;
  try {
    for (const pair of JSON.parse(readFileSync(file, 'utf8'))) if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') lines.set(pair[0], pair[1]);
  } catch {}
  return lines;
}
function writeLines(file, lines) {
  if (!file) return;
  // Whole or not at all (a temporary file, then a rename), and not flushed to the disk: the lines
  // are a hint that saves a cache, and a lost file costs one request's.
  const temp = file + '.' + process.pid + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify([...lines]), { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // Not kept this time (the folder is gone, the disk is full): the lines in memory still serve this session.
    try { rmSync(temp, { force: true }); } catch {}
  }
}

/** Whether the meter is on for a model: `setting` is "auto" | "on" | "off"; auto is on for a model marked frontier or with an xhigh or max thinking level. */
export function meterOn(setting, model) {
  if (setting === 'on') return true;
  if (setting === 'off') return false;
  const efforts = Array.isArray(model?.efforts) ? model.efforts : [];
  return model?.frontier === true || efforts.includes('xhigh') || efforts.includes('max');
}

/**
 * The meter's line from what the turn has used so far. `turn` = { requests, input, cacheRead,
 * cacheWrite, output, apiCost, priced, startedAt, context?, cache? }; `chat` = { apiCost, priced } before this turn.
 */
export function meterLine({ turn, chat, cache, now = Date.now() }) {
  const parts = [];
  const context = turn.context;
  if (context?.limit > 0) parts.push('context ' + k(context.current) + '/' + k(context.limit) + ' (' + Math.round((context.current / context.limit) * 100) + '%)');
  const cacheState = cache ?? turn.cache;
  if (cacheState) parts.push(meterCacheText(cacheState, now));
  parts.push('turn ' + turn.requests + (turn.requests === 1 ? ' request' : ' requests'));
  const input = turn.input + turn.cacheRead + turn.cacheWrite;
  parts.push(k(input) + ' in' + (input > 0 ? ' (' + Math.round((turn.cacheRead / input) * 100) + '% cached)' : ''));
  parts.push(k(turn.output) + ' out');
  parts.push(turn.priced === false ? '– API' : usd(turn.apiCost) + ' API');
  if (chat && chat.priced !== false && turn.priced !== false) parts.push('chat ' + usd((chat.apiCost || 0) + turn.apiCost));
  parts.push(time(now - turn.startedAt));
  return '[meter] ' + parts.join(' · ');
}

/** Updates the live in-turn cache window state on `meter` after one model step finishes. */
export function advanceMeterCache(meter, { provider, model, harness, api, cacheRetention, ttlRequestedMs, input, cacheRead, cacheWrite, cacheWrite1h, seed, now = Date.now() }) {
  if (!meter) return null;
  if (!meter._prevCacheRow && seed && typeof seed === 'object' && seed.status && seed.status !== 'unknown') {
    meter._prevCacheRow = {
      event_kind: seed.status === 'broken' ? 'break' : 'request',
      break_reason: seed.brokenReason ?? null,
      provider: seed.provider ?? provider ?? 'unknown',
      model: seed.model ?? model ?? 'unknown',
      ttl_observed: seed.ttlObserved ?? 'unknown',
      ttl_requested_ms: seed.ttlRequestedMs ?? null,
      expires_at: seed.expiresAt ?? null,
      estimated: seed.estimated ? 1 : 0,
      ttl_mismatch: seed.ttlMismatch ? 1 : 0,
    };
  }
  const computed = computeCacheWindowRow(
    {
      chatId: 'meter',
      runId: 'step-' + meter.requests,
      provider: provider ?? 'unknown',
      model: model ?? 'unknown',
      harness: harness ?? 'botkins',
      api: api ?? '',
      at: now,
      cacheRetention: cacheRetention ?? null,
      ttlRequestedMs,
      inputTokens: input || 0,
      readTokens: cacheRead || 0,
      writeTokens: cacheWrite || 0,
      write1hTokens: cacheWrite1h || 0,
    },
    meter._prevCacheRow ?? null,
  );
  meter._prevCacheRow = computed.row;
  meter.cache = stateFromRow(computed.row, { now });
  return meter.cache;
}

/** A tool result with the line at its end, as a new message: the given one is not changed. */
function withLine(message, line) {
  const content = Array.isArray(message.content) ? message.content : [];
  const tail = content.at(-1);
  const next = tail?.type === 'text' ? [...content.slice(0, -1), { ...tail, text: tail.text + '\n\n' + line }] : [...content, { type: 'text', text: line }];
  return { ...message, content: next };
}

/**
 * The messages to send: every tool result that was sent with a line gets it again, and, when `line`
 * is given and the newest message is a tool result without one, that result gets `line`. `lines` is
 * the session's memory (toolCallId → line), updated here. Null when nothing changes.
 */
export function withMeter(messages, lines, line) {
  const newest = messages.at(-1);
  if (line && newest?.role === 'toolResult' && newest.toolCallId && !lines.has(newest.toolCallId)) lines.set(newest.toolCallId, line);
  if (!lines.size) return null;
  const present = new Set();
  let changed = false;
  const out = messages.map(message => {
    if (message?.role !== 'toolResult' || !lines.has(message.toolCallId)) return message;
    present.add(message.toolCallId);
    changed = true;
    return withLine(message, lines.get(message.toolCallId));
  });
  // Forget the oldest lines whose results left the context, once there are many.
  if (lines.size > KEEP) for (const id of [...lines.keys()]) if (lines.size > KEEP && !present.has(id)) lines.delete(id);
  return changed ? out : null;
}

const pricers = new Map();
function tableFrom(pricesDir) {
  if (pricesDir) {
    try {
      const parsed = parseRateTable(JSON.parse(readFileSync(join(pricesDir, 'prices.json'), 'utf8')));
      if (parsed.size) return parsed;
    } catch {}
  }
  return shippedTable();
}
/** The API price of one request, with the person's overrides; null when unpriced. */
export function priceOf(request, overrides, pricesDir) {
  const key = (pricesDir ?? '') + '\n' + JSON.stringify(overrides ?? {});
  if (!pricers.has(key)) {
    if (pricers.size > 8) pricers.clear();
    pricers.set(key, new Pricer({ table: tableFrom(pricesDir), overrides }));
  }
  return pricers.get(key).cost(request);
}

/** The SDK hooks: count the turn's requests as they end, and add the line before each request that follows a tool round. */
export function meterHooks(pi, session) {
  pi.on('message_end', event => {
    const turn = session.turn;
    const u = event.message?.role === 'assistant' ? event.message.usage : null;
    if (!turn || !u) return;
    const m = (turn.meter ??= { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, apiCost: 0, priced: true, startedAt: turn.startedAt ?? Date.now() });
    m.requests++;
    m.input += u.input || 0;
    m.cacheRead += u.cacheRead || 0;
    m.cacheWrite += u.cacheWrite || 0;
    m.output += u.output || 0;
    const spec = turn.meterSpec;
    const cost = priceOf(
      {
        model: session.model?.model,
        resolvedModel: event.message.responseModel,
        input: u.input || 0,
        output: u.output || 0,
        cacheRead: u.cacheRead || 0,
        cacheWrite: u.cacheWrite || 0,
        cacheWrite1h: u.cacheWrite1h || 0,
        ...(spec?.speed && { speed: spec.speed }),
      },
      spec?.overrides,
      spec?.pricesDir,
    );
    if (cost === null) m.priced = false;
    else m.apiCost += cost;
    const limit = spec?.contextLimit || session.agentSession?.model?.contextWindow;
    if (limit) m.context = { current: u.contextTokens ?? (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) + (u.output || 0), limit };
    const agentModel = session.agentSession?.model;
    advanceMeterCache(m, {
      provider: spec?.provider ?? session.model?.provider ?? agentModel?.provider,
      model: session.model?.model ?? agentModel?.id,
      harness: 'botkins',
      api: agentModel?.api,
      cacheRetention: session.spec?.cacheRetention ?? spec?.cacheRetention ?? null,
      input: u.input || 0,
      cacheRead: u.cacheRead || 0,
      cacheWrite: u.cacheWrite || 0,
      cacheWrite1h: u.cacheWrite1h || 0,
      seed: spec?.cache,
    });
  });
  let timer = null;
  const write = () => {
    clearTimeout(timer);
    timer = null;
    if (session.meterLines) writeLines(linesFile(session), session.meterLines);
  };
  pi.on('context', event => {
    const turn = session.turn;
    const spec = turn?.meterSpec;
    // A session opened again for its chat (after an idle release, a restart) takes up the lines it sent before.
    const lines = (session.meterLines ??= readLines(linesFile(session)));
    const line = spec?.on && turn.meter ? meterLine({ turn: turn.meter, chat: { apiCost: spec.chatApi ?? 0, priced: spec.chatPriced !== false } }) : null;
    const newest = event.messages.at(-1);
    const fresh = line && newest?.role === 'toolResult' && newest.toolCallId && !lines.has(newest.toolCallId);
    const messages = withMeter(event.messages, lines, line);
    if (fresh && !timer) {
      timer = setTimeout(write, WRITE_MS);
      timer.unref?.();
    }
    if (messages) return { messages };
  });
  // The session is let go (idle, closed, the app stopping): what waits is written now.
  pi.on('session_shutdown', () => { if (timer) write(); });
}

export default defineCapability({ id: 'meter', extension(pi, ctx) { meterHooks(pi, ctx.session); } });
