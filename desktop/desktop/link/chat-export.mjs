// A chat as a transcript file: Markdown, plain text or CSV ("chat-export-v1").
// Edit this copy (mobile/link-host); desktop/desktop/link/chat-export.mjs is its mirror (npm run link:sync).
//
// One pure module, with no imports, that every way of exporting uses: the window's Export menu and
// the command line (`botkins chats export`) on the computer, and a paired phone, which asks the
// computer for the finished file (`exportChatText`) and never lays one out itself.
//
// A transcript is the conversation only, one turn per message, each labeled Human or Agent with
// who said it. Left out unless asked: interim and progress messages, tool calls and their output,
// reactions, commands and notes from Botkins, replies a bot kept silent, and the prompt a routine,
// a task or a panel refresh sent (no person wrote it). `includeTools` adds each turn's tool calls
// as short lines under the agent's turn. A card is one line ("[Card: <title>]"); a file is named,
// never put in.
//
//   transcriptOf(chat, context)    the turns, as data (what `--json` prints)
//   renderTranscript(t, format)    one file's text
//   exportFileName(t, format)      "<chat-title-slug>-<YYYY-MM-DD>.<ext>"
//   chatExport(chat, context)      { name, text, mime } in one step

export const EXPORT_FORMATS = ["md", "txt", "csv"];
export const EXPORT_TYPES = {
  md: { label: "Markdown", extension: "md", mime: "text/markdown" },
  txt: { label: "Plain text", extension: "txt", mime: "text/plain" },
  csv: { label: "CSV", extension: "csv", mime: "text/csv" },
};
/** The byte order mark at the start of a CSV file, so that Excel reads it as UTF-8. */
export const CSV_BOM = "\uFEFF";

const SILENT = "[SILENT]";
const HIDDEN_FENCES = new Set(["card", "botkins-card", "bighelp-card", "a2ui", "references", "bighelp-references"]);
const CARD_FENCES = new Set(["card", "botkins-card", "bighelp-card", "a2ui"]);
const TOOL_LINE = 160;

const text = (value) => (typeof value === "string" ? value : "");
const oneLine = (value, max) => {
  const flat = text(value).replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + "…" : flat;
};
const baseName = (path) => text(path).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || text(path);

/** Whether `zone` is a time zone this runtime knows (an IANA name such as "America/Chicago"). */
export function validTimeZone(zone) {
  if (typeof zone !== "string" || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * A moment in a time zone: `{ date: "2026-12-04", label: "2026-12-04 3:21 AM -06:00", iso: "2026-12-04T03:21:00-06:00" }`.
 * `label` is for people (Markdown and plain text); `iso` is for a spreadsheet.
 */
export function timeIn(ms, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(ms))
      .map((part) => [part.type, part.value]),
  );
  // The offset from the wall time itself, so it is right in every runtime (no "longOffset" needed).
  const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const minutes = Math.round((wall - Math.floor(ms / 1000) * 1000) / 60_000);
  const sign = minutes < 0 ? "-" : "+";
  const offset = sign + String(Math.floor(Math.abs(minutes) / 60)).padStart(2, "0") + ":" + String(Math.abs(minutes) % 60).padStart(2, "0");
  const date = parts.year + "-" + parts.month + "-" + parts.day;
  const hour = +parts.hour;
  const clock = ((hour % 12) || 12) + ":" + parts.minute + " " + (hour < 12 ? "AM" : "PM");
  return { date, label: date + " " + clock + " " + offset, iso: date + "T" + parts.hour + ":" + parts.minute + ":" + parts.second + offset };
}

