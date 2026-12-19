// Standalone daily upkeep passes for Continuity 9 (docs/personal-continuity-spec.md S19, §7.2, §7.4, §9):
// - `ideas-retire`: quietly retires expired or done/cancelled ideas via `workspaceOps` with ledger inverses for Undo.
// - `feed-taste`: synthesizes a <= 1 KiB owner taste summary at `memory/<botId>/feed-taste.md` from reactions & discussion counts.
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { isOwnerOnlyChat, isSensitiveText, scrubText, truncateUtf8Bytes } from "./continuity-guard.mjs";
import { spaceShare } from './link/team.mjs';

function personOf(person) {
  if (!person) return "owner";
  if (typeof person === "string") return person.trim() || "owner";
  if (typeof person === "object" && person.memberId) return String(person.memberId).trim() || "owner";
  return "owner";
}

export const FEED_TASTE_FILE = "feed-taste.md";
export const FEED_TASTE_MAX_BYTES = 1024;
const FEED_TASTE_CONTENT_MAX_BYTES = FEED_TASTE_MAX_BYTES - 1; // Reserve 1 byte for the trailing newline on disk.
export const UPKEEP_LEDGER_FILE = "upkeep.jsonl";
export const IDEA_DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const UPKEEP_CADENCE_MS = 24 * 60 * 60 * 1000;

function computeRunId(passId, scopes, botId, window) {
  return createHash("sha256")
    .update(`${passId}\n${scopes.join(",")}\n${botId ?? ""}\n${window}`)
    .digest("hex")
    .slice(0, 24);
}

function normalizeFeedTasteText(text) {
  const safeLines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => scrubText(line, { multiline: false }))
    .filter((line) => line && !isSensitiveText(line));
  return truncateUtf8Bytes(safeLines.join("\n").trim(), FEED_TASTE_CONTENT_MAX_BYTES);
}

const DONE_TASK_STATUSES = new Set(["done"]);
const CANCELLED_TASK_STATUSES = new Set(["archived", "cancelled", "canceled"]);
const DOWN_REASON_LABELS = {
  "Not relevant": "off-topic cards",
  "Too frequent": "noisy or repetitive posts",
  "Already knew": "things already known",
  "Wrong timing": "poorly timed nudges",
  wrong_topic: "off-topic cards",
  too_noisy: "noisy or repetitive posts",
  already_knew: "things already known",
  not_now: "poorly timed nudges",
};
const REASON_BUCKET = {
  "Not relevant": "wrong_topic",
  "Too frequent": "too_noisy",
  "Already knew": "already_knew",
  "Wrong timing": "not_now",
  wrong_topic: "wrong_topic",
  too_noisy: "too_noisy",
  already_knew: "already_knew",
  not_now: "not_now",
};
const STOP_WORDS = new Set([
  "about", "after", "again", "already", "also", "been", "before", "being", "between",
  "check", "could", "daily", "draft", "every", "first", "from", "have", "here", "idea",
  "into", "just", "keep", "like", "make", "more", "most", "need", "next", "note", "notes",
  "only", "open", "other", "over", "plan", "post", "ready", "review", "same", "should",
  "some", "still", "such", "summary", "take", "than", "that", "their", "them", "then",
  "there", "these", "they", "this", "those", "through", "time", "today", "update", "very",
  "want", "week", "what", "when", "where", "which", "while", "with", "work", "would", "your",
]);

function botMemoryDir(ws, botId, create = false) {
  ws.bot(botId);
  if (!/^[\w-]{1,80}$/.test(botId)) throw new Error("Invalid bot id.");
  const root = realpathSync(ws.dir);
  const base = join(root, "memory");
  const folder = join(base, botId);
  for (const dir of [base, folder]) {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      if (realpathSync(dir) !== dir) throw new Error("Bot memory directory must stay inside workspace.");
    } catch (error) {
      if (error.code === "ENOENT" && !create) return folder;
      throw error;
    }
  }
  return folder;
}

export function feedTastePath(ws, botId, create = false) {
  return join(botMemoryDir(ws, botId, create), FEED_TASTE_FILE);
}

export function upkeepLedgerPath(ws, botId, create = false) {
  return join(botMemoryDir(ws, botId, create), UPKEEP_LEDGER_FILE);
}

