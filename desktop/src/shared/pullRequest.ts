// How a pull request is shown, for both apps: its state, the checks' roll-up, the review decision,
// the merge row, words for counts, branches and times, the timeline's order, the github.com pull
// requests a chat names (for its card), and the diff's lines with a small, bounded word diff.
// Pure: no React, no DOM, no platform. Each app maps the icon names to its own lucide icons and
// the tones to its own theme colors. Adapted from T3 Code's pull request presentation
// (apps/web/src/components/pullRequest/pullRequestPresentation.tsx, pullRequestIcons.tsx and
// apps/mobile/src/features/pull-requests/pullRequestStatus.ts; MIT, see THIRD-PARTY-NOTICES.txt).

// ---- What the computer sends (`link.pullRequest`, "pr-panel-v2" adds the optional fields) ----

export type PullRequestCheck = { name: string; result: string; url?: string; startedAt?: string; completedAt?: string; workflow?: string };
export type PullRequestLabel = { name: string; color?: string };
export type PullRequestEvent =
  | { kind: "comment"; author?: string; at: string; body: string; url?: string }
  | { kind: "review"; author?: string; at: string; body: string; state: string }
  | { kind: "commit"; author?: string; at: string; title: string; sha: string };
/** The fields "pr-panel-v2" adds to a pull request's detail. Each one can be missing. */
export type PullRequestMore = {
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  /** "mergeable", "conflicting" or "unknown" (GitHub is still checking). */
  mergeable?: string;
  /** GitHub's merge state, lower case with spaces: "clean", "behind", "blocked", "dirty", "draft", "has hooks", "unstable", "unknown". */
  mergeState?: string;
  labels?: PullRequestLabel[];
  reviewers?: string[];
  mergedAt?: string;
  closedAt?: string;
  timeline?: PullRequestEvent[];
  /** One sentence when the timeline was cut or couldn't be read. */
  timelineNote?: string;
};
/** A pull request's detail as the panels read it: the "pr-panel-v1" fields and the optional "pr-panel-v2" ones. */
export type PullRequestView = PullRequestMore & {
  number: number;
  title: string;
  url: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  author?: string;
  head?: string;
  base?: string;
  updatedAt?: string;
  repository?: string;
  body: string;
  createdAt: string;
  summary: string;
  review: string;
  checks: PullRequestCheck[];
  files: { path: string; additions: number; deletions: number }[];
};

// ---- Looks: an icon name (lucide), a tone (a theme color) and plain words ----

export type Tone = "success" | "danger" | "warning" | "info" | "muted";
export type IconName =
  | "GitPullRequestArrow" | "GitPullRequestDraft" | "GitPullRequestClosed" | "GitMerge" | "TriangleAlert"
  | "CircleCheck" | "CircleX" | "CircleDot" | "LoaderCircle" | "OctagonX" | "CircleSlash" | "CircleDashed"
  | "UserCheck" | "UserRoundX" | "UserRound" | "MessageSquare" | "GitCommitHorizontal" | "GitBranch" | "ShieldAlert" | "FileText";
export type Look = { icon: IconName; tone: Tone; label: string };

type StateInput = { state: string; draft?: boolean };
export type PrState = "open" | "draft" | "closed" | "merged";

export function stateOf(pr: StateInput): PrState {
  if (pr.state === "merged" || pr.state === "closed") return pr.state;
  return pr.draft ? "draft" : "open";
}

export const STATE_LOOK: Record<PrState, Look> = {
  open: { icon: "GitPullRequestArrow", tone: "success", label: "Open" },
  draft: { icon: "GitPullRequestDraft", tone: "muted", label: "Draft" },
  closed: { icon: "GitPullRequestClosed", tone: "danger", label: "Closed" },
  merged: { icon: "GitMerge", tone: "info", label: "Merged" },
};

export const stateLookOf = (pr: StateInput): Look => STATE_LOOK[stateOf(pr)];

type MergeInput = StateInput & { mergeable?: string; mergeState?: string; base?: string };

/** The small conflict mark beside the state: only on an open pull request that is ready for review. */
export function conflictOf(pr: MergeInput): Look | null {
  if (stateOf(pr) !== "open" || pr.mergeable !== "conflicting") return null;
  return { icon: "TriangleAlert", tone: "danger", label: pr.base ? "Conflicts with " + pr.base : "Has conflicts" };
}

