// Memory upkeep passes for Continuity 5:
// - `consolidate` (quiet-moment): extracts durable owner-chat facts into S2 daily logs and promotes eligible S2 entries to S3 bank.
// - `bank-curate` (nightly): catch-up S2 -> S3, 30-day forgotten-tombstone text purge, 90/180-day daily-log retention,
//   and S3 <-> MEMORY.md promotion/demotion within MEMORY_MAX.
// Contract: docs/personal-continuity-spec.md (§3.2, §4.4, §4.5, §7.2, §7.4).
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  BOT_ID_RE,
  continuityGuard,
  continuityTextHash,
  detectSensitiveKind,
  ENTRY_MAX,
  isOwnerOnlyChat,
  normalizeContinuityText,
  OWNER_SCOPE,
  SENSITIVE_CONFIDENCE_MIN,
  STORE_CAPS,
} from "./continuity-guard.mjs";
import { botWritten } from "./hill-climber.mjs";
import { holdsUp, lastingSentences, ownerTyped } from "./memory-evidence.mjs";
import { MEMORY_MAX } from "./memory.mjs";
import {
  BANK_KINDS,
  buildForgottenSuppressionIndex,
  collectErasedHashes,
  FORGET_UNDO_WINDOW_MS as FORGET_UNDO_MS,
  inferMemoryKind,
  isDailyEntrySuppressed,
  newBankId,
  newDailyId,
  readAllBankEntries,
  readBotDailyEntries as readDailyEntries,
  readEraseKeyIfPresent,
  utcDayString as dayStamp,
} from "./memory-tier.mjs";

const newEntryId = (prefix) => (prefix === "day" ? newDailyId() : newBankId());

export const DAILY_RETAIN_CONSOLIDATED_MS = 90 * 24 * 60 * 60 * 1000;
export const DAILY_RETAIN_MAX_MS = 180 * 24 * 60 * 60 * 1000;
const MEMORY_DEMOTE_THRESHOLD = Math.floor(MEMORY_MAX * 0.8);
const MAX_CHAT_CANDIDATES_PER_RUN = 12;

function eraseKeysFor(ws) {
  const keys = [ws?.hostId ?? ""];
  const fileKey = ws?.dir ? readEraseKeyIfPresent(ws.dir) : "";
  if (fileKey && !keys.includes(fileKey)) keys.push(fileKey);
  return keys;
}

function isErasedText(ws, text, erasedHashes) {
  if (!erasedHashes || erasedHashes.size === 0 || !text) return false;
  for (const key of eraseKeysFor(ws)) {
    if (erasedHashes.has(continuityTextHash(text, key))) return true;
  }
  return false;
}

function parseMemoryBullets(raw) {
  const lines = String(raw ?? "").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const text = trimmed.replace(/^[-*]\s+/, "").trim();
    out.push({ raw: line, trimmed, text, norm: normalizeContinuityText(text || trimmed), lineNo: i + 1 });
  }
  return out;
}

function bankEntriesByKind(ws) {
  const all = readAllBankEntries(ws.dir);
  const byKind = new Map([...BANK_KINDS].map((k) => [k, []]));
  for (const rec of all) {
    if (byKind.has(rec.kind)) byKind.get(rec.kind).push(rec);
  }
  return { all, byKind };
}

/** The bank without what upkeep took on its own and can no longer stand behind: that must not stand in for a fresh statement. */
const soundEntries = (ws, allBank) => allBank.filter((e) => !e || e.tombstone || holdsUp(ws, e));

function buildBankNormIndex(allBank, botId) {
  const norms = new Set();
  const byDailySource = new Set();
  const normalOtherBotByNorm = new Map();
  for (const rec of allBank) {
    if (!rec || rec.tombstone) continue;
    const norm = typeof rec.text === "string" && rec.text ? normalizeContinuityText(rec.text) : "";
    if (rec.bots?.includes(botId) && norm) {
      norms.add(norm);
    } else if (norm && !rec.supersededBy && rec.sensitivity === "normal" && Array.isArray(rec.bots) && !rec.bots.includes(botId)) {
      const prev = normalOtherBotByNorm.get(norm);
      if (!prev || (rec.updatedAt ?? 0) > (prev.updatedAt ?? 0)) normalOtherBotByNorm.set(norm, rec);
    }
    if (rec.source?.type === "derived" && Array.isArray(rec.source.from)) {
      for (const ref of rec.source.from) byDailySource.add(ref);
    }
    if (rec.source?.type === "chat" && rec.source.chatId && Number.isInteger(rec.source.message)) {
      byDailySource.add(`chat:${rec.source.chatId}:${rec.source.message}:${norm}`);
    }
  }
  return { norms, byDailySource, normalOtherBotByNorm };
}