export function readFeedTaste(ws, botId) {
  let fd;
  try {
    const filePath = feedTastePath(ws, botId, false);
    if (!lstatSync(filePath).isFile()) return "";
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > FEED_TASTE_MAX_BYTES * 4) return "";
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) break;
      offset += n;
    }
    return truncateUtf8Bytes(bytes.toString("utf8", 0, offset).trim(), FEED_TASTE_CONTENT_MAX_BYTES);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function writeFeedTaste(ws, botId, text) {
  const bounded = normalizeFeedTasteText(text);
  const filePath = feedTastePath(ws, botId, true);
  const tmp = filePath + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, bounded ? bounded + "\n" : "", { flag: "wx", mode: 0o600 });
    renameSync(tmp, filePath);
  } finally {
    rmSync(tmp, { force: true });
  }
  return bounded;
}

export function readUpkeepLedger(ws, botId) {
  try {
    const filePath = upkeepLedgerPath(ws, botId, false);
    const stat = lstatSync(filePath);
    if (!stat.isFile()) return [];
    const raw = readFileSync(filePath, "utf8");
    const rows = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") rows.push(parsed);
      } catch {
        // Ignore corrupted partial line.
      }
    }
    return rows;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export function appendUpkeepLedger(ws, botId, row) {
  const filePath = upkeepLedgerPath(ws, botId, true);
  const promoteId = row.promoteId ?? "promote-" + randomUUID();
  const entry = { promoteId, ...row };
  appendFileSync(filePath, JSON.stringify(entry) + "\n", { mode: 0o600 });
  return entry;
}

function retirementReason(ws, item, now) {
  if (item.kind !== "idea" || item.status !== "open") return null;
  if (Number.isFinite(item.expiresAt) && item.expiresAt <= now) {
    return "expired";
  }
  if (item.autoRetirePaused) return null;
  if (item.linkedTaskId) {
    const task = (ws.state.tasks ?? []).find((t) => t.id === item.linkedTaskId);
    if (task) {
      const status = String(task.status ?? "").toLowerCase();
      if (DONE_TASK_STATUSES.has(status)) return "task_done";
      if (CANCELLED_TASK_STATUSES.has(status)) return "task_cancelled";
    }
  }
  if (Number.isFinite(item.linkedEventAt) && item.linkedEventAt <= now) {
    return "event_passed";
  }
  return null;
}

/**
 * Apply §7.4 `workspaceOps` mutations atomically against live workspace state,
 * persist via `ws.save()` FIRST, then append one §7.5 ledger row with inverses.
 */
export function applyWorkspaceOps(ws, botId, passId, ops, now = Date.now()) {
  const applied = [];
  const appliedLedgerOps = [];
  const skipped = [];
  for (const op of ops) {
    if (op.kind === "board-retire") {
      const item = (ws.state.board ?? []).find((entry) => entry.id === op.id);
      if (!item || item.status !== "open") {
        skipped.push({ id: op.id, reason: "missing_or_closed" });
        continue;
      }
      const currentUpdatedAt = item.updatedAt ?? item.createdAt;
      if (op.expectedUpdatedAt !== undefined && currentUpdatedAt !== op.expectedUpdatedAt) {
        skipped.push({ id: op.id, reason: "stale" });
        continue;
      }
      item.status = op.patch.status;
      item.retiredAt = op.patch.retiredAt;
      item.retiredReason = op.patch.retiredReason;
      item.updatedAt = now;
      appliedLedgerOps.push({
        kind: "board-retire",
        id: item.id,
        promotedUpdatedAt: now,
        inverse: op.inverse,
        summary: scrubText(`Retired idea (${op.patch.retiredReason})`, { multiline: false }).slice(0, 140),
      });
      applied.push({ id: item.id, reason: op.patch.retiredReason });
    }
  }
  if (appliedLedgerOps.length > 0) {
    ws.save();
    const scopes = ["bot"];
    const window = new Date(now).toISOString().slice(0, 10);
    const row = appendUpkeepLedger(ws, botId, {
      promoteId: "promote-" + randomUUID(),
      runId: computeRunId(passId, scopes, botId, window),
      passId,
      scopes,
      primaryScope: botId,
      botId,
      at: now,
      model: null,
      cost: 0,
      status: "promoted",
      changes: [],
      workspaceOps: appliedLedgerOps,
    });
    for (const entry of applied) entry.rowId = row.promoteId;
    return { applied, skipped, promoteId: row.promoteId, runId: row.runId };
  }
  return { applied, skipped };
}