/** The Summary's merge row, or null when the computer sent nothing to say it with. */
export function mergeLook(pr: MergeInput): Look | null {
  const state = stateOf(pr);
  const base = pr.base;
  if (state === "merged") return { icon: "GitMerge", tone: "info", label: base ? "Merged into " + base : "Merged" };
  if (state === "closed") return { icon: "GitPullRequestClosed", tone: "muted", label: "Closed without merging" };
  if (pr.mergeable === undefined && pr.mergeState === undefined) return null;
  if (state === "draft") return { icon: "GitPullRequestDraft", tone: "muted", label: "Draft: not ready to merge" };
  if (pr.mergeable === "conflicting" || pr.mergeState === "dirty") return conflictOf({ ...pr, mergeable: "conflicting" });
  if (pr.mergeable === "unknown" || pr.mergeState === "unknown") return { icon: "LoaderCircle", tone: "muted", label: "Checking for conflicts" };
  if (pr.mergeState === "behind") return { icon: "GitBranch", tone: "warning", label: base ? "Behind " + base : "Behind its base branch" };
  if (pr.mergeState === "blocked") return { icon: "ShieldAlert", tone: "warning", label: "Blocked until its rules are met" };
  return { icon: "CircleCheck", tone: "success", label: base ? "No conflicts with " + base : "No conflicts" };
}

// ---- Checks ----

export type CheckStatus = "pending" | "action-required" | "success" | "failure" | "cancelled" | "skipped" | "neutral";

const CHECK_WORDS: Record<string, CheckStatus> = {
  success: "success",
  failure: "failure", error: "failure", "timed out": "failure", "startup failure": "failure", stale: "failure",
  cancelled: "cancelled", skipped: "skipped", neutral: "neutral", "action required": "action-required",
  "in progress": "pending", queued: "pending", requested: "pending", waiting: "pending", pending: "pending", expected: "pending",
};

/** The computer's result words ("in progress", "timed out", "SUCCESS") as one of seven statuses. */
export function checkStatusOf(result: string | undefined): CheckStatus {
  return CHECK_WORDS[String(result ?? "").toLowerCase().replaceAll("_", " ").trim()] ?? "neutral";
}

export const CHECK_LOOK: Record<CheckStatus, Look> = {
  pending: { icon: "LoaderCircle", tone: "warning", label: "Running" },
  "action-required": { icon: "CircleDot", tone: "warning", label: "Waiting for action" },
  success: { icon: "CircleCheck", tone: "success", label: "Passed" },
  failure: { icon: "CircleX", tone: "danger", label: "Failed" },
  cancelled: { icon: "OctagonX", tone: "muted", label: "Cancelled" },
  skipped: { icon: "CircleSlash", tone: "muted", label: "Skipped" },
  neutral: { icon: "CircleDashed", tone: "muted", label: "Neutral" },
};

/** A check's look. A workflow run that waits for someone to approve it says so. */
export function checkLook(check: { result: string; url?: string }): Look {
  const status = checkStatusOf(check.result);
  if (status === "action-required" && check.url && /\/actions\/runs\/\d+(?:\/|$)/.test(check.url)) return { ...CHECK_LOOK[status], label: "Waiting for approval" };
  return CHECK_LOOK[status];
}

export type ChecksState = "passing" | "failing" | "pending";

export const CHECKS_LOOK: Record<ChecksState, Look> = {
  passing: { icon: "CircleCheck", tone: "success", label: "All checks passed" },
  failing: { icon: "CircleX", tone: "danger", label: "Some checks failed" },
  pending: { icon: "CircleDot", tone: "warning", label: "Some checks are still running" },
};

/** The roll-up of all checks, or null when there is nothing to say (no checks, or only skipped and neutral ones). */
export function checksStateOf(checks: readonly { result: string }[] | undefined): ChecksState | null {
  const statuses = new Set((checks ?? []).map((check) => checkStatusOf(check.result)));
  if (statuses.has("failure") || statuses.has("cancelled")) return "failing";
  if (statuses.has("pending") || statuses.has("action-required")) return "pending";
  return statuses.has("success") ? "passing" : null;
}

