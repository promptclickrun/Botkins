// PROACTIVE_PREFERENCES.md: what a bot tells its people about on its own, and what it never does. A bot profile
// file (desktop/bot-profile-files.mjs) in plain Markdown, one `## ` section per part, which the person and the bot
// both edit. Pure: no file or model access here, so the app, its tests and the Hill Climber read it the same way.
//
// - "Tell me about" replaced the Proactive agent's one 2,000-character rules string (`instructions`). An earlier
//   string moves into it once (`mergeTellMe`), and an older phone that still sends the string writes this section.
// - "Never tell me about" is a hard silence: an alert that matches one of its items is dropped before delivery
//   (desktop/proactive.mjs, `Proactive.silence`). Only a standing rule the person states changes it
//   (`learnRule`); a one-time dismissal (a thumbs-down, "Not now") never does.

export const PREFERENCES_FILE = "PROACTIVE_PREFERENCES.md";
export const TOOLS_FILE = "TOOLS.md";
export const TELL = "Tell me about";
export const NEVER = "Never tell me about";
/** The sections, in the order a new file has them and a missing one is put back in. */
export const SECTIONS = [TELL, NEVER, "Verification bar for alerts", "Validate pending records before surfacing", "No repeat confirmations", "When", "How"];

/** The file a new bot starts with: the sections, empty where only the person can say, and plain defaults elsewhere. */
export const DEFAULT_PREFERENCES = `# Proactive preferences

What I tell you about on my own, and what I never bring up. Edit it in your own words, one item per line.

## ${TELL}

## ${NEVER}

## Verification bar for alerts

## Validate pending records before surfacing
- Before raising something pending (an order, a booking, a request), check that it is still open.

## No repeat confirmations
- Don't ask me to confirm what I already confirmed or decided.
- Don't raise the same thing again unless a new fact changed it.

## When
- Keep to my quiet hours. Time-sensitive things first.

## How
- Short: what happened, why it matters now, and one next step.
`;

// Only replace the intact, factory-written section. A customized verification rule is the person's choice.
export function upgradePreferences(text) {
  const old = '## Verification bar for alerts\n- Alert only on facts checked at their source (the calendar, the inbox, the account), never on a guess or an earlier reply.\n- Say where each fact came from.\n\n## Validate pending records before surfacing';
  return text.replace(old, '## Verification bar for alerts\n\n## Validate pending records before surfacing');
}

