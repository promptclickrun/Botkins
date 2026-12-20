// Notebook display, filtering and editing rules shared by desktop and phone.
import {
  notebookKinds,
  notebookSections,
  type NotebookInput,
  type NotebookKind,
  type NotebookNote,
  type NotebookQuery,
} from "./projectNotebook.ts";
export * from "./projectNotebook.ts";

export type NotebookView = "overview" | "journal" | "wiki";
export const NOTEBOOK_VIEWS: { value: NotebookView; label: string }[] = [
  { value: "overview", label: "Overview" },
  { value: "journal", label: "Journal" },
  { value: "wiki", label: "Wiki" },
];

/** The word on a note's badge. */
export const KIND_LABEL: Record<NotebookKind, string> = { blocker: "Blocked", decision: "Decision", handoff: "Handoff", finding: "Finding" };
/** The kinds a person picks from when writing a note. */
export const KIND_CHOICES: { value: NotebookKind; label: string }[] = [
  { value: "blocker", label: "Blocker" },
  { value: "decision", label: "Decision" },
  { value: "handoff", label: "Handoff" },
  { value: "finding", label: "Finding" },
];

export const NOTE_MAX = 600;
export const TOPIC_MAX = 120;

export type DateRange = "any" | "today" | "week" | "month";
export const DATE_RANGES: { value: DateRange; label: string }[] = [
  { value: "any", label: "Any time" },
  { value: "today", label: "Today" },
  { value: "week", label: "Past 7 days" },
  { value: "month", label: "Past 30 days" },
];

export type NotebookFilters = { query: string; kind?: NotebookKind; author?: string; topic?: string; task?: string; range: DateRange };
export const NO_FILTERS: NotebookFilters = { query: "", range: "any" };
export const filtering = (f: NotebookFilters) => !!(f.query.trim() || f.kind || f.author || f.topic || f.task || f.range !== "any");

/** When a date range starts, as the computer's ISO time. */
export function sinceFor(range: DateRange, now = Date.now()): string | undefined {
  if (range === "any") return undefined;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (range === "week") start.setDate(start.getDate() - 6);
  if (range === "month") start.setDate(start.getDate() - 29);
  return start.toISOString();
}

/** What a view and its filters ask the computer for. The search covers the notes' text, author and their task, branch, PR and topic. */
export function notebookQuery(view: NotebookView, filters: NotebookFilters, cursor?: string, now = Date.now()): NotebookQuery {
  const query: NotebookQuery = { view };
  const text = filters.query.trim();
  if (text) query.query = text;
  if (filters.kind) query.kind = filters.kind;
  if (filters.author) query.author = filters.author;
  if (filters.topic) query.topic = filters.topic;
  if (filters.task) query.task = filters.task;
  const since = sinceFor(filters.range, now);
  if (since) query.since = since;
  if (cursor) query.cursor = cursor;
  return query;
}

/** Adds a page of notes after the ones shown, dropping any the computer sent twice. */
export function appendNotes(shown: NotebookNote[], more: NotebookNote[]): NotebookNote[] {
  const seen = new Set(shown.map((n) => n.id));
  return [...shown, ...more.filter((n) => !seen.has(n.id))];
}

export const noteTime = (note: Pick<NotebookNote, "at">) => Date.parse(note.at) || 0;
export const isOpen = (note: NotebookNote) => !note.resolved && !note.historical;

/** Overview: what's still open, by kind (Needs attention, Decisions, Next steps, Findings). */
export function overviewGroups(notes: NotebookNote[]): { kind: NotebookKind; title: string; notes: NotebookNote[] }[] {
  return notebookKinds.map((kind) => ({ kind, title: notebookSections[kind], notes: notes.filter((n) => n.kind === kind && isOpen(n)) }));
}

export const prLabel = (pr: string) => {
  const n = /\/pull\/(\d+)/.exec(pr)?.[1] ?? /^#?(\d+)$/.exec(pr.trim())?.[1];
  return n ? "PR " + n : pr;
};
export const prUrl = (pr: string) => (/^https:\/\/\S+$/.test(pr.trim()) ? pr.trim() : undefined);
export const shortCommit = (commit: string) => (/^[0-9a-f]{12,}$/i.test(commit) ? commit.slice(0, 7) : commit);