const UNSET_YEAR = 1970;
const timeOf = (at: string | undefined): number | null => {
  const value = at ? Date.parse(at) : NaN;
  return Number.isFinite(value) && new Date(value).getUTCFullYear() >= UNSET_YEAR ? value : null;
};

/** How long a finished check ran: "42s", "3m 5s", "1h 2m". Nothing for a running one. */
export function checkDuration(check: { startedAt?: string; completedAt?: string }): string | undefined {
  const start = timeOf(check.startedAt);
  const end = timeOf(check.completedAt);
  if (start === null || end === null || end < start) return undefined;
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m" + (seconds % 60 ? " " + (seconds % 60) + "s" : "");
  const minutes = Math.floor((seconds % 3600) / 60);
  return Math.floor(seconds / 3600) + "h" + (minutes ? " " + minutes + "m" : "");
}

// ---- Reviews ----

export type ReviewDecision = "approved" | "changes-requested" | "review-required";

export function reviewDecisionOf(review: string | undefined): ReviewDecision | null {
  const words = String(review ?? "").toLowerCase().replaceAll("_", " ").trim();
  if (words === "approved") return "approved";
  if (words === "changes requested") return "changes-requested";
  if (words === "review required") return "review-required";
  return null;
}

export const REVIEW_LOOK: Record<ReviewDecision, Look> = {
  approved: { icon: "UserCheck", tone: "success", label: "Approved" },
  "changes-requested": { icon: "UserRoundX", tone: "warning", label: "Changes requested" },
  "review-required": { icon: "UserRound", tone: "muted", label: "Waiting for review" },
};

/** A review in the timeline: "lee approved", "lee requested changes", "lee reviewed". */
export function reviewEventLook(state: string): Look {
  switch (state.toLowerCase().replaceAll("_", " ")) {
    case "approved": return { icon: "UserCheck", tone: "success", label: "approved" };
    case "changes requested": return { icon: "UserRoundX", tone: "warning", label: "requested changes" };
    case "dismissed": return { icon: "UserRound", tone: "muted", label: "had a review dismissed" };
    default: return { icon: "MessageSquare", tone: "muted", label: "reviewed" };
  }
}

// ---- Words ----

export function diffStatOf(pr: { files?: readonly { additions: number; deletions: number }[]; additions?: number; deletions?: number; changedFiles?: number }) {
  const files = pr.files ?? [];
  const sum = (key: "additions" | "deletions") => files.reduce((total, file) => total + (Number(file[key]) || 0), 0);
  return {
    additions: typeof pr.additions === "number" ? pr.additions : sum("additions"),
    deletions: typeof pr.deletions === "number" ? pr.deletions : sum("deletions"),
    files: typeof pr.changedFiles === "number" ? pr.changedFiles : files.length,
  };
}

/** 999, 1k, 1.3k, 15k, 2M. */
export function countWords(count: number): string {
  if (count < 1000) return String(count);
  const [unit, size] = count < 1_000_000 ? ["k", 1000] : ["M", 1_000_000];
  const value = count / size;
  return (value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value))) + unit;
}

export const filesWords = (count: number) => count + (count === 1 ? " file" : " files");

