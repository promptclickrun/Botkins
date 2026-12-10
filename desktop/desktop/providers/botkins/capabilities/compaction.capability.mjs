import { defineCapability } from './index.mjs';
import { microCompactionOptionsForWindow, planMicroCompaction } from '../micro-compaction.mjs';

function usageTokensOf(message) {
  const u = message?.usage;
  if (!u || typeof u !== 'object') return 0;
  return u.totalTokens || (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
}

/**
 * What a session's own file says of its past, for a session object made anew for its chat (the pool
 * lets an idle one go after fifteen minutes, and Botkins restarts): when it last heard from its
 * model or a tool (the newest entry that isn't the person's message), and how many tool results
 * came after its last sweep (its newest `context_edit`; Infinity when it never swept).
 */
export function sweepHistory(sessionManager) {
  let branch = [];
  try {
    branch = sessionManager?.getBranch?.() ?? [];
  } catch {}
  let lastActivityAt = 0;
  for (let i = branch.length - 1; i >= 0 && !lastActivityAt; i--) {
    const entry = branch[i];
    if (entry?.type === 'message' && entry.message?.role === 'user') continue;
    const at = Date.parse(entry?.timestamp ?? '');
    if (Number.isFinite(at)) lastActivityAt = at;
  }
  const swept = branch.findLastIndex(entry => entry?.type === 'context_edit');
  const turnsSinceSweep = swept < 0 ? Infinity : branch.slice(swept + 1).filter(entry => entry?.type === 'message' && entry.message?.role === 'toolResult').length;
  return { lastActivityAt, turnsSinceSweep };
}

/**
 * Installs Claude Code–style micro-compaction on a Pi extension API.
 * Uses Pi's native `turn_end` and `agent_before_settle` boundary hooks to append persisted
 * `context_edit` entries in cache-safe batches (on cold-cache turns or high-water thresholds).
 *
 * The cleared results are in the session's file. When it last ran and how long ago it swept are
 * taken from that file too (sweepHistory) the first time a session object runs: one made anew for
 * its chat would otherwise count no pause as a cold cache (with the longer cache, never: the idle
 * session is let go long before the cache ends) and would clear a second batch at once, rewriting
 * a conversation the model still has cached.
 */
export function registerMicroCompaction(pi, { cacheRetention = () => 'short', compaction = () => undefined, contextWindow = () => undefined, options = {} } = {}) {
  let lastActivityAt = 0;
  let idleForNextRun = 0;
  let lastUsageTokens = 0;
  let turnsSinceSweep = Infinity;
  let sweptColdThisRun = false;
  let restored = false;

  pi.on('before_agent_start', (_event, ctx) => {
    if (!restored) {
      restored = true;
      const past = sweepHistory(ctx?.sessionManager);
      if (!(lastActivityAt > 0)) lastActivityAt = past.lastActivityAt;
      if (turnsSinceSweep === Infinity) turnsSinceSweep = past.turnsSinceSweep;
    }
    const now = Date.now();
    idleForNextRun = lastActivityAt > 0 ? Math.max(0, now - lastActivityAt) : 0;
    sweptColdThisRun = false;
  });

  const maybeSweep = (event, { allowCold = false } = {}) => {
    if (event.outcome === 'aborted') return undefined;
    const contextEntries = event.context?.contextEntries;
    if (!Array.isArray(contextEntries) || contextEntries.length === 0) return undefined;

    const idleMs = allowCold && !sweptColdThisRun ? idleForNextRun : 0;
    const windowSize = typeof contextWindow === 'function' ? contextWindow() : contextWindow;
    const compCfg = typeof compaction === 'function' ? compaction() : compaction;
    const dynamicOptions = Number.isFinite(windowSize) && windowSize > 0
      ? microCompactionOptionsForWindow(windowSize, compCfg ?? {})
      : {};
    const plan = planMicroCompaction({
      contextEntries,
      lastUsageTokens,
      idleMs,
      cacheRetention: typeof cacheRetention === 'function' ? cacheRetention() : cacheRetention,
      turnsSinceLastSweep: turnsSinceSweep,
      options: { ...dynamicOptions, ...options },
    });
    if (plan.drafts.length === 0) return undefined;
    turnsSinceSweep = 0;
    if (plan.reason === 'cache_cold') sweptColdThisRun = true;
    // Lower our cached usage estimate so we don't immediately re-trigger before the next provider usage arrives.
    lastUsageTokens = Math.max(0, lastUsageTokens - plan.reclaimedTokens);
    return { entries: [...(event.entries ?? []), ...plan.drafts] };
  };

  pi.on('turn_end', event => {
    lastActivityAt = Date.now();
    const used = usageTokensOf(event.message);
    if (used > 0) lastUsageTokens = used;
    turnsSinceSweep += (event.toolResults?.length || 1);
    return maybeSweep(event, { allowCold: true });
  });

  pi.on('agent_before_settle', event => {
    lastActivityAt = Date.now();
    return maybeSweep(event, { allowCold: true });
  });
}

export default defineCapability({
  id: 'compaction',
  events: { compaction_end: () => [{ type: 'session.compaction_complete', data: {} }] },
  extension(pi, ctx) {
    registerMicroCompaction(pi, {
      cacheRetention: () => ctx?.turn?.cacheRetention ?? 'short',
      compaction: () => ctx?.turn?.compaction,
      contextWindow: () => ctx?.session?.agentSession?.model?.contextWindow,
    });
  },
});
