// Upkeep passes for Continuity 6 (Owner Relationships Graph & S6 Domain Profiles):
// - `people` (hourly, scopes: ["owner"]): zero-model due() triggers only on new owner-only chats or
//   daily entries naming a person or group; extracts facts strictly from owner-only messages
//   (`isOwnerOnlyChat` + `botWritten === null`), merges aliases, updates closeness/lastSeen, enforces
//   fail-closed sensitivity (>= 0.9 required) and erased-hash blocking, stages S4/S5 JSONL + index.json
//   without mutating prompt-visible `derived/people-index.md` during the day.
// - `domains` (nightly, scopes: ["bot"]): zero-model due() renders per-bot S6 `derived/domains.md`
//   (<= 1,024 B), `derived/domains/<domain>.md` (<= 4 KiB, excluding sensitive health/finance), and
//   nightly-promoted `derived/people-index.md` (<= 2,048 B) via staging and atomic promote.
// Spec reference: docs/personal-continuity-spec.md (§3.2, §5.2-§5.4, §6.1-§6.4, §7.2, §7.4).

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  BOT_ID_RE,
  ENTRY_MAX,
  OWNER_SCOPE,
  SENSITIVE_CONFIDENCE_MIN,
  continuityGuard,
  detectSensitiveKind,
  isOwnerOnlyChat,
  normalizeContinuityText,
} from "./continuity-guard.mjs";
import { botWritten } from "./hill-climber.mjs";
import { holdsUp, ownerLines, ownerTyped } from "./memory-evidence.mjs";
import {
  botMemoryDir,
  buildForgottenSuppressionIndex,
  collectErasedHashes,
  isDailyEntrySuppressed,
  listMemoryBotIds,
  matchesErasedText,
  readAllBankEntries,
  readBotDailyEntries,
  readEraseKeyIfPresent,
  rebuildMemoryFtsIndex,
} from "./memory-tier.mjs";
import {
  GROUPS_MAX,
  PEOPLE_MAX,
  PUBLIC_DOMAINS,
  SENSITIVE_DOMAINS,
  computeCloseness,
  hasCollidingSlug,
  isChildRelation,
  isLiveEntry,
  isRecordInBotScope,
  isSafeNonSymlinkPath,
  newGroupId,
  newPersonId,
  peopleIndexDerivedPath,
  readEntityEntries,
  readEntityIndex,
  rebuildAllPeopleIndexes,
  renderDomainsForBot,
  renderPeopleIndexForBot,
  serializeEntityIndex,
  slugifyName,
  storeNameForType,
  visibleEntriesForBot,
} from "./people-graph.mjs";

const MAX_NEW_CANDIDATES_PER_RUN = 30;
const RELATION_WORDS =
  "spouse|partner|wife|husband|fiance|fiancee|child|kid|son|daughter|toddler|baby|mother|mom|mama|father|dad|papa|parent|sibling|brother|sister|grandma|grandpa|grandmother|grandfather|aunt|uncle|cousin|in-law|friend|best friend|close friend|mentor|manager|boss|cofounder|co-founder|teammate|colleague|coworker|direct report|assistant|doctor|therapist|coach|neighbor|client|vendor";

const MY_RELATION_RE = new RegExp(
  `\\b(?:[Mm]y|[Oo]ur)\\s+(${RELATION_WORDS})\\s+([A-Z][a-zA-Z'’-]{1,28}(?:\\s+[A-Z][a-zA-Z'’-]{1,28})?)\\b`,
  "g",
);

const IS_MY_RELATION_RE = new RegExp(
  `\\b([A-Z][a-zA-Z'’-]{1,28}(?:\\s+[A-Z][a-zA-Z'’-]{1,28})?)\\s+is\\s+(?:my|our)\\s+(${RELATION_WORDS})\\b`,
  "g",
);

const ALIAS_PAREN_RE =
  /\b([A-Z][a-zA-Z'’-]{1,28}(?:\s+[A-Z][a-zA-Z'’-]{1,28})?)\s*\((?:aka|a\.k\.a\.|also\s+called|nickname|nicknamed|called)\s+([A-Za-z][a-zA-Z'’-]{1,28}(?:\s+[A-Za-z][a-zA-Z'’-]{1,28})?)\)/gi;

const GOES_BY_RE =
  /\b([A-Z][a-zA-Z'’-]{1,28}(?:\s+[A-Z][a-zA-Z'’-]{1,28})?)\s+(?:also\s+)?(?:goes\s+by|is\s+also\s+called|prefers\s+to\s+be\s+called)\s+["'“]?([A-Za-z][a-zA-Z'’-]{1,28})["'”]?\b/g;

const GROUP_RE =
  /\b(?:[Mm]y|[Oo]ur|[Tt]he)\s+(book club|running club|study group|design team|engineering team|product team|ops team|team|group|club|band|crew|committee|family)\s+(?:called\s+|named\s+)?([A-Z][A-Za-z0-9'’-]*(?:\s+[A-Z][A-Za-z0-9'’-]*){0,3})\b/g;

const NAMED_GROUP_SUFFIX_RE =
  /\b([A-Z][A-Za-z0-9'’-]*(?:\s+[A-Z][A-Za-z0-9'’-]*){0,2})\s+(team|club|group|crew|committee|guild)\b/g;

const STOP_NAMES = new Set([
  "i", "me", "my", "we", "our", "you", "your", "he", "she", "they", "it", "the", "a", "an",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "today", "tomorrow", "yesterday", "botkins", "assistant", "owner", "user",
]);

function isPlausibleName(raw) {
  const s = String(raw ?? "").trim();
  if (s.length < 2 || s.length > 60) return false;
  const words = s.split(/\s+/);
  if (words.length > 3) return false;
  if (words.every((w) => STOP_NAMES.has(w.toLowerCase()))) return false;
  return true;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitSentences(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 6 && s.length <= ENTRY_MAX);
}

/**
 * Collect strictly owner-only messages (from owner-only chats, owner-authored, `botWritten === null`)
 * and non-suppressed S2 daily entries newer than `sinceMs`.
 * Spec §6.1: never reads member chats, channel chats, member messages, or bot-written prompts.
 */
