// Claude Code–style micro-compaction & cache-safe old tool-result pruning for the Botkins harness.
//
// Why this exists:
//   On 1M-context models (Opus 1M, Gemini 983k), Pi's default auto-compaction threshold
//   (contextWindow - 16,384 = ~984k) almost never triggers, so every read, bash output, diff,
//   search result, and re-read stays verbatim in the conversation until sessions hit 500k–782k+.
//
// How it stays cache-safe:
//   Mutating a historical toolResult on *every* turn busts the prompt cache on every turn (a
//   sliding window shifts the cache boundary every request). Instead, micro-compaction is
//   event-driven and append-only in Pi's `SessionManager` via `context_edit` entries, firing ONLY:
//     1. When the estimated prompt size crosses a high-water trigger (`triggerTokens`), OR
//     2. When the user starts a new turn after an idle gap past the prompt cache TTL
//        (`cacheTtlMs`, default 5 minutes for standard caches / 60 minutes for `long`), where the
//        provider cache is already cold so pruning is completely free.
//   Once triggered, it clears ALL eligible old tool results outside the protected recent tail in
//   ONE batch, replacing each with a short, informative stub (`[Old <tool> output cleared: ...]`)
//   and leaving the newest `keepRecentToolResults` results untouched. Because `context_edit`
//   entries are persisted to the session branch, the pruned prefix stays byte-identical on every
//   subsequent turn until the next batch trigger, so prompt cache hits recover immediately and
//   stay ~95–99%.
//
// What gets pruned (and what is protected):
//   - Protected: the most recent `keepRecentToolResults` tool results (default 6), any small
//     result under `minPruneChars` (default 1,500 chars), any tool result already cleared, and
//     error results from the recent window.
//   - Targeted first:
//       * Duplicate `read` calls for the same file path (only the newest read of that file is
//         kept verbatim; older reads of the same file are superseded).
//       * Large old tool results (`read`, `bash`, `grep`, `find`, `ls`, `task_list`, `note_list`,
//         `workflow_get`, `node_exec`, MCP/Composio search dumps, etc.).
//   - Every stub preserves the tool name, target (path/command), original size, and any spill file
//     path so the model knows what it already saw and can re-read a slice if needed.

export const MICRO_COMPACT_DEFAULTS = Object.freeze({
  /** High-water context token count that triggers a batch micro-compaction while cache is warm. */
  triggerTokens: 160_000,
  /** Target token count after a batch sweep (we keep pruning eligible old results until below this). */
  targetTokens: 90_000,
  /** Minimum tokens a sweep must reclaim to justify one cache rewrite when the cache is warm. */
  minSavingsTokens: 20_000,
  /** Number of newest tool results always kept verbatim. */
  keepRecentToolResults: 6,
  /** Minimum character size of a tool result before it is eligible for pruning. */
  minPruneChars: 1_500,
  /** Minimum characters for a superseded duplicate `read` to be pruned even earlier. */
  minDuplicateReadChars: 600,
  /** Idle gap after which a standard prompt cache is assumed expired (free prune opportunity). */
  shortCacheTtlMs: 5 * 60 * 1000,
  /** Idle gap for `cacheRetention: "long"` (Anthropic 1h extended cache). */
  longCacheTtlMs: 60 * 60 * 1000,
  /** Cooldown (in tool-result entries added) between warm-cache sweeps so we never thrash. */
  minTurnsBetweenWarmSweeps: 12,
});

/** Auto-compaction defaults (% of context window): trigger at 50%, retain a 20% floor verbatim. */
export const AUTO_COMPACT_DEFAULT_TRIGGER_PCT = 50;
export const AUTO_COMPACT_DEFAULT_KEEP_PCT = 20;

export const CLEARED_MARKER = "[Micro-compacted ";