function dailySourceKey(entry) {
  if (entry?.source?.type === "chat" && entry.source.chatId && Number.isInteger(entry.source.message)) {
    return `chat:${entry.source.chatId}:${entry.source.message}:${normalizeContinuityText(entry.text || "")}`;
  }
  return null;
}

function isDailyConsolidated(entry, norms, byDailySource) {
  if (!entry || entry.tombstone || !entry.text) return true;
  if (byDailySource.has(entry.id)) return true;
  const key = dailySourceKey(entry);
  if (key && byDailySource.has(key)) return true;
  return norms.has(normalizeContinuityText(entry.text));
}

function cleanCandidateSentence(raw) {
  const cleaned = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (cleaned.length < 8 || cleaned.length > ENTRY_MAX) return "";
  return cleaned;
}

function chatIncludesBot(chat, botId) {
  return Boolean(chat && (chat.botId === botId || (Array.isArray(chat.botIds) && chat.botIds.includes(botId))));
}

/**
 * Extracts lasting owner-stated sentences from unconsolidated owner-only chat turns.
 * Only reads owner-written user messages; assistant replies, bot/routine/task/workflow/proactive/panel
 * prompts, task updates, quoted text, tool results, and member messages are excluded (§6.1).
 */
function extractChatCandidates(ws, botId, chatId, now) {
  const reviewable = ws.hillClimber?.reviewFilter?.(botId);
  const chats = Array.isArray(ws?.state?.chats) ? ws.state.chats : [];
  const targets = chatId
    ? chats.filter((c) => c.id === chatId && chatIncludesBot(c, botId))
    : chats.filter((c) => chatIncludesBot(c, botId));
  const cursors = ws?.upkeep?.state?.chatCursors ?? {};
  const runs = Array.isArray(ws?.state?.runs) ? ws.state.runs : [];
  const candidates = [];

  for (const chat of targets) {
    if (!isOwnerOnlyChat(ws, chat)) continue;
    if (chat.taskId || chat.scheduleId || chat.panelId || chat.workflowId || chat.temporary || chat.helper || chat.subagent || chat.hostDispatch || chat.channel) continue;
    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    const cursor = cursors[chat.id] ?? { lastConsolidatedTime: 0, lastConsolidatedIndex: 0 };
    const sinceTime = Number(cursor.lastConsolidatedTime) || 0;
    const sinceIndex = Math.max(0, Number(cursor.lastConsolidatedIndex) || 0);
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || m.role !== "user") continue;
      if (reviewable && !reviewable(chat, m)) continue;
      const mTime = Number(m.time) || 0;
      const isNew = sinceTime > 0 && mTime > 0 ? mTime > sinceTime : i >= sinceIndex;
      if (!isNew) continue;
      if (!ownerTyped(m)) continue;
      if (m.author?.memberId && m.author.memberId !== "owner") continue;
      if (m.sender && m.sender !== "owner" && m.sender !== "local" && m.sender !== "me") continue;
      if (m.from && m.from !== "owner") continue;
      const run = (m.runId && runs.find((r) => r.id === m.runId)) || { id: m.runId ?? "msg" };
      if (botWritten(chat, run, m, run?.recovery?.proactiveCheck) !== null) continue;
      const msgTime = mTime || now;
      const rawText = typeof m.text === "string" ? m.text : typeof m.content === "string" ? m.content : "";
      if (!rawText.trim()) continue;
      for (const sentence of lastingSentences(rawText)) {
        const text = cleanCandidateSentence(sentence);
        if (!text) continue;
        candidates.push({
          text,
          kind: inferMemoryKind(text),
          confidence: 0.9,
          source: {
            type: "chat",
            chatId: chat.id,
            message: i,
            messageTime: msgTime,
            botId,
          },
          observedAt: msgTime,
        });
        if (candidates.length >= MAX_CHAT_CANDIDATES_PER_RUN) return candidates;
      }
    }
  }
  return candidates;
}