function collectOwnerInputs(ws, sinceMs = 0) {
  const inputs = [];
  const allBank = readAllBankEntries(ws.dir);
  const localBotIds = new Set(
    (ws?.state?.bots ?? [])
      .filter((b) => b && !b.remote && typeof b.id === "string" && BOT_ID_RE.test(b.id))
      .map((b) => b.id),
  );

  // 1. Owner-only chats.
  const filters = new Map();
  const runs = Array.isArray(ws?.state?.runs) ? ws.state.runs : [];
  // Looked up by id: a search of every run for every message held the host for seconds each hour.
  let runsById = null;
  const runOf = (id) => {
    runsById ??= new Map(runs.map((r) => [r.id, r]));
    return runsById.get(id);
  };
  for (const chat of ws?.state?.chats ?? []) {
    if (!isOwnerOnlyChat(ws, chat)) continue;
    if (chat.taskId || chat.scheduleId || chat.panelId || chat.workflowId || chat.temporary || chat.helper || chat.subagent || chat.hostDispatch || chat.channel) continue;
    const botId = chat.botId;
    if (!botId || !BOT_ID_RE.test(botId)) continue;
    if (localBotIds.size > 0 && !localBotIds.has(botId)) continue;
    if (ws.learningPolicy?.enabled && !ws.upkeep.enabledFor(botId, 'people')) continue;
    if (!filters.has(botId)) filters.set(botId, ws.hillClimber?.reviewFilter?.(botId));
    const reviewable = filters.get(botId);
    const msgs = Array.isArray(chat.messages) ? chat.messages : [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || m.role !== "user") continue;
      if (reviewable && !reviewable(chat, m)) continue;
      if (m.automatic || m.proactiveRunId || m.proactive || m.scheduled) continue;
      if (m.author?.memberId && m.author.memberId !== "owner") continue;
      if (m.from && m.from !== "owner") continue;
      // Old messages are skipped before anything else is looked up for them.
      const msgTime = Number(m.time);
      if (!Number.isFinite(msgTime) || msgTime <= 0) continue;
      if (sinceMs > 0 && msgTime <= sinceMs) continue;
      const run = (m.runId && runOf(m.runId)) || { id: m.runId ?? "msg" };
      if (botWritten(chat, run, m, run?.recovery?.proactiveCheck) !== null) continue;
      const text = ownerTyped(m) ? ownerLines(m.text).join("\n") : "";
      if (!text) continue;
      inputs.push({
        kind: "chat",
        botId,
        time: msgTime,
        text,
        source: { type: "chat", chatId: chat.id, message: i, messageTime: msgTime, botId },
        explicitOwner: true,
      });
    }
  }

  // 2. Owner bots' S2 daily logs (already owner-only by construction; exclude suppressed/tombstoned).
  for (const botId of listMemoryBotIds(ws.dir)) {
    if (localBotIds.size > 0 && !localBotIds.has(botId)) continue;
    if (ws.learningPolicy?.enabled && !ws.upkeep.enabledFor(botId, 'people')) continue;
    const suppression = buildForgottenSuppressionIndex(allBank, botId, ws);
    if (!filters.has(botId)) filters.set(botId, ws.hillClimber?.reviewFilter?.(botId));
    for (const entry of readBotDailyEntries(ws.dir, botId)) {
      if (ws.learningPolicy?.enabled && entry?.learningEpoch !== ws.learningPolicy.epoch) continue;
      if (!isLiveEntry(entry)) continue;
      if (isDailyEntrySuppressed(entry, suppression)) continue;
      const ts = Number(entry.observedAt ?? entry.createdAt ?? 0);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (sinceMs > 0 && ts <= sinceMs) continue;
      if (!holdsUp(ws, entry, filters.get(botId))) continue;
      inputs.push({
        kind: "daily",
        botId,
        time: ts,
        text: entry.text,
        source: { type: "derived", from: [entry.id] },
        dailyEntry: entry,
        explicitOwner: entry.confidence >= SENSITIVE_CONFIDENCE_MIN && entry.source?.type === "chat",
      });
    }
  }

  inputs.sort((a, b) => a.time - b.time);
  return inputs;
}

function canBotSeeIndexedRecord(ws, botId, entityType, rec, allRows, loadEntries) {
  const colliding = hasCollidingSlug(allRows, rec.slug);
  if (colliding && !isRecordInBotScope(ws, botId, entityType, rec, allRows, { caller: "bot" })) {
    return false;
  }
  const entries = loadEntries(entityType, rec.slug);
  return visibleEntriesForBot(ws, botId, entityType, rec, entries, { caller: "bot", scoped: colliding }).visible;
}

function buildKnownLookupForBot(ws, botId, peopleIndex, groupsIndex, loadEntries) {
  const byToken = new Map();
  const add = (entityType, rec, allRows) => {
    if (!canBotSeeIndexedRecord(ws, botId, entityType, rec, allRows, loadEntries)) return;
    const names = [rec.name, ...(rec.aliases ?? [])].filter((n) => typeof n === "string" && n.trim().length >= 2);
    for (const n of names) {
      const key = n.trim().toLowerCase();
      if (STOP_NAMES.has(key)) continue;
      if (!byToken.has(key)) byToken.set(key, { entityType, slug: rec.slug, record: rec });
    }
  };
  for (const r of peopleIndex) add("person", r, peopleIndex);
  for (const r of groupsIndex) add("group", r, groupsIndex);
  return byToken;
}