/**
 * Computes Pi `SettingsManager` compaction settings for a model's context window from the user's
 * percentage preferences (`triggerPercent`, default 50%; `keepPercent`, default 20%).
 *
 * Pi triggers auto-compaction when `contextTokens > contextWindow - reserveTokens`, and preserves
 * `keepRecentTokens` of recent conversation verbatim before summarizing older turns.
 */
export function compactionSettingsForWindow(contextWindow, { triggerPercent = AUTO_COMPACT_DEFAULT_TRIGGER_PCT, keepPercent = AUTO_COMPACT_DEFAULT_KEEP_PCT } = {}) {
  const defaultReserve = 16_384;
  const triggerPct = Number.isFinite(triggerPercent) ? Math.max(25, Math.min(95, triggerPercent)) : AUTO_COMPACT_DEFAULT_TRIGGER_PCT;
  const keepPct = Number.isFinite(keepPercent) ? Math.max(5, Math.min(triggerPct - 10, keepPercent)) : AUTO_COMPACT_DEFAULT_KEEP_PCT;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    return { enabled: true, reserveTokens: defaultReserve, keepRecentTokens: 20_000 };
  }
  const desiredTrigger = Math.max(16_384, Math.floor((contextWindow * triggerPct) / 100));
  const reserveTokens = Math.max(defaultReserve, contextWindow - desiredTrigger);
  const keepRecentTokens = Math.max(4_000, Math.min(desiredTrigger - 4_000, Math.floor((contextWindow * keepPct) / 100)));
  return { enabled: true, reserveTokens, keepRecentTokens };
}

/**
 * Derives cache-safe micro-compaction token bounds for a model window and user compaction percentages.
 * Micro-compaction starts pruning stale tool outputs slightly before full auto-compaction (~70% of
 * the trigger point) and aims down toward the user's retention floor so routine tool loops shed
 * bloat before needing a full LLM summary.
 */
export function microCompactionOptionsForWindow(contextWindow, { triggerPercent = AUTO_COMPACT_DEFAULT_TRIGGER_PCT, keepPercent = AUTO_COMPACT_DEFAULT_KEEP_PCT } = {}) {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return {};
  const triggerPct = Number.isFinite(triggerPercent) ? Math.max(25, Math.min(95, triggerPercent)) : AUTO_COMPACT_DEFAULT_TRIGGER_PCT;
  const keepPct = Number.isFinite(keepPercent) ? Math.max(5, Math.min(triggerPct - 10, keepPercent)) : AUTO_COMPACT_DEFAULT_KEEP_PCT;
  const autoTrigger = Math.floor((contextWindow * triggerPct) / 100);
  const floorTokens = Math.floor((contextWindow * keepPct) / 100);
  // Start micro-compaction at 70% of the auto-compaction trigger (capped at 160k on 1M windows
  // when trigger is 50%, or scales cleanly up/down with the user's chosen threshold).
  const triggerTokens = Math.max(32_000, Math.min(Math.floor(autoTrigger * 0.7), Math.max(160_000, Math.floor(autoTrigger * 0.5))));
  const targetTokens = Math.max(16_000, Math.min(triggerTokens - 16_000, Math.max(floorTokens, Math.floor(triggerTokens * 0.55))));
  const minSavingsTokens = Math.max(8_000, Math.min(20_000, Math.floor((triggerTokens - targetTokens) * 0.35)));
  return { triggerTokens, targetTokens, minSavingsTokens };
}

function textLengthOfContent(content) {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") total += part.text.length;
    else if (part.type === "image") total += 4_800; // ~1,200 tokens
  }
  return total;
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
}

function isAlreadyCleared(content) {
  const text = textOfContent(content);
  return text.startsWith(CLEARED_MARKER);
}