/** "main ← feature" in a header (the base receives the head), "feature → main" in a row. */
export function branchWords(pr: { base?: string; head?: string }, place: "header" | "row" = "header"): string {
  if (!pr.base || !pr.head) return "";
  return place === "row" ? pr.head + " → " + pr.base : pr.base + " ← " + pr.head;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A short time: "now", "5m", "3h", "2d", "Oct 1", "Oct 1, 2025". Empty when unknown. */
export function ago(at: string | undefined, now = Date.now()): string {
  const time = timeOf(at);
  if (time === null) return "";
  const seconds = Math.max(0, (now - time) / 1000);
  if (seconds < 60) return "now";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m";
  if (seconds < 86_400) return Math.floor(seconds / 3600) + "h";
  if (seconds < 7 * 86_400) return Math.floor(seconds / 86_400) + "d";
  const date = new Date(time);
  const day = MONTHS[date.getMonth()] + " " + date.getDate();
  return date.getFullYear() === new Date(now).getFullYear() ? day : day + ", " + date.getFullYear();
}

/** "Updated just now", "Updated 3h ago", "Updated Oct 1". Empty when unknown. */
export function updatedWords(at: string | undefined, now = Date.now()): string {
  const short = ago(at, now);
  if (!short) return "";
  if (short === "now") return "Updated just now";
  return "Updated " + short + (/^\d+[mhd]$/.test(short) ? " ago" : "");
}

// ---- A row for a chat's card ----

export type PullRequestRow = {
  state: Look;
  conflict: Look | null;
  checks: Look | null;
  review: Look | null;
  stat: { additions: number; deletions: number; files: number };
  repository: string;
  branches: string;
  updated: string;
  /** For a screen reader: the row in one sentence. */
  spoken: string;
};

/** One row of a chat's pull request card. Checks and review show only while the pull request is open. */
export function rowOf(pr: PullRequestView, now = Date.now()): PullRequestRow {
  const state = stateLookOf(pr);
  const open = pr.state === "open";
  const checksState = open ? checksStateOf(pr.checks) : null;
  const decision = open ? reviewDecisionOf(pr.review) : null;
  const checks = checksState ? CHECKS_LOOK[checksState] : null;
  const review = decision ? REVIEW_LOOK[decision] : null;
  const conflict = conflictOf(pr);
  const repository = pr.repository ?? pullRequestUrlOf(pr.url)?.repository ?? "";
  const stat = diffStatOf(pr);
  const spoken = ["Pull request " + pr.number + ", " + pr.title, state.label, conflict?.label, checks?.label, review?.label, repository].filter(Boolean).join(", ");
  return { state, conflict, checks, review, stat, repository, branches: branchWords(pr, "row"), updated: ago(pr.updatedAt, now), spoken };
}

// ---- The timeline ----

export type TimelineItem = { kind: "description"; author?: string; at: string; body: string } | PullRequestEvent;

/** The description first, then comments, reviews and commits by time. Undated ones go last; ties keep their order. */
export function timelineOf(pr: { author?: string; createdAt?: string; body?: string; timeline?: readonly PullRequestEvent[] }): TimelineItem[] {
  const description: TimelineItem = { kind: "description", at: pr.createdAt ?? "", body: pr.body ?? "", ...(pr.author && { author: pr.author }) };
  const key = (item: PullRequestEvent) => timeOf(item.at) ?? Number.POSITIVE_INFINITY;
  return [description, ...[...(pr.timeline ?? [])].sort((a, b) => key(a) - key(b))];
}

// ---- The pull requests a chat names ----

const PULL_URL = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,100})\/pull\/([1-9]\d{0,8})(?:\/(?:files|commits))?\/?(?:#[^\s]*)?$/i;

/** A github.com pull request permalink, as the computer accepts it (link-host/pr-url.mjs), or null. */
export function pullRequestUrlOf(value: unknown): { repository: string; number: number; url: string } | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  const match = PULL_URL.exec(value);
  if (!match || match[2] === "." || match[2] === "..") return null;
  const repository = match[1] + "/" + match[2];
  return { repository, number: Number(match[3]), url: "https://github.com/" + repository + "/pull/" + match[3] };
}

const CANDIDATE = /https:\/\/github\.com\/[^\s<>()[\]"'`]+/gi;

/** The newest `limit` distinct pull requests named in these texts (oldest text first), newest first. */
export function pullRequestLinksIn(texts: readonly string[], limit = 3): string[] {
  const found: string[] = [];
  for (let index = texts.length - 1; index >= 0 && found.length < limit; index--) {
    const text = texts[index];
    if (typeof text !== "string" || !text.includes("github.com/")) continue;
    const inText = [...text.matchAll(CANDIDATE)].map((match) => pullRequestUrlOf(match[0].replace(/[.,;:!?*_]+$/, ""))?.url).filter((url): url is string => !!url);
    for (let at = inText.length - 1; at >= 0 && found.length < limit; at--) if (!found.includes(inText[at])) found.push(inText[at]);
  }
  return found;
}

/** The PR pill only includes the latest turn. Earlier links still work in their messages. */
export function latestTurnTexts(messages: readonly { role?: string; text?: string }[]): string[] {
  let from = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") {
      from = index;
      break;
    }
  }
  return messages.slice(from).map((message) => message.text ?? "");
}