/**
 * Selects unconsolidated daily-log entries ready for S3 bank promotion (`confidence >= 0.5`).
 * Weak entries (`confidence < 0.5`) stay in daily logs only (§4.4).
 * When another bot already has a live normal entry with the same normalized text, patches its `bots` list
 * instead of duplicating the entry (§6.1).
 */
function collectPromotableDailyEntries(ws, botId, allBank, erasedHashes, now) {
  const { norms, byDailySource, normalOtherBotByNorm } = buildBankNormIndex(soundEntries(ws, allBank), botId);
  const suppression = buildForgottenSuppressionIndex(allBank, botId, ws);
  const dailyEntries = readDailyEntries(ws.dir, botId);
  const bankAddsByKind = new Map();
  const bankPatchesByKind = new Map();
  const seenNorms = new Set(norms);

  for (const d of dailyEntries) {
    if (ws.learningPolicy?.enabled && d?.learningEpoch !== ws.learningPolicy.epoch) continue;
    if (!d || d.tombstone || !d.text) continue;
    if (typeof d.confidence !== "number" || d.confidence < 0.5) continue;
    if (isDailyConsolidated(d, seenNorms, byDailySource)) continue;
    if (isDailyEntrySuppressed(d, suppression)) continue;
    if (isErasedText(ws, d.text, erasedHashes)) continue;
    if (!holdsUp(ws, d)) continue;

    const kind = BANK_KINDS.has(d.kind) ? d.kind : inferMemoryKind(d.text);
    const detected = detectSensitiveKind(d.text, { sensitivity: d.sensitivity });
    if (detected.sensitive && d.confidence < SENSITIVE_CONFIDENCE_MIN) continue;

    const norm = normalizeContinuityText(d.text);
    const existingOther = !ws.learningPolicy?.enabled && !detected.sensitive ? normalOtherBotByNorm.get(norm) : null;
    if (existingOther && BANK_KINDS.has(existingOther.kind)) {
      const nextBots = Array.from(new Set([...(existingOther.bots ?? []), botId]));
      const patches = bankPatchesByKind.get(existingOther.kind) ?? [];
      patches.push({ id: existingOther.id, set: { bots: nextBots, updatedAt: now } });
      bankPatchesByKind.set(existingOther.kind, patches);
      seenNorms.add(norm);
      continue;
    }

    const entry = {
      v: 1,
      id: newEntryId("mem"),
      kind,
      text: d.text,
      confidence: d.confidence,
      sensitivity: detected.sensitivity,
      source: d.source,
      // A note someone saved on purpose stays theirs in the bank, so it is not judged like one upkeep cut out itself.
      by: d.by || "upkeep:consolidate",
      bots: [botId],
      createdAt: now,
      observedAt: d.observedAt ?? d.createdAt ?? now,
      updatedAt: now,
    };

    const guard = continuityGuard(entry, { ws });
    if (!guard.ok) continue;

    seenNorms.add(norm);
    const list = bankAddsByKind.get(kind) ?? [];
    list.push(entry);
    bankAddsByKind.set(kind, list);
  }
  return { bankAddsByKind, bankPatchesByKind };
}

