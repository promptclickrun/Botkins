import { useEffect, useState, type ReactNode } from "react";
import type { Calls, PullRequest } from "../desktop/remote/client/types";
import { GitPullRequest, BookOpen, CheckSquare, FileText, FolderKanban, Layers, Newspaper, User, Users, X } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { buildMentionOptions, findTrigger, type MentionOptionBase } from "./composerAutocomplete";
import type { Bot, Mention, MentionInput, Mentionables } from "./types";
import { refKey, refLabel, type RailRef } from "./shared/composerRail";
import "./mentions.css";

export { findTrigger };

/** A record picked in the composer: what is sent, plus the label its rail chip shows. */
export type DraftMention = Exclude<Mention, { kind: "label" }>;
export const MAX_MENTIONS = 12;

export const mentionKey = (m: Mention | MentionInput) => m.kind + ":" + ("id" in m ? m.id : m.path);
export const toInput = (m: DraftMention): MentionInput =>
  "path" in m ? { kind: m.kind, path: m.path } : { kind: m.kind, id: m.id };

export function MentionIcon({ kind, taskKind, size = 13 }: { kind: Mention["kind"]; taskKind?: "task" | "epic"; size?: number }) {
  return kind === "project" ? (
    <FolderKanban size={size} aria-hidden="true" />
  ) : kind === "task" ? (
    taskKind === "epic" ? <Layers size={size} aria-hidden="true" /> : <CheckSquare size={size} aria-hidden="true" />
  ) : kind === "wiki" ? (
    <BookOpen size={size} aria-hidden="true" />
  ) : kind === "file" ? (
    <FileText size={size} aria-hidden="true" />
  ) : kind === "board" ? (
    <Newspaper size={size} aria-hidden="true" />
  ) : null;
}
const BOARD_NAMES = { feed: "Feed", idea: "Ideas", goal: "Goals" };

// The lists read the disk for files, so a menu reuses what it fetched for a few seconds.
const cache = new Map<string, { time: number; data: Promise<Mentionables> }>();
const FRESH_MS = 5000;
function load(chatId: string | undefined, botId: string) {
  const key = (chatId ?? "") + "|" + botId;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.time < FRESH_MS) return hit.data;
  const data = window.botkins.mentionables(chatId, chatId ? undefined : botId);
  cache.set(key, { time: Date.now(), data });
  data.catch(() => cache.delete(key));
  return data;
}

/** What "@" and "#" can mention, fetched when a menu opens. */
export function useMentionables(active: boolean, chatId: string | undefined, botId: string) {
  const [data, setData] = useState<Mentionables>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (!active) return;
    let live = true;
    setError("");
    load(chatId, botId)
      .then((d) => live && setData(d))
      .catch((e) => live && setError(String(e?.message || e)));
    return () => {
      live = false;
    };
  }, [active, chatId, botId]);
  return { data, error, loading: active && !data && !error };
}