/** No lookups until the person opens a pull request or the list. */
export function chatPullRequests(messages: readonly { role?: string; text?: string }[] | undefined) {
  return messages ? pullRequestLinksIn(latestTurnTexts(messages.slice(-200)), 3) : [];
}

export function pullRequestPill(count: number) {
  if (!count) return null;
  return count === 1
    ? { label: "PR", spoken: "Pull request", hint: "Opens this chat's pull request" }
    : { label: `${count} PRs`, spoken: `Pull requests, ${count}`, hint: "Shows this chat's pull requests" };
}

// ---- The diff: lines, colored code and a bounded word diff ----

export type Range = { start: number; end: number };

const WORD_DIFF_MAX_LINE = 1000;
const WORD_DIFF_MAX_CELLS = 160_000;
const WORD_DIFF_MAX_RANGES = 4;
const WORD_DIFF_MAX_COVERAGE = 0.45;
const WORD_DIFF_MAX_COMPARISONS = 1000;

const tokens = (line: string) => line.match(/\w+|\s+|[^\w\s]/g) ?? [];
const solid = (text: string) => text.replace(/\s/g, "").length;

function trimRanges(line: string, ranges: Range[]): Range[] {
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start - last.end <= 1) last.end = range.end;
    else merged.push({ ...range });
  }
  return merged.flatMap(({ start, end }) => {
    while (start < end && /\s/.test(line[start])) start++;
    while (end > start && /\s/.test(line[end - 1])) end--;
    return end > start ? [{ start, end }] : [];
  });
}

/** Ranges worth marking: a few, and not most of the line (then the whole line already says it). */
function worthMarking(line: string, ranges: Range[]): Range[] {
  if (!ranges.length || ranges.length > WORD_DIFF_MAX_RANGES) return [];
  const total = solid(line);
  if (!total) return [];
  const marked = ranges.reduce((sum, range) => sum + solid(line.slice(range.start, range.end)), 0);
  return marked / total <= WORD_DIFF_MAX_COVERAGE ? ranges : [];
}

/** What changed between an old and a new line, by words; null when nothing is worth marking. */
export function wordDiff(before: string, after: string): { old: Range[]; next: Range[] } | null {
  if (before === after || before.length > WORD_DIFF_MAX_LINE || after.length > WORD_DIFF_MAX_LINE) return null;
  const a = tokens(before);
  const b = tokens(after);
  if ((a.length + 1) * (b.length + 1) > WORD_DIFF_MAX_CELLS) return null;
  // Longest common subsequence of tokens, filled from the end so the walk below goes forward.
  const width = b.length + 1;
  const table = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  const old: Range[] = [];
  const next: Range[] = [];
  let i = 0, j = 0, at = 0, bt = 0;
  const mark = (list: Range[], start: number, end: number) => {
    const last = list[list.length - 1];
    if (last && last.end === start) last.end = end;
    else list.push({ start, end });
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { at += a[i++].length; bt += b[j++].length; }
    else if (j < b.length && (i === a.length || table[i * width + j + 1] >= table[(i + 1) * width + j])) { mark(next, bt, bt + b[j].length); bt += b[j++].length; }
    else { mark(old, at, at + a[i].length); at += a[i++].length; }
  }
  const result = { old: worthMarking(before, trimRanges(before, old)), next: worthMarking(after, trimRanges(after, next)) };
  return result.old.length || result.next.length ? result : null;
}

type PatchRowInput = { kind: string; text: string };

/**
 * Word marks for a patch's rows, by row index. Within each block of removed lines followed by added
 * lines, the first removed line pairs with the first added one, and so on. At most 1,000 pairs are
 * compared in a file; the rest stay plain. Ranges are inside the line's text after its +/- sign.
 */