/**
 * Undo a retired idea using its §7.5 upkeep ledger inverse (with concurrency verification).
 * Persists `ws.save()` before appending the `status: "undone"` ledger row.
 * Extends an expired `expiresAt` by 14 days and pauses auto-retire on already-completed links so Undo sticks.
 */
export function undoRetiredIdea(ws, itemId, { now = Date.now(), extendMs = IDEA_DEFAULT_TTL_MS, by, touchSpace = false } = {}) {
  const item = (ws.state.board ?? []).find((entry) => entry.id === itemId);
  if (!item) throw new Error("Unknown board item.");
  if (item.status !== "retired") return { item, undone: false };

  const botId = item.botId;
  let ledgerRow = null;
  let matchedOp = null;
  if (botId && ws.state.bots?.some((b) => b.id === botId)) {
    const rows = readUpkeepLedger(ws, botId);
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (row.status === "promoted" && Array.isArray(row.workspaceOps)) {
        const op = row.workspaceOps.find((w) => w?.kind === "board-retire" && w.id === itemId);
        if (op) {
          ledgerRow = row;
          matchedOp = op;
          break;
        }
      }
      if (row.kind === "workspace-op" && row.op?.kind === "board-retire" && row.op?.id === itemId) {
        ledgerRow = row;
        matchedOp = { promotedUpdatedAt: row.promotedUpdatedAt, inverse: row.inverse };
        break;
      }
    }
    if (matchedOp && matchedOp.promotedUpdatedAt !== undefined && item.updatedAt !== matchedOp.promotedUpdatedAt) {
      throw new Error("A later change touched this item. Undo that first.");
    }
  }

  const prevReason = item.retiredReason;
  const prevRetiredAt = item.retiredAt;
  const inverse = matchedOp?.inverse ?? { status: "open", retiredAt: null, retiredReason: null };
  item.status = inverse.status ?? "open";
  if (inverse.retiredAt == null) delete item.retiredAt;
  else item.retiredAt = inverse.retiredAt;
  if (inverse.retiredReason == null) delete item.retiredReason;
  else item.retiredReason = inverse.retiredReason;

  // Prevent immediate re-retirement on the next daily pass after an explicit Undo.
  if (Number.isFinite(item.expiresAt) && item.expiresAt <= now) {
    item.expiresAt = now + extendMs;
  }
  if (prevReason === "task_done" || prevReason === "task_cancelled" || prevReason === "event_passed") {
    item.autoRetirePaused = true;
  }
  if (by !== undefined) {
    if (typeof by === "string" && by) item.by = by;
    else delete item.by;
  }
  item.updatedAt = now;
  if (touchSpace && item.spaceId) ws.spaces?.touch?.(item.spaceId, now);

  // §7.5 step 3 before step 4: save workspace state before recording the undo ledger row.
  ws.save();

  const rowId = ledgerRow?.promoteId ?? ledgerRow?.id ?? null;
  if (botId && ws.state.bots?.some((b) => b.id === botId)) {
    const scopes = ["bot"];
    const window = new Date(now).toISOString().slice(0, 10);
    appendUpkeepLedger(ws, botId, {
      promoteId: "undo-" + randomUUID(),
      runId: ledgerRow?.runId ?? computeRunId("ideas-retire", scopes, botId, window),
      passId: "ideas-retire",
      scopes,
      primaryScope: botId,
      botId,
      at: now,
      model: null,
      cost: 0,
      status: "undone",
      reason: rowId ? `undid ${rowId}` : "undid retired idea",
      changes: [],
      workspaceOps: [
        {
          kind: "board-retire",
          id: item.id,
          promotedUpdatedAt: now,
          inverse: { status: "retired", retiredAt: prevRetiredAt ?? null, retiredReason: prevReason ?? null },
          summary: scrubText(`Restored retired idea (${prevReason ?? "retired"})`, { multiline: false }).slice(0, 140),
        },
      ],
    });
  }
  return { item, undone: true, rowId };
}

