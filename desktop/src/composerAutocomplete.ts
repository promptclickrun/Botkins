// Pure composer autocomplete logic shared by Composer.tsx, MentionMenu.tsx, and unit tests.
// Keeps trigger detection, teammate rosters, option filtering/ranking, and catalog caching free
// of React/DOM dependencies so node:test can verify desktop parity directly.
import type { PullRequest } from "../desktop/remote/client/types";
import type { Bot, Capability, Catalog, Mentionables } from "./types";
import type { RailRef } from "./shared/composerRail";

export type Trigger = { sigil: "@" | "#"; query: string; start: number };

/** The "@" or "#" being typed at the caret: at the start of the message, after whitespace, or after an opening bracket, never inside a word. */
export function findTrigger(draft: string, caret: number): Trigger | null {
  const at = Math.max(0, Math.min(caret, draft.length));
  const m = /(?:^|[\s(\[{])([@#])([^\n/@#]{0,60})$/.exec(draft.slice(0, at));
  if (!m || /^\s/.test(m[2])) return null;
  return { sigil: m[1] as "@" | "#", query: m[2], start: at - m[2].length - 1 };
}

/**
 * The teammates "@" offers in a one-bot chat (matching mobile's `teammates()` in compose.ts and
 * desktop/teamwork.mjs `roster()`): other non-hidden bots on the same host with Teamwork on.
 */
export function teammatesForBot(bots: Bot[], ownBotId: string | undefined, teamworkOn: boolean | undefined): Bot[] {
  const own = bots.find((bot) => bot.id === ownBotId);
  if (teamworkOn === false || !own || own.teamwork === false) return [];
  const ownHost = own.hostId ?? "local";
  return bots
    .filter((bot) => bot.id !== own.id && bot.teamwork !== false && !bot.hidden && (bot.hostId ?? "local") === ownHost)
    .slice(0, 16);
}

export type MentionOptionBase = {
  key: string;
  group: "People" | "Bots" | "Teammates" | "Projects" | "Epics" | "Tasks" | "Wiki" | "Files" | "Pull requests";
  name: string;
  hint?: string;
  tag?: string;
  /** The inline label inserted in the draft, such as "@Glory" or "#Website". */
  token: string;
  kind: "person" | "bot" | "everyone" | "project" | "epic" | "task" | "wiki" | "file" | "pr";
  bot?: Bot;
  /** The identity behind a person, bot or pull request label (shared/composerRail.ts). */
  ref?: RailRef;
  /** A record: sent as a mention, which the computer turns into context for the model. */
  mention?:
    | { kind: "project"; id: string; label: string }
    | { kind: "task"; id: string; label: string; taskKind?: "task" | "epic"; status?: "later" | "ready" | "working" | "review" | "blocked" | "done" | "archived" }
    | { kind: "wiki"; path: string; label: string }
    | { kind: "file"; path: string; label: string };
};

const MENTION_LIMIT = 50;

/**
 * Builds the grouped, filtered, ranked option list for "@" and "#".
 * - "@" lists chat people first, then group chat members (+ "@everyone") or one-bot teammates,
 *   then projects, wiki pages, and files (a record's chip reads `#Label` so it never looks like
 *   a bot mention in a group chat).
 * - "#" lists projects (this chat's first), wiki pages, files, and project pull requests.
 */
export function buildMentionOptions({
  sigil,
  query,
  data,
  members,
  teammates,
  pulls = [],
  people = [],
}: {
  sigil: "@" | "#";
  query: string;
  data?: Mentionables;
  members?: Bot[];
  teammates?: Bot[];
  pulls?: PullRequest[];
  people?: { id: string; name: string; hint?: string }[];
}): MentionOptionBase[] {
  const q = query.toLowerCase();
  const hit = (...texts: (string | undefined)[]) => !q || texts.some((t) => t?.toLowerCase().includes(q));
  const ranked = <T extends { name: string }>(list: T[]) =>
    list
      .map((item, i) => ({ item, rank: q && item.name.toLowerCase().startsWith(q) ? 0 : 1, i }))
      .sort((a, b) => a.rank - b.rank || a.i - b.i)
      .map((r) => r.item)
      .slice(0, MENTION_LIMIT);
  const out: MentionOptionBase[] = [];

  if (sigil === "@") {
    if (people.length) {
      for (const p of ranked(people.filter((person) => hit(person.name, person.hint)))) {
        out.push({
          key: "person:" + p.id,
          group: "People",
          name: "@" + p.name,
          hint: p.hint,
          token: "@" + p.name,
          kind: "person",
          ref: { kind: "person", id: p.id, name: p.name },
        });
      }
    }
    if (members?.length) {
      const bots = [
        ...members.map((b) => ({ id: b.id, name: b.name, hint: b.role, bot: b as Bot | undefined })),
        ...(members.length > 1 ? [{ id: "everyone", name: "everyone", hint: "Every member answers", bot: undefined }] : []),
      ].filter((b) => hit(b.name, b.id === "everyone" ? "everyone all" : b.hint));
      for (const b of ranked(bots)) {
        out.push({
          key: "bot:" + b.id,
          group: "Bots",
          name: "@" + b.name,
          hint: b.hint,
          token: "@" + b.name,
          kind: b.bot ? "bot" : "everyone",
          bot: b.bot,
          ref: b.bot ? { kind: "bot", id: b.id, name: b.name } : { kind: "everyone" },
        });
      }
    } else if (teammates?.length) {
      for (const b of ranked(teammates.filter((bot) => hit(bot.name, bot.role)))) {
        out.push({
          key: "bot:" + b.id,
          group: "Teammates",
          name: "@" + b.name,
          hint: b.role,
          token: "@" + b.name,
          kind: "bot",
          bot: b,
          ref: { kind: "bot", id: b.id, name: b.name },
        });
      }
    }
  }

  if (sigil === "@") {
    for (const name of data?.externalNames ?? []) {
      if (hit(name)) out.push({ key: "external:" + name, group: "Teammates", name: "@" + name,
        hint: "External agent", token: "@" + name, kind: "bot" });
    }
  }
  const projects = (data?.projects ?? []).filter((p) => hit(p.name, p.hint));
  for (const p of ranked(projects).sort((a, b) => Number(!!b.current) - Number(!!a.current))) {
    out.push({
      key: "project:" + p.id,
      group: "Projects",
      name: p.name,
      hint: p.hint,
      tag: p.current ? "This chat" : undefined,
      token: "#" + p.name,
      kind: "project",
      mention: { kind: "project", id: p.id, label: p.name },
    });
  }
  const allTasks = (data?.tasks ?? []).map((t) => ({ ...t, name: t.title }));
  for (const epic of ranked(allTasks.filter((t) => t.kind === "epic" && hit(t.title, t.hint, "epic")))) {
    out.push({
      key: "task:" + epic.id,
      group: "Epics",
      name: epic.title,
      hint: epic.hint,
      tag: "Epic",
      token: "#" + epic.title,
      kind: "epic",
      mention: { kind: "task", id: epic.id, label: epic.title, taskKind: "epic", status: epic.status },
    });
  }
  for (const t of ranked(allTasks.filter((t) => t.kind !== "epic" && hit(t.title, t.hint, t.status)))) {
    out.push({
      key: "task:" + t.id,
      group: "Tasks",
      name: t.title,
      hint: t.hint,
      token: "#" + t.title,
      kind: "task",
      mention: { kind: "task", id: t.id, label: t.title, taskKind: "task", status: t.status },
    });
  }
  const pages = (data?.wiki ?? []).map((p) => ({ ...p, name: p.title }));
  for (const p of ranked(pages.filter((p) => hit(p.title, p.hint)))) {
    out.push({
      key: "wiki:" + p.path,
      group: "Wiki",
      name: p.title,
      hint: p.hint,
      token: "#" + p.title,
      kind: "wiki",
      mention: { kind: "wiki", path: p.path, label: p.title },
    });
  }
  for (const f of ranked((data?.files ?? []).filter((f) => hit(f.name, f.folder, f.where)))) {
    out.push({
      key: "file:" + f.path,
      group: "Files",
      name: f.name,
      hint: [f.folder, f.where].filter(Boolean).join(" · "),
      token: "#" + f.name,
      kind: "file",
      mention: { kind: "file", path: f.path, label: f.name },
    });
  }
  if (sigil === "#") {
    for (const pull of pulls) {
      out.push({
        key: "pr:" + pull.number,
        group: "Pull requests",
        name: "#" + pull.number + " " + pull.title,
        hint: [pull.draft && pull.state === "open" ? "draft" : pull.state, pull.author].filter(Boolean).join(" · "),
        token: "#" + pull.number + " " + pull.title,
        kind: "pr",
        ref: { kind: "pr", number: pull.number, title: pull.title, url: pull.url },
      });
    }
  }
  return out;
}

/** The order "/" lists its kinds in, and the headings over them (Composer.tsx). */
export const SLASH_KINDS: readonly Capability["kind"][] = ["Command", "Skill", "Tool"];

/**
 * Filters and ranks slash menu options (commands, skills, script commands, and tools).
 * Equal matches are listed as commands, then skills, then tools, as on the phone. Mid-prompt
 * (`atStart === false`) offers only Skills and Tools (unless choosing a subcommand).
 */
export function filterSlashOptions(
  options: Capability[],
  query: string,
  busy: boolean,
  subcommandMode: boolean,
  atStart = true,
): Capability[] {
  const q = query.toLowerCase();
  const rank = (c: Capability) => {
    if (!q) return 0;
    const names = [c.command, c.name, ...(c.aliases ?? [])].map((n) => n.replace(/^\//, "").toLowerCase());
    if (names.includes(q)) return 0;
    if (names.some((n) => n.startsWith(q))) return 1;
    return 2;
  };
  return options
    .filter(
      (c) =>
        (!busy || c.duringTurn || subcommandMode) &&
        (subcommandMode || atStart || c.kind === "Skill" || c.kind === "Tool") &&
        (!q ||
          [c.command, c.name, c.source, c.description, ...(c.aliases ?? [])].some((t) =>
            t?.toLowerCase().includes(q),
          )),
    )
    .sort((a, b) => rank(a) - rank(b) || SLASH_KINDS.indexOf(a.kind) - SLASH_KINDS.indexOf(b.kind));
}

/**
 * Per-chat/bot slash catalog cache so typing "/" is instant on desktop (including over remote Link
 * or relay). Keyed by `(botId, chatId, sourceKey)` so skill/tool/MCP changes refresh automatically.
 */
export type CatalogCacheEntry = {
  sourceKey: string;
  time: number;
  data: Catalog;
};

export const CATALOG_CACHE_TTL_MS = 60_000;
export const CATALOG_PENDING_TTL_MS = 3_000;

export class CatalogCache {
  private entries = new Map<string, CatalogCacheEntry>();
  private inflight = new Map<string, Promise<Catalog>>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private key(botId: string, chatId: string | undefined) {
    return botId + "|" + (chatId ?? "");
  }

  /** Returns cached catalog data immediately if present for this sourceKey (even if slightly stale for instant UI). */
  peek(botId: string, chatId: string | undefined, sourceKey: string): Catalog | undefined {
    const entry = this.entries.get(this.key(botId, chatId));
    if (!entry || entry.sourceKey !== sourceKey) return undefined;
    return entry.data;
  }

  /** Whether the cached entry is still fresh enough to skip a network/IPC round-trip. */
  isFresh(botId: string, chatId: string | undefined, sourceKey: string): boolean {
    const entry = this.entries.get(this.key(botId, chatId));
    if (!entry || entry.sourceKey !== sourceKey) return false;
    const pending = entry.data.servers?.some((s) => s.status === "pending");
    const ttl = pending ? CATALOG_PENDING_TTL_MS : CATALOG_CACHE_TTL_MS;
    return this.now() - entry.time < ttl;
  }

  /** Fetches (or returns fresh cached / coalesced in-flight) catalog for a bot/chat. */
  load(
    botId: string,
    chatId: string | undefined,
    sourceKey: string,
    fetcher: (botId: string, chatId: string | undefined) => Promise<Catalog>,
    { force = false }: { force?: boolean } = {},
  ): Promise<Catalog> {
    const k = this.key(botId, chatId);
    if (!force && this.isFresh(botId, chatId, sourceKey)) {
      return Promise.resolve(this.entries.get(k)!.data);
    }
    const flightKey = k + "|" + sourceKey;
    const existing = this.inflight.get(flightKey);
    if (existing) return existing;
    const promise = fetcher(botId, chatId)
      .then((data) => {
        if (this.entries.size >= 32 && !this.entries.has(k)) {
          const oldest = this.entries.keys().next().value;
          if (oldest !== undefined) this.entries.delete(oldest);
        }
        this.entries.set(k, { sourceKey, time: this.now(), data });
        return data;
      })
      .finally(() => {
        if (this.inflight.get(flightKey) === promise) this.inflight.delete(flightKey);
      });
    this.inflight.set(flightKey, promise);
    return promise;
  }

  clear() {
    this.entries.clear();
    this.inflight.clear();
  }
}

export const sharedCatalogCache = new CatalogCache();