function listPrunableDailyLogs(ws, botId, allBank, now) {
  if (!BOT_ID_RE.test(botId)) return [];
  const dir = join(ws.dir, "memory", botId, "daily");
  if (!existsSync(dir)) return [];
  try {
    if (lstatSync(dir).isSymbolicLink()) return [];
  } catch {
    return [];
  }
  const { norms, byDailySource } = buildBankNormIndex(allBank, botId);
  const suppression = buildForgottenSuppressionIndex(allBank, botId, ws);
  const allDaily = readDailyEntries(ws.dir, botId);
  const prunable = [];
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    if (dirent.isSymbolicLink() || !dirent.isFile()) continue;
    const match = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(dirent.name);
    if (!match) continue;
    const dayMs = Date.parse(`${match[1]}T00:00:00.000Z`);
    if (!Number.isFinite(dayMs)) continue;
    const ageMs = now - dayMs;
    if (ageMs < DAILY_RETAIN_CONSOLIDATED_MS) continue;
    const dayEntries = allDaily.filter((e) => e.day === match[1]);
    const hasUnconsolidated = dayEntries.some(
      (e) =>
        !e.tombstone &&
        typeof e.confidence === "number" &&
        e.confidence >= 0.5 &&
        !isDailyConsolidated(e, norms, byDailySource) &&
        !isDailyEntrySuppressed(e, suppression),
    );
    if (hasUnconsolidated && ageMs < DAILY_RETAIN_MAX_MS) continue;
    prunable.push(join(dir, dirent.name));
  }
  return prunable;
}

function pruneExpiredDailyLogs(ws, botId, allBank, now) {
  let removed = 0;
  for (const file of listPrunableDailyLogs(ws, botId, allBank, now)) {
    try {
      rmSync(file, { force: true });
      removed++;
    } catch { /* ignore */ }
  }
  return removed;
}