export function pairWordDiffs(rows: readonly PatchRowInput[]): Map<number, Range[]> {
  const marks = new Map<number, Range[]>();
  let comparisons = 0;
  let index = 0;
  while (index < rows.length && comparisons < WORD_DIFF_MAX_COMPARISONS) {
    if (rows[index].kind !== "del") { index++; continue; }
    const dels: number[] = [];
    while (index < rows.length && rows[index].kind === "del") dels.push(index++);
    const adds: number[] = [];
    while (index < rows.length && rows[index].kind === "add") adds.push(index++);
    for (let pair = 0; pair < Math.min(dels.length, adds.length) && comparisons < WORD_DIFF_MAX_COMPARISONS; pair++) {
      comparisons++;
      const found = wordDiff(rows[dels[pair]].text.slice(1), rows[adds[pair]].text.slice(1));
      if (found?.old.length) marks.set(dels[pair], found.old);
      if (found?.next.length) marks.set(adds[pair], found.next);
    }
  }
  return marks;
}

/** A run of code text and its highlighter scope ("keyword", "title.function"), if any. */
export type Run = { text: string; scope?: string };
export type Part = Run & { changed?: true };

const run = (text: string, scope: string | undefined, changed?: boolean): Part => ({ text, ...(scope !== undefined && { scope }), ...(changed && { changed: true as const }) });

/** Highlighted runs of several lines, split into one list of runs per line. */
export function runsByLine(runs: readonly Run[]): Run[][] {
  const lines: Run[][] = [[]];
  for (const { text, scope } of runs) {
    text.split("\n").forEach((piece, at) => {
      if (at > 0) lines.push([]);
      if (piece) lines[lines.length - 1].push(run(piece, scope));
    });
  }
  return lines;
}

/** Runs cut where the changed ranges start and end, so a word mark sits over the colors. */
export function overlayRanges(runs: readonly Run[], ranges: readonly Range[]): Part[] {
  if (!ranges.length) return runs.map((item) => run(item.text, item.scope));
  const parts: Part[] = [];
  let offset = 0;
  for (const { text, scope } of runs) {
    const end = offset + text.length;
    const cuts = new Set([offset, end]);
    for (const range of ranges) for (const edge of [range.start, range.end]) if (edge > offset && edge < end) cuts.add(edge);
    const edges = [...cuts].sort((x, y) => x - y);
    for (let at = 0; at < edges.length - 1; at++) {
      const from = edges[at];
      const changed = ranges.some((range) => from >= range.start && from < range.end);
      parts.push(run(text.slice(from - offset, edges[at + 1] - offset), scope, changed));
    }
    offset = end;
  }
  return parts;
}

export type PatchRow = { kind: "hunk" | "add" | "del" | "context" | "meta"; old: number | null; next: number | null; text: string };
export type DiffLine = { key: string; kind: PatchRow["kind"]; old: number | null; next: number | null; parts: Part[] };

/**
 * A patch's rows ready to draw: numbers, kind, and the code as parts (colored by `highlight` when
 * given, which gets the code of all lines at once and may say null) with word marks laid over.
 */
export function diffLines(rows: readonly PatchRow[], highlight?: (code: string) => Run[] | null): DiffLine[] {
  const code = rows.flatMap((row) => (row.kind === "add" || row.kind === "del" || row.kind === "context" ? [row.text.slice(1)] : []));
  const colored = code.length && highlight ? highlight(code.join("\n")) : null;
  const lines = colored ? runsByLine(colored) : null;
  const usable = lines && lines.length === code.length ? lines : null;
  const marks = pairWordDiffs(rows);
  let line = 0;
  return rows.map((row, index) => {
    const isCode = row.kind === "add" || row.kind === "del" || row.kind === "context";
    const text = isCode ? row.text.slice(1) : row.text;
    const runs = isCode && usable ? usable[line] : text ? [{ text }] : [];
    if (isCode) line++;
    return { key: String(index), kind: row.kind, old: row.old, next: row.next, parts: overlayRanges(runs, marks.get(index) ?? []) };
  });
}

const LANGUAGES: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", rb: "ruby", go: "go", rs: "rust", swift: "swift", kt: "kotlin", kts: "kotlin", java: "java",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp", php: "php",
  css: "css", scss: "scss", json: "json", md: "markdown", mdx: "markdown", yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini",
  sh: "bash", bash: "bash", zsh: "bash", sql: "sql", html: "xml", xml: "xml", svg: "xml", plist: "xml",
};

/** The highlighter's language for a file, by its name. */
export function languageOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (/^dockerfile$/i.test(name)) return "dockerfile";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? LANGUAGES[name.slice(dot + 1).toLowerCase()] : undefined;
}