function isOwnerBoardItem(ws, item) {
  if (!item.spaceId) return true;
  const space = (ws.state.spaces ?? []).find((s) => s.id === item.spaceId);
  if (!space) return true;
  return personOf(space.createdBy ?? space.owner) === "owner";
}

export function privateBoardItem(ws, item) {
  if (!item?.spaceId || !ws.spaces) return false;
  const space = ws.spaces.all.find(s => s.id === item.spaceId);
  const team = ws.teamOf();
  return !!space && ws.spaces.maker(space) === 'owner' && spaceShare(team, space.id).access === 'private' &&
    !team?.members?.some(m => m.id !== 'owner' && ws.spaces.can(space, m.id));
}

// Ratings on the public Board are operational. Only a matching private receipt
// may train. An edit, a vote while off, or copying to a different space breaks it.
function voteKey(item) {
  return createHash('sha256').update(JSON.stringify([item.id, item.botId, item.spaceId, item.title, item.category, item.rating, item.reason])).digest('hex');
}

export function recordBoardRating(ws, item, person) {
  if (person !== 'owner' || !ws.upkeep.enabledFor(item.botId, 'feed-taste') || !privateBoardItem(ws, item)) return;
  const state = ws.hillClimber.state(item.botId);
  const votes = state.feedVotes?.epoch === ws.learningPolicy.epoch ? state.feedVotes.rows : [];
  const rows = votes.filter(row => row.id !== item.id);
  if (item.rating) rows.push({ id: item.id, key: voteKey(item) });
  state.feedVotes = { epoch: ws.learningPolicy.epoch, rows: rows.slice(-300) };
  ws.hillClimber.saveState(item.botId, state);
}

function extractKeywords(text) {
  const cleaned = scrubText(text, { multiline: false });
  if (!cleaned || isSensitiveText(cleaned)) return [];
  const words = cleaned.toLowerCase().match(/[a-z][a-z0-9-]{3,24}/g) ?? [];
  return words.filter((w) => !STOP_WORDS.has(w) && !/^\d+$/.test(w));
}

function topEntries(counts, limit, minCount = 1) {
  return [...counts.entries()]
    .filter(([, count]) => count >= minCount)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit);
}

function countDiscussedItems(ws, botId, ownerItemIds) {
  const discussed = new Set();
  for (const chat of ws.state.chats ?? []) {
    if (chat.botId !== botId || chat.botIds) continue;
    if (!isOwnerOnlyChat(ws, chat)) continue;
    for (const msg of chat.messages ?? []) {
      if (Array.isArray(msg?.mentions)) {
        for (const mention of msg.mentions) {
          if (mention?.kind === "board" && typeof mention.id === "string" && ownerItemIds.has(mention.id)) {
            discussed.add(mention.id);
          }
        }
      }
      const text = typeof msg?.text === "string" ? msg.text : "";
      if (!text) continue;
      for (const id of ownerItemIds) {
        if (text.includes(id)) discussed.add(id);
      }
    }
  }
  return discussed;
}

/**
 * Build a <= 1 KiB taste summary from owner board reactions and discussion counts.
 * Stores ZERO chat transcript text and strips all sensitive or secret content.
 */
