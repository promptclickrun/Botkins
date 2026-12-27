// What memory upkeep may take as the owner saying something that lasts. Two separate questions: who wrote the words, and
// whether they hold beyond the moment they were said in. A matched phrase answers neither.
// Rust host: rust/crates/bk-upkeep/src/memory/evidence.rs.
import { resolveChatSource } from "./continuity-guard.mjs";

// ── Who wrote it ──

// Check the same chat and bot on extraction and on later promotion. The owner-only guard runs separately.
export function memoryChat(chat, botId) {
  return !!botId && (chat.botId === botId || (Array.isArray(chat.botIds) && chat.botIds.includes(botId))) &&
    !chat.taskId && !chat.scheduleId && !chat.panelId && !chat.workflowId && !chat.temporary && !chat.helper &&
    !chat.subagent && !chat.hostDispatch && !chat.channel && !chat.proactiveCheck && !chat.routineId;
}

// Marks Botkins puts on a user message that is not the owner talking. They stay on the message after its run is gone.
const GENERATED = ["automatic", "proactive", "proactiveRunId", "taskUpdate", "taskResult", "taskCardId", "taskId", "taskReviewId",
  "workflowRunId", "externalRequestId", "recipeEvent", "reaction", "receipt", "agent", "scheduled"];

/** Whether nothing on the message says Botkins, a task or a bot made it. */
export const ownerTyped = (message) => !!message && !GENERATED.some((key) => message[key]) &&
  (!message.sender || ["owner", "local", "me"].includes(message.sender));