export function createConsolidateUpkeepPass(ws) {
  return {
    id: "consolidate",
    scopes: ["bot", "owner"],
    cadence: "quiet-moment",
    usesModel: false,
    tools: "none",
    due({ botId, chatId = null, now = Date.now() }) {
      if (!botId || !BOT_ID_RE.test(botId)) return false;
      const { all: allBank } = bankEntriesByKind(ws);
      const erasedHashes = collectErasedHashes(ws.dir, ws.hostId ?? "");
      const { bankAddsByKind, bankPatchesByKind } = collectPromotableDailyEntries(ws, botId, allBank, erasedHashes, now);
      if (bankAddsByKind.size > 0 || bankPatchesByKind.size > 0) return true;
      const { norms } = buildBankNormIndex(soundEntries(ws, allBank), botId);
      const suppression = buildForgottenSuppressionIndex(allBank, botId, ws);
      const chatCandidates = extractChatCandidates(ws, botId, chatId, now);
      return chatCandidates.some((c) => {
        const norm = normalizeContinuityText(c.text);
        return Boolean(
          norm &&
            !norms.has(norm) &&
            !isDailyEntrySuppressed(c, suppression) &&
            !isErasedText(ws, c.text, erasedHashes),
        );
      });
    },
    run({ botId, chatId = null, now = Date.now() }) {
      if (!botId || !BOT_ID_RE.test(botId)) return null;
      ws.memory?.ensureMigrated?.(botId);

      const { all: allBank } = bankEntriesByKind(ws);
      const { norms, byDailySource, normalOtherBotByNorm } = buildBankNormIndex(soundEntries(ws, allBank), botId);
      const suppression = buildForgottenSuppressionIndex(allBank, botId, ws);
      const erasedHashes = collectErasedHashes(ws.dir, ws.hostId ?? "");
      const seenNorms = new Set(norms);

      const dailyAdds = [];
      const { bankAddsByKind, bankPatchesByKind } = collectPromotableDailyEntries(ws, botId, allBank, erasedHashes, now);
      for (const entries of bankAddsByKind.values()) {
        for (const e of entries) seenNorms.add(normalizeContinuityText(e.text));
      }
      for (const patches of bankPatchesByKind.values()) {
        for (const p of patches) {
          const rec = allBank.find((e) => e.id === p.id);
          if (rec?.text) seenNorms.add(normalizeContinuityText(rec.text));
        }
      }

      const existingDailyNorms = new Set(
        readDailyEntries(ws.dir, botId)
          .filter((e) => !e.tombstone && e.text)
          .map((e) => normalizeContinuityText(e.text)),
      );

      const chatCandidates = extractChatCandidates(ws, botId, chatId, now);
      for (const cand of chatCandidates) {
        const norm = normalizeContinuityText(cand.text);
        if (!norm || seenNorms.has(norm)) continue;
        if (isDailyEntrySuppressed(cand, suppression)) continue;
        if (isErasedText(ws, cand.text, erasedHashes)) continue;

        const detected = detectSensitiveKind(cand.text);
        if (detected.sensitive && cand.confidence < SENSITIVE_CONFIDENCE_MIN) continue;

        if (!existingDailyNorms.has(norm)) {
          const dayEntry = {
            ...(ws.learningPolicy?.enabled && { learningEpoch: ws.learningPolicy.epoch }),
            v: 1,
            id: newEntryId("day"),
            kind: cand.kind,
            text: cand.text,
            confidence: cand.confidence,
            sensitivity: detected.sensitivity,
            source: cand.source,
            by: "upkeep:consolidate",
            bots: [botId],
            createdAt: now,
            observedAt: cand.observedAt,
            updatedAt: now,
          };
          if (continuityGuard(dayEntry, { ws }).ok) {
            dailyAdds.push(dayEntry);
            existingDailyNorms.add(norm);
          }
        }

        const existingOther = !ws.learningPolicy?.enabled && !detected.sensitive ? normalOtherBotByNorm.get(norm) : null;
        if (existingOther && BANK_KINDS.has(existingOther.kind)) {
          const nextBots = Array.from(new Set([...(existingOther.bots ?? []), botId]));
          const patches = bankPatchesByKind.get(existingOther.kind) ?? [];
          patches.push({ id: existingOther.id, set: { bots: nextBots, updatedAt: now } });
          bankPatchesByKind.set(existingOther.kind, patches);
          seenNorms.add(norm);
          continue;
        }

        const bankEntry = {
          v: 1,
          id: newEntryId("mem"),
          kind: cand.kind,
          text: cand.text,
          confidence: cand.confidence,
          sensitivity: detected.sensitivity,
          source: cand.source,
          by: "upkeep:consolidate",
          bots: [botId],
          createdAt: now,
          observedAt: cand.observedAt,
          updatedAt: now,
        };
        if (continuityGuard(bankEntry, { ws }).ok && !byDailySource.has(dailySourceKey(bankEntry))) {
          const list = bankAddsByKind.get(cand.kind) ?? [];
          list.push(bankEntry);
          bankAddsByKind.set(cand.kind, list);
          seenNorms.add(norm);
        }
      }

      const targets = [];
      if (dailyAdds.length > 0) {
        targets.push({
          path: `memory/${botId}/daily/${dayStamp(now)}.jsonl`,
          op: "jsonl-append",
          ops: { append: dailyAdds },
        });
      }
      for (const kind of BANK_KINDS) {
        const entries = bankAddsByKind.get(kind) ?? [];
        const patches = bankPatchesByKind.get(kind) ?? [];
        if (entries.length === 0 && patches.length === 0) continue;
        if (patches.length > 0) {
          targets.push({
            path: `memory/${OWNER_SCOPE}/bank/${kind}.jsonl`,
            op: "jsonl-patch",
            ops: { patch: patches, ...(entries.length > 0 ? { append: entries } : {}) },
          });
        } else {
          targets.push({
            path: `memory/${OWNER_SCOPE}/bank/${kind}.jsonl`,
            op: "jsonl-append",
            ops: { append: entries },
          });
        }
      }

      if (targets.length === 0) return null;
      const totalBank =
        [...bankAddsByKind.values()].reduce((acc, arr) => acc + arr.length, 0) +
        [...bankPatchesByKind.values()].reduce((acc, arr) => acc + arr.length, 0);
      return {
        summary: `Consolidated ${totalBank} bank entr${totalBank === 1 ? "y" : "ies"} and ${dailyAdds.length} daily note${dailyAdds.length === 1 ? "" : "s"}.`,
        targets,
      };
    },
  };
}

/**
 * Computes the next `MEMORY.md` content for `bank-curate` (§4.4, §5, §7.4):
 * - Removes lines whose matching live S3 entry was superseded.
 * - Promotes eligible hot normal S3 entries (`confidence >= 0.7`, not erased, not USER.md legacy).
 * - Never exceeds `MEMORY_MAX`; if over `0.8 * MEMORY_MAX`, demotes cold lines backed by live S3 entries.
 */
