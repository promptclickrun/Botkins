// Pull requests of the repository a chat's project works in, read with the GitHub CLI (gh) that
// the person already signed in to on this computer. Nothing here talks to GitHub itself.
import { pullRequestUrl } from "./pr-url.mjs";
import { folderFor } from "./project-folders.mjs";
import { findTool, inherit, runTool, searchDirs, toolEnv } from "./tools.mjs";

const TIMEOUT = 15_000;
const CACHE_MS = 30_000;
const CACHE_MAX = 50;
const FIELDS = "number,title,url,state,isDraft,author,headRefName,baseRefName,updatedAt";

// Search qualifiers that would reach other repositories, people or organizations than the project's own.
const OTHER_REPOS = /-?\b(repo|org|user|owner):("[^"]*"|[^\s()]*)/gi;
const none = (reason) => ({ available: false, reason, items: [] });
const text = (value, limit = 300) => (typeof value === "string" && value ? value.slice(0, limit) : undefined);

/** One pull request as gh prints it, as the phone shows it. */
function toPullRequest(raw) {
  const number = Number(raw?.number);
  if (!Number.isInteger(number) || number < 1) return null;
  const state = String(raw.state ?? "").toLowerCase();
  const repository = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/.exec(String(raw.url ?? ""))?.[1];
  const author = text(raw.author?.login, 100);
  return {
    number,
    title: text(raw.title, 300) ?? "Untitled",
    url: text(raw.url, 500) ?? "",
    state: state === "merged" || state === "closed" ? state : "open",
    draft: raw.isDraft === true,
    ...(author && { author }),
    ...(text(raw.headRefName, 200) && { head: text(raw.headRefName, 200) }),
    ...(text(raw.baseRefName, 200) && { base: text(raw.baseRefName, 200) }),
    ...(text(raw.updatedAt, 40) && { updatedAt: text(raw.updatedAt, 40) }),
    ...(repository && { repository }),
  };
}

/** gh's own words, sorted into a few reasons a person can act on. The words themselves are not passed on. */
function why(error) {
  if (error.kind === "missing") return "Install the GitHub CLI (gh) on your computer and sign in.";
  if (error.kind === "busy") return "Your computer is busy. Try again.";
  if (error.kind === "timeout") return "GitHub took too long to answer.";
  const said = String(error.detail ?? "");
  if (/auth login|not logged in|authentication|GH_TOKEN|HTTP 401/i.test(said)) return "Sign in to the GitHub CLI on your computer (gh auth login).";
  if (/not a git repository|known GitHub host|git remotes|determine base repo|no GitHub remote/i.test(said)) return "This project isn't a GitHub repository.";
  if (/HTTP 40[34]|could not resolve|not found|resource not accessible/i.test(said)) return "Check the pull request URL and your GitHub access.";
  return "GitHub couldn't be reached.";
}

const DETAIL_FIELDS = FIELDS + ",body,createdAt,statusCheckRollup,reviewDecision,files";
const PANEL_FIELDS = DETAIL_FIELDS + ",additions,deletions,changedFiles,mergeable,mergeStateStatus,labels,reviewRequests,mergedAt,closedAt";
const PANEL_BYTES = 1024 * 1024;
const FAILED_CHECKS = new Set(["failure", "error", "timed out", "cancelled", "action required", "startup failure", "stale"]);
const FINISHED_CHECKS = new Set(["success", "neutral", "skipped"]);

function checkSummary(checks) {
  if (!checks.length) return "No checks";
  if (checks.some((check) => FAILED_CHECKS.has(check.result))) return "Failing";
  if (checks.some((check) => !FINISHED_CHECKS.has(check.result))) return "Pending";
  return checks.some((check) => check.result === "success") ? "Passing" : "Neutral";
}

const UNSET_TIME = /^0001-01-01/;
const time = (value) => (typeof value === "string" && value && !UNSET_TIME.test(value) ? value.slice(0, 40) : undefined);
const https = (value) => (typeof value === "string" && /^https:\/\/[^\s]+$/.test(value) && value.length <= 2048 ? value : undefined);
const count = (value) => (Number.isInteger(value) && value >= 0 ? value : undefined);
const words = (value) => (typeof value === "string" && value ? value.toLowerCase().replaceAll("_", " ") : undefined);
const MERGEABLE = new Set(["mergeable", "conflicting", "unknown"]);
const MERGE_STATES = new Set(["behind", "blocked", "clean", "dirty", "draft", "has hooks", "unknown", "unstable"]);

