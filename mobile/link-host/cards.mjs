// A Live Activity for a Botkin's chats ("activity-bots-v1"), or one for all Botkins' chats
// ("activity-all-v1"; docs/live-cards.md): which chats a card shows, what Apple may see of them,
// and what only the phone may see.
//
// Plain functions with no Node imports. The computer uses them for its pushes (push.mjs), and the
// phone uses the same file for the cards it draws while the app is open (src/state/cards.ts), so the
// two never show different things. Tests: tests/cards.test.ts.
import { originalHeadIds } from "./botkin-heads.mjs";
import { isSilent } from "./silent-reply.mjs";

/** A chat stays on its Botkin's card this long after its turn ends. (push.mjs: ACTIVITY_LINGER_MS.) */
export const CARD_LINGER_MS = 30 * 60_000;
/**
 * A turn that says "Working" but that the computer no longer runs (no live turn in `streams` or
 * `intents`, no request) and that showed no sign of life (a step started or ended) for this long
 * has lost its ending: it leaves the card. A live turn stays however quiet it is.
 */
export const CARD_HEARTBEAT_MS = 10 * 60_000;
/**
 * A card's status line changes at most this often on the Lock Screen (pushes at priority 5). A new
 * title, a request, an end or a row coming or going goes at once (cardMarks).
 */
export const CARD_STATUS_GAP_MS = 15_000;
/** The most chats one card shows; the rest are counted in `more`. */
export const CARD_CHATS = 3;
/** The sealed part is kept under this many bytes, so a push stays under Apple's 4 KB. */
export const SEALED_MAX = 2400;
/** The same for the card for all Botkins, whose rows also carry each Botkin's look in the clear. */
export const ALL_SEALED_MAX = 2000;
/** The key of the card for all Botkins. A Botkin's card is "bot:" + its id; a chat's card is the chat's id. */
export const ALL_CARD = "all";
/** What the sealed part of a card is authenticated as: never the same as an alert's ("botkins-push-v1"). */
export const CARD_AAD = "botkins-card-v1";

/** The longest row title a card carries, in characters as a person counts them (grapheme clusters). */
export const ROW_TITLE_MAX = 60;
/** Status lines stay short except for an assistant update in the focused layout. */
export const ROW_STATUS_MAX = 48;
const FOCUS_UPDATE_MAX = 140;
/** The longest Botkin's name on a row. */
export const BOT_NAME_MAX = 40;

const TEXT = 180;
const secs = (ms) => Math.floor(ms / 1000);
const bytes = (text) => unescape(encodeURIComponent(text)).length;

// What a person sees as one character: a base and what joins it (combining marks, variation
// selectors, skin tones, tags, a zero-width joiner and what follows it, a pair of flag letters).
// Written out, not Intl.Segmenter, which the phone's engine (Hermes) lacks: both sides cut the same.
// A cluster longer than CLUSTER_POINTS (no real emoji is) is cut, so one "character" stays small.
const JOINS = /^(?:\p{M}|\u200d|[\u{1f3fb}-\u{1f3ff}]|[\u{e0020}-\u{e007f}])$/u;
const FLAG = /^[\u{1f1e6}-\u{1f1ff}]$/u;
const CLUSTER_POINTS = 16;
/** `text` as a list of what a person sees as characters, so a cut never splits an emoji. */
export function graphemes(text) {
  const out = [];
  let joined = false;
  let flags = 0;
  let points = 0;
  for (const point of String(text ?? "")) {
    const last = out.length - 1;
    const flag = FLAG.test(point);
    if (last >= 0 && points < CLUSTER_POINTS && (joined || JOINS.test(point) || (flag && flags % 2 === 1))) {
      out[last] += point;
      points += 1;
    } else {
      out.push(point);
      points = 1;
    }
    joined = point === "\u200d";
    flags = flag ? flags + 1 : 0;
  }
  return out;
}
/** `text` cut to `max` characters with "…" at the end, never inside an emoji or a letter's marks. */
export function clipText(text, max) {
  const plain = String(text ?? "").trim();
  if (plain.length <= max) return plain;
  const parts = graphemes(plain);
  return parts.length > max ? parts.slice(0, Math.max(0, max - 1)).join("").trimEnd() + "…" : plain;
}
const clip = clipText;