const fold = (value) => String(value ?? "").normalize("NFKC").replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
const HEADING = /^(#{1,2})[ \t]+(.*?)[ \t]*#*[ \t]*$/;

/** The file as blocks: the text before the first heading, then each `#` or `##` heading with the lines under it. */
function blocks(text) {
  const out = [{ name: null, lines: [] }];
  for (const line of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const m = HEADING.exec(line);
    if (m) out.push({ name: m[1] === "##" ? m[2] : null, raw: line, lines: [] });
    else out.at(-1).lines.push(line);
  }
  return out;
}
const join = (list) => list.flatMap((b) => (b.raw === undefined ? b.lines : [b.raw, ...b.lines])).join("\n");
/** Whether a heading names a section: the same words, perhaps followed by a note such as "(set in March)". */
const names = (heading, section) => {
  const h = fold(heading);
  const s = fold(section);
  return h === s || (h.startsWith(s) && /^[\s(:\-–—]/.test(h.slice(s.length)));
};
const find = (list, section) => list.find((b) => b.name !== null && b.name !== undefined && names(b.name, section));

/** A section's text without its heading, trimmed, or "" when the file has no such section. */
export function sectionText(text, section) {
  const block = find(blocks(text), section);
  return block ? block.lines.join("\n").trim() : "";
}

/**
 * The file with one section's text replaced, and every other byte kept. A missing section is added where the
 * usual order puts it: after the last section before it that the file has, else at the end.
 */
export function setSection(text, section, body) {
  const list = blocks(text);
  const value = String(body ?? "").replace(/\r\n?/g, "\n").trim();
  const block = find(list, section);
  // A blank line after the heading and after the text: the next heading, or the file's final line break.
  const lines = value ? ["", ...value.split("\n"), ""] : [""];
  if (block) {
    block.lines = lines;
    return join(list);
  }
  const order = SECTIONS.findIndex((s) => names(s, section));
  let at = -1;
  for (const earlier of SECTIONS.slice(0, Math.max(order, 0))) {
    const found = find(list, earlier);
    if (found) at = list.indexOf(found);
  }
  if (at < 0) at = list.length - 1;
  const before = list[at];
  // The block the new section goes after ends with one blank line, so the heading never runs into its text.
  while (before.lines.length && before.lines.at(-1) === "") before.lines.pop();
  before.lines.push("");
  list.splice(at + 1, 0, { name: section, raw: "## " + section, lines });
  return join(list);
}

/** The items of a section: its bullet lines, or its plain lines, without their markers. Comments and empty lines are not items. */
export function sectionItems(text, section) {
  return sectionText(text, section)
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/^\[[ x]\]\s+/i, "").trim())
    .filter((line) => line && !/^#/.test(line));
}

/** What an alert must never be about: the items of "Never tell me about". */
export const neverItems = (text) => sectionItems(text, NEVER);

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** An item as a pattern: its words in order, case-insensitive, at word boundaries. Trailing punctuation is not part of it. */
function itemPattern(item) {
  const words = fold(item).replace(/[.,;:!?]+$/, "").trim();
  if (!words) return null;
  return new RegExp("(?<![\\p{L}\\p{N}])" + words.split(" ").map(escape).join("\\s+") + "(?![\\p{L}\\p{N}])", "iu");
}

/** The first "never" item an alert's visible words name outright, including either reply label. */
export function termMatch(items, candidate) {
  const text = fold([candidate?.title, candidate?.why, candidate?.next, candidate?.rationale, candidate?.offer?.label ?? candidate?.offer, candidate?.alternative?.label ?? candidate?.alternative].filter((v) => typeof v === "string").join("\n"));
  for (const item of items ?? []) {
    const pattern = itemPattern(item);
    if (pattern && pattern.test(text)) return item;
  }
  return null;
}

/** The yes/no question the cheap model answers for an alert no item named outright. */
export function silencePrompt(items, candidate) {
  return [
    "The person asked never to be told about these topics:",
    items.map((item, i) => i + 1 + ". " + item).join("\n"),
    "An alert is about to be sent to them:",
    JSON.stringify({ title: candidate.title ?? "", why: candidate.why ?? "", next: candidate.next ?? "", rationale: candidate.rationale,
      ...(candidate.offer?.label && { offer: candidate.offer.label }), ...(candidate.alternative?.label && { alternative: candidate.alternative.label }) }),
    'Is this alert about any of those topics? Answer "no", or "yes" and the topic\'s number, such as "yes 2". Nothing else.',
  ].join("\n\n");
}

/** The model's answer read: `{ silence, item? }`, or null when it can't be read (then the alert is dropped). */
export function silenceAnswer(text, items) {
  const m = /^\W*(yes|no)\b\W*(\d+)?/i.exec(String(text ?? "").trim());
  if (!m) return null;
  if (m[1].toLowerCase() === "no") return { silence: false };
  const item = m[2] ? items[Number(m[2]) - 1] : undefined;
  return { silence: true, ...(item && { item }) };
}

/**
 * A string of rules from before the file (the agent's `instructions`) put under "Tell me about", word for word,
 * after what the section already holds. A file that already holds it is answered unchanged, so it moves once.
 */
export function mergeTellMe(text, rules) {
  const value = String(rules ?? "");
  const base = String(text ?? "").trim() ? String(text) : DEFAULT_PREFERENCES;
  if (!value.trim()) return base;
  const held = sectionText(base, TELL);
  if (held.includes(value.trim())) return base;
  return setSection(base, TELL, held ? held + "\n" + value : value);
}

const same = (a, b) => {
  const x = fold(a).replace(/[.,;:!?]+$/, "");
  const y = fold(b).replace(/[.,;:!?]+$/, "");
  if (!x || !y) return false;
  if (x === y) return true;
  // "newsletters" and "the weekly newsletters" are the same topic: one names the other outright.
  const px = itemPattern(x);
  const py = itemPattern(y);
  return !!(px?.test(y) || py?.test(x));
};

/**
 * A standing rule the person stated: "never" ("stop telling me about X") adds X to "Never tell me about", and
 * "always" ("always tell me about Y") adds Y to "Tell me about". Either takes the same topic out of the other
 * section, so the two never disagree. Answers `{ text, added, removed }`; `added` is false when it was already there.
 */
export function learnRule(text, rule, topic) {
  if (rule !== "never" && rule !== "always") throw new Error('Choose "never" or "always".');
  const item = String(topic ?? "").replace(/\s+/g, " ").trim().replace(/^(?:about|me about)\s+/i, "");
  if (!item || item.length > 200) throw new Error("Name the topic in a few words (up to 200 characters).");
  let next = String(text ?? "").trim() ? String(text) : DEFAULT_PREFERENCES;
  const [into, from] = rule === "never" ? [NEVER, TELL] : [TELL, NEVER];
  const removed = [];
  const other = sectionText(next, from);
  if (other) {
    const kept = other.split("\n").filter((line) => {
      const bare = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();
      if (bare && same(bare, item)) {
        removed.push(bare);
        return false;
      }
      return true;
    });
    if (removed.length) next = setSection(next, from, kept.join("\n"));
  }
  const held = sectionItems(next, into);
  const added = !held.some((line) => fold(line).replace(/[.,;:!?]+$/, "") === fold(item).replace(/[.,;:!?]+$/, ""));
  if (added) {
    const body = sectionText(next, into);
    next = setSection(next, into, (body ? body + "\n" : "") + "- " + item);
  }
  return { text: next, added, removed };
}