export function buildFeedTasteSummary(ws, botId, now = Date.now()) {
  const strict = ws.learningPolicy?.enabled;
  if (strict && !ws.learningPolicy.allows(botId)) return '';
  const votes = strict && ws.hillClimber?.state(botId).feedVotes;
  if (strict && (!votes || votes.epoch !== ws.learningPolicy.epoch)) return '';
  const keys = strict && new Set(votes.rows.map(row => row.key));
  const items = (ws.state.board ?? []).filter(item => item.botId === botId && (strict
    ? privateBoardItem(ws, item) && keys.has(voteKey(item)) : isOwnerBoardItem(ws, item)));
  const ownerItemIds = new Set(items.map((i) => i.id));
  const discussedIds = strict ? new Set() : countDiscussedItems(ws, botId, ownerItemIds);

  let upCount = 0;
  let downCount = 0;
  let actedCount = 0;
  const upTopics = new Map();
  const downTopics = new Map();
  const upCategories = new Map();
  const downCategories = new Map();
  const downReasons = new Map();
  const discussedCategories = new Map();
  const discussedTopics = new Map();

  for (const item of items) {
    const cat = typeof item.category === "string" && item.category.trim() && !isSensitiveText(item.category)
      ? scrubText(item.category, { multiline: false }).slice(0, 32)
      : "";
    const titleKeywords = extractKeywords(item.title ?? "");

    if (item.rating === "up") {
      upCount += 1;
      if (cat) upCategories.set(cat, (upCategories.get(cat) ?? 0) + 1);
      for (const kw of titleKeywords) upTopics.set(kw, (upTopics.get(kw) ?? 0) + 1);
    } else if (item.rating === "down") {
      downCount += 1;
      if (cat) downCategories.set(cat, (downCategories.get(cat) ?? 0) + 1);
      for (const kw of titleKeywords) downTopics.set(kw, (downTopics.get(kw) ?? 0) + 1);
      if (item.reason && REASON_BUCKET[item.reason]) {
        const bucket = REASON_BUCKET[item.reason];
        downReasons.set(bucket, (downReasons.get(bucket) ?? 0) + 1);
      }
    }
    if (!strict && (item.answer === "yes" || item.alert?.chosen === "take")) actedCount += 1;
    if (discussedIds.has(item.id) && item.rating !== "down") {
      if (cat) discussedCategories.set(cat, (discussedCategories.get(cat) ?? 0) + 1);
      for (const kw of titleKeywords) discussedTopics.set(kw, (discussedTopics.get(kw) ?? 0) + 1);
    }
  }

  const totalSignals = upCount + downCount + actedCount + discussedIds.size;
  if (totalSignals === 0) return "";
  if (strict) {
    // A one-off negative is not a new standing rule.
    for (const counts of [upTopics, downTopics, upCategories, downCategories, downReasons]) {
      for (const [key, n] of counts) if (n < 2) counts.delete(key);
    }
    if (!upTopics.size && !downTopics.size && !upCategories.size && !downCategories.size && !downReasons.size) return '';
  }

  const lines = [
    "# Feed Taste",
    `Updated: ${new Date(now).toISOString().slice(0, 10)}`,
    `Signals: ${upCount} up, ${downCount} down, ${actedCount} acted, ${discussedIds.size} discussed.`,
  ];

  // Tone & cadence guidance inferred from downvotes and engagement ratio.
  const toneNotes = [];
  const noisy = downReasons.get("too_noisy") ?? 0;
  const knew = downReasons.get("already_knew") ?? 0;
  const notNow = downReasons.get("not_now") ?? 0;
  if (noisy > 0) toneNotes.push("keep posts brief and lower frequency");
  if (knew > 0) toneNotes.push("focus on non-obvious updates rather than repeats");
  if (notNow > 0) toneNotes.push("wait for actionable timing before surfacing");
  if (upCount > downCount && actedCount > 0) toneNotes.push("concrete next steps earn engagement");
  if (toneNotes.length) {
    lines.push("## Tone");
    lines.push("- " + toneNotes.join("; ") + ".");
  }

  const preferCats = topEntries(upCategories, 4).map(([k]) => k);
  const preferTopics = topEntries(upTopics, 6).filter(([k]) => !downTopics.has(k)).map(([k]) => k);
  const discussedLabels = [
    ...topEntries(discussedCategories, 3).map(([k]) => k),
    ...topEntries(discussedTopics, 4).filter(([k]) => !downTopics.has(k)).map(([k]) => k),
  ].slice(0, 4);
  if (preferCats.length || preferTopics.length || discussedLabels.length) {
    lines.push("## More of");
    if (preferCats.length) lines.push("- Categories: " + preferCats.join(", "));
    if (preferTopics.length) lines.push("- Topics: " + preferTopics.join(", "));
    if (discussedLabels.length) lines.push("- Often discussed: " + discussedLabels.join(", "));
  }

  const avoidCats = topEntries(downCategories, 4).filter(([k]) => (downCategories.get(k) ?? 0) > (upCategories.get(k) ?? 0)).map(([k]) => k);
  const avoidTopics = topEntries(downTopics, 6).filter(([k]) => (downTopics.get(k) ?? 0) > (upTopics.get(k) ?? 0)).map(([k]) => k);
  const topReasons = topEntries(downReasons, 3).map(([k, n]) => `${DOWN_REASON_LABELS[k]} (${n})`);
  if (avoidCats.length || avoidTopics.length || topReasons.length) {
    lines.push("## Less of");
    if (avoidCats.length) lines.push("- Categories: " + avoidCats.join(", "));
    if (avoidTopics.length) lines.push("- Topics: " + avoidTopics.join(", "));
    if (topReasons.length) lines.push("- Downvote reasons: " + topReasons.join(", "));
  }

  return normalizeFeedTasteText(lines.join("\n"));
}