function buildCuratedMemory(ws, botId, currentMemoryRaw, allBank, erasedHashes, now = Date.now()) {
  const bullets = parseMemoryBullets(currentMemoryRaw);
  const botLiveBank = allBank.filter(
    (e) => e && !e.tombstone && e.bots?.includes(botId) && typeof e.text === "string" && e.text.trim(),
  );

  // Index bank entries by normalized text for quick lookup.
  const liveByNorm = new Map();
  const supersededByNorm = new Map();
  // What may be brought into the file: the newest entry of each text that holds up.
  const offeredByNorm = new Map();
  const newer = (map, norm, e) => {
    const prev = map.get(norm);
    if (!prev || (e.updatedAt ?? 0) > (prev.updatedAt ?? 0)) map.set(norm, e);
  };
  for (const e of botLiveBank) {
    const norm = normalizeContinuityText(e.text);
    if (!norm) continue;
    if (e.supersededBy) {
      supersededByNorm.set(norm, e);
    } else {
      newer(liveByNorm, norm, e);
      if (holdsUp(ws, e)) newer(offeredByNorm, norm, e);
    }
  }

  // Step 1: Filter out superseded lines (only when no active unsuperseded bank entry has the same text).
  const kept = [];
  for (const b of bullets) {
    if (supersededByNorm.has(b.norm) && !liveByNorm.has(b.norm)) {
      continue;
    }
    kept.push(b);
  }

  // Step 2: Determine hot promotable S3 candidates not already in kept MEMORY.md lines.
  const keptNorms = new Set(kept.map((b) => b.norm));
  const candidates = [];
  for (const e of offeredByNorm.values()) {
    if (e.sensitivity !== "normal") continue;
    if (typeof e.confidence !== "number" || e.confidence < 0.7) continue;
    if (e.source?.type === "legacy" && e.source.file === "USER.md") continue;
    if (isErasedText(ws, e.text, erasedHashes)) continue;
    const norm = normalizeContinuityText(e.text);
    if (!norm || keptNorms.has(norm)) continue;
    if (e.text.length > STORE_CAPS.memoryLineChars) continue;
    const guard = continuityGuard(e.text, { ws, forbidSensitive: true });
    if (!guard.ok) continue;
    candidates.push(e);
  }

  // Prioritize rules, higher confidence, and fresher updates.
  candidates.sort((a, b) => {
    const aRule = a.kind === "rule" ? 1 : 0;
    const bRule = b.kind === "rule" ? 1 : 0;
    if (bRule !== aRule) return bRule - aRule;
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    return (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0);
  });

  const render = (arr) => (arr.length ? arr.map((b) => (b.raw.trim().startsWith("-") ? b.trimmed : `- ${b.text}`)).join("\n") + "\n" : "");
  const demotedEntries = [];
  const demotedNorms = new Set();

  const recordDemotion = (bullet) => {
    if (!bullet || !bullet.text || !bullet.norm) return;
    if (liveByNorm.has(bullet.norm) || supersededByNorm.has(bullet.norm) || demotedNorms.has(bullet.norm)) return;
    if (isErasedText(ws, bullet.text, erasedHashes)) return;
    const detected = detectSensitiveKind(bullet.text);
    const entry = {
      v: 1,
      id: newEntryId("mem"),
      kind: "world",
      text: bullet.text.slice(0, STORE_CAPS.memoryLineChars),
      confidence: detected.sensitive ? SENSITIVE_CONFIDENCE_MIN : 0.7,
      sensitivity: detected.sensitivity,
      source: { type: "legacy", file: "MEMORY.md", line: bullet.lineNo || 1, botId },
      by: "migration",
      bots: [botId],
      createdAt: now,
      observedAt: now,
      updatedAt: now,
    };
    if (continuityGuard(entry, { ws }).ok) {
      demotedEntries.push(entry);
      demotedNorms.add(bullet.norm);
    }
  };

  // Step 3: If original MEMORY.md exceeded 80% of MEMORY_MAX, demote oldest cold lines first
  // (preferring lines already backed by S3, then preserving unbanked cold lines into world.jsonl)
  // so MEMORY.md stays healthy and has room for hotter facts without losing anything.
  const canDemoteCold = currentMemoryRaw.length > MEMORY_DEMOTE_THRESHOLD;
  if (canDemoteCold) {
    const working = [...kept];
    while (render(working).length > MEMORY_DEMOTE_THRESHOLD && working.length > 0) {
      let idx = working.findIndex((b) => liveByNorm.has(b.norm) || supersededByNorm.has(b.norm));
      if (idx < 0) idx = 0;
      const [removed] = working.splice(idx, 1);
      recordDemotion(removed);
    }
    kept.length = 0;
    kept.push(...working);
  }

  // Step 4: Append hot candidates while staying strictly within MEMORY_MAX.
  const promotedNorms = new Set();
  for (const cand of candidates) {
    const nextLine = { raw: `- ${cand.text}`, trimmed: `- ${cand.text}`, text: cand.text, norm: normalizeContinuityText(cand.text), lineNo: 1 };
    const candidateText = render([...kept, nextLine]);
    if (candidateText.length <= MEMORY_MAX) {
      kept.push(nextLine);
      keptNorms.add(nextLine.norm);
      promotedNorms.add(nextLine.norm);
      continue;
    }
    // If live MEMORY.md started above the 80% threshold, demote oldest cold lines (preferring bank-backed ones) to make room.
    if (canDemoteCold) {
      const copy = [...kept];
      const removedBatch = [];
      let freed = false;
      while (copy.length > 0) {
        let idx = copy.findIndex((b) => !promotedNorms.has(b.norm) && (liveByNorm.has(b.norm) || supersededByNorm.has(b.norm)));
        if (idx < 0) idx = copy.findIndex((b) => !promotedNorms.has(b.norm));
        if (idx < 0) break;
        const [removed] = copy.splice(idx, 1);
        removedBatch.push(removed);
        if (render([...copy, nextLine]).length <= MEMORY_MAX) {
          freed = true;
          break;
        }
      }
      if (freed) {
        for (const removed of removedBatch) recordDemotion(removed);
        kept.length = 0;
        kept.push(...copy, nextLine);
        keptNorms.add(nextLine.norm);
        promotedNorms.add(nextLine.norm);
      }
    }
  }

  return { nextMemory: render(kept), demotedEntries };
}

