// A skill's subcommands for the "/" menu: `argument-hint` (Claude Code's key) and `options`, a list
// of { name, description, hint, options } that nests up to OPTION_DEPTH levels. The menu shows
// them while a person types; what is sent is still the typed text. Every string is cut and cleaned
// here, so a skill from anywhere can't put a control character or a wall of text in the menu.
export const OPTION_DEPTH = 3;
export const OPTION_LIMIT = 30;
const HINT_LENGTH = 120;
const OPTION_DESCRIPTION = 200;
const OPTION_NAME = /^[A-Za-z0-9][\w.:@+-]{0,39}$/;
// Control characters and the marks that turn text around (as desktop/shown-text.mjs).
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const cleanText = (value, length) => (typeof value === "string" ? value.replace(UNSAFE, " ").replace(/\s+/g, " ").trim().slice(0, length) : "");

/** A hint as the menu shows it (such as "<now|at|in> [message]"), or "" when there is none. */
export const cleanHint = (value) => cleanText(value, HINT_LENGTH);

/**
 * Subcommands as the menu takes them: at most OPTION_LIMIT on each level, OPTION_DEPTH levels, each
 * name once. A name with a space or a mark the menu can't type is dropped with what is under it.
 * A plain string is an option with only a name.
 */
export function cleanCommandOptions(list, depth = 1) {
  if (!Array.isArray(list) || depth > OPTION_DEPTH) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= OPTION_LIMIT) break;
    const raw = typeof item === "string" ? { name: item } : item && typeof item === "object" && !Array.isArray(item) ? item : null;
    const name = cleanText(raw?.name, 40);
    if (!raw || !OPTION_NAME.test(name) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const hint = cleanHint(raw.hint ?? raw["argument-hint"]);
    const options = cleanCommandOptions(raw.options, depth + 1);
    out.push({ name, description: cleanText(raw.description, OPTION_DESCRIPTION), ...(hint && { hint }), ...(options.length && { options }) });
  }
  return out;
}

/**
 * Top-level subcommands as the script editors show them: one per line, "name | description | hint".
 * Deeper levels are not on the lines; `optionsFromLines` keeps them from `before` by name.
 */
export const optionsToLines = (options) =>
  (options ?? []).map((o) => [o.name, o.description || "", o.hint || ""].join(" | ").replace(/(?: \| )+$/, "")).join("\n");

export function optionsFromLines(text, before = []) {
  const kept = new Map((before ?? []).map((o) => [o.name.toLowerCase(), o.options]));
  const list = String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.split("|").map((part) => part.trim()))
    .filter((parts) => parts[0])
    .map(([name, description = "", ...hint]) => ({ name, description, hint: hint.join("|").trim(), options: kept.get(name.toLowerCase()) }));
  return cleanCommandOptions(list);
}

/** The subcommand lines that can't be saved (a name with a space or a mark), so an editor can say which. */
export const badOptionLines = (text) =>
  String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.split("|")[0].trim())
    .filter((name) => name && !OPTION_NAME.test(name));

const scalar = (value) => {
  const word = value.trim();
  if (/^"[\s\S]*"$/.test(word)) {
    try {
      return String(JSON.parse(word));
    } catch {
      return word.slice(1, -1);
    }
  }
  if (/^'[\s\S]*'$/.test(word)) return word.slice(1, -1).replaceAll("''", "'");
  return word.replace(/[ \t]+#.*$/, "");
};

/** A flow list on one line: JSON (as Botkins writes it), or `[now, at, in]`. */
function flowList(value) {
  try {
    return JSON.parse(value);
  } catch {
    const inner = /^\[([\s\S]*)\]$/.exec(value.trim());
    return inner ? inner[1].split(",").map(scalar).filter(Boolean) : [];
  }
}

const indentOf = (line) => /^[ \t]*/.exec(line)[0].length;

/** A block list of the header (the lines under `options:`), as plain values. Only what the menu reads. */
function blockList(entries, depth) {
  const items = entries.filter((e) => e.text.startsWith("-"));
  if (!items.length || depth > OPTION_DEPTH) return [];
  const at = Math.min(...items.map((e) => e.indent));
  const out = [];
  let current = null;
  for (const entry of entries) {
    if (entry.indent === at && entry.text.startsWith("-")) {
      const first = entry.text.slice(1).trimStart();
      current = first ? [{ indent: at + entry.text.length - first.length, text: first }] : [];
      out.push(current);
    } else if (current && entry.indent > at) current.push(entry);
  }
  return out.slice(0, OPTION_LIMIT * 2).map((item) => {
    if (item.length === 1 && !/^[A-Za-z][\w-]*:(\s|$)/.test(item[0].text)) return scalar(item[0].text);
    return blockMap(item, depth);
  });
}

function blockMap(entries, depth) {
  if (!entries.length) return {};
  const at = entries[0].indent;
  const out = {};
  for (let i = 0; i < entries.length; i++) {
    const field = entries[i].indent === at && /^([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(entries[i].text);
    if (!field || Object.hasOwn(out, field[1])) continue;
    const below = [];
    while (i + 1 < entries.length && (entries[i + 1].indent > at || (entries[i + 1].indent === at && entries[i + 1].text.startsWith("-")))) below.push(entries[++i]);
    const value = (field[2] ?? "").trim();
    if (field[1] === "options") out.options = value ? flowList(value) : blockList(below, depth + 1);
    else if (/^[>|][+-]?$/.test(value)) out[field[1]] = below.map((e) => e.text).join(" ");
    else out[field[1]] = scalar(value);
  }
  return out;
}

/** The cleaned `options` of a header's lines (the text between the `---` lines, split in lines). */
export const headerCommandOptions = (lines) => cleanCommandOptions(headerOptions(lines));

/** The `options` of a header's lines: a block list under the key, or a flow list on its line. */
function headerOptions(lines) {
  for (let i = 0; i < lines.length; i++) {
    const field = /^options:\s*(.*)$/.exec(lines[i]);
    if (!field) continue;
    if (field[1].trim()) return flowList(field[1].trim());
    const below = [];
    while (i + 1 < lines.length && /^(?:[ \t]|-|[ \t]*$)/.test(lines[i + 1])) {
      const line = lines[++i];
      if (line.trim()) below.push({ indent: indentOf(line), text: line.trim() });
    }
    return blockList(below, 1);
  }
  return [];
}

/**
 * name and description from a SKILL.md, and the instructions under its front matter. `hint` and
 * `options` (its subcommands for the "/" menu) are there only when the header has them.
 */
export function parseSkill(source, fallbackName) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source);
  const meta = {};
  let options = [];
  if (match) {
    const lines = match[1].split(/\r?\n/);
    options = headerCommandOptions(lines);
    for (let i = 0; i < lines.length; i++) {
      const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]);
      if (!field) continue;
      let value = field[2].trim();
      if (/^[>|][+-]?$/.test(value)) {
        // A folded or literal block: the indented lines that follow.
        const block = [];
        while (i + 1 < lines.length && /^(\s+|$)/.test(lines[i + 1])) block.push(lines[++i].trim());
        value = block.join(value.startsWith(">") ? " " : "\n").trim();
      } else value = value.replace(/^(["'])(.*)\1$/, "$2");
      meta[field[1].toLowerCase()] = value;
    }
  }
  const hint = cleanHint(meta["argument-hint"]);
  return {
    name: (meta.name || fallbackName || "").trim(),
    description: (meta.description || "").trim(),
    instructions: (match ? source.slice(match[0].length) : source).trim(),
    ...(hint && { hint }),
    ...(options.length && { options }),
  };
}
export const slug = (value) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