/** A card's title: its first heading, else its first line of text, else "Card". */
export function cardTitle(surface) {
  const components = Array.isArray(surface?.components) ? surface.components : [];
  const data = surface?.dataModel && typeof surface.dataModel === "object" ? surface.dataModel : {};
  const read = (value) => {
    if (typeof value === "string") return value;
    const path = value && typeof value === "object" ? value["@path"] ?? value.path : undefined;
    if (typeof path !== "string") return "";
    let at = data;
    for (const key of path.split("/").filter(Boolean)) at = at && typeof at === "object" ? at[key.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined;
    return typeof at === "string" || typeof at === "number" ? String(at) : "";
  };
  const texts = components.filter((c) => c?.component === "Text");
  const heading = texts.find((c) => /^h[1-5]$/.test(c.variant ?? "") && read(c.text).trim());
  const titled = components.find((c) => typeof c?.title === "string" && c.title.trim());
  const first = texts.find((c) => read(c.text).trim());
  const found = heading ? read(heading.text) : titled ? titled.title : first ? read(first.text) : "";
  return oneLine(found, 120) || oneLine(surface?.recipe?.recipeId, 60) || "Card";
}

/**
 * A message's text without what the chat shows apart from it: hidden card and reference fences
 * (a card fence becomes its "[Card: …]" line) and MEDIA: lines (each becomes an attachment by name).
 */
function bodyOf(source) {
  const lines = text(source).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  const media = [];
  const cards = [];
  let skip = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const fence = /^(`{3,}|~{3,})\s*([^\s`]*)/.exec(trimmed);
    if (skip) {
      if (fence && fence[1][0] === skip.char && fence[1].length >= skip.len && !fence[2]) {
        if (skip.card) cards.push(fenceCardTitle(skip.lines.join("\n")));
        skip = null;
      } else skip.lines.push(line);
      continue;
    }
    if (fence && HIDDEN_FENCES.has(fence[2].toLowerCase())) {
      skip = { char: fence[1][0], len: fence[1].length, card: CARD_FENCES.has(fence[2].toLowerCase()), lines: [] };
      continue;
    }
    const shown = /^MEDIA:\s*(.+)$/.exec(trimmed);
    if (shown) {
      media.push(baseName(shown[1].trim()));
      continue;
    }
    out.push(line);
  }
  if (skip?.card) cards.push(fenceCardTitle(skip.lines.join("\n")));
  return { text: closeFences(out.join("\n").replace(/\n{3,}/g, "\n\n").trim()), media, cards };
}
function fenceCardTitle(body) {
  try {
    const card = JSON.parse(body);
    return oneLine(card?.title, 120) || "Card";
  } catch {
    return "Card";
  }
}
/** Closes a code fence a message left open, so it does not swallow the turns after it. */
function closeFences(markdown) {
  let open = null;
  for (const line of markdown.split("\n")) {
    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) continue;
    if (open) {
      if (fence[1][0] === open.char && fence[1].length >= open.len && !fence[2].trim()) open = null;
    } else if (fence[1][0] !== "`" || !fence[2].includes("`")) open = { char: fence[1][0], len: fence[1].length };
  }
  return open ? markdown + "\n" + open.char.repeat(open.len) : markdown;
}

/**
 * The conversation of a chat to export. A Main chat holds several forks: the active one, unless
 * `fork` names another by its id or its name ("Fork 2"). Throws a sentence for a fork it lacks.
 */
export function conversationOf(chat, fork) {
  if (!chat?.main || fork === undefined || fork === null || fork === "") return { chat, fork: chat?.main ? forkInfo(chat, chat.activeFork) : null };
  const wanted = String(fork).trim().toLowerCase();
  const found = (Array.isArray(chat.forks) ? chat.forks : []).find((entry) => String(entry?.id).toLowerCase() === wanted || String(entry?.name ?? "").toLowerCase() === wanted);
  if (!found) throw new Error("This Main chat has no fork " + JSON.stringify(String(fork).slice(0, 60)) + ". Its forks: " + (chat.forks ?? []).map((entry) => entry.name + " (" + entry.id + ")").join(", ") + ".");
  if (found.id === chat.activeFork) return { chat, fork: forkInfo(chat, found.id) };
  const saved = chat.savedForks?.[found.id];
  if (!saved || typeof saved !== "object") throw new Error("This fork is no longer available.");
  return { chat: { ...chat, ...saved }, fork: forkInfo(chat, found.id) };
}
const forkInfo = (chat, id) => {
  const entry = (chat.forks ?? []).find((item) => item?.id === id);
  return entry ? { id: entry.id, name: entry.name ?? entry.id, active: entry.id === chat.activeFork } : null;
};