/** The first line of some Markdown, as plain words: a banner and a card read it without marks. */
export function firstLine(text) {
  const line = String(text ?? "")
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean);
  const plain = (line ?? "").replace(/^#{1,6}\s+/, "").replace(/[*_`~]+/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  return clip(plain, TEXT);
}

/**
 * The latest sentence of a bot's thinking, at most `max` characters. A sentence still being written
 * gives way to the one before it while it is short, so the line doesn't flicker word by word.
 */
export function latestThought(text, max = 140) {
  const plain = String(text ?? "")
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/[*_`~#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "";
  const parts = (plain.match(/[^.!?]+(?:[.!?]+["')\]]*|$)/g) ?? [plain]).map((part) => part.trim()).filter(Boolean);
  let last = parts[parts.length - 1] ?? plain;
  if (!/[.!?]["')\]]*$/.test(last) && parts.length > 1 && last.length < 40) last = parts[parts.length - 2];
  if (last.length <= max) return last;
  const chars = graphemes(last);
  return chars.length > max ? "…" + chars.slice(-(max - 1)).join("").trimStart() : last;
}

// The desktop app's kinds of work (desktop/canvas.mjs, workSummary; the phone's turn.ts), folded to
// the few a card has a symbol for.
const KINDS = [
  [/^(bash|powershell|shell|terminal|run_command|exec|write_bash|write_powershell|read_bash|read_powershell)$/, "run"],
  [/^(view|read|read_file|cat|open_file)$/, "read"],
  [/^(create|write|write_file|create_file|edit|str_replace|str_replace_editor|apply_patch|patch|multi_edit|insert)$/, "edit"],
  [/^(grep|glob|search|search_files|find|rg|ls|list_dir|list_directory)$/, "search"],
  [/^(web_search|search_web|bing_search|google_search|web_fetch|fetch|fetch_url|browse|browser_navigate)$/, "web"],
  [/^(task|subagent|run_subagent|delegate)$/, "helper"],
];
/** What kind of work a step is, from its tool's name: run, read, edit, search, web, helper or tool. */
export function stepKind(name) {
  const tool = String(name ?? "")
    .toLowerCase()
    .replace(/^.*[./]/, "");
  for (const [pattern, kind] of KINDS) if (pattern.test(tool)) return kind;
  return "tool";
}

// The same rule as the phone's request panel (src/features/chat/request/logic.ts, looksDangerous).
// tests/cards.test.ts keeps the two the same.
export const DANGER =
  /\brm\s+(-\w*r\w*f|-\w*f\w*r|--recursive\s+--force|--force\s+--recursive)\b|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|\bpush\b[^\n]*(\s-f\b|--force)|\bforce[- ]push|\bdelete\b|\bformat\b|\bmkfs\b|\bdd\s+if=|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\w*f/i;
/** Whether a request's command or words look destructive. */
export const looksDangerous = (request) => DANGER.test([request?.preview, request?.label, request?.title].filter(Boolean).join("\n"));

/** The longest choice that is a button on a card or a notification. Longer ones are read in the app. */
export const CHOICE_MAX = 40;
/**
 * What a request's buttons are away from the app: "approve" (Deny, Allow once and, when it can be
 * remembered, Allow for this chat), "risky" (Deny, and Allow once in the app after Face ID),
 * "question" (one to three short choices, or a free answer, and Reply…), or "open" (open the app).
 */
export function askOf(request) {
  if (!request) return undefined;
  // A request whose words are the whole point (a Teamwork request, a script command's script) is read in the app, never answered from here.
  if (request.dispatch || request.review || request.group) return "open";
  if (request.kind === "permission") return looksDangerous(request) ? "risky" : "approve";
  if (request.kind === "question") {
    // A card of several questions is stepped through in the app.
    if (Array.isArray(request.questions) && request.questions.length > 1) return "open";
    const choices = Array.isArray(request.choices) ? request.choices : [];
    if (!choices.length) return "question";
    if (choices.length <= 3 && choices.every((choice) => typeof choice === "string" && choice.trim() && choice.trim().length <= CHOICE_MAX && !choice.includes("\n"))) return "question";
  }
  return "open";
}

/** A request as a card and a notification carry it (sealed): its words, its command, its choices. */
export function askDetail(request) {
  const ask = askOf(request);
  const free = request.kind === "question" && (!!request.freeform || !request.choices?.length);
  return {
    id: request.id,
    k: request.dispatch || request.review || request.group ? "open" : request.kind,
    t: clip(firstLine(request.title) || (request.kind === "permission" ? "Approve" : "Question"), 120),
    ...(request.preview && { p: clip(firstLine(request.preview), 120) }),
    ...(ask === "question" && request.choices?.length && { ch: request.choices.map((choice) => choice.trim()) }),
    ...(request.kind === "permission" && request.remember && ask === "approve" && { rm: true }),
    ...(ask === "risky" && { x: true }),
    ...(ask === "question" && free && { free: true }),
  };
}

/** A run a person started: a routine's, a panel's or a scheduled one never gets a card. */
const ownRun = (run) => run.scheduleId == null && run.trigger !== "scheduled" && !run.panelId;
const TIMED_OUT = /stall|timed? ?out|didn't finish in time|did not finish in time|took too long|no (event|answer|response) for/i;
/** How a turn ended, in the app's words (src/features/chat/turn.ts, endingOf), or "Done". */
export function endedWord(run) {
  if (run.status === "Completed") return "Done";
  const kind = run.ending ?? (run.status === "Stopped" ? "stopped" : run.status === "Interrupted" ? "interrupted" : TIMED_OUT.test(run.detail ?? "") ? "timed-out" : "failed");
  return kind === "timed-out" ? "Timed out" : kind === "stopped" ? "Stopped" : kind === "interrupted" ? "Interrupted" : "Failed";
}

/** The newest sign of life of a turn: its start, or a step that started or ended since. */
export function lastBeat(run) {
  let beat = Number(run?.time) || 0;
  for (const step of run?.steps ?? []) beat = Math.max(beat, Number(step?.started) || 0, Number(step?.finished) || 0);
  return beat;
}
const has = (map, key) => !!map && typeof map === "object" && Object.prototype.hasOwnProperty.call(map, key);
/**
 * Whether the computer runs a turn in this chat now. Its state lists every live turn in `streams`
 * and `intents`, quiet ones too; the phone has the same list as `active`.
 */
const liveTurn = (state, chatId) => has(state.streams, chatId) || has(state.intents, chatId) || !!state.thinking?.[chatId] || (Array.isArray(state.active) && state.active.includes(chatId));

/**
 * A Botkin's chats as its card shows them (every Botkin's when `botId` is null), in order: one with
 * an open request first, then working ones (the newest start first), then ended ones (the newest end
 * first). A chat counts while its turn works and for `linger` after it ends. A turn still marked
 * "Working" that the computer doesn't run and that showed no sign of life for `heartbeat` counts as
 * neither: it is gone. A chat with no turn (a session opened ahead of one) never counts.
 * `visible(chat)` leaves out chats a device may not see.
 */
export function cardRows(state, botId, { now = Date.now(), linger = CARD_LINGER_MS, heartbeat = CARD_HEARTBEAT_MS, visible = () => true } = {}) {
  const latest = new Map();
  for (const run of state.runs ?? []) {
    if (!run || !ownRun(run)) continue;
    const before = latest.get(run.chatId);
    if (!before || run.time > before.time) latest.set(run.chatId, run);
  }
  const requests = state.requests ?? [];
  const rows = [];
  for (const chat of state.chats ?? []) {
    if (!chat || (botId != null && chat.botId !== botId) || chat.botIds?.length || chat.temporary || chat.panelId || !visible(chat)) continue;
    const run = latest.get(chat.id);
    const asked = requests.findIndex((request) => request.chatId === chat.id);
    const request = asked >= 0 ? requests[asked] : undefined;
    if (!run && !request) continue;
    const marked = run?.status === "Working";
    // A turn with an open request or a live turn on the computer is alive whatever its clock says.
    const live = !!request || liveTurn(state, chat.id);
    const staleAt = marked && !live ? lastBeat(run) + heartbeat : undefined;
    if (staleAt !== undefined && now >= staleAt) continue;
    const working = marked;
    const ended = run && !working ? (run.finished ?? run.time) : undefined;
    if (!request && !working && !(ended !== undefined && now - ended < linger)) continue;
    rows.push({ chat, run, request, asked, working, ended, ...(staleAt !== undefined && { staleAt }) });
  }
  const rank = (row) => (row.request ? 0 : row.working ? 1 : 2);
  rows.sort((a, b) => rank(a) - rank(b) || (a.request && b.request ? a.asked - b.asked : a.working ? (b.run?.time ?? 0) - (a.run?.time ?? 0) : (b.ended ?? 0) - (a.ended ?? 0)));
  return rows;
}

/**
 * When the next chat drops off a card (an ended one after `linger`, a turn with no sign of life
 * after the heartbeat), or null when none will. For a timer that looks again then.
 */
export function nextExpiry(rows, linger = CARD_LINGER_MS) {
  const ends = rows.flatMap((row) => [...(row.ended !== undefined && !row.request ? [row.ended + linger] : []), ...(row.staleAt !== undefined ? [row.staleAt] : [])]);
  return ends.length ? Math.min(...ends) : null;
}

/** Whether a chat's title is one a person would recognize: not empty, and not the placeholder a new chat starts with. */
const UNTITLED = /^(new chat|chat)$/i;
const named = (text) => {
  const line = firstLine(text);
  return line && !UNTITLED.test(line) ? line : "";
};
/**
 * A row's title, as the chat list names the chat: the chat's title, else the task's (a task's run),
 * else its Botkin's name, else "Botkins". An empty title, or the placeholder "Chat" or "New chat",
 * is skipped at every step, so a row is never called "Chat".
 */
export function rowTitle(chat, botName, taskTitle) {
  return named(chat?.title) || named(taskTitle) || named(botName) || "Botkins";
}

/** The title of the task a run works on (its `taskId`, else the task whose chat this is), or "". */
export function taskTitleOf(state, chat, run) {
  const tasks = Array.isArray(state?.tasks) ? state.tasks : [];
  if (!tasks.length || !chat) return "";
  // A task names its chat as `chatId`, or as `threadChatId` once a pipeline gives it a thread of its own.
  const task =
    (run?.taskId ? tasks.find((item) => item?.id === run.taskId) : undefined) ??
    tasks.find((item) => (item?.chatId && item.chatId === chat.id) || (item?.threadChatId && item.threadChatId === chat.id));
  return typeof task?.title === "string" ? task.title : "";
}

/** The Botkin a bot with no saved look shows: the same character the apps give it (src/data/botLook.ts, defaultLook). */
export function defaultLook(botId) {
  const hash = [...String(botId ?? "")].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 7);
  return { head: originalHeadIds[hash % originalHeadIds.length], palette: "original" };
}

const HIDDEN_STEP = /^(tool_search|tool_get|toolsearch|tool_call)$/i;
const cardSteps = (run) => (run?.steps ?? []).filter((step) => !HIDDEN_STEP.test(String(step?.name ?? "").trim()));
const running = (run) => [...cardSteps(run)].reverse().find((step) => step.status === "Running");
function rowPhase(row, state, steps) {
  if (row.request) return "needs-you";
  if (!row.working) return row.run.status === "Completed" ? "done" : "failed";
  if (state.streams?.[row.chat.id] || steps > 0 || state.intents?.[row.chat.id]) return "working";
  return "thinking";
}
const PLAIN = { "needs-you": "Needs you", thinking: "Thinking", working: "Working", done: "Done", failed: "Stopped" };

// A step's kind in plain words, for a step whose own words are an argument (a path, a query, a command).
const KIND_WORDS = { run: "Running a command", read: "Reading files", edit: "Editing files", search: "Searching files", web: "Searching the web", helper: "Working with a helper" };
// What gives an argument away: a path, an address, a flag, a file name, code.
const RAW = /[/\\~`$|&;<>={}[\]()*@#]|https?:|\s--?\w|\.\w{1,6}\b|^\w+$/;
/**
 * A running step in plain words. A step's own words are kept only when they read as a sentence a
 * bot wrote about it (a capital first, no path, address, flag, file name or code), and only for a
 * command, a helper or another tool: for reading, editing, searching and the web they name a file,
 * a query or an address. Otherwise the kind says it, or the tool's name in words (never its id).
 */
export function stepWords(step) {
  const kind = stepKind(step?.name);
  const own = firstLine(step?.label);
  if ((kind === "run" || kind === "helper" || kind === "tool") && /^\p{Lu}/u.test(own) && !RAW.test(own)) return own;
  if (KIND_WORDS[kind]) return KIND_WORDS[kind];
  const tool = String(step?.name ?? "")
    .split(/__|[./:]/)
    .filter(Boolean)
    .pop()
    ?.replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return tool ? "Using " + tool : "Using a tool";
}

/**
 * The plan step under way: this turn's to-do that is in progress. Only the run's own: a chat keeps
 * the last turn's to-dos after it ends, so a new turn would show a step it never planned.
 */
function planStep(row) {
  const todos = row.run?.todos;
  if (!Array.isArray(todos)) return "";
  return firstLine(todos.find((todo) => todo?.status === "in_progress")?.title);
}

/**
 * What a chat is doing now, in plain words (sealed: they can be the bot's), in this order: it waits
 * for the person ("Waiting for approval", "Waiting for your answer"), a current chat update on the
 * combined card (the plan step comes first in a list), the running tool, what the computer says
 * the turn is doing, then "Writing…" once the reply streams
 * and "Thinking…" before it. "Working…" only for a turn the computer no longer says anything about.
 */
function rowLabel(row, state, all, focused) {
  if (row.request) return row.request.kind === "permission" ? "Waiting for approval" : "Waiting for your answer";
  if (!row.working) return endedWord(row.run);
  const plan = planStep(row);
  if (all && (focused || !plan)) {
    // A committed update is distinct from a draft, a thought and the previous turn's reply.
    const last = row.chat.messages?.at(-1) ?? row.chat.last;
    if (last?.role === "assistant" && last.interim && last.runId === row.run.id) {
      const update = firstLine(last.text);
      if (update && !/^MEDIA:/i.test(update) && !isSilent(update)) return clip(update, focused ? FOCUS_UPDATE_MAX : ROW_STATUS_MAX);
    }
  }
  if (plan) return clip(plan, ROW_STATUS_MAX);
  const step = running(row.run);
  if (step) return clip(stepWords(step), ROW_STATUS_MAX);
  const intent = firstLine(state.intents?.[row.chat.id]);
  if (intent) return clip(intent, ROW_STATUS_MAX);
  if (state.streams?.[row.chat.id]) return "Writing…";
  if (liveTurn(state, row.chat.id) || state.thinking?.[row.chat.id]) return "Thinking…";
  return "Working…";
}

/** The newest message of the turn that is the reply (not text written on the way). */
function defaultReply(chat, run) {
  const reply = chat.messages?.findLast((message) => message.runId === run.id && message.role === "assistant" && !message.interim && !isSilent(message.text));
  return reply?.text;
}

// Each pass shortens every row's words a step further: title, Botkin's name, status, request.
const SHORTER = [
  { t: 30, b: 24, l: 30, q: 60 },
  { t: 20, b: 16, l: 20, q: 40 },
  { t: 12, b: 10, l: 12, q: 24 },
];
/**
 * The sealed part, trimmed to fit `max` bytes: thinking goes first, then steps, then the reply,
 * then words get shorter. The title and the Botkin's name are what a row is read by: they are
 * shortened, never dropped. Null when even the shortest words don't fit (the card then has fewer rows).
 */
function fit(detail, max) {
  const size = (value) => bytes(JSON.stringify(value));
  if (size(detail) <= max) return detail;
  const next = { c: detail.c.map((row) => ({ ...row })) };
  for (const field of ["th", "s", "r"]) {
    for (const row of next.c) delete row[field];
    if (size(next) <= max) return next;
  }
  for (const pass of SHORTER) {
    for (const row of next.c) {
      row.t = clip(row.t, pass.t);
      if (row.b) row.b = clip(row.b, pass.b);
      row.l = clip(row.l, pass.l);
      if (row.m) row.m = clip(row.m, pass.q);
      if (row.q) row.q = { ...row.q, t: clip(row.q.t, pass.q), ...(row.q.p && { p: clip(row.q.p, pass.q) }) };
    }
    if (size(next) <= max) return next;
  }
  // A choice is the answer its button sends, word for word: it is never cut. When the words don't
  // fit, the choices go and the request opens the app to be answered there.
  for (const row of next.c) {
    if (!row.q?.ch) continue;
    const { ch, free, ...rest } = row.q;
    row.q = { ...rest, k: "open" };
  }
  if (size(next) <= max) return next;
  for (const row of next.c) delete row.m;
  return size(next) <= max ? next : null;
}

/** A sealed row's whole title (rowTitle, before any cut), for cardMarks. Never sent. */
const titleOf = new WeakMap();

/** Apple's limit on a Live Activity push's whole payload. */
export const CARD_PAYLOAD_MAX = 4096;
/** What a push adds around the card's state: the event, its dates and relevance, an alert, and a start's attributes. */
export const CARD_ENVELOPE = 800;
/** How long `detail` is once sealed and in base64: a 12-byte nonce and a 16-byte tag around it. */
export const sealedLength = (detail) => Math.ceil((bytes(JSON.stringify(detail)) + 28) / 3) * 4;

/**
 * A Botkin's card now (the card for all Botkins when `botId` is null), or null when it has no chat
 * to show (then it ends).
 *
 *   state    what the card shows, as Apple may see it: phases, counts, times and the provider.
 *            `working`, `asking` and `botkins` count every row, shown or in `more`: the chats at
 *            work, the chats that need the person, and the Botkins at work. The header reads them.
 *   detail   what only the phone may see, sealed before it is sent (null with previews off)
 *   relevance  100 when a chat needs the person, 50 while one works, 10 when all ended
 *   expires  when the next ended chat drops off, or null
 *
 * The model is the chat's, else the Botkin's, else the computer's default (`state.settings.model`).
 * `reply(chat, run)` finds a turn's reply. The computer has the chat's messages; the phone passes
 * its own way. On the card for all Botkins each row names its Botkin (`bot`, plain `name` clipped
 * to BOT_NAME_MAX) and carries its look from `look(botId)` when there is one; chat titles and
 * work details travel only sealed.
 */
export function botCard(state, botId, { previews = true, now = Date.now(), linger = CARD_LINGER_MS, heartbeat = CARD_HEARTBEAT_MS, visible, reply = defaultReply, look = () => undefined } = {}) {
  const rows = cardRows(state, botId, { now, linger, heartbeat, visible });
  if (!rows.length) return null;
  const all = botId == null;
  const botOf = (row) => (state.bots ?? []).find((item) => item.id === (all ? row.chat.botId : botId));
  const nameLimits = all ? [BOT_NAME_MAX, ...SHORTER.map((pass) => pass.b)] : [BOT_NAME_MAX];
  // The rows on show, fewer when even the shortest words of all of them don't fit Apple's 4 KB.
  for (let count = Math.min(CARD_CHATS, rows.length); ; count--) {
    const shown = rows.slice(0, count);
    let card = null;
    for (const nameMax of nameLimits) {
      card = drawCard(state, rows, shown, { all, botId, botOf, previews, now, linger, reply, look, nameMax });
      if (card) break;
    }
    if (card || count === 1) return card ?? drawCard(state, rows, rows.slice(0, 1), { all, botId, botOf, previews: null, now, linger, reply, look, nameMax: BOT_NAME_MAX });
  }
}

/** One card's state and sealed part with `shown` as its rows, or null when they don't fit the push. */
function drawCard(state, rows, shown, { all, botOf, previews, now, linger, reply, look, nameMax = BOT_NAME_MAX }) {
  const single = shown.length === 1;
  const chats = shown.map((row) => {
    const steps = row.run?.steps ? cardSteps(row.run).length : row.run?.stepCount ?? 0;
    const phase = rowPhase(row, state, steps);
    const model = row.chat.model ?? botOf(row)?.model ?? state.settings?.model;
    const ask = askOf(row.request);
    const botName = all ? named(botOf(row)?.name) : "";
    // Every row carries its Botkin's look as a key (a character, a palette, eyes); the widget draws
    // it from the pictures it has. A Botkin with no saved look has the one the apps give it.
    const face = all ? (look(row.chat.botId)?.head ? look(row.chat.botId) : defaultLook(row.chat.botId)) : undefined;
    return {
      id: row.chat.id,
      phase,
      steps,
      startedAt: secs(row.run?.time ?? now),
      ...(row.ended !== undefined && { finishedAt: Math.max(secs(row.run.time), secs(row.ended)) }),
      ...(typeof model?.provider === "string" && model.provider && { provider: model.provider }),
      ...(ask && { ask }),
      ...(all && { bot: row.chat.botId }),
      ...(botName && { name: clip(botName, nameMax) }),
      ...(face?.head && { head: face.head, palette: face.palette ?? "original", eyes: face.eyes ?? "oval", ...(face.colors?.length === 4 && { colors: face.colors }) }),
    };
  });
  const first = chats[0];
  const writing = first.phase === "working" && !!state.streams?.[first.id];
  // The header counts every row, the ones `more` hides too, so its words and "+N more" agree.
  const busy = rows.filter((row) => row.working && !row.request);
  const stopped = all ? rows.filter((row) => !row.working && !row.request && row.run.status !== "Completed").length : 0;
  const focused = all && busy.length === 1 && first.phase !== "needs-you";
  const plain = {
    v: 1,
    phase: first.phase,
    label: writing ? "Writing" : PLAIN[first.phase],
    steps: first.steps,
    startedAt: first.startedAt,
    ...(first.finishedAt !== undefined && { finishedAt: first.finishedAt }),
    chats,
    more: rows.length - shown.length,
    working: busy.length,
    asking: rows.filter((row) => row.request).length,
    botkins: new Set(busy.map((row) => row.chat.botId)).size,
    ...(stopped && { stopped }),
    ...(all && previews === false && { previewsOff: true }),
  };
  let detail = null;
  if (previews) {
    // What is left of Apple's 4 KB for the sealed part once the plain state and the push around it are counted.
    const room = Math.floor((CARD_PAYLOAD_MAX - CARD_ENVELOPE - bytes(JSON.stringify(plain)) - 12) / 4) * 3 - 28;
    detail = fit({
      c: shown.map((row) => {
        const model = row.chat.model ?? botOf(row)?.model ?? state.settings?.model;
        const out = { id: row.chat.id, t: clip(rowTitle(row.chat, botOf(row)?.name, taskTitleOf(state, row.chat, row.run)), ROW_TITLE_MAX), l: rowLabel(row, state, all, focused) };
        if (all && named(botOf(row)?.name)) out.b = clip(named(botOf(row).name), BOT_NAME_MAX);
        if (typeof model?.model === "string" && model.model) out.m = clip(model.model, 60);
        if (single && row.run) {
          const steps = cardSteps(row.run).slice(-3).map((step) => ({ k: stepKind(step.name), l: clip(firstLine(step.label || step.name), 60) || "Step", d: step.status === "Running" ? 0 : /fail|error/i.test(step.status) ? 2 : 1, ...(step.started && { at: secs(step.started) }) }));
          if (steps.length) out.s = steps;
          if (row.working && !row.request) {
            const thought = latestThought(state.thinking?.[row.chat.id]);
            if (thought) out.th = thought;
          }
          if (!row.working) {
            const said = firstLine(reply(row.chat, row.run));
            if (said) out.r = clip(said, 140);
          }
        }
        // The card for all Botkins says how each ended chat ended, in the reply's first line.
        if (all && !single && row.run && !row.working) {
          const said = firstLine(reply(row.chat, row.run));
          if (said) out.r = clip(said, 100);
        }
        if (row.request) out.q = askDetail(row.request);
        return out;
      }),
    }, Math.min(all ? ALL_SEALED_MAX : SEALED_MAX, room));
    // Even the shortest words of these rows don't fit: the card shows one row fewer.
    if (!detail) return null;
    for (const out of detail.c) {
      const row = shown.find((item) => item.chat.id === out.id);
      if (row) titleOf.set(out, rowTitle(row.chat, botOf(row)?.name, taskTitleOf(state, row.chat, row.run)));
    }
  }
  const relevance = chats.some((chat) => chat.phase === "needs-you") ? 100 : chats.some((chat) => chat.phase === "working" || chat.phase === "thinking") ? 50 : 10;
  return { state: plain, detail, relevance, expires: nextExpiry(rows, linger) };
}

/**
 * A card's changes that go at once, past the throttle (CARD_STATUS_GAP_MS): which chats it shows,
 * each one's phase (a request, an end; thinking and working count as one), how many more, and each
 * row's title (a rename or an automatic title). Anything else, such as the status line, waits its turn.
 */
export function cardMarks(state, detail) {
  // Each row's title before any cut to fit (kept off the wire), so a shorter cut is no rename.
  const titles = new Map((detail?.c ?? []).map((row) => [row.id, titleOf.get(row) ?? row.t]));
  const mark = (phase) => (phase === "thinking" ? "working" : phase);
  return state.chats.map((chat) => chat.id + ":" + mark(chat.phase) + (titles.has(chat.id) ? ":" + titles.get(chat.id) : "")).join(",") + "+" + (state.more ?? 0);
}

/** Whether every chat on a card has ended (the card says done, and stays a while). */
export const cardOver = (state) => !!state && state.chats.every((chat) => chat.phase === "done" || chat.phase === "failed");
