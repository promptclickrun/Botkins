// Feed, Ideas and Goals: what bots post to Today, and how the person answers. Modeled on Bighelp's agent board.
import { randomUUID } from "node:crypto";
import { defineTool } from "./providers/provider.mjs";
import { textField } from "./panels.mjs";
import { turnLive } from "./child-work.mjs";
import { collectRunFetchedUrls, isOwnerOnlyChat, isPreciseLocationText, sanitizeFeedBriefText, sanitizeProvenance } from "./continuity-guard.mjs";
import { IDEA_DEFAULT_TTL_MS, undoRetiredIdea, recordBoardRating, privateBoardItem } from "./feed-upkeep.mjs";
import { applyBotA2uiMessages } from "./a2ui-host.mjs";
import {
  appendGoalProgress,
  buildGoalLetterA2UIMessages,
  deleteGoalLetterReadState,
  deleteGoalWorkspace,
  getGoalLetterSummary,
  goalFolderExists,
  listGoalBriefs,
  markGoalLetterRead,
  readGoalBrief,
  readGoalLeads,
  readGoalWorkspace,
  resolveGoalLead,
  writeGoalMd,
  writeGoalNote,
} from "./goal-workspaces.mjs";

function personOf(person) {
  if (!person) return "owner";
  if (typeof person === "string") return person.trim() || "owner";
  if (typeof person === "object" && person.memberId) return String(person.memberId).trim() || "owner";
  return "owner";
}

export const BOARD_KINDS = ["feed", "idea", "goal"];
export const GOAL_CATEGORIES = ["health", "relationships", "finance", "career", "interests", "productivity", "other"];
export const DOWN_REASONS = ["Not relevant", "Too frequent", "Already knew", "Wrong timing"];
const OPEN_LIMIT = 60; // open items per bot and kind; the oldest open item is cleared past this

function optionalText(value, max, name) {
  if (value == null || value === "") return "";
  if (typeof value !== "string" || value.length > max) throw new Error("Invalid " + name);
  return value.trim();
}
function optionalTimestamp(value, name) {
  if (value == null || value === "") return undefined;
  let ts;
  if (typeof value === "number") ts = value;
  else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    ts = /^\d+$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
  } else {
    throw new Error("Invalid " + name);
  }
  if (!Number.isFinite(ts) || ts <= 0 || Math.abs(ts) > 8.64e15) throw new Error("Invalid " + name);
  return Math.floor(ts);
}
function safeDecodeUri(text) {
  if (typeof text !== "string" || !text) return "";
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return text;
  }
}
function links(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 5) throw new Error("Use up to five links.");
  return value.map((l) => {
    const rawUrl = textField(l?.url, 2000, "link");
    const url = new URL(rawUrl);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("Links must use http or https.");
    const title = optionalText(l.title, 200, "link title") || url.hostname;
    const decodedUrl = safeDecodeUri(url.href);
    const decodedSearch = safeDecodeUri(url.search);
    const decodedPath = safeDecodeUri(url.pathname + url.hash);
    if (
      isPreciseLocationText(title) ||
      isPreciseLocationText(url.href) ||
      isPreciseLocationText(decodedUrl) ||
      isPreciseLocationText(decodedSearch) ||
      isPreciseLocationText(decodedPath)
    ) {
      throw new Error("Precise location (coordinates, street/home addresses, or live location) is not allowed in card links.");
    }
    return { url: url.href, title };
  });
}
function category(kind, value) {
  if (kind !== "goal") return undefined;
  if (value == null) return "other";
  if (!GOAL_CATEGORIES.includes(value)) throw new Error("Use one of these goal categories: " + GOAL_CATEGORIES.join(", "));
  return value;
}
function normalizeLinkedRoutineIds(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 24) throw new Error("Use up to 24 linked routines.");
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    const id = textField(raw, 120, "linkedRoutineId");
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}
/** The next local midnight after `now`, for Not today. */
export function nextMidnight(now = Date.now()) {
  const d = new Date(now);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}
/** Whether an item shows on Today: open, and not put away for today. */
export function isShowing(item, now = Date.now()) {
  return item.status === "open" && !(item.snoozedUntil > now);
}