export type JournalTopic = { key: string; topic?: string; prs: string[]; branches: string[]; notes: NotebookNote[] };
export type JournalDay = { key: string; time: number; topics: JournalTopic[] };

const dayKey = (time: number) => {
  const d = new Date(time);
  return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
};

/** Journal: newest day first, then each topic of the day with the pull requests and branches its notes name. */
export function journalDays(notes: NotebookNote[]): JournalDay[] {
  const days: JournalDay[] = [];
  const byDay = new Map<string, JournalDay>();
  for (const note of [...notes].sort((a, b) => noteTime(b) - noteTime(a))) {
    const time = noteTime(note);
    const key = dayKey(time);
    let day = byDay.get(key);
    if (!day) {
      day = { key, time, topics: [] };
      byDay.set(key, day);
      days.push(day);
    }
    const topicKey = note.topic?.trim().toLowerCase() || "";
    let topic = day.topics.find((t) => t.key === topicKey);
    if (!topic) {
      topic = { key: topicKey, topic: note.topic?.trim() || undefined, prs: [], branches: [], notes: [] };
      day.topics.push(topic);
    }
    topic.notes.push(note);
    if (note.pr && !topic.prs.includes(note.pr)) topic.prs.push(note.pr);
    if (note.branch && !topic.branches.includes(note.branch)) topic.branches.push(note.branch);
  }
  return days;
}

export const hasHistory = (note: NotebookNote) => !!(note.replaces || note.resolved?.replacedBy);

export type NoteDraft = { kind: NotebookKind; text: string; topic: string; branch: string; pr: string; commit: string; artifact: string; suggestWiki: boolean };
export const emptyDraft = (kind: NotebookKind = "finding"): NoteDraft => ({ kind, text: "", topic: "", branch: "", pr: "", commit: "", artifact: "", suggestWiki: false });
export const draftOf = (note: NotebookNote): NoteDraft => ({
  kind: note.kind,
  text: note.text,
  topic: note.topic ?? "",
  branch: note.branch ?? "",
  pr: note.pr ?? "",
  commit: note.commit ?? "",
  artifact: note.artifact ?? "",
  suggestWiki: !!note.suggestWiki,
});

/** What a draft saves, or why it can't. An edit names the note it replaces; the computer records who wrote it. */
export function noteInput(draft: NoteDraft, replaces?: string): { input?: NotebookInput; error?: string } {
  const text = draft.text.trim();
  if (!text) return { error: "Write the note first." };
  if (text.length > NOTE_MAX) return { error: "Keep a note under " + NOTE_MAX + " characters." };
  const topic = draft.topic.trim();
  if (topic.length > TOPIC_MAX) return { error: "Keep the topic under " + TOPIC_MAX + " characters." };
  const input: NotebookInput = { kind: draft.kind, text };
  if (topic) input.topic = topic;
  for (const key of ["branch", "pr", "commit", "artifact"] as const) {
    const value = draft[key].trim();
    if (value) input[key] = value;
  }
  if (draft.suggestWiki) input.suggestWiki = true;
  if (replaces) input.replaces = replaces;
  return { input };
}

/** The authors a filter can pick: everyone in the notes shown, the person first. */
export function authorsIn(notes: NotebookNote[]): string[] {
  const names = [...new Set(notes.map((n) => n.by).filter(Boolean))];
  return names.sort((a, b) => (a === "You" ? -1 : b === "You" ? 1 : a.localeCompare(b)));
}

export function tasksIn(notes: NotebookNote[]): { id: string; title: string }[] {
  const tasks = new Map<string, string>();
  for (const n of notes) if (n.task) tasks.set(n.task.id ?? n.task.title, n.task.title);
  return [...tasks].map(([id, title]) => ({ id, title }));
}

export function topicsIn(notes: NotebookNote[]): string[] {
  return [...new Set(notes.map((n) => n.topic?.trim()).filter((t): t is string => !!t))].sort((a, b) => a.localeCompare(b));
}

/** Notes that belong beside a wiki page: same topic as the page title, or offered for the wiki. */
export function relatedNotes(notes: NotebookNote[], title: string): NotebookNote[] {
  const t = title.trim().toLowerCase();
  return notes.filter((n) => isOpen(n) && !!t && n.topic?.trim().toLowerCase() === t);
}