/** Extracts a concise human/model-readable hint for a tool call so the cleared stub stays useful. */
function describeCallTarget(toolName, args, resultText) {
  const a = args && typeof args === "object" ? args : {};
  if (toolName === "read" && typeof a.path === "string") {
    const range = a.offset || a.limit ? ` (offset=${a.offset ?? 1}${a.limit ? `, limit=${a.limit}` : ""})` : "";
    return `${a.path}${range}`;
  }
  if (toolName === "bash" && typeof a.command === "string") {
    const cmd = a.command.replace(/\s+/g, " ").trim().slice(0, 90);
    const spill = /Full output(?:\s+saved to)?:\s*([^\s\])]+)/i.exec(resultText)?.[1];
    return spill ? `\`${cmd}\`, full output at ${spill}` : `\`${cmd}\``;
  }
  if ((toolName === "grep" || toolName === "find") && typeof a.pattern === "string") {
    const where = typeof a.path === "string" ? ` in ${a.path}` : "";
    return `pattern ${JSON.stringify(a.pattern)}${where}`;
  }
  if (toolName === "ls" && typeof a.path === "string") return a.path;
  if (toolName === "node_exec" && typeof a.command === "string") {
    return `\`${a.command.replace(/\s+/g, " ").trim().slice(0, 80)}\``;
  }
  return "";
}

function formatStub({ toolName, target, chars, reason }) {
  const approxTokens = Math.max(1, Math.round(chars / 3.5));
  const detail = target ? ` (${target})` : "";
  const suffix = reason === "duplicate_read"
    ? "Superseded by a newer read of this file."
    : "Re-run the tool or read the saved output file if you need these details again.";
  return `${CLEARED_MARKER}${toolName} output${detail}: ~${approxTokens.toLocaleString("en-US")} tokens cleared. ${suffix}]`;
}

/** Estimates total tokens across projected messages (chars/3.5, matching live Botkins session ratios). */
export function estimateProjectedTokens(contextEntries) {
  let chars = 0;
  for (const projected of contextEntries) {
    for (const msg of projected.messages ?? []) {
      if (!msg) continue;
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block) continue;
          if (block.type === "text" && typeof block.text === "string") chars += block.text.length;
          else if (block.type === "thinking" && typeof block.thinking === "string") chars += block.thinking.length;
          else if (block.type === "toolCall") chars += JSON.stringify(block.arguments ?? {}).length + String(block.name ?? "").length;
        }
      } else {
        chars += textLengthOfContent(msg.content);
      }
    }
  }
  return Math.ceil(chars / 3.5);
}

/**
 * Computes a cache-safe batch of `context_edit` drafts for Pi's `turn_end` / `agent_before_settle`
 * boundary hooks.
 *
 * Returns `{ drafts, reclaimedTokens, reason }` where `drafts` is `[]` when no sweep should run.
 */