/**
 * A chat as data: `{ chatId, title, bots, people, fork, timeZone, exportedAt, count, turns }`, each turn
 * `{ index, role: "Human" | "Agent", speaker, time, timestamp, iso, text, attachments, cards, tools? }`.
 *
 * @param chat                The chat as the workspace keeps it (its messages, botId or botIds, forks).
 * @param context.botName     (botId) => the bot's name, or "" when it is gone.
 * @param context.personName  (personId) => a person's display name ("owner" or a member's id), or "".
 * @param context.runs        The chat's runs: their steps (for `includeTools`) and what started them.
 * @param context.timeZone    The time zone for the timestamps (an IANA name). Else this runtime's.
 * @param context.includeTools  Add each agent turn's tool calls.
 * @param context.fork        A Main chat's fork by id or name. Else the active one.
 * @param context.now         The export's time, in ms (for tests).
 * @param context.redact      (conversation) => what of it this person may read. It runs on the fork that
 *                            is exported, after it is chosen, so a saved fork is cut as the active one is.
 */
export function transcriptOf(chat, { botName = () => "", personName = () => "", runs = [], timeZone, includeTools = false, fork, now = Date.now(), redact = (conversation) => conversation } = {}) {
  if (!chat || !Array.isArray(chat.messages)) throw new Error("This chat no longer exists.");
  const zone = validTimeZone(timeZone) ? timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const chosen = conversationOf(chat, fork);
  const source = redact(chosen.chat);
  const forkShown = chosen.fork;
  const runById = new Map((Array.isArray(runs) ? runs : []).filter((run) => run?.id).map((run) => [run.id, run]));
  // A prompt that a routine, a task or a panel refresh sent: no person wrote it. The
  // message says so itself (`automatic`, kept through a fork and a prune); an older one is known by its run.
  const automatic = (message) => {
    if (message.automatic === true) return true;
    const run = message.runId ? runById.get(message.runId) : null;
    return !!run && (run.scheduleId != null || !!run.panelId || !!run.taskId);
  };
  const owner = personName("owner") || "Owner";
  const bots = new Set();
  const people = new Set();
  const toolsTaken = new Set();
  const cardsTaken = new Set();
  const turns = [];
  for (const message of source.messages) {
    if (!message || (message.role !== "user" && message.role !== "assistant")) continue;
    if (message.interim) continue;
    if (message.role === "assistant" && text(message.text).trim() === SILENT) continue;
    // An approval's answer is part of the tool call it answered.
    if (message.receipt && (message.answer?.kind === "permission" || message.answer?.kind === "secure" || !message.answer)) continue;
    if (message.role === "user" && !message.from && automatic(message)) continue;
    const agent = message.role === "assistant" || !!message.from;
    const speaker = agent
      ? oneLine(message.from?.name, 80) || botName(message.botId || source.botId) || "Bot"
      : message.author?.memberId
        ? personName(message.author.memberId) || oneLine(message.author.name, 80) || "A member"
        : owner;
    const body = message.textFromCards ? { text: "", media: [], cards: [] } : bodyOf(message.text);
    const attachments = [
      ...(Array.isArray(message.attachments) ? message.attachments.map((file) => oneLine(file?.name, 200) || baseName(file?.path)) : []),
      ...body.media,
    ].filter(Boolean);
    const runCards =
      message.role === "assistant" && message.runId && !cardsTaken.has(message.runId)
        ? (cardsTaken.add(message.runId), (runById.get(message.runId)?.cards ?? []).map((card) => oneLine(card?.title, 120) || "Card"))
        : [];
    const cards = [
      ...body.cards,
      ...(Array.isArray(message.a2uiSurfaces) ? message.a2uiSurfaces.filter((surface) => surface && !surface.deleted).map(cardTitle) : []),
      ...(message.actionCard ? [oneLine(message.actionCard.title, 120) || "Card"] : []),
      ...runCards,
    ];
    let tools;
    // In a group chat the bots share a turn's run: each bot's reply gets its own steps, once.
    const toolsKey = message.runId + "\u0000" + (message.botId ?? "");
    // Steps belong to the reply that took them: an outside agent's message (an "Agent" turn too) shares its run, never its steps.
    if (includeTools && message.role === "assistant" && message.runId && !toolsTaken.has(toolsKey)) {
      toolsTaken.add(toolsKey);
      tools = toolLines(runById.get(message.runId), message.botId);
    }
    if (!body.text && !attachments.length && !cards.length && !tools?.length) continue;
    (agent ? bots : people).add(speaker);
    const at = Number.isFinite(message.time) && message.time > 0 ? timeIn(message.time, zone) : null;
    turns.push({
      index: turns.length + 1,
      role: agent ? "Agent" : "Human",
      speaker,
      time: Number.isFinite(message.time) ? message.time : null,
      timestamp: at?.label ?? "",
      iso: at?.iso ?? "",
      text: body.text,
      attachments,
      cards,
      ...(tools && { tools }),
    });
  }
  // A chat whose bots never spoke is still named by its bot(s).
  if (!bots.size) for (const id of Array.isArray(chat.botIds) && chat.botIds.length ? chat.botIds : [chat.botId]) if (botName(id)) bots.add(botName(id));
  const exported = timeIn(now, zone);
  return {
    chatId: chat.id,
    title: oneLine(chat.title, 200) || "Chat",
    bots: [...bots],
    people: [...people],
    group: Array.isArray(chat.botIds) && chat.botIds.length > 1,
    fork: forkShown,
    timeZone: zone,
    exportedAt: exported.label,
    exportedIso: exported.iso,
    date: exported.date,
    count: turns.length,
    includeTools: !!includeTools,
    turns,
  };
}