export function useProjectPulls(chatId: string | undefined, query: string) {
  const [result, setResult] = useState<{ chatId: string; query: string; value: ReturnType<Calls["link.pullRequests"]> }>();
  useEffect(() => {
    if (!chatId) return;
    let live = true;
    const timer = setTimeout(async () => {
      const value = await window.botkins["link.pullRequests"]({ chatId }, query)
        .catch(() => ({ available: false, reason: "Couldn't load pull requests.", items: [] }));
      if (live) setResult({ chatId, query, value });
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [chatId, query]);
  const value = result && result.chatId === chatId && result.query === query ? result.value : undefined;
  return { value, loading: !!chatId && !value };
}

export type MentionOption = {
  key: string;
  group: MentionOptionBase["group"];
  name: string;
  hint?: string;
  tag?: string;
  icon: ReactNode;
  /** A person, bot or pull request, kept on the rail until the message is sent. */
  ref?: RailRef;
  /** A record, sent as a mention for the computer to turn into context. */
  mention?: DraftMention;
};

function iconFor(item: MentionOptionBase): ReactNode {
  switch (item.kind) {
    case "person":
      return <User size={15} aria-hidden="true" />;
    case "bot":
      return item.bot ? <BotAvatar bot={item.bot} size={22} /> : <Users size={15} aria-hidden="true" />;
    case "everyone":
      return <Users size={15} aria-hidden="true" />;
    case "project":
      return <MentionIcon kind="project" size={15} />;
    case "epic":
      return <MentionIcon kind="task" taskKind="epic" size={15} />;
    case "task":
      return <MentionIcon kind="task" taskKind="task" size={15} />;
    case "wiki":
      return <MentionIcon kind="wiki" size={15} />;
    case "file":
      return <MentionIcon kind="file" size={15} />;
    case "pr":
      return <GitPullRequest size={15} aria-hidden="true" />;
  }
}

/** The menu's options for a trigger, grouped and filtered by the typed text. */
export function mentionOptions(
  sigil: "@" | "#",
  query: string,
  data: Mentionables | undefined,
  members: Bot[] | undefined,
  pulls: PullRequest[] = [],
  people: { id: string; name: string; hint?: string }[] = [],
  teammates: Bot[] | undefined = undefined,
): MentionOption[] {
  return buildMentionOptions({ sigil, query, data, members, teammates, pulls, people }).map((item) => ({
    key: item.key,
    group: item.group,
    name: item.name,
    hint: item.hint,
    tag: item.tag,
    icon: iconFor(item),
    ...(item.ref && { ref: item.ref }),
    ...(item.mention && { mention: item.mention }),
  }));
}

/** The "@" or "#" popup, in the "/" menu's look and listbox pattern. */
export function MentionMenu({
  id,
  sigil,
  options,
  selected,
  loading,
  error,
  filtered,
  pick,
}: {
  id: string;
  sigil: "@" | "#";
  options: MentionOption[];
  selected: number;
  loading: boolean;
  error: string;
  filtered: boolean;
  pick: (i: number) => void;
}) {
  const label = sigil === "#" ? "Mention a project, epic, task, wiki page or file" : "Mention a person, bot, project, epic, task, page or file";
  const empty =
    sigil === "#"
      ? filtered
        ? "No matching projects, epics, tasks, pages or files"
        : "No projects, epics, tasks, pages or files yet"
      : filtered
        ? "No matching people, bots or records"
        : "No people, bots or records to mention";
  const groups: { name: MentionOption["group"]; items: { o: MentionOption; i: number }[] }[] = [];
  options.forEach((o, i) => {
    const last = groups.at(-1);
    if (last?.name === o.group) last.items.push({ o, i });
    else groups.push({ name: o.group, items: [{ o, i }] });
  });
  return (
    <div
      className="slash-menu mention-menu record-menu"
      id={id}
      role="listbox"
      aria-label={label}
      onMouseDown={(e) => e.preventDefault()}
    >
      {groups.map((g) => (
        <div role="group" aria-labelledby={id + "-g-" + g.name} key={g.name}>
          <div className="slash-heading" id={id + "-g-" + g.name}>
            {g.name}
          </div>
          {g.items.map(({ o, i }) => (
            <button
              type="button"
              role="option"
              id={id + "-x" + i}
              aria-selected={i === selected}
              key={o.key}
              tabIndex={-1}
              title={o.mention?.kind === "file" ? o.mention.path : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(i)}
            >
              <span className="mention-name">
                <span className="mention-icon">{o.icon}</span>
                <strong>{o.name}</strong>
                {o.tag && <em>{o.tag}</em>}
              </span>
              {o.hint && <small>{o.hint}</small>}
            </button>
          ))}
        </div>
      ))}
      {loading ? (
        <p>Loading…</p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        !options.length && <p>{empty}</p>
      )}
    </div>
  );
}

/** The people, bots and pull requests on the composer's rail, each removable. */
export function RefChips({ list, remove, openLink }: { list: RailRef[]; remove: (ref: RailRef) => void; openLink: (url: string) => void }) {
  if (!list.length) return null;
  return (
    <ul className="attach-chips mention-chips" aria-label="Addressed and linked">
      {list.map((ref) => {
        const label = refLabel(ref);
        return (
          <li key={refKey(ref)} className={"mention-chip " + ref.kind} title={ref.kind === "pr" ? ref.url : label}>
            {ref.kind === "pr" ? (
              <a className="mention-open pr-reference" href={ref.url} onClick={(event) => { event.preventDefault(); openLink(ref.url); }}>
                <GitPullRequest size={13} aria-hidden="true" />
                <span>{label}</span>
              </a>
            ) : (
              <>
                {ref.kind === "person" ? <User size={13} aria-hidden="true" /> : <Users size={13} aria-hidden="true" />}
                <span>{label}</span>
              </>
            )}
            <button type="button" aria-label={"Remove " + label} onClick={() => remove(ref)}>
              <X size={12} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Mention chips: removable in the composer, and under a sent message, where records open on click. */
export function MentionChips({
  list,
  remove,
  open,
  canOpen = () => true,
  sent,
}: {
  list: Mention[];
  remove?: (m: Mention) => void;
  open?: (m: Mention) => void;
  /** Whether a record still exists; a removed one shows as a plain chip. */
  canOpen?: (m: Mention) => boolean;
  sent?: boolean;
}) {
  if (!list.length) return null;
  return (
    <ul className={"attach-chips mention-chips" + (sent ? " sent" : "")} aria-label="Mentions">
      {list.map((m) => {
        const taskKind = m.kind === "task" ? m.taskKind : undefined;
        const body = (
          <>
            <MentionIcon kind={m.kind} taskKind={taskKind} />
            <span>{m.label}</span>
          </>
        );
        const title =
          m.kind === "file"
            ? m.path
            : m.kind === "wiki"
              ? "Wiki page · " + m.label
              : m.kind === "project"
                ? "Project · " + m.label
                : m.kind === "task"
                  ? (taskKind === "epic" ? "Epic · " : "Task · ") + m.label
                  : m.label;
        // A Today item sent with a message shows as a card: what it is, its title and how it begins.
        if (sent && m.kind === "board") {
          const card = (
            <>
              <small>
                <MentionIcon kind="board" /> From Today{m.board ? " · " + BOARD_NAMES[m.board] : ""}
              </small>
              <strong>{m.label}</strong>
              {m.body && <span className="mention-card-body">{m.body}</span>}
            </>
          );
          return (
            <li key={mentionKey(m)} className="mention-card">
              {open && canOpen(m) ? (
                <button type="button" className="mention-open" aria-label={"Open Today for " + m.label} onClick={() => open(m)}>
                  {card}
                </button>
              ) : (
                card
              )}
            </li>
          );
        }
        return (
          <li key={mentionKey(m)} title={title} className={"mention-chip " + m.kind + (taskKind === "epic" ? " epic" : "")}>
            {open && m.kind !== "file" && canOpen(m) ? (
              <button
                type="button"
                className="mention-open"
                aria-label={"Open " + (m.kind === "wiki" ? "wiki page " : m.kind === "board" ? "Today for " : m.kind === "task" ? (taskKind === "epic" ? "epic " : "task ") : "project ") + m.label}
                onClick={() => open(m)}
              >
                {body}
              </button>
            ) : (
              body
            )}
            {remove && (
              <button type="button" aria-label={"Remove " + m.label} onClick={() => remove(m)}>
                <X size={12} />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