export function planMicroCompaction({
  contextEntries,
  lastUsageTokens = 0,
  idleMs = 0,
  cacheRetention = "short",
  turnsSinceLastSweep = Infinity,
  options = {},
}) {
  const cfg = { ...MICRO_COMPACT_DEFAULTS, ...options };
  if (!Array.isArray(contextEntries) || contextEntries.length === 0) {
    return { drafts: [], reclaimedTokens: 0, reason: null };
  }

  const ttlMs = cacheRetention === "long" ? cfg.longCacheTtlMs : cfg.shortCacheTtlMs;
  const cacheCold = idleMs >= ttlMs;
  const estimatedTokens = estimateProjectedTokens(contextEntries);
  // Trust provider usage when present unless it's clearly stale compared to projected context.
  const currentTokens = lastUsageTokens > 0 ? Math.max(lastUsageTokens, estimatedTokens) : estimatedTokens;

  // Decide whether to run a sweep at all.
  const overTrigger = currentTokens >= cfg.triggerTokens;
  const warmAllowed = overTrigger && turnsSinceLastSweep >= cfg.minTurnsBetweenWarmSweeps;
  if (!cacheCold && !warmAllowed) {
    return { drafts: [], reclaimedTokens: 0, reason: null };
  }

  // Index toolCall arguments by toolCallId from assistant messages in the active projection.
  const callArgs = new Map();
  const toolEntries = [];
  for (let idx = 0; idx < contextEntries.length; idx++) {
    const projected = contextEntries[idx];
    const source = projected.sourceEntry;
    const msgs = projected.messages ?? [];
    for (const msg of msgs) {
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "toolCall" && typeof block.id === "string") {
            callArgs.set(block.id, { name: block.name, args: block.arguments });
          }
        }
      } else if (msg.role === "toolResult" && source?.id && source.type === "message") {
        toolEntries.push({ entryId: source.id, msg, idx });
      }
    }
  }

  if (toolEntries.length <= cfg.keepRecentToolResults) {
    return { drafts: [], reclaimedTokens: 0, reason: null };
  }

  // Protect the newest `keepRecentToolResults` tool results verbatim.
  const prunable = toolEntries.slice(0, toolEntries.length - cfg.keepRecentToolResults);

  // Track the latest read index per file path across ALL toolEntries (including the protected tail)
  // so earlier reads of a re-read file are marked superseded.
  const latestReadByPath = new Map();
  for (const item of toolEntries) {
    if (item.msg.toolName !== "read") continue;
    const args = callArgs.get(item.msg.toolCallId)?.args;
    if (typeof args?.path === "string" && args.path) {
      latestReadByPath.set(args.path, item.idx);
    }
  }

  // Build candidates: duplicate reads first, then oldest large tool results.
  const candidates = [];
  for (const item of prunable) {
    if (isAlreadyCleared(item.msg.content)) continue;
    const chars = textLengthOfContent(item.msg.content);
    const call = callArgs.get(item.msg.toolCallId);
    const toolName = item.msg.toolName || call?.name || "tool";
    const isDuplicateRead =
      toolName === "read" &&
      typeof call?.args?.path === "string" &&
      latestReadByPath.get(call.args.path) !== undefined &&
      latestReadByPath.get(call.args.path) > item.idx;

    if (isDuplicateRead && chars >= cfg.minDuplicateReadChars) {
      candidates.push({ item, toolName, args: call?.args, chars, reason: "duplicate_read", priority: 0 });
    } else if (chars >= cfg.minPruneChars) {
      candidates.push({ item, toolName, args: call?.args, chars, reason: "old_tool_result", priority: 1 });
    }
  }

  if (candidates.length === 0) {
    return { drafts: [], reclaimedTokens: 0, reason: null };
  }

  // Prune in deterministic chronological order (duplicate reads + oldest results) so the surviving
  // prefix stays contiguous and cache-friendly.
  const drafts = [];
  let reclaimedTokens = 0;
  let projectedTokens = currentTokens;

  for (const cand of candidates) {
    // On a warm-cache sweep, keep clearing until we reach `targetTokens` (or exhaust candidates),
    // always including superseded duplicate reads.
    if (!cacheCold && projectedTokens <= cfg.targetTokens && cand.reason !== "duplicate_read") break;
    const resultText = textOfContent(cand.item.msg.content);
    const target = describeCallTarget(cand.toolName, cand.args, resultText);
    const stub = formatStub({ toolName: cand.toolName, target, chars: cand.chars, reason: cand.reason });
    const savedChars = Math.max(0, cand.chars - stub.length);
    const savedTokens = Math.floor(savedChars / 3.5);
    if (savedTokens <= 50) continue;
    drafts.push({
      type: "context_edit",
      targetId: cand.item.entryId,
      replacement: { content: [{ type: "text", text: stub }] },
    });
    reclaimedTokens += savedTokens;
    projectedTokens = Math.max(0, projectedTokens - savedTokens);
  }

  // On a warm cache, only pay for a prefix rewrite if we reclaim meaningful context.
  if (!cacheCold && reclaimedTokens < cfg.minSavingsTokens) {
    return { drafts: [], reclaimedTokens: 0, reason: null };
  }

  return {
    drafts,
    reclaimedTokens,
    reason: cacheCold ? "cache_cold" : "threshold",
  };
}