/** A run's tool calls as short lines: `{ name, label }`. Bookkeeping steps say nothing and stay out. */
function toolLines(run, botId) {
  const quiet = /^(report_intent|think|thinking|task_complete|tool_search|tool_get|toolsearch)$/i;
  return (Array.isArray(run?.steps) ? run.steps : [])
    .filter((step) => step && text(step.name).trim() && !quiet.test(step.name.trim()) && (!botId || !step.botId || step.botId === botId))
    .map((step) => {
      const name = oneLine(step.name, 60);
      const label = oneLine(step.label, TOOL_LINE);
      return { name, label: label && label !== name ? label : "", ...(step.status && step.status !== "done" && step.status !== "Done" && { status: oneLine(step.status, 30) }) };
    });
}

const toolText = (tool) => tool.name + (tool.label ? ": " + tool.label : "") + (tool.status ? " (" + tool.status + ")" : "");
const countLine = (count) => count + (count === 1 ? " message" : " messages");

/** One file's text, in `format` ("md", "txt" or "csv"). */
export function renderTranscript(transcript, format) {
  if (format === "md") return markdownOf(transcript);
  if (format === "txt") return plainOf(transcript);
  if (format === "csv") return csvOf(transcript);
  throw new Error("Choose a format: md, txt or csv.");
}

function header(t) {
  return [
    ["Bots", t.bots.join(", ") || "None"],
    ...(t.people.length ? [["People", t.people.join(", ")]] : []),
    ...(t.fork ? [["Fork", t.fork.name + (t.fork.active ? " (active)" : "")]] : []),
    ["Exported", t.exportedAt],
    ["Messages", String(t.count)],
  ];
}