function extractCandidatesFromText(text, knownLookup) {
  const extracted = [];
  const sentences = splitSentences(text);

  for (const sentence of sentences) {
    let matchedExplicit = false;

    // 1. "my <relation> <Name>"
    MY_RELATION_RE.lastIndex = 0;
    let m;
    while ((m = MY_RELATION_RE.exec(sentence)) !== null) {
      const relation = m[1].trim().toLowerCase();
      const name = m[2].trim();
      if (!isPlausibleName(name)) continue;
      matchedExplicit = true;
      extracted.push({
        entityType: "person",
        name,
        relation,
        isChild: isChildRelation(relation),
        aliases: [],
        fact: sentence,
        explicitRelation: true,
      });
    }

    // 2. "<Name> is my <relation>"
    IS_MY_RELATION_RE.lastIndex = 0;
    while ((m = IS_MY_RELATION_RE.exec(sentence)) !== null) {
      const name = m[1].trim();
      const relation = m[2].trim().toLowerCase();
      if (!isPlausibleName(name)) continue;
      matchedExplicit = true;
      extracted.push({
        entityType: "person",
        name,
        relation,
        isChild: isChildRelation(relation),
        aliases: [],
        fact: sentence,
        explicitRelation: true,
      });
    }

    // 3. Alias patterns: "<Name> (aka <Alias>)" / "<Name> goes by <Alias>"
    for (const re of [ALIAS_PAREN_RE, GOES_BY_RE]) {
      re.lastIndex = 0;
      while ((m = re.exec(sentence)) !== null) {
        const name = m[1].trim();
        const alias = m[2].trim();
        if (!isPlausibleName(name) || !isPlausibleName(alias)) continue;
        if (name.toLowerCase() === alias.toLowerCase()) continue;
        matchedExplicit = true;
        extracted.push({
          entityType: "person",
          name,
          relation: "",
          isChild: false,
          aliases: [alias],
          fact: sentence,
          aliasLink: true,
        });
      }
    }

    // 4. Groups: "our book club Page Turners" / "Core Infra team"
    GROUP_RE.lastIndex = 0;
    while ((m = GROUP_RE.exec(sentence)) !== null) {
      const kindWord = m[1].trim().toLowerCase();
      const name = m[2].trim();
      if (!isPlausibleName(name)) continue;
      matchedExplicit = true;
      extracted.push({
        entityType: "group",
        name,
        relation: kindWord,
        isChild: false,
        aliases: [],
        fact: sentence,
        explicitRelation: true,
      });
    }
    NAMED_GROUP_SUFFIX_RE.lastIndex = 0;
    while ((m = NAMED_GROUP_SUFFIX_RE.exec(sentence)) !== null) {
      const prefix = m[1].trim();
      const suffix = m[2].trim().toLowerCase();
      const fullName = `${prefix} ${suffix}`;
      if (!isPlausibleName(prefix)) continue;
      if (STOP_NAMES.has(prefix.toLowerCase())) continue;
      matchedExplicit = true;
      extracted.push({
        entityType: "group",
        name: fullName,
        relation: suffix,
        isChild: false,
        aliases: [prefix],
        fact: sentence,
        explicitRelation: true,
      });
    }

    // 5. Known person/group mention in sentence (updates lastSeen/mentions and extracts fact).
    if (!matchedExplicit && knownLookup.size > 0) {
      for (const [token, info] of knownLookup.entries()) {
        const re = new RegExp(`(?<![a-zA-Z0-9])${escapeRegExp(token)}(?![a-zA-Z0-9])`, "i");
        if (!re.test(sentence)) continue;
        extracted.push({
          entityType: info.entityType,
          slug: info.slug,
          name: info.record.name,
          relation: info.record.relation ?? "",
          isChild: Boolean(info.record.isChild),
          aliases: [],
          fact: sentence.length >= 12 ? sentence : "",
          knownMention: true,
        });
      }
    }
  }

  return extracted;
}

/**
 * Continuity 6 hourly `people` upkeep pass (`scopes: ["owner"]`, `cadence: "hourly"`).
 * Zero-model `due()` triggers only on new owner-only chats or daily entries mentioning a person/group.
 * Writes ONLY S4/S5 JSONL + `index.json` via staging/promote (keeps prompt INDEX warm until nightly).
 */