/**
 * Continuity 4 §7.2-compatible pass: `ideas-retire`.
 * Emits `workspaceOps` with inverses and applies them quietly with zero notifications.
 */
export const ideasRetirePass = {
  id: "ideas-retire",
  cadence: "daily",
  scopes: ["bot"],
  run({ ws, botId, now = Date.now(), dryRun = false }) {
    const workspaceOps = [];
    for (const item of ws.state.board ?? []) {
      if (item.botId !== botId) continue;
      const reason = retirementReason(ws, item, now);
      if (!reason) continue;
      workspaceOps.push({
        kind: "board-retire",
        id: item.id,
        expectedUpdatedAt: item.updatedAt ?? item.createdAt,
        patch: { status: "retired", retiredAt: now, retiredReason: reason },
        inverse: { status: "open", retiredAt: null, retiredReason: null },
      });
    }
    if (dryRun || !workspaceOps.length) {
      return { workspaceOps, applied: [], skipped: [] };
    }
    const result = applyWorkspaceOps(ws, botId, "ideas-retire", workspaceOps, now);
    return { workspaceOps, ...result };
  },
};

/**
 * Continuity 4 §7.2-compatible pass: `feed-taste`.
 * Builds `memory/<botId>/feed-taste.md` (<= 1 KiB on disk) with zero chat transcript text.
 */
export const feedTastePass = {
  id: "feed-taste",
  cadence: "daily",
  scopes: ["bot"],
  run({ ws, botId, now = Date.now(), dryRun = false }) {
    const summary = buildFeedTasteSummary(ws, botId, now);
    const existing = readFeedTaste(ws, botId);
    if (!summary && !existing) {
      return { written: false, bytes: 0, text: "" };
    }
    if (dryRun) {
      return { written: false, bytes: Buffer.byteLength(summary, "utf8"), text: summary };
    }
    const withoutDate = (text) => text.replace(/^Updated:.*$/m, "").trim();
    if (summary.trim() === existing.trim() || (existing && withoutDate(summary) === withoutDate(existing))) {
      return { written: false, bytes: Buffer.byteLength(existing, "utf8"), text: existing };
    }
    const created = !existsSync(feedTastePath(ws, botId, false));
    const stored = writeFeedTaste(ws, botId, summary);
    const bytes = Buffer.byteLength(stored, "utf8");
    const scopes = ["bot"];
    const window = new Date(now).toISOString().slice(0, 10);
    appendUpkeepLedger(ws, botId, {
      promoteId: "promote-" + randomUUID(),
      runId: computeRunId("feed-taste", scopes, botId, window),
      passId: "feed-taste",
      scopes,
      primaryScope: botId,
      botId,
      at: now,
      model: null,
      cost: 0,
      status: "promoted",
      changes: [
        {
          path: `memory/${botId}/${FEED_TASTE_FILE}`,
          op: "replace",
          created,
          added: stored ? stored.split("\n").length : 0,
          removed: existing ? existing.split("\n").length : 0,
          entryIds: [],
          summary: `Updated ${FEED_TASTE_FILE} (${bytes} B)`.slice(0, 140),
        },
      ],
    });
    return { written: true, bytes, text: stored };
  },
};

/**
 * Upkeep runner pass registration for `ideas-retire` (spec §7.2 / §7.4).
 * Purely local (zero model calls); emits `board-retire` workspaceOps for staging & atomic promote.
 */