function markdownOf(t) {
  const out = ["# " + t.title.replace(/\n/g, " ") + "\n\n" + header(t).map(([name, value]) => "- **" + name + ":** " + value).join("\n")];
  for (const turn of t.turns) {
    const lines = ["### " + [turn.speaker, turn.role, turn.timestamp].filter(Boolean).join(" · ")];
    if (turn.text) lines.push(turn.text);
    for (const card of turn.cards) lines.push("[Card: " + card + "]");
    if (turn.attachments.length) lines.push("Attachments: " + turn.attachments.map((name) => "`" + name.replace(/`/g, "'") + "`").join(", "));
    if (turn.tools?.length) lines.push("Tools:\n" + turn.tools.map((tool) => "- `" + tool.name.replace(/`/g, "'") + "`" + (tool.label ? " " + tool.label : "") + (tool.status ? " (" + tool.status + ")" : "")).join("\n"));
    out.push(lines.join("\n\n"));
  }
  return out.join("\n\n---\n\n") + "\n";
}

/** Markdown's marks taken out of a message, outside its code. The words and links stay. */
export function plainText(markdown) {
  const out = [];
  let code = false;
  for (const line of text(markdown).split("\n")) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      code = !code;
      continue;
    }
    if (code) {
      out.push(line);
      continue;
    }
    out.push(
      line
        .replace(/^(\s*)#{1,6}\s+/, "$1")
        .replace(/^(\s*)>\s?/, "$1")
        .replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, alt, url) => (alt ? alt + " (" + url + ")" : url))
        .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_, label, url) => (label === url ? url : label + " (" + url + ")"))
        .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
        .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, "$1$2")
        .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2")
        .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
        .replace(/`([^`\n]+)`/g, "$1")
        .replace(/^(\s*)[-*+]\s+\[([ xX])\]\s+/, (_, space, mark) => space + (mark === " " ? "[ ] " : "[x] "))
        .replace(/^(\s*)[*+]\s+/, "$1- ")
        .replace(/^\s*([-*_])(\s*\1){2,}\s*$/, ""),
    );
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function plainOf(t) {
  const out = [t.title.replace(/\n/g, " "), header(t).map(([name, value]) => name + ": " + value).join("\n")];
  for (const turn of t.turns) {
    const lines = [(turn.timestamp ? "[" + turn.timestamp + "] " : "") + turn.speaker + " (" + turn.role + "):"];
    if (turn.text) lines.push(plainText(turn.text));
    for (const card of turn.cards) lines.push("[Card: " + card + "]");
    if (turn.attachments.length) lines.push("Attachments: " + turn.attachments.join(", "));
    for (const tool of turn.tools ?? []) lines.push("  [tool] " + toolText(tool));
    out.push(lines.join("\n"));
  }
  return out.join("\n\n") + "\n";
}

/**
 * One CSV cell (RFC 4180): in quotes when it holds a comma, a quote, a line break or edge spaces,
 * with each quote doubled. A cell that a spreadsheet could run as a formula (it starts, after any
 * spaces, with = + - @ or a tab or return) starts with ' instead, unless it is a plain number.
 */
export function csvCell(value) {
  let cell = String(value ?? "");
  if (/^[\s]*[=+\-@\t\r\uFF1D\uFF0B\uFF0D\uFF20]/.test(cell) && !/^[+-]?\d+(\.\d+)?$/.test(cell)) cell = "'" + cell;
  return /[",\r\n]|^\s|\s$/.test(cell) ? '"' + cell.replace(/"/g, '""') + '"' : cell;
}

function csvOf(t) {
  const columns = ["index", "timestamp", "role", "speaker", "text", "attachments", ...(t.includeTools ? ["tools"] : [])];
  const rows = [columns];
  for (const turn of t.turns) {
    const body = [turn.text, ...turn.cards.map((card) => "[Card: " + card + "]")].filter(Boolean).join("\n\n");
    rows.push([String(turn.index), turn.iso, turn.role, turn.speaker, body.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n"), turn.attachments.join("; "), ...(t.includeTools ? [(turn.tools ?? []).map(toolText).join("\r\n")] : [])]);
  }
  return CSV_BOM + rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** A title as a file name's start: lower case, words joined by dashes, at most 60 characters. */
export function slugOf(title) {
  const slug = text(title)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "chat";
}

/** The name an export is saved under: "<chat-title-slug>-<YYYY-MM-DD>.<ext>", the date in the export's time zone. */
export function exportFileName(transcript, format) {
  if (!EXPORT_TYPES[format]) throw new Error("Choose a format: md, txt or csv.");
  return slugOf(transcript.title) + "-" + transcript.date + "." + EXPORT_TYPES[format].extension;
}

/** A chat as one file: `{ name, text, mime, format, transcript }`. `context` is transcriptOf's. */
export function chatExport(chat, { format = "md", ...context } = {}) {
  if (!EXPORT_FORMATS.includes(format)) throw new Error("Choose a format: md, txt or csv.");
  const transcript = transcriptOf(chat, context);
  return { name: exportFileName(transcript, format), text: renderTranscript(transcript, format), mime: EXPORT_TYPES[format].mime, format, transcript };
}

/** What a caller may ask for, checked: `{ format, fork?, includeTools?, timeZone? }`. Throws a sentence. */
export function exportOptions(options) {
  const given = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const format = given.format ?? "md";
  if (!EXPORT_FORMATS.includes(format)) throw new Error("Choose a format: md, txt or csv.");
  if (given.fork !== undefined && given.fork !== null && (typeof given.fork !== "string" || !given.fork.trim() || given.fork.length > 256)) throw new Error("Choose a fork by its id or its name.");
  if (given.includeTools !== undefined && typeof given.includeTools !== "boolean") throw new Error("includeTools is true or false.");
  if (given.timeZone !== undefined && given.timeZone !== null && !validTimeZone(given.timeZone)) throw new Error("That time zone is unknown.");
  return {
    format,
    ...(typeof given.fork === "string" && { fork: given.fork.trim() }),
    ...(given.includeTools === true && { includeTools: true }),
    ...(typeof given.timeZone === "string" && { timeZone: given.timeZone }),
  };
}