export function createPeopleUpkeepPass(ws) {
  return {
    id: "people",
    scopes: ["owner"],
    cadence: "hourly",
    usesModel: false,
    due({ lastRunAt = 0 } = {}) {
      const inputs = collectOwnerInputs(ws, lastRunAt);
      if (inputs.length === 0) return false;
      const peopleIndex = readEntityIndex(ws.dir, "person");
      const groupsIndex = readEntityIndex(ws.dir, "group");
      const cache = new Map();
      const loadEntries = (type, slug) => {
        const key = `${type}:${slug}`;
        if (!cache.has(key)) cache.set(key, readEntityEntries(ws.dir, type, slug));
        return cache.get(key);
      };
      const lookupByBot = new Map();
      for (const item of inputs) {
        let known = lookupByBot.get(item.botId);
        if (!known) {
          known = buildKnownLookupForBot(ws, item.botId, peopleIndex, groupsIndex, loadEntries);
          lookupByBot.set(item.botId, known);
        }
        if (extractCandidatesFromText(item.text, known).length > 0) return true;
      }
      return false;
    },
    run({ lastRunAt = 0, now = Date.now(), force = false } = {}) {
      const sinceMs = force ? 0 : lastRunAt;
      const inputs = collectOwnerInputs(ws, sinceMs);
      if (inputs.length === 0) return null;

      const hostKey = readEraseKeyIfPresent(ws.dir);
      const fallbackKey = ws?.hostId ?? "";
      const erasedHashes = collectErasedHashes(ws.dir, hostKey, fallbackKey);

      const indexes = {
        person: readEntityIndex(ws.dir, "person").map((r) => structuredClone(r)),
        group: readEntityIndex(ws.dir, "group").map((r) => structuredClone(r)),
      };
      const dirtyIndex = { person: false, group: false };
      const existingByKey = new Map();
      const pendingAppendByKey = new Map();
      const pendingPatchByKey = new Map();
      let privacyTightened = false;

      const loadEntries = (type, slug) => {
        const key = `${type}:${slug}`;
        if (!existingByKey.has(key)) {
          existingByKey.set(key, readEntityEntries(ws.dir, type, slug).map((e) => structuredClone(e)));
        }
        return existingByKey.get(key);
      };

      const addAppendOp = (type, slug, entry) => {
        const key = `${type}:${slug}`;
        let list = pendingAppendByKey.get(key);
        if (!list) {
          list = [];
          pendingAppendByKey.set(key, list);
        }
        list.push(entry);
        loadEntries(type, slug).push(entry);
      };

      const addPatchOp = (type, slug, id, set) => {
        const key = `${type}:${slug}`;
        let list = pendingPatchByKey.get(key);
        if (!list) {
          list = [];
          pendingPatchByKey.set(key, list);
        }
        list.push({ id, set });
        const existing = loadEntries(type, slug).find((e) => e.id === id);
        if (existing) Object.assign(existing, set);
      };

      const entryBelongsToIndexRow = (type, rec, entry) => {
        if (!hasCollidingSlug(indexes[type], rec.slug)) return true;
        const recBots = new Set(rec.bots ?? []);
        const otherBots = new Set(
          indexes[type]
            .filter((r) => r !== rec && r.slug === rec.slug)
            .flatMap((r) => r.bots ?? []),
        );
        const eb = Array.isArray(entry?.bots) ? entry.bots : [];
        return eb.some((b) => recBots.has(b)) && !eb.every((b) => otherBots.has(b));
      };

      /**
       * Upgrade/retire existing pre-child live entries when a person is reclassified as a child (§6.2).
       * - Strictly scoped to `rec`'s own row when colliding migrated slugs share a JSONL file.
       * - Live entries with confidence >= 0.9 are patched to `sensitivity: "sensitive"`.
       * - Live entries with confidence < 0.9 are retired via `supersededBy` AND marked `sensitivity: "sensitive"`
       *   so non-originating bots cannot read their history through `memory_explain`.
       * - Pre-child summary is cleared and `privacyTightened` triggers immediate post-promote INDEX rebuild.
       */
      const tightenChildEntries = (rec, anchorEntryId, item) => {
        if (!rec || !rec.isChild) return;
        let changed = false;
        if (rec.summary || rec.summaryBy || rec.summaryBots) {
          delete rec.summary;
          delete rec.summaryBy;
          delete rec.summaryBots;
          dirtyIndex.person = true;
          changed = true;
        }
        const livePreChild = loadEntries("person", rec.slug).filter(
          (e) =>
            isLiveEntry(e) &&
            entryBelongsToIndexRow("person", rec, e) &&
            e.id !== anchorEntryId &&
            (e.sensitivity !== "sensitive" || Number(e.confidence) < SENSITIVE_CONFIDENCE_MIN),
        );
        if (livePreChild.length > 0) {
          let retireTargetId = anchorEntryId;
          const needsRetire = livePreChild.some((e) => Number(e.confidence) < SENSITIVE_CONFIDENCE_MIN);
          if (needsRetire && !retireTargetId) {
            const existingHigh = loadEntries("person", rec.slug).find(
              (e) =>
                isLiveEntry(e) &&
                entryBelongsToIndexRow("person", rec, e) &&
                e.sensitivity === "sensitive" &&
                Number(e.confidence) >= SENSITIVE_CONFIDENCE_MIN,
            );
            if (existingHigh) {
              retireTargetId = existingHigh.id;
            } else if (item?.source && item?.botId) {
              const anchor = {
                v: 1,
                id: newPersonId(now),
                kind: "person",
                text: `${rec.name} is the owner's ${rec.relation || "child"}.`,
                confidence: SENSITIVE_CONFIDENCE_MIN,
                sensitivity: "sensitive",
                source: item.source,
                by: "upkeep:people",
                bots: [item.botId],
                createdAt: now,
                observedAt: item.time ?? now,
                updatedAt: now,
                subject: { type: "person", slug: rec.slug },
              };
              const g = continuityGuard(anchor, { ws, knownEntryIds });
              if (g.ok) {
                addAppendOp("person", rec.slug, anchor);
                retireTargetId = anchor.id;
              }
            }
          }
          for (const e of livePreChild) {
            if (Number(e.confidence) >= SENSITIVE_CONFIDENCE_MIN) {
              if (e.sensitivity !== "sensitive") {
                addPatchOp("person", rec.slug, e.id, { sensitivity: "sensitive", updatedAt: now });
                changed = true;
              }
            } else if (retireTargetId) {
              addPatchOp("person", rec.slug, e.id, {
                sensitivity: "sensitive",
                supersededBy: retireTargetId,
                updatedAt: now,
              });
              changed = true;
            }
          }
        }
        if (changed) privacyTightened = true;
      };

      const canAutoMergeDuplicate = (type, botId, canonicalRec, duplicateRec) => {
        if (!canonicalRec || !duplicateRec || canonicalRec.slug === duplicateRec.slug) return false;
        if (hasCollidingSlug(indexes[type], canonicalRec.slug) || hasCollidingSlug(indexes[type], duplicateRec.slug)) {
          return false;
        }
        if (!canBotSeeIndexedRecord(ws, botId, type, canonicalRec, indexes[type], loadEntries)) return false;
        if (!canBotSeeIndexedRecord(ws, botId, type, duplicateRec, indexes[type], loadEntries)) return false;
        // Only merge duplicates whose live entries belong strictly to `botId` so upkeep never hijacks another bot's page.
        const dupEntries = loadEntries(type, duplicateRec.slug);
        const dupOwnOnly =
          (duplicateRec.bots ?? []).every((b) => b === botId) &&
          dupEntries.every((e) => !isLiveEntry(e) || (Array.isArray(e.bots) && e.bots.every((b) => b === botId)));
        return dupOwnOnly;
      };

      const mergeRecords = (type, botId, canonicalRec, duplicateRec, item) => {
        if (!canAutoMergeDuplicate(type, botId, canonicalRec, duplicateRec)) return false;
        const wasChild = Boolean(canonicalRec.isChild);
        const dupEntries = loadEntries(type, duplicateRec.slug);
        const canonEntries = loadEntries(type, canonicalRec.slug);
        const canonNorms = new Map();
        for (const e of canonEntries) {
          if (isLiveEntry(e)) canonNorms.set(normalizeContinuityText(e.text), e);
        }
        for (const srcEntry of dupEntries) {
          if (!isLiveEntry(srcEntry)) continue;
          const norm = normalizeContinuityText(srcEntry.text);
          const dup = canonNorms.get(norm);
          if (dup && dup.sensitivity === srcEntry.sensitivity) {
            const mergedBots = [...new Set([...(dup.bots ?? []), ...(srcEntry.bots ?? [])])];
            if (mergedBots.length !== (dup.bots ?? []).length) {
              addPatchOp(type, canonicalRec.slug, dup.id, { bots: mergedBots, updatedAt: now });
            }
            addPatchOp(type, duplicateRec.slug, srcEntry.id, { supersededBy: dup.id, updatedAt: now });
          } else {
            const migrated = {
              ...structuredClone(srcEntry),
              id: type === "group" ? newGroupId(now) : newPersonId(now),
              subject: { type, slug: canonicalRec.slug },
              supersedes: [srcEntry.id],
              updatedAt: now,
            };
            delete migrated.supersededBy;
            delete migrated.tombstone;
            addAppendOp(type, canonicalRec.slug, migrated);
            addPatchOp(type, duplicateRec.slug, srcEntry.id, { supersededBy: migrated.id, updatedAt: now });
            canonNorms.set(norm, migrated);
          }
        }
        const mergedAliases = new Set((canonicalRec.aliases ?? []).map((a) => a.toLowerCase()));
        const canonNameLower = canonicalRec.name.toLowerCase();
        for (const a of [duplicateRec.name, ...(duplicateRec.aliases ?? [])]) {
          const clean = String(a ?? "").trim();
          const lower = clean.toLowerCase();
          if (!clean || lower === canonNameLower || mergedAliases.has(lower)) continue;
          if (!continuityGuard(clean, { ws, forbidSensitive: false }).ok) continue;
          canonicalRec.aliases = [...(canonicalRec.aliases ?? []), clean].slice(0, 24);
          mergedAliases.add(lower);
        }
        if (!canonicalRec.relation && duplicateRec.relation) canonicalRec.relation = duplicateRec.relation;
        if (type === "person" && (canonicalRec.isChild || duplicateRec.isChild || isChildRelation(canonicalRec.relation))) {
          canonicalRec.isChild = true;
          if (!wasChild) privacyTightened = true;
          tightenChildEntries(canonicalRec, null, item);
        }
        canonicalRec.lastSeen = Math.max(canonicalRec.lastSeen || 0, duplicateRec.lastSeen || 0, now);
        canonicalRec.mentions = [...new Set([...(canonicalRec.mentions ?? []), ...(duplicateRec.mentions ?? [])])]
          .sort((a, b) => a - b)
          .slice(-64);
        canonicalRec.mentionCount = Math.max(
          canonicalRec.mentions.length,
          (canonicalRec.mentionCount ?? 0) + (duplicateRec.mentionCount ?? 0),
        );
        canonicalRec.bots = [...new Set([...(canonicalRec.bots ?? []), ...(duplicateRec.bots ?? [])])];
        canonicalRec.updatedAt = now;
        indexes[type] = indexes[type].filter((r) => r.slug !== duplicateRec.slug);
        dirtyIndex[type] = true;
        updatedEntities += 1;
        return true;
      };

      const findMatchingRecords = (type, botId, slug, name, aliases = []) => {
        const list = indexes[type];
        const hits = [];
        const seen = new Set();
        const tryPush = (r) => {
          const k = `${r.slug}\0${(r.bots ?? []).join(",")}`;
          if (seen.has(k)) return;
          if (!canBotSeeIndexedRecord(ws, botId, type, r, list, loadEntries)) return;
          seen.add(k);
          hits.push(r);
        };
        if (slug) {
          for (const r of list) {
            if (r.slug === slug) tryPush(r);
          }
        }
        const needles = new Set(
          [name, ...aliases].map((v) => String(v ?? "").trim().toLowerCase()).filter(Boolean),
        );
        for (const r of list) {
          if (
            needles.has(r.slug) ||
            needles.has(r.name.toLowerCase()) ||
            (r.aliases ?? []).some((a) => needles.has(a.toLowerCase()))
          ) {
            tryPush(r);
          }
        }
        return hits;
      };

      let addedFacts = 0;
      let updatedEntities = 0;

      // Known entry IDs for `source.type === "derived"` validation.
      const knownEntryIds = new Set();
      // Pre-index explicitly sensitive S2 daily entries by `(botId, normalizedSentence)` so same-pass
      // chat + labelled-daily duplicates coalesce immediately to the strictest sensitivity label.
      const sensitiveDailyByBot = new Map();
      for (const item of inputs) {
        if (item.dailyEntry?.id) knownEntryIds.add(item.dailyEntry.id);
        if (item.kind === "daily" && item.dailyEntry?.sensitivity === "sensitive") {
          const dailyConf = Number(item.dailyEntry.confidence);
          const dailyHighEvidence =
            dailyConf >= SENSITIVE_CONFIDENCE_MIN &&
            (item.dailyEntry.source?.type === "chat" || item.dailyEntry.by === "owner");
          let byNorm = sensitiveDailyByBot.get(item.botId);
          if (!byNorm) {
            byNorm = new Map();
            sensitiveDailyByBot.set(item.botId, byNorm);
          }
          for (const sentence of [item.text, ...splitSentences(item.text)]) {
            const norm = normalizeContinuityText(sentence);
            if (!norm) continue;
            const prev = byNorm.get(norm);
            if (!prev || dailyConf > prev.confidence) {
              byNorm.set(norm, {
                confidence: Number.isFinite(dailyConf) ? dailyConf : 0,
                highEvidence: dailyHighEvidence,
                dailyEntry: item.dailyEntry,
              });
            }
          }
        }
      }

      const removePendingAppend = (type, slug, entryId) => {
        const key = `${type}:${slug}`;
        const list = pendingAppendByKey.get(key);
        if (list) {
          const next = list.filter((e) => e.id !== entryId);
          if (next.length > 0) pendingAppendByKey.set(key, next);
          else pendingAppendByKey.delete(key);
        }
        const loaded = existingByKey.get(key);
        if (loaded) {
          existingByKey.set(key, loaded.filter((e) => e.id !== entryId));
        }
      };

      const isPendingAppend = (type, slug, entryId) => {
        const list = pendingAppendByKey.get(`${type}:${slug}`);
        return Boolean(list && list.some((e) => e.id === entryId));
      };

      for (const item of inputs) {
        if (addedFacts >= MAX_NEW_CANDIDATES_PER_RUN) break;
        const knownForBot = buildKnownLookupForBot(ws, item.botId, indexes.person, indexes.group, loadEntries);
        const candidates = extractCandidatesFromText(item.text, knownForBot);
        for (const cand of candidates) {
          if (addedFacts >= MAX_NEW_CANDIDATES_PER_RUN) break;
          const type = cand.entityType === "group" ? "group" : "person";
          const maxEntities = type === "group" ? GROUPS_MAX : PEOPLE_MAX;
          const matches = findMatchingRecords(type, item.botId, cand.slug, cand.name, cand.aliases);
          // Do not widen the contributor list or copy new aliases onto a
          // record another bot can see.
          if (ws.learningPolicy?.enabled && matches.some(r => r.bots?.length !== 1 || r.bots[0] !== item.botId)) continue;
          if (matches.length > 1) {
            matches.sort((a, b) => computeCloseness(b, now) - computeCloseness(a, now) || a.slug.localeCompare(b.slug));
          }
          let rec = matches[0] ?? null;

          const factText = String(cand.fact ?? "").trim().slice(0, ENTRY_MAX);
          const factNorm = factText ? normalizeContinuityText(factText) : "";
          const factErased = Boolean(factText) && matchesErasedText(factText, erasedHashes, hostKey, fallbackKey);
          if (factErased) continue;

          const matchedSensitiveDaily = factNorm ? sensitiveDailyByBot.get(item.botId)?.get(factNorm) ?? null : null;
          const sourceSensitive = item.dailyEntry?.sensitivity === "sensitive" || Boolean(matchedSensitiveDaily);
          const prospectiveChild =
            type === "person" &&
            (Boolean(rec?.isChild) || Boolean(cand.isChild) || isChildRelation(cand.relation || rec?.relation || ""));

          // Classify sensitivity and evidence BEFORE any merge or metadata mutation (prevents sensitive leaks).
          const detected = factText
            ? detectSensitiveKind(factText, {
                sensitivity: prospectiveChild || sourceSensitive ? "sensitive" : undefined,
                sensitiveKind: prospectiveChild ? "children" : undefined,
              })
            : { sensitive: sourceSensitive || prospectiveChild, sensitivity: sourceSensitive || prospectiveChild ? "sensitive" : "normal" };
          const isSensitive = sourceSensitive || prospectiveChild || detected.sensitive;
          const entrySensitivity = isSensitive ? "sensitive" : "normal";

          let entryConfidence = cand.explicitRelation ? 0.85 : 0.8;
          let factAllowed = Boolean(factText);
          if (isSensitive) {
            const dailyHighEvidence =
              (item.kind === "daily" &&
                Number(item.dailyEntry?.confidence) >= SENSITIVE_CONFIDENCE_MIN &&
                (item.dailyEntry?.source?.type === "chat" || item.dailyEntry?.by === "owner")) ||
              Boolean(matchedSensitiveDaily?.highEvidence);
            const bestDailyConf = Math.max(
              item.kind === "daily" ? Number(item.dailyEntry?.confidence) || 0 : 0,
              matchedSensitiveDaily?.confidence || 0,
            );
            const chatHighEvidence =
              item.kind === "chat" &&
              item.explicitOwner &&
              cand.explicitRelation &&
              (!matchedSensitiveDaily || matchedSensitiveDaily.highEvidence);
            entryConfidence = dailyHighEvidence
              ? Math.min(1, bestDailyConf)
              : chatHighEvidence
                ? 0.9
                : 0.75;
            if (entryConfidence < SENSITIVE_CONFIDENCE_MIN) {
              factAllowed = false;
            }
          }

          // Coalesce/upgrade/retire any matching live normal duplicate when sensitive evidence arrives
          // (handles both same-pass chat+daily ordering and later-pass labelled daily evidence).
          let handledExistingDuplicate = false;
          if (isSensitive && rec && factNorm) {
            if (rec.summary && normalizeContinuityText(rec.summary) === factNorm) {
              delete rec.summary;
              delete rec.summaryBy;
              delete rec.summaryBots;
              dirtyIndex[type] = true;
              privacyTightened = true;
            }
            const matchingLive = loadEntries(type, rec.slug).filter(
              (e) =>
                isLiveEntry(e) &&
                entryBelongsToIndexRow(type, rec, e) &&
                normalizeContinuityText(e.text) === factNorm &&
                Array.isArray(e.bots) &&
                e.bots.includes(item.botId),
            );
            for (const existing of matchingLive) {
              if (existing.sensitivity === "sensitive") {
                handledExistingDuplicate = true;
                continue;
              }
              if (isPendingAppend(type, rec.slug, existing.id)) {
                if (factAllowed) {
                  existing.sensitivity = "sensitive";
                  existing.confidence = Math.max(existing.confidence, entryConfidence);
                  existing.updatedAt = now;
                  handledExistingDuplicate = true;
                } else {
                  removePendingAppend(type, rec.slug, existing.id);
                }
              } else {
                if (factAllowed) {
                  addPatchOp(type, rec.slug, existing.id, {
                    sensitivity: "sensitive",
                    confidence: Math.max(existing.confidence, entryConfidence),
                    updatedAt: now,
                  });
                  handledExistingDuplicate = true;
                  privacyTightened = true;
                } else {
                  const retireRef =
                    item.dailyEntry?.id ??
                    matchedSensitiveDaily?.dailyEntry?.id ??
                    (type === "group" ? newGroupId(now) : newPersonId(now));
                  // Mark privacy-retired row `sensitivity: "sensitive"` so non-originating bots cannot
                  // retrieve its plaintext through `memory_explain` under sharing.
                  addPatchOp(type, rec.slug, existing.id, {
                    sensitivity: "sensitive",
                    supersededBy: retireRef,
                    updatedAt: now,
                  });
                  privacyTightened = true;
                }
              }
            }
          }

          // Refused sensitive evidence MUST NOT merge records, create records, or mutate public metadata.
          if (isSensitive && !factAllowed) {
            continue;
          }

          const wasExistingChild = Boolean(rec?.isChild);
          const isChildTightening =
            type === "person" &&
            Boolean(rec) &&
            !wasExistingChild &&
            (Boolean(cand.isChild) || isChildRelation(cand.relation) || isChildRelation(rec?.relation));
          let becameChild = false;

          // Only merge duplicate pages on non-sensitive evidence.
          if (!isSensitive && matches.length > 1) {
            for (let mi = 1; mi < matches.length; mi++) {
              mergeRecords(type, item.botId, rec, matches[mi], item);
            }
          }

          if (!rec) {
            if (indexes[type].length >= maxEntities) continue;
            const nameGuard = continuityGuard(cand.name, { ws, forbidSensitive: false });
            if (!nameGuard.ok) continue;
            const baseSlug = slugifyName(cand.name);
            let slug = baseSlug;
            let suffix = 2;
            while (indexes[type].some((r) => r.slug === slug)) {
              slug = `${baseSlug.slice(0, 76)}-${suffix++}`;
            }
            const isChild = type === "person" ? isChildRelation(cand.relation || "", cand.isChild) : false;
            // Sensitive evidence never writes non-child relations or aliases onto index metadata.
            const relation = isSensitive ? (isChild ? (cand.relation || "child") : "") : (cand.relation || "");
            const safeAliases = isSensitive
              ? []
              : (cand.aliases ?? []).filter(
                  (a) => a.toLowerCase() !== cand.name.toLowerCase() && continuityGuard(a, { ws, forbidSensitive: false }).ok,
                );
            rec = {
              slug,
              name: cand.name,
              aliases: safeAliases,
              relation,
              ...(isChild ? { isChild: true } : {}),
              lastSeen: item.time,
              mentions: [item.time],
              mentionCount: 1,
              bots: [item.botId],
              createdAt: item.time,
              updatedAt: now,
            };
            indexes[type].push(rec);
            dirtyIndex[type] = true;
            updatedEntities += 1;
          } else if (isSensitive) {
            // Accepted sensitive evidence on an EXISTING record must NEVER add aliases, non-child
            // relations, or contributor widenings onto shared metadata; preserve legitimate child tightening only.
            if (isChildTightening) {
              if (cand.relation && isChildRelation(cand.relation)) rec.relation = cand.relation;
              rec.isChild = true;
              delete rec.summary;
              delete rec.summaryBy;
              delete rec.summaryBots;
              if (!rec.bots.includes(item.botId)) rec.bots = [...rec.bots, item.botId];
              dirtyIndex[type] = true;
              becameChild = true;
              privacyTightened = true;
            } else if (rec.isChild && !rec.bots.includes(item.botId)) {
              rec.bots = [...rec.bots, item.botId];
              dirtyIndex[type] = true;
            }
          } else {
            // Normal (non-sensitive) evidence: merge aliases/relation and record mention timestamp on this visible record.
            const prevAliases = new Set((rec.aliases ?? []).map((a) => a.toLowerCase()));
            const nameLower = rec.name.toLowerCase();
            for (const candidateAlias of [...(cand.aliases ?? []), ...(cand.name ? [cand.name] : [])]) {
              const clean = String(candidateAlias ?? "").trim();
              const lower = clean.toLowerCase();
              if (!clean || lower === nameLower || prevAliases.has(lower)) continue;
              if (!continuityGuard(clean, { ws, forbidSensitive: false }).ok) continue;
              rec.aliases = [...(rec.aliases ?? []), clean].slice(0, 24);
              prevAliases.add(lower);
              dirtyIndex[type] = true;
            }
            if (cand.relation && !rec.relation) {
              rec.relation = cand.relation;
              dirtyIndex[type] = true;
            }
            if (!rec.mentions.includes(item.time)) {
              rec.mentions = [...rec.mentions, item.time].sort((a, b) => a - b).slice(-64);
              rec.mentionCount = Math.max(rec.mentions.length, (rec.mentionCount ?? 0) + 1);
              rec.lastSeen = Math.max(rec.lastSeen || 0, item.time);
              rec.updatedAt = now;
              dirtyIndex[type] = true;
              updatedEntities += 1;
            }
            if (!rec.bots.includes(item.botId)) {
              rec.bots = [...rec.bots, item.botId];
              dirtyIndex[type] = true;
            }
          }

          let appendedChildEntryId = null;
          if (factAllowed && !handledExistingDuplicate) {
            const currentEntries = loadEntries(type, rec.slug);
            const alreadyExists = currentEntries.some(
              (e) =>
                isLiveEntry(e) &&
                entryBelongsToIndexRow(type, rec, e) &&
                normalizeContinuityText(e.text) === factNorm &&
                Array.isArray(e.bots) &&
                e.bots.includes(item.botId),
            );
            if (!alreadyExists) {
              const entrySource =
                isSensitive && item.kind === "chat" && matchedSensitiveDaily?.highEvidence && !item.explicitOwner
                  ? { type: "derived", from: [matchedSensitiveDaily.dailyEntry.id] }
                  : item.source;
              const entry = {
                v: 1,
                id: type === "group" ? newGroupId(now) : newPersonId(now),
                kind: type,
                text: factText,
                confidence: entryConfidence,
                sensitivity: entrySensitivity,
                source: entrySource,
                by: "upkeep:people",
                bots: [item.botId],
                createdAt: now,
                observedAt: item.time,
                updatedAt: now,
                subject: { type, slug: rec.slug },
              };
              const guard = continuityGuard(entry, { ws, knownEntryIds });
              if (guard.ok) {
                addAppendOp(type, rec.slug, entry);
                addedFacts += 1;
                if (rec.isChild) appendedChildEntryId = entry.id;
              }
            }
          }

          // If this existing person was reclassified as a child during hourly upkeep, immediately
          // upgrade/retire pre-child live entries and mark `privacyTightened` for post-promote INDEX rebuild.
          if (becameChild || (type === "person" && rec.isChild)) {
            tightenChildEntries(rec, appendedChildEntryId, item);
          }
        }
      }

      // Check for alias overlap between two records of the same type and consolidate aliases on the closer one.
      for (const type of ["person", "group"]) {
        if (indexes[type].length < 2) continue;
        indexes[type].sort((a, b) => computeCloseness(b, now) - computeCloseness(a, now) || a.slug.localeCompare(b.slug));
      }

      const targets = [];
      const touchedKeys = new Set([...pendingAppendByKey.keys(), ...pendingPatchByKey.keys()]);
      for (const key of touchedKeys) {
        const append = pendingAppendByKey.get(key) ?? [];
        const patch = pendingPatchByKey.get(key) ?? [];
        if (append.length === 0 && patch.length === 0) continue;
        const [type, slug] = key.split(":");
        const relPath = `memory/${OWNER_SCOPE}/${storeNameForType(type)}/${slug}.jsonl`;
        if (patch.length > 0) {
          targets.push({
            path: relPath,
            op: "jsonl-patch",
            ops: { ...(append.length > 0 ? { append } : {}), patch },
          });
        } else {
          targets.push({
            path: relPath,
            op: "jsonl-append",
            ops: { append },
          });
        }
      }
      for (const type of ["person", "group"]) {
        if (!dirtyIndex[type]) continue;
        const { json } = serializeEntityIndex(indexes[type], type);
        targets.push({
          path: `memory/${OWNER_SCOPE}/${storeNameForType(type)}/index.json`,
          op: "replace",
          content: json,
        });
      }

      if (targets.length === 0) return null;
      return {
        summary: `Updated people graph (${addedFacts} fact${addedFacts === 1 ? "" : "s"}, ${updatedEntities} update${updatedEntities === 1 ? "" : "s"}).`,
        targets,
        privacyTightened,
      };
    },
    onPromoted(_ctx, _promoted, changeSet) {
      // Routine hourly additions do NOT rebuild `derived/people-index.md` (keeps daytime prompt cache warm).
      // Privacy-tightening promotions (e.g. child reclassification) rebuild affected INDEXes and stale sessions immediately.
      if (!changeSet?.privacyTightened) return;
      try {
        rebuildAllPeopleIndexes(ws);
        rebuildMemoryFtsIndex(ws);
      } catch {}
      ws.sessionPrompts?.staleWhere?.(() => true);
    },
  };
}

function readTrimmedIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Continuity 6 nightly `domains` upkeep pass (`scopes: ["bot"]`, `cadence: "nightly"`).
 * Promotes per-bot S6 `derived/domains.md`, `derived/domains/<domain>.md` (excluding sensitive health/finance),
 * and nightly-promoted `derived/people-index.md` via staging & atomic promote.
 */
export function createDomainsUpkeepPass(ws) {
  function planBotDerivedTargets(botId, now) {
    const targets = [];
    const staleDomainFiles = [];

    // 1. Nightly promotion of per-bot `derived/people-index.md` (<= 2,048 B UTF-8).
    const peopleBody = renderPeopleIndexForBot(ws, botId, { now });
    const desiredPeople = peopleBody ? peopleBody + "\n" : "";
    const currentPeople = readTrimmedIfExists(peopleIndexDerivedPath(ws.dir, botId));
    if (desiredPeople) {
      if (currentPeople !== desiredPeople) {
        targets.push({
          path: `memory/${botId}/derived/people-index.md`,
          op: "replace",
          content: desiredPeople,
        });
      }
    } else if (currentPeople !== null && currentPeople !== "") {
      targets.push({
        path: `memory/${botId}/derived/people-index.md`,
        op: "replace",
        content: "",
      });
    }

    // 2. Per-bot S6 domain views (`derived/domains.md` <= 1,024 B, `derived/domains/<domain>.md` <= 4 KiB).
    const { digest, domains } = renderDomainsForBot(ws, botId);
    const derivedRoot = join(botMemoryDir(ws.dir, botId), "derived");
    const digestPath = join(derivedRoot, "domains.md");
    const desiredDigest = digest ? digest + "\n" : "";
    const currentDigest = readTrimmedIfExists(digestPath);
    if (desiredDigest) {
      if (currentDigest !== desiredDigest) {
        targets.push({
          path: `memory/${botId}/derived/domains.md`,
          op: "replace",
          content: desiredDigest,
        });
      }
    } else if (currentDigest !== null && currentDigest !== "") {
      targets.push({
        path: `memory/${botId}/derived/domains.md`,
        op: "replace",
        content: "",
      });
    }

    const activeDomains = new Set(Object.keys(domains));
    const domainsDir = join(derivedRoot, "domains");
    for (const domain of PUBLIC_DOMAINS) {
      if (!activeDomains.has(domain)) continue;
      const desired = domains[domain] + "\n";
      const current = readTrimmedIfExists(join(domainsDir, `${domain}.md`));
      if (current !== desired) {
        targets.push({
          path: `memory/${botId}/derived/domains/${domain}.md`,
          op: "replace",
          content: desired,
        });
      }
    }

    if (existsSync(domainsDir) && isSafeNonSymlinkPath(ws.dir, domainsDir)) {
      try {
        for (const d of readdirSync(domainsDir, { withFileTypes: true })) {
          if (d.isSymbolicLink() || !d.isFile() || !d.name.endsWith(".md")) continue;
          const name = d.name.slice(0, -".md".length);
          if (!activeDomains.has(name) || SENSITIVE_DOMAINS.has(name)) {
            const fullPath = join(domainsDir, d.name);
            if (isSafeNonSymlinkPath(ws.dir, fullPath)) {
              staleDomainFiles.push({ name, fullPath, sensitive: SENSITIVE_DOMAINS.has(name) });
            }
          }
        }
      } catch {}
    }

    return { targets, staleDomainFiles, desiredDigest };
  }

  return {
    id: "domains",
    scopes: ["bot"],
    cadence: "nightly",
    usesModel: false,
    due({ botId, now = Date.now() } = {}) {
      if (!botId || !BOT_ID_RE.test(botId)) return false;
      const { targets, staleDomainFiles } = planBotDerivedTargets(botId, now);
      return targets.length > 0 || staleDomainFiles.length > 0;
    },
    run({ botId, now = Date.now() } = {}) {
      if (!botId || !BOT_ID_RE.test(botId)) return null;
      const { targets, staleDomainFiles, desiredDigest } = planBotDerivedTargets(botId, now);
      // Never delete live files in run() before staging/validation/promote.
      // Stage empty replacements for stale public domain files, or stage an idempotent
      // domains.md replacement when only forbidden health/finance files need post-promote pruning.
      for (const stale of staleDomainFiles) {
        if (!stale.sensitive) {
          targets.push({
            path: `memory/${botId}/derived/domains/${stale.name}.md`,
            op: "replace",
            content: "",
          });
        }
      }
      if (targets.length === 0 && staleDomainFiles.length > 0) {
        targets.push({
          path: `memory/${botId}/derived/domains.md`,
          op: "replace",
          content: desiredDigest,
        });
      }
      if (targets.length === 0) return null;
      return {
        summary: `Updated derived people index and domain views for ${botId} (${targets.length} file${targets.length === 1 ? "" : "s"}).`,
        targets,
        pruneFiles: staleDomainFiles.map((s) => s.fullPath),
      };
    },
    onPromoted({ botId } = {}, _promoted, changeSet) {
      if (!botId || !BOT_ID_RE.test(botId)) return;
      const domainsDir = join(botMemoryDir(ws.dir, botId), "derived", "domains");
      const allowedPrefix = domainsDir.replace(/\\/g, "/") + "/";
      for (const fullPath of changeSet?.pruneFiles ?? []) {
        if (typeof fullPath !== "string") continue;
        if (!fullPath.replace(/\\/g, "/").startsWith(allowedPrefix)) continue;
        if (!isSafeNonSymlinkPath(ws.dir, fullPath)) continue;
        try {
          rmSync(fullPath, { force: true });
        } catch {}
      }
    },
  };
}