function panelDetail(raw, target) {
  const pull = toPullRequest(raw);
  if (pull?.url.toLowerCase() !== target.url.toLowerCase() || pull.number !== target.number) throw new Error("Unexpected pull request");
  // Check runs have a status and conclusion, legacy commit statuses have a context and state.
  const checks = (raw.statusCheckRollup ?? []).map((check) => {
    const url = https(check.detailsUrl) ?? https(check.targetUrl);
    const startedAt = time(check.startedAt);
    const completedAt = time(check.completedAt);
    const workflow = text(check.workflowName, 200);
    return {
      name: check.name || check.context || "Check",
      result: (check.conclusion || check.state || check.status || "unknown").toLowerCase().replaceAll("_", " "),
      ...(url && { url }), ...(startedAt && { startedAt }), ...(completedAt && { completedAt }), ...(workflow && { workflow }),
    };
  });
  return {
    ...pull, body: raw.body ?? "", createdAt: raw.createdAt, checks, summary: checkSummary(checks),
    review: (raw.reviewDecision || "No review decision").toLowerCase().replaceAll("_", " "),
    files: (raw.files ?? []).map(({ path, additions, deletions }) => ({ path, additions, deletions })),
    ...panelMore(raw),
  };
}

// "pr-panel-v2": mergeability, labels, reviewers and totals. Each field is left out when gh has none.
function panelMore(raw) {
  const more = {};
  for (const key of ["additions", "deletions", "changedFiles"]) if (count(raw[key]) !== undefined) more[key] = raw[key];
  const mergeable = words(raw.mergeable);
  if (MERGEABLE.has(mergeable)) more.mergeable = mergeable;
  const mergeState = words(raw.mergeStateStatus);
  if (MERGE_STATES.has(mergeState)) more.mergeState = mergeState;
  if (Array.isArray(raw.labels)) more.labels = raw.labels.flatMap((label) => {
    const name = text(label?.name, 100);
    const color = typeof label?.color === "string" && /^[0-9a-f]{6}$/i.test(label.color) ? label.color.toLowerCase() : undefined;
    return name ? [{ name, ...(color && { color }) }] : [];
  }).slice(0, 30);
  // A person is asked by login; a team has a name (or only a slug).
  if (Array.isArray(raw.reviewRequests)) more.reviewers = raw.reviewRequests.flatMap((request) => text(request?.login || request?.name || request?.slug, 100) ?? []).slice(0, 30);
  for (const key of ["mergedAt", "closedAt"]) if (time(raw[key])) more[key] = time(raw[key]);
  return more;
}

const TIMELINE_FIELDS = "comments,reviews,commits";
const TIMELINE_MAX = 150;
const REVIEW_STATES = new Set(["approved", "changes requested", "commented", "dismissed"]);

/** Comments, reviews and commits, oldest first, the newest 150 at most. */
function panelTimeline(raw) {
  const author = (who) => text(who?.login || who?.name, 100);
  const events = [
    ...(Array.isArray(raw?.comments) ? raw.comments : []).map((comment) => {
      const url = https(comment?.url);
      return { kind: "comment", ...(author(comment?.author) && { author: author(comment.author) }), at: time(comment?.createdAt) ?? "", body: text(comment?.body, 4000) ?? "", ...(url && { url }) };
    }),
    // A review still being written (PENDING) is its writer's own.
    ...(Array.isArray(raw?.reviews) ? raw.reviews : []).flatMap((review) => {
      const state = words(review?.state);
      if (!REVIEW_STATES.has(state)) return [];
      return [{ kind: "review", ...(author(review.author) && { author: author(review.author) }), at: time(review.submittedAt) ?? "", body: text(review.body, 4000) ?? "", state }];
    }),
    ...(Array.isArray(raw?.commits) ? raw.commits : []).flatMap((commit) => {
      const sha = text(commit?.oid, 40);
      if (!sha) return [];
      const by = Array.isArray(commit.authors) ? author(commit.authors[0]) : undefined;
      return [{ kind: "commit", ...(by && { author: by }), at: time(commit.committedDate) ?? time(commit.authoredDate) ?? "", title: text(commit.messageHeadline, 300) ?? "", sha }];
    }),
  ];
  const when = (event) => Date.parse(event.at) || 0;
  events.sort((a, b) => when(a) - when(b));
  if (events.length <= TIMELINE_MAX) return { timeline: events };
  return { timeline: events.slice(-TIMELINE_MAX), timelineNote: "Showing the newest " + TIMELINE_MAX + " of " + events.length + " events." };
}