export function createIdeasRetireUpkeepPass(ws) {
  return {
    id: "ideas-retire",
    scopes: ["bot"],
    cadence: "daily",
    usesModel: false,
    tools: "none",
    due({ botId, now = Date.now() }) {
      if (!botId) return false;
      for (const item of ws.state.board ?? []) {
        if (item.botId !== botId || !isOwnerBoardItem(ws, item)) continue;
        if (retirementReason(ws, item, now)) return true;
      }
      return false;
    },
    run({ botId, now = Date.now() }) {
      if (!botId) return null;
      const workspaceOps = [];
      for (const item of ws.state.board ?? []) {
        if (item.botId !== botId || !isOwnerBoardItem(ws, item)) continue;
        const reason = retirementReason(ws, item, now);
        if (!reason) continue;
        workspaceOps.push({
          kind: "board-retire",
          id: item.id,
          expectedUpdatedAt: item.updatedAt ?? item.createdAt,
          patch: { status: "retired", retiredAt: now, retiredReason: reason },
        });
      }
      if (!workspaceOps.length) return null;
      return {
        summary: `Retired ${workspaceOps.length} idea${workspaceOps.length === 1 ? "" : "s"}`,
        workspaceOps,
      };
    },
  };
}

/**
 * Upkeep runner pass registration for `feed-taste` (spec S19 / §7.2).
 * Purely local (zero model calls); stages `memory/<botId>/feed-taste.md` (<= 1 KiB) for atomic promote.
 */
export function createFeedTasteUpkeepPass(ws) {
  const withoutDate = (text) => String(text ?? "").replace(/^Updated:.*$/m, "").trim();
  return {
    id: "feed-taste",
    scopes: ["bot"],
    cadence: "daily",
    usesModel: false,
    tools: "none",
    due({ botId, now = Date.now() }) {
      if (!botId) return false;
      const summary = buildFeedTasteSummary(ws, botId, now);
      const existing = readFeedTaste(ws, botId);
      if (!summary && !existing) return false;
      if (summary.trim() === existing.trim() || (existing && withoutDate(summary) === withoutDate(existing))) {
        return false;
      }
      return true;
    },
    run({ botId, now = Date.now() }) {
      if (!botId) return null;
      const summary = buildFeedTasteSummary(ws, botId, now);
      const existing = readFeedTaste(ws, botId);
      if (!summary && !existing) return null;
      if (summary.trim() === existing.trim() || (existing && withoutDate(summary) === withoutDate(existing))) {
        return null;
      }
      const content = summary ? `${summary.trimEnd()}\n` : "";
      const bytes = Buffer.byteLength(content, "utf8");
      return {
        summary: `Updated ${FEED_TASTE_FILE} (${bytes} B)`,
        targets: [
          {
            path: `memory/${botId}/${FEED_TASTE_FILE}`,
            op: "replace",
            content,
            summary: `Updated ${FEED_TASTE_FILE} (${bytes} B)`,
          },
        ],
      };
    },
  };
}

/**
 * Standalone daily upkeep runner until Continuity 4's UpkeepRunner lands.
 */
export class FeedUpkeep {
  constructor(ws) {
    this.ws = ws;
    this.passes = [ideasRetirePass, feedTastePass];
    this.timer = null;
    this.initialTimer = null;
  }

  runBot(botId, { now = Date.now(), passes = this.passes, dryRun = false } = {}) {
    const results = {};
    for (const pass of passes) {
      results[pass.id] = pass.run({ ws: this.ws, botId, now, dryRun });
    }
    return results;
  }

  runAll({ now = Date.now(), passes = this.passes, dryRun = false } = {}) {
    const out = {};
    for (const bot of this.ws.state.bots ?? []) {
      try {
        out[bot.id] = this.runBot(bot.id, { now, passes, dryRun });
      } catch {
        // Isolate per-bot failure so other bots still complete upkeep.
      }
    }
    return out;
  }

  start() {
    if (this.timer) return;
    // When Upkeep owns the shipped feed passes in production, do not start a duplicate unguarded timer.
    if (this.ws?.upkeep?.passes?.has("ideas-retire") || this.ws?.upkeep?.passes?.has("feed-taste")) {
      return;
    }
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      if (!this.ws.closing) this.runAll();
    }, 90_000);
    this.initialTimer.unref?.();
    this.timer = setInterval(() => {
      if (!this.ws.closing) this.runAll();
    }, UPKEEP_CADENCE_MS);
    this.timer.unref?.();
  }

  stop() {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