export function createBankCurateUpkeepPass(ws) {
  return {
    id: "bank-curate",
    scopes: ["bot", "owner"],
    cadence: "nightly",
    usesModel: false,
    tools: "none",
    due({ botId, now = Date.now() }) {
      if (!botId || !BOT_ID_RE.test(botId)) return false;
      const { all: allBank } = bankEntriesByKind(ws);
      const erasedHashes = collectErasedHashes(ws.dir, ws.hostId ?? "");

      const { bankAddsByKind, bankPatchesByKind } = collectPromotableDailyEntries(ws, botId, allBank, erasedHashes, now);
      if (bankAddsByKind.size > 0 || bankPatchesByKind.size > 0) return true;

      for (const rec of allBank) {
        if (
          rec?.tombstone?.reason === "forget" &&
          typeof rec.text === "string" &&
          rec.text !== "" &&
          Number.isFinite(rec.tombstone.at) &&
          now - rec.tombstone.at >= FORGET_UNDO_MS
        ) {
          return true;
        }
      }

      const currentMem = ws.memory?.read?.(botId) ?? "";
      const { nextMemory } = buildCuratedMemory(ws, botId, currentMem, allBank, erasedHashes, now);
      if (nextMemory !== currentMem) return true;

      if (listPrunableDailyLogs(ws, botId, allBank, now).length > 0) return true;
      return false;
    },
    run({ botId, now = Date.now() }) {
      if (!botId || !BOT_ID_RE.test(botId)) return null;
      ws.memory?.ensureMigrated?.(botId);

      const { all: allBank, byKind } = bankEntriesByKind(ws);
      const erasedHashes = collectErasedHashes(ws.dir, ws.hostId ?? "");
      const { bankAddsByKind: catchUpByKind, bankPatchesByKind: catchUpPatchesByKind } = collectPromotableDailyEntries(ws, botId, allBank, erasedHashes, now);
      const targets = [];

      // Combine catch-up S2 -> S3 appends/patches with any 30-day forgotten-tombstone text expiry per bank file.
      const effectiveBank = [...allBank];
      const perKind = new Map();
      let purgedForgotten = 0;
      let promotedToBank = 0;

      const dropHashKey = readEraseKeyIfPresent(ws.dir) || ws.hostId || "";
      for (const kind of BANK_KINDS) {
        const existing = byKind.get(kind) ?? [];
        const adds = [...(catchUpByKind.get(kind) ?? [])];
        const patches = catchUpPatchesByKind.get(kind) ?? [];
        const patchById = new Map(patches.map((p) => [p.id, p.set]));
        let needsReplace = false;
        const nextRecords = existing.map((rec) => {
          if (
            rec?.tombstone?.reason === "forget" &&
            typeof rec.text === "string" &&
            rec.text !== "" &&
            Number.isFinite(rec.tombstone.at) &&
            now - rec.tombstone.at >= FORGET_UNDO_MS
          ) {
            needsReplace = true;
            purgedForgotten++;
            const droppedTextHash = continuityTextHash(rec.text, dropHashKey);
            return {
              ...rec,
              text: "",
              updatedAt: now,
              tombstone: { ...rec.tombstone, textDroppedAt: now, droppedTextHash },
            };
          }
          const patched = patchById.get(rec.id);
          if (patched) {
            return { ...rec, ...patched };
          }
          return rec;
        });

        for (const p of patches) {
          const idx = effectiveBank.findIndex((e) => e.id === p.id);
          if (idx >= 0) effectiveBank[idx] = { ...effectiveBank[idx], ...p.set };
          promotedToBank++;
        }

        for (const added of adds) {
          effectiveBank.push(added);
          promotedToBank++;
        }

        perKind.set(kind, { adds, patches, nextRecords, needsReplace });
      }

      const currentMem = ws.memory?.read?.(botId) ?? "";
      const { nextMemory: nextMem, demotedEntries } = buildCuratedMemory(ws, botId, currentMem, effectiveBank, erasedHashes, now);
      if (demotedEntries.length > 0) {
        const worldBucket = perKind.get("world");
        worldBucket.adds.push(...demotedEntries);
        effectiveBank.push(...demotedEntries);
        promotedToBank += demotedEntries.length;
      }

      for (const kind of BANK_KINDS) {
        const { adds, patches, nextRecords, needsReplace } = perKind.get(kind);
        if (needsReplace) {
          const combined = [...nextRecords, ...adds];
          targets.push({
            path: `memory/${OWNER_SCOPE}/bank/${kind}.jsonl`,
            op: "replace",
            content: combined.map((r) => JSON.stringify(r)).join("\n") + (combined.length ? "\n" : ""),
          });
        } else if (patches.length > 0) {
          targets.push({
            path: `memory/${OWNER_SCOPE}/bank/${kind}.jsonl`,
            op: "jsonl-patch",
            ops: { patch: patches, ...(adds.length > 0 ? { append: adds } : {}) },
          });
        } else if (adds.length > 0) {
          targets.push({
            path: `memory/${OWNER_SCOPE}/bank/${kind}.jsonl`,
            op: "jsonl-append",
            ops: { append: adds },
          });
        }
      }

      const memoryChanged = nextMem !== currentMem;
      if (memoryChanged) {
        targets.push({
          path: `memory/${botId}/MEMORY.md`,
          op: "replace",
          content: nextMem,
        });
      }

      // Retention cleanup for expired daily logs (90d consolidated, 180d max).
      // Check against committed `allBank` on disk (not uncommitted staged additions) so
      // 91-179d unconsolidated logs are never deleted before their bank promotion commits.
      pruneExpiredDailyLogs(ws, botId, allBank, now);

      if (targets.length === 0) return null;
      const notes = [];
      if (promotedToBank > 0) notes.push(`consolidated ${promotedToBank} daily note${promotedToBank === 1 ? "" : "s"}`);
      if (memoryChanged) notes.push("updated MEMORY.md within budget");
      if (purgedForgotten > 0) notes.push(`expired ${purgedForgotten} forgotten entr${purgedForgotten === 1 ? "y" : "ies"}`);
      return {
        summary: `Curated bank: ${notes.join(", ")}.`,
        targets,
      };
    },
  };
}