export class PullRequests {
  /** `backend.snapshot()` gives the chats and projects; `searchPath` is where to look for gh. */
  constructor({ backend, searchPath, now = Date.now }) {
    if (backend.runGitHub) this.run = backend.runGitHub;
    Object.assign(this, { backend, dirs: searchDirs(searchPath), now, cache: new Map(), running: new Map() });
  }
  /** The folder of the chat's project (or the given one), or a reason there is none. */
  folderOf({ chatId, projectId }) {
    const state = this.backend.snapshot();
    const chat = typeof chatId === "string" ? (state.chats ?? []).find((c) => c.id === chatId) : null;
    const id = chat?.projectId ?? (typeof projectId === "string" ? projectId : null);
    const project = id ? (state.projects ?? []).find((p) => p.id === id) : null;
    if (!project?.folder || typeof project.folder !== "string") return { reason: "This chat isn't in a project folder." };
    const folder = folderFor(project, chat);
    return folder ? { folder } : { reason: "The project's folder can't be found on this computer." };
  }
  /** `where` is { chatId?, projectId? }. A number as the query looks that pull request up as well. */
  async lookup(where, query) {
    const q = typeof query === "string" ? query.replace(OTHER_REPOS, " ").replace(/\s+/g, " ").trim().slice(0, 200) : "";
    const found = this.folderOf(where ?? {});
    if (!found.folder) return none(found.reason);
    const key = found.folder + "\0" + q;
    return this.cached(key, () => this.fetch(found.folder, q));
  }
  cached(key, fetch) {
    const cached = this.cache.get(key);
    if (cached && this.now() - cached.at < CACHE_MS) return cached.value;
    // Two phones, or one phone typing fast, share a lookup that is already running.
    if (!this.running.has(key)) {
      const run = fetch()
        .then((value) => {
          // A failed lookup is remembered too, so a phone that keeps asking doesn't keep starting gh.
          if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
          this.cache.set(key, { at: this.now(), value });
          return value;
        })
        .finally(() => this.running.delete(key));
      this.running.set(key, run);
    }
    return this.running.get(key);
  }
  /** Detail and patch reads share the same short cache and in-flight table as list reads. */
  async panel(input, diff = false) {
    const target = pullRequestUrl(input?.url);
    if (!target) return { available: false, reason: "Choose a GitHub pull request URL." };
    const path = input.path;
    if (diff && (typeof path !== "string" || !path || path.length > 4096)) return { available: false, reason: "Choose a changed file." };
    const key = JSON.stringify([target.url, diff ? path : null]);
    return this.cached(key, async () => {
      try {
        if (diff) {
          const endpoint = "repos/" + target.repository + "/pulls/" + target.number + "/files?per_page=100";
          const pages = JSON.parse(await this.run(["api", "--hostname", "github.com", "--paginate", "--slurp", endpoint], undefined, PANEL_BYTES));
          const file = pages.flat().find((item) => item.filename === path);
          if (!file) return { available: false, reason: "This file is no longer in the pull request." };
          if (typeof file.patch !== "string") return { available: false, reason: "GitHub has no text diff for this file." };
          if (Buffer.byteLength(file.patch) > 128 * 1024 || file.patch.split("\n").length > 3000) return { available: false, reason: "Diff too large to show here." };
          return { available: true, text: file.patch };
        }
        // The timeline is read beside the rest under its own limit, so a long discussion never stops the pull request from opening.
        const view = (fields) => this.run(["pr", "view", String(target.number), "--repo", "github.com/" + target.repository, "--json", fields], undefined, PANEL_BYTES);
        const [core, events] = await Promise.all([view(PANEL_FIELDS), view(TIMELINE_FIELDS).then((out) => ({ out }), (error) => ({ error }))]);
        const pull = panelDetail(JSON.parse(core), target);
        try {
          if (events.error) throw events.error;
          Object.assign(pull, panelTimeline(JSON.parse(events.out)));
        } catch (error) {
          pull.timelineNote = error?.kind === "output" ? "The timeline is too long to show here." : "The timeline couldn't be read.";
        }
        return { available: true, pull };
      } catch (error) {
        return { available: false, reason: error.kind === "output" ? (diff ? "Diff too large to show here." : "Pull request too large to show here.") : error.kind ? why(error) : "GitHub sent back something unexpected." };
      }
    });
  }
  run(args, folder, cap) {
    const gh = findTool("gh", this.dirs);
    const env = toolEnv(this.dirs, { ...inherit(["GH_", "GITHUB_"]), GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" });
    // gh keeps its sign-in in the person's home folder, which HOME covers, or under XDG_CONFIG_HOME.
    for (const name of ["XDG_CONFIG_HOME", "SSH_AUTH_SOCK"]) if (process.env[name]) env[name] = process.env[name];
    return runTool("GitHub", gh, args, { env, cwd: folder, timeout: TIMEOUT, cap, keepError: true });
  }
  async fetch(folder, query) {
    const run = (args) => this.run(args, folder);
    const number = /^#?(\d{1,9})$/.exec(query)?.[1];
    try {
      const items = [];
      if (number) {
        // A number is also looked up directly, so a pull request older than the list still shows.
        const one = await run(["pr", "view", number, "--json", FIELDS]).then((out) => toPullRequest(JSON.parse(out))).catch(() => null);
        if (one) items.push(one);
      }
      const list = ["pr", "list", "--state", "all", "--limit", "30", "--json", FIELDS];
      // The "=" form keeps a search such as "-label:bug" from being read as an option.
      if (query && !number) list.push("--search=" + query);
      const raw = JSON.parse(await run(list));
      for (const entry of Array.isArray(raw) ? raw : []) {
        const pr = toPullRequest(entry);
        if (pr && !items.some((other) => other.number === pr.number)) items.push(pr);
      }
      return { available: true, items };
    } catch (error) {
      return none(error.kind ? why(error) : "GitHub sent back something unexpected.");
    }
  }
}