export class Board {
  constructor(ws) {
    this.ws = ws;
    this.feedBriefRevision = 0;
    ws.state.board ??= [];
    ws.state.feedBriefs ??= {};
  }
  get items() {
    return this.ws.state.board;
  }
  item(id) {
    const item = this.items.find((i) => i.id === id);
    if (!item) throw new Error("This item no longer exists.");
    return item;
  }
  /** Read one person's plain-text Feed Brief. Strict per-person isolation. */
  getFeedBrief(person = "owner") {
    const who = personOf(person);
    const entry = this.ws.state.feedBriefs?.[who];
    return {
      text: typeof entry?.text === "string" ? entry.text : "",
      updatedAt: Number.isFinite(entry?.updatedAt) ? entry.updatedAt : null,
    };
  }
  /**
   * Update one person's plain-text Feed Brief.
   * Saving text that changed queues one background Feed refresh without rewriting existing cards.
   * Saving identical text queues nothing.
   */
  setFeedBrief(text, person = "owner") {
    if (typeof text !== "string") throw new Error("Feed Brief must be plain text.");
    const who = personOf(person);
    this.ws.state.feedBriefs ??= {};
    const prev = this.getFeedBrief(who);
    const next = sanitizeFeedBriefText(text);
    if (next === prev.text) {
      return {
        text: prev.text,
        updatedAt: prev.updatedAt,
        changed: false,
        queued: false,
        message: "Feed Brief is unchanged.",
      };
    }
    const now = Date.now();
    this.ws.state.feedBriefs[who] = { text: next, updatedAt: now };
    this.feedBriefRevision += 1;
    this.ws.save();
    const queued = Boolean(this.ws.proactive?.queueBriefCheck?.(who));
    return {
      text: next,
      updatedAt: now,
      changed: true,
      queued,
      message: queued
        ? "Feed Brief saved. A background check is queued."
        : "Feed Brief saved. No active Feed bot is available to queue a fresh post right now.",
    };
  }
  /** Validate that `parentGoalId` references an existing top-level goal in the same space. */
  validateParentGoal(parentGoalId, spaceId, selfId = null) {
    const id = textField(parentGoalId, 120, "parentGoalId");
    if (selfId && id === selfId) throw new Error("A goal cannot be its own parent.");
    const parent = this.items.find((i) => i.id === id);
    if (!parent || parent.kind !== "goal") throw new Error("Parent goal not found.");
    if (parent.spaceId !== spaceId) throw new Error("Subgoals must belong to the same space as their parent goal.");
    if (parent.parentGoalId) throw new Error("Goals can only nest one level deep. Choose a top-level goal as the parent.");
    return parent;
  }
  /** Enrich board items for snapshots without mutating stored board state or creating folders on disk. */
  snapshotItems(items = this.items) {
    if (!Array.isArray(items) || !items.length) return [];
    const subgoalCounts = new Map();
    for (const item of items) {
      if (item?.kind === "goal" && item.parentGoalId) {
        subgoalCounts.set(item.parentGoalId, (subgoalCounts.get(item.parentGoalId) ?? 0) + 1);
      }
    }
    return items.map((item) => {
      if (!item || item.kind !== "goal") return item;
      const latestBrief = this.ws.dir && goalFolderExists(this.ws.dir, item.id)
        ? getGoalLetterSummary(this.ws.dir, item.id)
        : null;
      const subgoalCount = subgoalCounts.get(item.id) ?? 0;
      if (!latestBrief && !subgoalCount) return item;
      return {
        ...item,
        ...(latestBrief ? { latestBrief } : {}),
        ...(subgoalCount ? { subgoalCount } : {}),
      };
    });
  }
  /** `spaceId` is the Feed, Ideas or Goals the card goes to: a person's own. Left out, the owner's. */
  post(botId, { kind, title, body, links: raw, category: cat, source, deadlineAt, expiresAt, linkedTaskId, linkedEventAt, provenance, parentGoalId, linkedRoutineIds }, spaceId, opts = {}) {
    this.ws.bot(botId);
    if (!BOARD_KINDS.includes(kind)) throw new Error("Use feed, idea or goal.");
    const now = Date.now();
    spaceId ??= this.ws.spaces.forCards("owner", kind).id;
    const space = this.ws.state.spaces?.find((s) => s.id === spaceId);
    if (space?.standalone) throw new Error("A Space holds one app. Use a board for this item.");
    const spacePerson = opts.person ?? (space ? personOf(space.createdBy) : "owner");
    const isMember = opts.isMember ?? (spacePerson !== "owner");
    const canAccessChat = opts.canAccessChat ?? ((chatId) => this.ws.inChat?.(chatId, spacePerson) === true);
    const parsedDeadline = optionalTimestamp(deadlineAt, "deadlineAt");
    const parsedExpires = kind === "idea"
      ? (optionalTimestamp(expiresAt, "expiresAt") ?? (now + IDEA_DEFAULT_TTL_MS))
      : undefined;
    const parsedLinkedTaskId = kind === "idea" ? optionalText(linkedTaskId, 120, "linkedTaskId") : "";
    const parsedLinkedEventAt = kind === "idea" ? optionalTimestamp(linkedEventAt, "linkedEventAt") : undefined;
    const cleanProvenance = (kind === "feed" || kind === "idea") && provenance != null
      ? sanitizeProvenance(provenance, { fetchedUrls: opts.fetchedUrls ?? new Set(), isMember, canAccessChat })
      : undefined;
    let parentGoal = null;
    if (parentGoalId != null && parentGoalId !== "") {
      if (kind !== "goal") throw new Error("Only goals can have a parentGoalId.");
      parentGoal = this.validateParentGoal(parentGoalId, spaceId, null);
    }
    const cleanLinkedRoutines = kind === "goal" && linkedRoutineIds !== undefined
      ? normalizeLinkedRoutineIds(linkedRoutineIds)
      : [];
    const resolvedCategory = kind === "goal"
      ? category(kind, cat ?? parentGoal?.category)
      : undefined;
    const cleanTitle = textField(title, 120, "title");
    const cleanBody = optionalText(body, 4000, "body");
    if (isPreciseLocationText(cleanTitle) || isPreciseLocationText(cleanBody)) {
      throw new Error("Precise location (coordinates, street/home addresses, or live location) is not allowed on Feed, Idea, or Goal cards.");
    }
    const item = {
      id: randomUUID(),
      botId,
      kind,
      spaceId,
      title: cleanTitle,
      body: cleanBody,
      links: links(raw),
      ...(kind === "goal" && { category: resolvedCategory }),
      ...(parentGoal && { parentGoalId: parentGoal.id }),
      ...(cleanLinkedRoutines.length > 0 && { linkedRoutineIds: cleanLinkedRoutines }),
      // The routine that posted it, shown beside the bot's name.
      ...(source && { source: textField(source, 80, "source") }),
      ...(parsedDeadline !== undefined && { deadlineAt: parsedDeadline }),
      ...(parsedExpires !== undefined && { expiresAt: parsedExpires }),
      ...(parsedLinkedTaskId && { linkedTaskId: parsedLinkedTaskId }),
      ...(parsedLinkedEventAt !== undefined && { linkedEventAt: parsedLinkedEventAt }),
      ...(cleanProvenance && { provenance: cleanProvenance }),
      status: "open",
      read: false,
      createdAt: now,
      updatedAt: now,
    };
    this.items.unshift(item);
    // Old open items roll off within one space: what a bot posts for one person never clears another person's.
    const open = this.items.filter((i) => i.botId === botId && i.kind === kind && i.spaceId === spaceId && i.status === "open");
    for (const old of open.slice(OPEN_LIMIT)) Object.assign(old, { status: "cleared", updatedAt: now });
    // Finished items are history; keep the newest 300 per bot.
    const finished = this.items.filter((i) => i.botId === botId && i.status !== "open");
    if (finished.length > 300) {
      const drop = new Set(finished.slice(300));
      this.ws.state.board = this.items.filter((i) => !drop.has(i));
    }
    this.ws.spaces.touch(spaceId, now);
    this.ws.save();
    return item;
  }
  /** A bot's own items with the person's answers, so it can learn what helps. `spaceIds`, when given, are the spaces it may look in. */
  list(botId, kind, spaceIds) {
    return this.items
      .filter((i) => i.botId === botId && (!kind || i.kind === kind) && (!spaceIds || spaceIds.has(i.spaceId)))
      .slice(0, 80)
      .map(({ id, kind, title, status, answer, rating, reason, category, read, createdAt, deadlineAt, expiresAt, parentGoalId, linkedRoutineIds, progressCount, lastProgressAt }) => ({
        id, kind, title, status, answer, rating, reason, category, read,
        ...(deadlineAt !== undefined && { deadlineAt }),
        ...(expiresAt !== undefined && { expiresAt }),
        ...(parentGoalId && { parentGoalId }),
        ...(Array.isArray(linkedRoutineIds) && linkedRoutineIds.length > 0 && { linkedRoutineIds }),
        ...(Number.isFinite(progressCount) && { progressCount }),
        ...(Number.isFinite(lastProgressAt) && { lastProgressAt }),
        posted: new Date(createdAt).toISOString(),
      }));
  }
  /** Bot edits to its own item: wording, links, category, deadline, provenance, or status. */
  update(botId, id, patch, opts = {}) {
    const item = this.item(id);
    if (item.botId !== botId) throw new Error("You can only change your own items.");
    if (patch.title !== undefined) {
      const nextTitle = textField(patch.title, 120, "title");
      if (isPreciseLocationText(nextTitle)) throw new Error("Precise location (coordinates, street/home addresses, or live location) is not allowed on Feed, Idea, or Goal cards.");
      item.title = nextTitle;
    }
    if (patch.body !== undefined) {
      const nextBody = optionalText(patch.body, 4000, "body");
      if (isPreciseLocationText(nextBody)) throw new Error("Precise location (coordinates, street/home addresses, or live location) is not allowed on Feed, Idea, or Goal cards.");
      item.body = nextBody;
    }
    if (patch.links !== undefined) item.links = links(patch.links);
    if (patch.category !== undefined) item.category = category(item.kind, patch.category);
    if (patch.parentGoalId !== undefined && item.kind === "goal") {
      if (patch.parentGoalId === null || patch.parentGoalId === "") {
        delete item.parentGoalId;
      } else {
        if (this.items.some((i) => i.kind === "goal" && i.parentGoalId === item.id)) {
          throw new Error("A goal with subgoals cannot become a subgoal.");
        }
        const parent = this.validateParentGoal(patch.parentGoalId, item.spaceId, item.id);
        item.parentGoalId = parent.id;
      }
    }
    if (patch.linkedRoutineIds !== undefined && item.kind === "goal") {
      const next = normalizeLinkedRoutineIds(patch.linkedRoutineIds);
      if (next.length > 0) item.linkedRoutineIds = next;
      else delete item.linkedRoutineIds;
    }
    if (patch.deadlineAt !== undefined) {
      if (patch.deadlineAt === null || patch.deadlineAt === "") delete item.deadlineAt;
      else item.deadlineAt = optionalTimestamp(patch.deadlineAt, "deadlineAt");
    }
    if (patch.expiresAt !== undefined && item.kind === "idea") {
      if (patch.expiresAt === null || patch.expiresAt === "") delete item.expiresAt;
      else item.expiresAt = optionalTimestamp(patch.expiresAt, "expiresAt");
    }
    if (patch.linkedTaskId !== undefined && item.kind === "idea") {
      const next = optionalText(patch.linkedTaskId, 120, "linkedTaskId");
      if (next) {
        item.linkedTaskId = next;
        delete item.autoRetirePaused;
      } else {
        delete item.linkedTaskId;
      }
    }
    if (patch.linkedEventAt !== undefined && item.kind === "idea") {
      if (patch.linkedEventAt === null || patch.linkedEventAt === "") delete item.linkedEventAt;
      else {
        item.linkedEventAt = optionalTimestamp(patch.linkedEventAt, "linkedEventAt");
        delete item.autoRetirePaused;
      }
    }
    if (patch.provenance !== undefined && (item.kind === "feed" || item.kind === "idea")) {
      if (patch.provenance === null) {
        delete item.provenance;
      } else {
        const space = this.ws.state.spaces?.find((s) => s.id === item.spaceId);
        const spacePerson = opts.person ?? (space ? personOf(space.createdBy) : "owner");
        const isMember = opts.isMember ?? (spacePerson !== "owner");
        const canAccessChat = opts.canAccessChat ?? ((chatId) => this.ws.inChat?.(chatId, spacePerson) === true);
        const clean = sanitizeProvenance(patch.provenance, { fetchedUrls: opts.fetchedUrls ?? new Set(), isMember, canAccessChat });
        if (clean) item.provenance = clean;
        else delete item.provenance;
      }
    }
    if (patch.status !== undefined) {
      if (!["open", "done", "cleared", "retired"].includes(patch.status)) throw new Error("Use open, done, cleared or retired.");
      item.status = patch.status;
      if (patch.status === "open") {
        delete item.retiredAt;
        delete item.retiredReason;
      }
    }
    item.updatedAt = Date.now();
    // The bot's change is the newest: news to everyone.
    delete item.by;
    this.ws.spaces.touch(item.spaceId, item.updatedAt);
    this.ws.save();
    return { id: item.id, title: item.title, status: item.status };
  }
  /**
   * The person's answers from Today. Returns the new item's id for "goal". `person` made the
   * change ("owner" or a member's id): it is not news to them. Marking an item read or unread is
   * no change to it at all, so it never makes the space look changed to anyone.
   */
  act(id, action, value, person) {
    const item = this.item(id);
    const now = Date.now();
    let created;
    switch (action) {
      case "read":
      case "unread":
        item.read = action === "read";
        break;
      case "clear":
        item.status = "cleared";
        break;
      case "done":
        item.status = "done";
        break;
      case "reopen":
        if (item.status === "retired") {
          undoRetiredIdea(this.ws, id, { now, by: person ?? null, touchSpace: true });
          return undefined;
        }
        item.status = "open";
        delete item.snoozedUntil;
        break;
      case "yes":
        if (item.kind !== "idea") throw new Error("Only ideas take Let's do it.");
        // A learned skill offered to every bot (desktop/hill-climber.mjs) becomes a shared skill with the person's yes, and only then.
        if (item.promote) {
          if (person && person !== "owner") throw new Error("Only the owner shares a skill with every bot.");
          this.ws.hillClimber.promote(item.promote);
        }
        item.answer = "yes";
        item.status = "done";
        break;
      case "goal": {
        if (item.kind !== "idea") throw new Error("Only ideas become goals.");
        item.answer = "goal";
        item.status = "done";
        // The goal goes to the Goals of the person whose Ideas the idea was in.
        created = this.post(item.botId, { kind: "goal", title: item.title, body: item.body, links: item.links, category: GOAL_CATEGORIES.includes(value) ? value : "other" }, this.ws.spaces.forCards(this.ws.spaces.maker(this.ws.spaces.of(item)), "goal").id);
        created.read = true;
        break;
      }
      case "notToday":
        if (item.kind !== "goal") throw new Error("Only goals take Not today.");
        item.snoozedUntil = nextMidnight(now);
        break;
      case "up":
        item.rating = item.rating === "up" ? undefined : "up";
        delete item.reason;
        break;
      case "down":
        if (value != null && !DOWN_REASONS.includes(value)) throw new Error("Unknown reason");
        item.rating = "down";
        item.reason = value ?? undefined;
        if (item.kind === "feed") item.status = "cleared";
        break;
      case "delete": {
        const dropIds = new Set([item.id]);
        if (item.kind === "goal") {
          for (const sub of this.items) {
            if (sub.kind === "goal" && sub.parentGoalId === item.id) dropIds.add(sub.id);
          }
        }
        this.ws.state.board = this.items.filter((i) => !dropIds.has(i.id));
        if (item.kind === "goal" && this.ws.dir) {
          for (const gid of dropIds) {
            deleteGoalWorkspace(this.ws.dir, gid);
            deleteGoalLetterReadState(this.ws.dir, gid);
          }
        }
        break;
      }
      default:
        throw new Error("Unknown board action");
    }
    if (action === 'up' || action === 'down') {
      if (this.ws.learningPolicy?.enabled) {
        try { recordBoardRating(this.ws, item, person ?? 'owner'); } catch { /* A vote still works without learning. */ }
      }
      if (item.proactiveRunId && (!this.ws.learningPolicy?.enabled || privateBoardItem(this.ws, item))) {
        this.ws.proactive.feedback(item.botId, item.proactiveRunId, person ?? 'owner', item.rating);
      }
    }
    if (item.proactiveRunId && ["done", "clear", "reopen", "down"].includes(action)) {
      this.ws.proactive.recommendations?.action(item.botId, person ?? "owner", item.proactiveRunId, item.status);
    }
    if (action !== "read" && action !== "unread") {
      item.updatedAt = now;
      if (typeof person === "string" && person) item.by = person;
      else delete item.by;
    }
    this.ws.spaces.touch(item.spaceId, now);
    this.ws.save();
    return created?.id;
  }
  cleanupGoalIds(goalIds) {
    if (!this.ws.dir || !Array.isArray(goalIds) || !goalIds.length) return;
    for (const gid of goalIds) {
      deleteGoalWorkspace(this.ws.dir, gid);
      deleteGoalLetterReadState(this.ws.dir, gid);
    }
  }
  removeBot(botId) {
    const ownedGoalIds = new Set(this.items.filter((i) => i.botId === botId && i.kind === "goal").map((i) => i.id));
    const dropIds = new Set(
      this.items
        .filter((i) => i.botId === botId || (i.kind === "goal" && i.parentGoalId && ownedGoalIds.has(i.parentGoalId)))
        .map((i) => i.id),
    );
    const affectedSpaces = new Set(this.items.filter((i) => dropIds.has(i.id)).map((i) => i.spaceId));
    for (const spaceId of affectedSpaces) this.ws.spaces.touch(spaceId);
    const removedGoalIds = this.items.filter((i) => dropIds.has(i.id) && i.kind === "goal").map((i) => i.id);
    this.ws.state.board = this.items.filter((i) => !dropIds.has(i.id));
    this.cleanupGoalIds(removedGoalIds);
  }
  /** Resolve and authorize access to a goal item for `person` ("owner" or memberId). */
  goalItem(goalId, person = "owner", { write = false, ownerOnly = false } = {}) {
    const item = this.item(goalId);
    if (item.kind !== "goal") throw new Error("This board item is not a goal.");
    if (!this.ws.spaces.seesBot(person, item.botId)) {
      throw new Error("You don't have access to this goal's bot.");
    }
    const space = this.ws.spaces.of(item);
    const maker = this.ws.spaces.maker(space);
    if (ownerOnly && (person !== "owner" || maker !== "owner")) {
      throw new Error("Only the host owner can access owner goal workspaces.");
    }
    const perm = this.ws.spaces.can(space, person);
    if (!perm || (write && !["own", "edit"].includes(perm))) {
      throw new Error("You don't have permission to " + (write ? "change" : "open") + " this goal.");
    }
    return { item, space, maker };
  }
  /** Create a top-level goal or a level-1 subgoal on behalf of the person (UI/Link/CLI). */
  createGoal({ title, body, links: raw, category: cat, deadlineAt, parentGoalId, linkedRoutineIds, botId, spaceId: requestedSpaceId } = {}, person = "owner") {
    let spaceId;
    let resolvedBotId = botId;
    if (parentGoalId) {
      const { item: parent } = this.goalItem(parentGoalId, person, { write: true });
      if (requestedSpaceId && requestedSpaceId !== parent.spaceId) {
        throw new Error("Subgoals must belong to the same space as their parent goal.");
      }
      spaceId = parent.spaceId;
      resolvedBotId ??= parent.botId;
    } else {
      const space = requestedSpaceId ? this.ws.spaces.get(requestedSpaceId) : this.ws.spaces.forCards(person, "goal");
      if (!space) throw new Error("Space not found.");
      if (!["own", "edit"].includes(this.ws.spaces.can(space, person))) {
        throw new Error("You don't have permission to add goals to " + space.name + ".");
      }
      spaceId = space.id;
      if (resolvedBotId == null && space.builtin === "goals" && this.ws.spaces.maker(space) === person) {
        const watchers = this.ws.state.bots.filter((bot) =>
          (bot.createdBy ?? "owner") === person && this.ws.proactive?.active(bot.id, person) &&
          this.ws.proactive.config(bot.id).watch.includes("context"));
        if (watchers.length === 1) resolvedBotId = watchers[0].id;
      }
      resolvedBotId ??= this.ws.state.bots.find((b) => this.ws.spaces.seesBot(person, b.id))?.id;
    }
    if (!resolvedBotId) throw new Error("No bot is available for this goal.");
    if (!this.ws.spaces.seesBot(person, resolvedBotId)) {
      throw new Error("That bot isn't available to your team role.");
    }
    const item = this.post(resolvedBotId, {
      kind: "goal",
      title,
      body,
      links: raw,
      category: cat,
      deadlineAt,
      parentGoalId,
      linkedRoutineIds,
    }, spaceId, { person, isMember: person !== "owner" });
    item.read = true;
    if (typeof person === "string" && person) item.by = person;
    this.ws.save();
    return item;
  }
  /** Read a goal's board record, level-1 subgoals, and S11 backing folder without creating it on disk. */
  readGoal(goalId, person = "owner", opts = {}) {
    const { item } = this.goalItem(goalId, person, { write: false, ownerOnly: opts.ownerOnly === true });
    const subgoals = this.items
      .filter((i) => i.kind === "goal" && i.parentGoalId === item.id && i.spaceId === item.spaceId && this.ws.spaces.seesBot(person, i.botId))
      .map((sub) => ({
        id: sub.id,
        botId: sub.botId,
        spaceId: sub.spaceId,
        parentGoalId: sub.parentGoalId,
        title: sub.title,
        body: sub.body,
        status: sub.status,
        category: sub.category,
        progressCount: sub.progressCount ?? 0,
        lastProgressAt: sub.lastProgressAt ?? null,
        snoozedUntil: sub.snoozedUntil ?? null,
        createdAt: sub.createdAt,
        updatedAt: sub.updatedAt,
      }));
    const readOpts = {
      ...opts,
      briefLimit: opts.briefLimit ?? opts.briefsLimit,
      includeBriefContent: opts.includeBriefContent ?? opts.includeBriefText ?? true,
    };
    const workspace = this.ws.dir
      ? readGoalWorkspace(this.ws.dir, item.id, readOpts)
      : {
          exists: false,
          goalId: item.id,
          goalMd: "",
          study: null,
          progress: { total: item.progressCount ?? 0, entries: [] },
          briefs: [],
          archivedBriefCount: 0,
          unreadBriefCount: 0,
          notes: { totalBytes: 0, files: [] },
          files: { totalBytes: 0, files: [] },
        };
    const latestBrief = this.ws.dir && workspace.exists
      ? getGoalLetterSummary(this.ws.dir, item.id)
      : null;
    return {
      goal: { ...item, ...(latestBrief ? { latestBrief } : {}), ...(subgoals.length ? { subgoalCount: subgoals.length } : {}) },
      subgoals,
      latestBrief,
      ...workspace,
    };
  }
  /** Append a §4 progress entry to `<data>/goals/<goalId>/progress.jsonl` and update board summary counts. */
  addGoalProgress(goalId, input, person = "owner") {
    const { item } = this.goalItem(goalId, person, { write: true, ownerOnly: input?.ownerOnly === true });
    if (!this.ws.dir) throw new Error("Goal storage directory is not configured.");
    const resolvedBotId =
      input?.botId ??
      (Array.isArray(input?.bots) && typeof input.bots[0] === "string" ? input.bots[0] : undefined) ??
      item.botId;
    const entryNow = Number.isFinite(input?.observedAt)
      ? input.observedAt
      : Number.isFinite(input?.now)
        ? input.now
        : Date.now();
    const res = appendGoalProgress(this.ws.dir, item.id, {
      ws: this.ws,
      text: input?.text,
      confidence: input?.confidence,
      sensitivity: input?.sensitivity,
      tags: input?.tags,
      source: input?.source,
      by: input?.by ?? (person === "owner" ? "owner" : "bot"),
      botId: resolvedBotId,
      now: entryNow,
      allowToolSource: input?.allowToolSource !== false,
    });
    const now = Date.now();
    item.progressCount = res.progressCount;
    item.lastProgressAt = res.lastProgressAt;
    item.updatedAt = now;
    if (typeof person === "string" && person && input?.by === "owner") item.by = person;
    else delete item.by;
    this.ws.spaces.touch(item.spaceId, now);
    this.ws.save();
    return {
      goalId: item.id,
      entry: res.entry,
      progressCount: res.progressCount,
      lastProgressAt: res.lastProgressAt,
    };
  }
  /** Update `<data>/goals/<goalId>/GOAL.md`. */
  updateGoalDoc(goalId, text, person = "owner") {
    const { item } = this.goalItem(goalId, person, { write: true });
    if (!this.ws.dir) throw new Error("Goal storage directory is not configured.");
    const saved = writeGoalMd(this.ws.dir, item.id, text);
    const now = Date.now();
    item.updatedAt = now;
    this.ws.spaces.touch(item.spaceId, now);
    this.ws.save();
    return { goalId: item.id, bytes: saved.bytes, updatedAt: now };
  }
  /** Write a note inside `<data>/goals/<goalId>/notes/`. */
  saveGoalNote(goalId, relPath, text, person = "owner") {
    const { item } = this.goalItem(goalId, person, { write: true });
    if (!this.ws.dir) throw new Error("Goal storage directory is not configured.");
    const saved = writeGoalNote(this.ws.dir, item.id, relPath, text);
    const now = Date.now();
    item.updatedAt = now;
    this.ws.spaces.touch(item.spaceId, now);
    this.ws.save();
    return { goalId: item.id, ...saved, updatedAt: now };
  }
  /** List Goal Briefing Letters for a goal (with persisted read state). */
  listGoalBriefs(goalId, person = "owner", opts = {}) {
    const { item } = this.goalItem(goalId, person, { write: false });
    if (!this.ws.dir) return { briefs: [], liveCount: 0, archivedCount: 0 };
    return listGoalBriefs(this.ws.dir, item.id, {
      ...opts,
      includeContent: opts.includeContent ?? opts.includeText ?? false,
    });
  }
  /** Read one Goal Briefing Letter by YYYY-MM-DD date. */
  readGoalBrief(goalId, date, person = "owner") {
    const { item } = this.goalItem(goalId, person, { write: false });
    if (!this.ws.dir) return null;
    return readGoalBrief(this.ws.dir, item.id, date);
  }
  /** Mark a Goal Briefing Letter read or unread and notify connected Desktop/Mobile clients. */
  markGoalLetterRead(goalId, date, read = true, person = "owner") {
    const { item, maker } = this.goalItem(goalId, person, { write: false });
    if (maker === "owner" && person !== "owner") {
      throw new Error("Only the host owner can mark owner goal letters read.");
    }
    if (!this.ws.dir) throw new Error("Goal storage directory is not configured.");
    const brief = readGoalBrief(this.ws.dir, item.id, date);
    if (!brief) throw new Error("Goal briefing letter not found.");
    const res = markGoalLetterRead(this.ws.dir, item.id, date, read);
    this.ws.notify?.();
    return res;
  }
  /** List S20 inferred goal leads for one bot (or all bots when botId is omitted), strictly owner-only. */
  listGoalLeads(botId, person = "owner", { includeResolved = false } = {}) {
    if (person !== "owner") throw new Error("Goal leads are private to the host owner.");
    if (!this.ws.dir) return [];
    const botIds = botId ? [this.ws.bot(botId).id] : (this.ws.state.bots ?? []).map((b) => b.id);
    const out = [];
    for (const id of botIds) {
      const leads = readGoalLeads(this.ws.dir, id, { includeResolved });
      for (const lead of leads) out.push(lead);
    }
    return includeResolved ? out : out.filter((l) => l.leadState === "pending" || l.leadState === "offered");
  }
  /** Convert or dismiss an S20 inferred goal lead (strictly owner-only). */
  respondGoalLead(botId, leadId, decision, { title, category: cat, body, parentGoalId } = {}, person = "owner") {
    if (person !== "owner") throw new Error("Goal leads are private to the host owner.");
    if (decision !== "convert" && decision !== "dismiss") {
      throw new Error("Use convert or dismiss.");
    }
    this.ws.bot(botId);
    if (!this.ws.dir) throw new Error("Goal storage directory is not configured.");
    const leads = readGoalLeads(this.ws.dir, botId);
    const target = leads.find((l) => l.id === leadId);
    if (!target) throw new Error("Goal lead not found.");
    let createdGoal = null;
    if (decision === "convert") {
      let targetSpaceId;
      let resolvedParentId;
      if (parentGoalId) {
        const { item: parent } = this.goalItem(parentGoalId, "owner", { write: true, ownerOnly: true });
        targetSpaceId = parent.spaceId;
        resolvedParentId = parent.id;
      } else {
        targetSpaceId = this.ws.spaces.forCards("owner", "goal").id;
      }
      createdGoal = this.post(botId, {
        kind: "goal",
        title: title || target.title || target.text.slice(0, 120),
        body: body ?? target.rationale ?? "",
        category: GOAL_CATEGORIES.includes(cat) ? cat : (GOAL_CATEGORIES.includes(target.category) ? target.category : "other"),
        ...(resolvedParentId ? { parentGoalId: resolvedParentId } : {}),
      }, targetSpaceId, { person: "owner", isMember: false });
      createdGoal.read = true;
      this.ws.save();
    }
    const updated = resolveGoalLead(this.ws.dir, botId, leadId, decision === "convert" ? "converted" : "dismissed", {
      goalId: createdGoal?.id,
    });
    this.ws.notify?.();
    return { lead: updated, ...(createdGoal ? { goal: createdGoal } : {}) };
  }
  /** Copilot tools that let a bot post to and maintain its own Feed, Ideas and Goals. */
  tools(bot, chat, run, task) {
    let posted = 0;
    // The people this turn works for (workspace.turnPeople): a card goes to the chat starter's
    // own Feed, Ideas or Goals, and the bot reads and changes its cards only in the spaces all of
    // them can open or change. A bot serves several people; one person's cards are not another's.
    const turn = this.ws.turnPeople(chat, task);
    const spaces = this.ws.spaces;
    const ownerOnly = isOwnerOnlyChat(this.ws, chat);
    const changes = (space) => {
      if (!["own", "edit"].includes(spaces.canAll(space, turn.people))) throw new Error("The people in this chat can't change " + space.name + ".");
    };
    const requireSinglePersonBriefAccess = (write) => {
      if (turn.people.length !== 1) throw new Error("Feed Brief is private to one person and cannot be accessed in a shared multi-person chat.");
      if (!turn.sees()) throw new Error("The person this chat is for has a role that can't open Feed.");
      if (write) {
        const feedSpace = spaces.forCards(turn.starter, "feed");
        changes(feedSpace);
      }
      return turn.starter;
    };
    const tool = (name, description, properties, required, handler) =>
      defineTool(name, {
        family: "board",
        description,
        parameters: { type: "object", properties, required, additionalProperties: false },
        skipPermission: true,
        defer: "never",
        handler: (args) => {
          if (task.stopped || this.ws.closing || !run || !turnLive(this.ws, chat, task))
            throw new Error("This turn is no longer active");
          return JSON.stringify(handler(args));
        },
      });
    const string = { type: "string" };
    const linkList = { type: "array", items: { type: "object", properties: { url: string, title: string }, required: ["url"], additionalProperties: false } };
    const provenanceSchema = {
      type: "object",
      description: "Why this card appeared: concise non-sensitive rationale and verified evidence sources.",
      properties: {
        rationale: { type: "string", description: "Short non-sensitive explanation of why this appeared." },
        evidence: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["chat", "tool", "import", "legacy", "derived"] },
              chatId: string,
              message: { type: "integer" },
              messageTime: { type: "number" },
              botId: string,
              runId: string,
              tool: string,
              evidenceId: string,
              at: { type: "number" },
              url: string,
              importId: string,
              provider: { type: "string", enum: ["summary", "chatgpt", "claude", "gemini", "mail", "calendar"] },
              file: string,
              line: { type: "integer" },
              from: { type: "array", items: string },
            },
            required: ["type"],
            additionalProperties: false,
          },
        },
      },
      required: ["rationale"],
      additionalProperties: false,
    };
    const baseTools = [
      tool(
        "board_post",
        "Post to the person's Today board. kind feed: something useful or timely to read (news, a finding, a reminder). kind idea: a suggestion the person can say yes to. kind goal: a goal to track, with a category (" + GOAL_CATEGORIES.join(", ") + "), optional parentGoalId (one level only), and optional linkedRoutineIds. Use a short title, optional Markdown body, optional deadlineAt ISO timestamp, and optional provenance explaining why this appeared.",
        {
          kind: { type: "string", enum: BOARD_KINDS },
          title: string,
          body: string,
          links: linkList,
          category: { type: "string", enum: GOAL_CATEGORIES },
          parentGoalId: { type: "string", description: "Optional top-level goal ID to create a level-1 subgoal in the same space." },
          linkedRoutineIds: { type: "array", items: string, description: "Optional routine IDs linked to a goal." },
          deadlineAt: { type: "string", description: "Optional ISO-8601 deadline timestamp." },
          expiresAt: { type: "string", description: "Optional ISO-8601 expiry timestamp for ideas (defaults to 14 days)." },
          linkedTaskId: { type: "string", description: "Optional task ID linked to an idea." },
          linkedEventAt: { type: "string", description: "Optional ISO-8601 event time linked to an idea." },
          provenance: provenanceSchema,
        },
        ["kind", "title"],
        (args) => {
          if (++posted > 10) throw new Error("Post at most ten items per reply.");
          if (!turn.sees()) throw new Error("The person this chat is for has a role that can't open spaces, so there is nowhere to post this.");
          const space = spaces.forCards(turn.starter, BOARD_KINDS.includes(args.kind) ? args.kind : "feed");
          changes(space);
          const item = this.post(bot.id, args, space.id, {
            fetchedUrls: collectRunFetchedUrls(run),
            person: turn.starter,
            isMember: turn.starter !== "owner",
            canAccessChat: (chatId) => turn.people.every((p) => this.ws.inChat?.(chatId, p) === true),
          });
          return { posted: item.id, kind: item.kind, title: item.title, ...(item.parentGoalId ? { parentGoalId: item.parentGoalId } : {}) };
        },
      ),
      tool(
        "board_list",
        "List your own Feed posts, ideas and goals, with the person's answers: rating up or down, the reason for a thumbs down, and whether they said yes to an idea or finished a goal. Use it to avoid repeats and to post more of what helps.",
        { kind: { type: "string", enum: BOARD_KINDS } },
        [],
        ({ kind }) => this.list(bot.id, kind, new Set(turn.sees() ? spaces.open(turn.people).map((space) => space.id) : [])),
      ),
      tool(
        "board_update",
        "Change one of your own board items: its title, body, links, goal category, parentGoalId, linkedRoutineIds, deadlineAt, provenance, or set status to done, cleared or open.",
        {
          id: string,
          title: string,
          body: string,
          links: linkList,
          category: { type: "string", enum: GOAL_CATEGORIES },
          parentGoalId: { type: "string", description: "Optional top-level goal ID (empty string detaches from parent)." },
          linkedRoutineIds: { type: "array", items: string, description: "Optional routine IDs linked to a goal." },
          deadlineAt: { type: "string", description: "Optional ISO-8601 deadline timestamp (empty string clears it)." },
          expiresAt: { type: "string", description: "Optional ISO-8601 expiry timestamp for ideas." },
          linkedTaskId: { type: "string", description: "Optional linked task ID for ideas." },
          linkedEventAt: { type: "string", description: "Optional ISO-8601 event timestamp for ideas." },
          provenance: provenanceSchema,
          status: { type: "string", enum: ["open", "done", "cleared"] },
        },
        ["id"],
        ({ id, ...patch }) => {
          const item = this.items.find((entry) => entry.id === id && entry.botId === bot.id && spaces.canAll(spaces.of(entry), turn.people));
          // A card in a space these people can't open is not there for them.
          if (!item) throw new Error("This item no longer exists.");
          changes(spaces.of(item));
          return this.update(bot.id, id, patch, {
            fetchedUrls: collectRunFetchedUrls(run),
            person: turn.starter,
            isMember: turn.starter !== "owner",
            canAccessChat: (chatId) => turn.people.every((p) => this.ws.inChat?.(chatId, p) === true),
          });
        },
      ),
      tool(
        "feed_brief_get",
        "Read the current person's Feed Brief, which steers what appears in their Feed.",
        {},
        [],
        () => {
          const person = requireSinglePersonBriefAccess(false);
          return this.getFeedBrief(person);
        },
      ),
      tool(
        "feed_brief_update",
        "Update the current person's Feed Brief (plain text steering what to show more or less of in their Feed). Use when the person says 'less X, more Y' for their Feed. Saving a change requests a background check.",
        { text: { type: "string", description: "Updated plain-text Feed Brief (up to 2000 characters)." } },
        ["text"],
        ({ text }) => {
          const person = requireSinglePersonBriefAccess(true);
          return this.setFeedBrief(text, person);
        },
      ),
    ];
    if (!ownerOnly) return baseTools;

    const ownerGoalTools = [
      tool(
        "goal_read",
        "Read an owner goal's board record, level-1 subgoals, GOAL.md, study.json, recent progress.jsonl entries, Goal Briefing Letters, and bounded notes/ and files/ listings.",
        {
          goalId: { type: "string", description: "Goal ID from Today > Goals." },
          includeBriefText: { type: "boolean", description: "Include full Markdown text of briefing letters (default true)." },
          progressLimit: { type: "integer", description: "Max recent progress entries to return (default 50, max 200)." },
          notesLimit: { type: "integer", description: "Max note listings to return (default 20, max 50)." },
          filesLimit: { type: "integer", description: "Max file listings to return (default 20, max 50)." },
        },
        ["goalId"],
        ({ goalId, includeBriefText, progressLimit, notesLimit, filesLimit }) => {
          if (!isOwnerOnlyChat(this.ws, chat)) throw new Error("Goal workspace tools are owner-only.");
          return this.readGoal(goalId, "owner", {
            ownerOnly: true,
            includeBriefText: includeBriefText !== false,
            progressLimit: Number.isInteger(progressLimit) ? Math.max(1, Math.min(200, progressLimit)) : 50,
            notesLimit: Number.isInteger(notesLimit) ? Math.max(1, Math.min(50, notesLimit)) : 20,
            filesLimit: Number.isInteger(filesLimit) ? Math.max(1, Math.min(50, filesLimit)) : 20,
          });
        },
      ),
      tool(
        "goal_progress_add",
        "Log a dated progress entry to an owner goal's progress.jsonl workspace log and update the goal's progressCount and lastProgressAt.",
        {
          goalId: { type: "string", description: "Goal ID to log progress against." },
          text: { type: "string", description: "Single-line summary of concrete progress made (no secrets)." },
          confidence: { type: "number", description: "Confidence score between 0 and 1 (default 0.9)." },
          sensitivity: { type: "string", enum: ["normal", "sensitive"], description: "Sensitivity level (default normal)." },
          tags: { type: "array", items: string, description: "Optional short tags." },
        },
        ["goalId", "text"],
        ({ goalId, text, confidence, sensitivity, tags }) => {
          if (!isOwnerOnlyChat(this.ws, chat)) throw new Error("Goal workspace tools are owner-only.");
          let userIdx = -1;
          if (Array.isArray(chat?.messages)) {
            for (let i = chat.messages.length - 1; i >= 0; i--) {
              const m = chat.messages[i];
              if (m?.role === "user" && (!m.author?.memberId || m.author.memberId === "owner")) {
                userIdx = i;
                break;
              }
            }
          }
          const source =
            chat?.id && userIdx >= 0
              ? { type: "chat", chatId: chat.id, message: userIdx, messageTime: chat.messages[userIdx]?.time ?? Date.now(), botId: bot.id }
              : { type: "tool", runId: run?.id || "run", tool: "goal_progress_add", evidenceId: "progress", at: Date.now() };
          return this.addGoalProgress(goalId, {
            ownerOnly: true,
            text,
            confidence: typeof confidence === "number" ? confidence : 0.9,
            sensitivity: sensitivity === "sensitive" ? "sensitive" : "normal",
            tags,
            source,
            by: "bot",
            botId: bot.id,
            allowToolSource: true,
          }, "owner");
        },
      ),
      tool(
        "goal_subgoal_create",
        "Create a level-1 subgoal under an existing top-level owner goal. Nesting deeper than one level is rejected.",
        {
          parentGoalId: { type: "string", description: "Top-level goal ID to attach this subgoal to." },
          title: { type: "string", description: "Short subgoal title." },
          body: { type: "string", description: "Optional subgoal description." },
          category: { type: "string", enum: GOAL_CATEGORIES },
          deadlineAt: { type: "string", description: "Optional ISO-8601 deadline timestamp." },
          linkedRoutineIds: { type: "array", items: string, description: "Optional routine IDs linked to this subgoal." },
        },
        ["parentGoalId", "title"],
        ({ parentGoalId, title, body, category: cat, deadlineAt, linkedRoutineIds }) => {
          if (!isOwnerOnlyChat(this.ws, chat)) throw new Error("Goal workspace tools are owner-only.");
          const { item: parent } = this.goalItem(parentGoalId, "owner", { write: true, ownerOnly: true });
          const created = this.post(bot.id, {
            kind: "goal",
            title,
            body,
            category: cat ?? parent.category,
            deadlineAt,
            parentGoalId: parent.id,
            linkedRoutineIds,
          }, parent.spaceId, { person: "owner", isMember: false });
          return { id: created.id, parentGoalId: created.parentGoalId, title: created.title, category: created.category };
        },
      ),
      tool(
        "goal_letter_card",
        "Render a Goal Briefing Letter as an interactive A2UI chat card for the owner.",
        {
          goalId: { type: "string", description: "Goal ID." },
          date: { type: "string", description: "Optional YYYY-MM-DD letter date (defaults to latest letter)." },
        },
        ["goalId"],
        ({ goalId, date }) => {
          if (!isOwnerOnlyChat(this.ws, chat)) throw new Error("Goal briefing cards are owner-only.");
          const { item } = this.goalItem(goalId, "owner", { write: false, ownerOnly: true });
          const brief = date ? this.readGoalBrief(item.id, date, "owner") : this.listGoalBriefs(item.id, "owner", { includeContent: true }).briefs?.[0] ?? null;
          if (!brief) throw new Error("No Goal Briefing Letter exists for this goal yet.");
          const messages = buildGoalLetterA2UIMessages({ goal: item, brief, bot, read: brief.read });
          const res = applyBotA2uiMessages(this.ws, bot, chat, run, messages, { allowMembers: false });
          return { rendered: true, goalId: item.id, date: brief.date, read: brief.read, surfaceId: res.created[0] ?? res.updated[0] ?? null };
        },
      ),
      tool(
        "goal_lead_respond",
        "Accept (convert to a real goal) or dismiss an offered inferred goal lead after the owner responds to it.",
        {
          leadId: { type: "string", description: "Inferred goal lead ID (gol_...)." },
          decision: { type: "string", enum: ["convert", "dismiss"], description: "Convert the lead to a goal or dismiss it." },
          title: { type: "string", description: "Optional refined goal title when converting." },
          category: { type: "string", enum: GOAL_CATEGORIES },
          parentGoalId: { type: "string", description: "Optional top-level parent goal ID when converting into a subgoal." },
        },
        ["leadId", "decision"],
        ({ leadId, decision, title, category: cat, parentGoalId }) => {
          if (!isOwnerOnlyChat(this.ws, chat)) throw new Error("Goal leads are owner-only.");
          return this.respondGoalLead(bot.id, leadId, decision, { title, category: cat, parentGoalId }, "owner");
        },
      ),
    ];

    return [...baseTools, ...ownerGoalTools];
  }
}