const RELAYED_UPDATE_RE = /^\[(task|live) update from /i;
const FENCE_RE = /^(```|~~~)/;
/** A line that says what follows is someone else's. */
const RELAY_HEADER_RE = /^(-{2,} ?(forwarded|original) message|begin forwarded message|on .{4,100} wrote:$|.{0,80}\b(said|says|wrote|writes|replied|posted|sent|asked|answered|reported|told)( (this|that|the following|me|us|back))? ?:$)/i;
const ATTRIBUTED_RE = /^(?!(i|as i|like i|what i)\b)[^:]{0,60}\b(said|says|wrote|writes|replied|posted|told me|told us|asked|reported)( this| that)?[:,] *\S/i;
const QUOTED_RE = /(?<![a-z0-9])(?:(prefer|use|called|named|call me)\s+)?("[^"]*"|“[^”]*”|‘[^’]*’|`[^`]*`|'(?:[^']|'(?=[a-z]))*')/gi;

// Hide speech before splitting into lines or sentences: one quote can span several of either.
// Discard the whole containing sentence rather than splice a new claim out of fragments.
function maskQuotes(text) {
  if (!/["'“‘`]/.test(text)) return text;
  return text.replace(QUOTED_RE, (whole, verb, quote) => {
    if (verb && !/[.!?\n]/.test(whole) && !SIGNAL_RE.test(quote.toLowerCase())) return whole;
    return /[.!?].$/.test(quote) ? "\0." : "\0";
  });
}

/** The lines of a message that are the sender's own: no quotes, code blocks, relayed text or task updates. */
export function ownerLines(text) {
  const lines = String(text ?? "").split("\n").map((line) => line.trim());
  // An update runs over many lines, and nothing marks where it ends.
  if (lines.some((line) => RELAYED_UPDATE_RE.test(line))) return [];
  const prose = [];
  let fenced = false;
  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      if (!(line.length >= 6 && line.endsWith(line.slice(0, 3)))) fenced = !fenced;
      continue;
    }
    if (fenced || !line || line.startsWith(">")) continue;
    prose.push(line);
  }
  const own = [];
  for (const line of maskQuotes(prose.join("\n")).split("\n")) {
    if (!line) continue;
    if (RELAY_HEADER_RE.test(line)) break;
    if (!/[\0:,]/.test(line)) {
      own.push(line);
      continue;
    }
    const keep = [];
    for (const sentence of sentences(line)) {
      if (sentence.includes("\0")) continue;
      // Without a closing quote there is no reliable end to a relay.
      if (ATTRIBUTED_RE.test(sentence)) return keep.length ? [...own, keep.join(" ")] : own;
      keep.push(sentence);
    }
    if (keep.length) own.push(keep.join(" "));
  }
  return own;
}

// ── Whether it lasts ──

const SIGNAL_RE = /\b(always|never|prefer|don't|do not|call me|my name is|i live in|i moved to|i work at|i am allergic|allergic to|remember that|from now on|make sure|please don't|stop doing)\b/;
const SENTENCE_END_RE = /(?<=[?!])\s+|(?<=\.)\s+(?=[\0"'“‘`(A-Z])/;
const ABBREVIATION_RE = /\b(mr|mrs|ms|dr|prof|st|vs|e\.g|i\.e|approx)\.$/i;
const LIST_MARKER_RE = /^([-*+•]|\d{1,2}[.)]) +/;
const FILLERS_RE = /^((ok|okay|also|and|oh|hey|so|yes|yeah|no|nope|sure|please|pls|thanks|thank you|fyi|btw|by the way|note|one more thing|actually)\b[,:.!]* *)+/;
const ONE_OFF_RE = /\b(this time|for now|just this once|this once|for today|for tonight|for the moment|in this case|on this one|for this (one|task|pr|run|release|chat|session|build|request|test|change)|never ?mind)\b/;
const QUESTION_RE = /\?[^a-z0-9]*$/;
const REQUEST_RE = /^(from now on,? )?(can|could|would|will) (you|we)\b/;
const ASKS_RE = /^((did|does|is|are|am|was|were) (you|we|i|it|the|this|that|there|they)|(do|should|shall|have|has) (you|we|i|they))\b/;
const FROM_NOW_RE = /\bfrom now on\b/;
/** A pick among things that were on screen at the time. */
const CHOICE_RE = /\bthe ([a-z]+ )?one\b|\b(option|choice) ([a-z]|\d)\b/;
const FACT_RE = /\b(my name is|i live in|i moved to|i work at|i am allergic|i'm allergic|allergic to)\b|\bcall me (?!(when|if|at|in|after|before|once|back|tomorrow|tonight|today|later|now|on|as|about|and|with|asap|whenever|please|a|an|the|this|that)\b)\S/;
const STANDING_REQUEST_RE = /\bfrom now on\b|(^|[,;:] *|\b(please|and) )remember that\b|(^|[,;:] *|\b(please|should|need to) )stop doing\b/;
const MOMENT_RE = /\b(today|tonight|tomorrow|right now|yet|this (morning|afternoon|evening|week|weekend))\b/;
const PREFERENCE_RE = /\b(i|we)('d| would| do| really| generally| usually| much| strongly| also)* prefer\b|\bmy preference\b|^prefer\b/;
const TASTE_RE = /\bi( really| generally| usually)? (don't|do not) (like|love|enjoy|drink|eat|smoke|speak)\b/;
const POINTING_RE = /\b(this|that|these|those) (one|pr|task|build|change|branch|version|option|approach|design|time)\b|\b(this|that|it|these|those|them)[.!]*$/;
/** "always" or "never" as an order or a habit, not as news of something that keeps happening. */
const HABIT_RE = /(^|[,;:] *|\b(i|we|i'd|i'll|we'll|i will|we will|you should|you must|should|must|sure you|sure that you|make sure to|remember to|be sure to|need to|have to|please) (almost )?)(always|never)\b(?! (got|gotten|received|saw|seen|heard|said|asked|did|was|were|had|been|knew|thought|meant|told|sent|touched|ran|made|finished|opened|approved|wanted|expected|agreed|signed|ordered)\b)|\b(don't|do not) ever\b/;
const ORDER_RE = /(^|[,;:] *)(don't|do not|make sure)\b|^(whenever|every time|each time|by default|going forward|in (the )?future)\b/;
const STANDING_RE = /\b(ever|always|never|anymore|any more|whenever|every time|each time|by default|going forward|in (the )?future)\b/;
/** "Make sure it never retries" asks for something of the work at hand. */
const ABOUT_THE_WORK_RE = /\bmake sure (that )?(it|the|this|that|there|they)\b/;
const WORD_RE = /[a-z0-9\u00c0-\u024f\u0370-\u1fff\u3040-\u9fff\uac00-\ud7a3]+('[a-z]+)?/g;
/** Words that say nothing on their own. A sentence with no other word only means something next to what came before it. */
const EMPTY_WORDS = new Set(("i you we he she it they this that these those them one ones thing things way me us him her my your our the a an "
  + "do does did don't not no can can't could would will won't should shall must may might be is am are was were been being have has had "
  + "always never ever anymore any more prefer prefers from now on remember make sure stop doing please pls just also too again like so "
  + "very really all of to in for with and or but if then when as at by up out ok okay yes yeah thanks mind done go ahead proceed allow "
  + "approve approved keep leave use right well good fine it's that's i'm i'd i'll we'll you're").split(" "));

const plain = (sentence) => sentence.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim().replace(LIST_MARKER_RE, "").replace(FILLERS_RE, "");

function sentences(line) {
  const out = [];
  for (const part of line.split(SENTENCE_END_RE)) {
    if (!part) continue;
    if (out.length && ABBREVIATION_RE.test(out[out.length - 1])) out[out.length - 1] += " " + part;
    else out.push(part);
  }
  return out;
}

const asks = (said) => QUESTION_RE.test(said) || REQUEST_RE.test(said) || ASKS_RE.test(said);

/** Whether one sentence states something that should still hold next week. When in doubt it does not: an explicit save still can. */
function isLasting(said) {
  if (!SIGNAL_RE.test(said) || ONE_OFF_RE.test(said) || CHOICE_RE.test(said)) return false;
  if (asks(said) && !(REQUEST_RE.test(said) && FROM_NOW_RE.test(said))) return false;
  if (!(said.match(WORD_RE) ?? []).some((word) => !EMPTY_WORDS.has(word))) return false;
  if (FACT_RE.test(said) || STANDING_REQUEST_RE.test(said)) return true;
  if (MOMENT_RE.test(said)) return false;
  if ((PREFERENCE_RE.test(said) || TASTE_RE.test(said)) && !POINTING_RE.test(said)) return true;
  if (HABIT_RE.test(said)) return true;
  return ORDER_RE.test(said) && STANDING_RE.test(said) && !ABOUT_THE_WORK_RE.test(said);
}

/** The sentences of a message's own lines that are worth keeping, as they were written. */
export const lastingSentences = (text) => ownerLines(text).flatMap(sentences).filter((sentence) => isLasting(plain(sentence)));

// ── What was taken before ──

const collapse = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/**
 * Whether a note or bank entry that upkeep cut out of a chat on its own still holds up: the owner wrote it, and it was meant
 * to last. Earlier versions asked less, so what they left is asked again before it is passed on. Nothing is removed.
 * Explicit saves keep their own authorship. A daily note must not bypass the original message's review permissions.
 */
export function holdsUp(ws, entry, reviewable) {
  if (entry?.by !== "upkeep:consolidate") return true;
  const source = resolveChatSource(ws, entry.source);
  if (!source.ok || !memoryChat(source.chat, entry.source.botId) || !ownerTyped(source.message)) return false;
  if (reviewable && !reviewable(source.chat, source.message)) return false;
  const raw = typeof source.message.text === "string" ? source.message.text : source.message.content;
  const text = collapse(entry.text);
  return lastingSentences(raw).some((sentence) => collapse(sentence) === text);
}
