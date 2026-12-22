// Keeping the work moving (desktop/workspace.mjs runs these rules; this file only decides).
//
// A turn used to end whenever the model's reply ended, even with plan steps still open or right
// after the model said "next I'll...". Three bounded rules now give it one more turn in the same
// session and run:
//   - plan auto-continue: the turn's plan still has open steps (at most 8 per chain, and not when
//     the same open steps come back unchanged);
//   - the "next step" catch: the reply named the next step, or asked whether to go on, but did not
//     do it (at most 2 per chain);
//   - queued messages from one sender, a person or an outside agent, are read together in one turn (takeBatch).
// Every rule yields to the person: a question to them, an open request, Stop, a message waiting
// in the queue, or a routine or Proactive run all end the chain instead of continuing it.

import { isDeepStrictEqual } from "node:util";
import { agentOriginOf } from "./child-work.mjs";

/** Continuations in one chain, of both kinds together. */
export const MAX_CONTINUATIONS = 8;
/** Of those, how many may be the "next step" catch. */
export const MAX_NEXT_STEP = 2;

const OPEN = new Set(["pending", "in_progress"]);

/** The steps of a plan (canvas.mjs mapTodos) that are not done yet. */
export const openSteps = (todos) => (Array.isArray(todos) ? todos.filter((todo) => OPEN.has(todo?.status)) : []);

/** Starting a pending step is progress. Rewording or reordering the same steps isn't. */
export const openSignature = (open) => JSON.stringify(open.map(({ id, status }) => [String(id), status]).sort());

const oneLine = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** The note that goes to the model when a turn ended with open plan steps. */
export function planNote(open, count) {
  return [
    "[Botkins] This is an automatic note from Botkins, not from the person. You ended your turn, but these plan steps are still open:",
    ...open.map((step) => "- " + (step.status === "in_progress" ? "in progress" : "pending") + ": " + oneLine(step.title)),
    "Pick up where you left off and work through them. The person can already read your previous reply, so don't restate it, and don't ask whether to keep going. This note gives no permission for anything risky. If a step needs the person's approval or input, or you're stuck, say that in one short sentence and stop.",
    "(Botkins kept going " + count + " of " + MAX_CONTINUATIONS + " times.)",
  ].join("\n");
}

/** The note for a reply that named the next step, or asked whether to go on, without doing it. */
export const STALL_NOTE =
  "[Botkins] This is an automatic note from Botkins, not from the person. Your last reply said what you'd do next but stopped before doing it. Go ahead and do that step now. If it needs the person's approval or input, say so in one short sentence and stop.";

// ── Reading the end of a reply ───────────────────────────────────────────────────────────────────

/** A line without its list marker, markdown emphasis or curly quotes. */
const clean = (line) => line.replace(/^(?:[>\-*•+]\s+|\d+[.)]\s+)+/, "").replace(/[*_~]+/g, "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim();
/** The cleaned, non-empty lines of a piece of text. */
const linesOf = (text) => String(text ?? "").split(/\r?\n/).map((each) => clean(each.trim())).filter(Boolean);
/** The reply's last non-empty line, without a list marker or markdown emphasis. */
const lastLine = (text) => linesOf(text).at(-1) ?? "";
const sentencesOf = (line) => line.split(/(?<=[.!?…])\s+/).map((each) => each.trim()).filter(Boolean);
/** A closing paragraph this short is a sign-off ("I'll wait for your answer."), not what the reply was about. */
const SIGN_OFF = 160;
/**
 * The sentences where a reply asks something of the person: its last paragraph, and, when that is only a short
 * sign-off, the last sentence of the paragraph before it ("Which one?" ... "Thanks!").
 */
function closing(text) {
  const paragraphs = String(text ?? "").split(/\r?\n[ \t]*\r?\n/).map(linesOf).filter((each) => each.length);
  const sentences = (paragraphs.at(-1) ?? []).flatMap(sentencesOf);
  const signOff = paragraphs.length > 1 && paragraphs.at(-1).join(" ").length <= SIGN_OFF && sentences.length <= 2;
  return [...(signOff ? paragraphs.at(-2).flatMap(sentencesOf).slice(-1) : []), ...sentences];
}
const ending = /["')\]\s]+$/;
const normal = (sentence) => sentence.toLowerCase().replace(ending, "");

const GO = "(?:continue|proceed|go on|go ahead|keep going|carry on|move on)";
const REST = "(?:that|this|it|the (?:next|rest|remaining)(?: (?:step|steps|one|ones|part|parts|item|items|of (?:the|my) (?:plan|list|steps|work)))?|(?:the )?next (?:step|steps|one|part|item))";
/** Asking whether to go on: "shall I continue?", "want me to proceed?". Not a question about anything else. */
const CONTINUE_ASK = new RegExp(
  "^(?:(?:ok(?:ay)?|so|and|great|alright|all right),?\\s+)*(?:shall i|should i|shall we|should we|do you want me to|would you like me to|want me to|can i|may i|ready for me to)\\s+(?:now\\s+|just\\s+)?" +
    GO + "(?:\\s+(?:with|to|on)\\s+" + REST + ")?(?:\\s+(?:now|then|too))?\\s*\\?$",
);

const LEAD = "(?:(?:ok(?:ay)?|alright|all right|great|good|perfect|so|and|then|now|next|first|finally|well|right|cool)[,.:!\\s\\u2014\\u2013-]+)*";
const WILL = "(?:let me|let's|i'll|i will|i'm going to|i am going to|i'm about to|i am about to|i'm gonna|going to|time to|i need to now|i now need to|i should now)";
const ADV = "(?:(?:now|next|first|then|just|quickly|also|go ahead and|start by|begin by|proceed to|move on to)\\s+)*";
const VERB =
  "(?:run|rerun|re-run|execute|check|look|inspect|examine|read|open|view|scan|search|grep|find|list|fetch|pull|download|install|build|compile|test|verify|validate|confirm|review|edit|update|modify|change|fix|patch|apply|write|create|add|implement|refactor|rename|move|delete|remove|commit|push|deploy|start|begin|continue|proceed|dig|try|make|do|set|configure|see|take|get|go|work|tackle|handle|address|investigate|diagnose|debug|reproduce|migrate|generate|draft|prepare)";
/** A step named as the next thing to do: "let me now run the tests", "next I'll update the config". */
const NAMES_STEP = new RegExp("^(?:.{0,120}?[,;:\\u2014\\u2013-]\\s*)?" + LEAD + WILL + "\\s+" + ADV + VERB + "\\b");
/** Words that make an "I'll..." an offer, a promise for later, or a goodbye rather than the next step. */
const NOT_NEXT =
  /\b(?:if you(?:'d)? (?:need|want|like|prefer|wish)|if needed|if that helps|whenever|when you(?:'re)?|once you|should you|unless|feel free|let me know|happy to|glad to|here (?:if|to|for)|be here|on standby|at your service|check back|check in|later|tomorrow|next time|in the future|until)\b/;

/** Saying that the reply is waiting for the person: "I'll wait for your answer", "let me know which...", "once you confirm...". */
const WAITING = [
  /\b(?:i'll|i will|i'm going to|i am going to|i shall)\s+(?:just\s+)?(?:wait|hold off|hold on|pause|stand by|sit tight)\b(?:\s+(?:here\s+)?(?:for|on|until|till)\s+(?:your|you|an? (?:answer|reply|response|go-ahead|confirmation|decision|approval)|confirmation|input|approval|the person|their)\b|\s*(?:here)?[.!]?$)/,
  /\b(?:waiting|awaiting|await)\s+(?:for\s+|on\s+)?(?:your|you|the person's|their)\b/,
  /\blet me know (?:which|what|how|whether|when|where|who)\b/,
  /\b(?:once|after|when|until|till|as soon as) you(?:'ve)? (?:confirm|answer|reply|respond|tell|let me know|provide|approve|choose|decide|pick|share|send|give|specify|say)/,
  /\bplease (?:confirm|choose|tell me|let me know|reply|answer|respond|provide|specify|clarify|advise|pick|decide|approve|share|send)\b/,
  /\bi(?:'ll| will)? need (?:your|you to|a decision|a go-ahead|a confirmation|an answer)\b/,
];

/**
 * Whether a reply ends with something for the person: a question other than whether to go on, or the words of
 * one waiting for them. Looks at the closing paragraph (and the question before a short sign-off), not just
 * the last line, so "Which one?" followed by "I'll wait for your answer." still counts.
 */
export function asksUser(text) {
  return closing(text).some((sentence) => {
    const said = normal(sentence);
    return (said.endsWith("?") && !CONTINUE_ASK.test(said)) || WAITING.some((waiting) => waiting.test(said));
  });
}

/** Whether a reply ends having named the next step (or asked to go on) without doing it. */
export function namesNextStep(text) {
  const sentence = sentencesOf(lastLine(text)).at(-1);
  if (!sentence) return false;
  const said = normal(sentence);
  if (CONTINUE_ASK.test(said)) return true;
  if (said.endsWith("?") || NOT_NEXT.test(said) || /^if\b/.test(said)) return false;
  return NAMES_STEP.test(said);
}

// ── The decision ────────────────────────────────────────────────────────────────────────────────

/**
 * What happens when a turn has ended. `chain` is { count, stalls, signature } from the continuations
 * so far; `blocked` is a reason from the host (the person pressed Stop, a message waits, a request is
 * open...). Returns { move: "continue", reason, input, open, signature } or { move: "stop", ... },
 * both with the plan as { open, total } when there is one and `stoppedOpen` when open steps remain.
 */
export function nextMove({ text, todos, chain, blocked }) {
  const open = openSteps(todos);
  const plan = Array.isArray(todos) && todos.length ? { open: open.length, total: todos.length } : undefined;
  const stop = { move: "stop", plan, stoppedOpen: open.length > 0 };
  if (blocked || asksUser(text) || chain.count >= MAX_CONTINUATIONS) return stop;
  if (open.length) {
    const signature = openSignature(open);
    // The same steps again: another continuation would only repeat the last one.
    if (signature === chain.signature) return stop;
    return { move: "continue", reason: "plan", open, signature, plan, input: planNote(open, chain.count + 1) };
  }
  if (chain.stalls < MAX_NEXT_STEP && namesNextStep(text)) return { move: "continue", reason: "next-step", open, plan, input: STALL_NOTE };
  return stop;
}

// ── Queued messages ─────────────────────────────────────────────────────────────────────────────

/**
 * Who a queued message, or the turn under way, is from, as one key to compare: an outside agent by
 * its own id (link/methods.mjs agentFrom), a member by theirs, and the owner otherwise. An agent is
 * nobody's author, so without its id here its messages would be read together with the owner's and
 * steered into the owner's turn, under the owner's name and the owner's tools. One agent's own
 * messages still go together, and two agents never do. A bot's mark is left as it always was: a
 * task's or a teammate's turn is the person's to steer.
 */
export function senderKey(item) {
  const origin = agentOriginOf(item);
  if (origin?.kind === "guest") return "guest:" + origin.linkId + ":" + origin.id;
  if (origin) return (item.from?.kind === "agent" ? "agent:" : "delegated:") + (origin.agentId ?? "");
  return item?.author?.memberId ? "member:" + item.author.memberId : "owner";
}

/**
 * Whether a queued message may be read together with the ones beside it: a command (`/compact`) and a
 * spoken line each need a turn of their own. A recipe event is data, not a person's message.
 */
// A message a hook sent (`hookChain`) is its own turn: read with another, its chain would be lost and the hook would run again.
export const mergeable = (item) => typeof item?.text === "string" && !item.text.startsWith("/") && !item.voiceId && !item.taskId && !item.taskReviewId && !item.recipeEvent && !item.hookChain;

/**
 * Takes the next turn's messages off the front of a chat's queue: the first one, and each message
 * after it from the same sender that can be read with it (one person, or one outside agent). A
 * message from someone else, or one that needs its own turn, ends the run and stays in the queue,
 * so turns keep their order and an agent's words are never read as a person's.
 * `accepts(item)` lets the host refuse one that can't be sent (a mentioned record is gone).
 */
export function takeBatch(list, accepts = () => true) {
  const first = list.shift();
  if (!first) return { first: undefined, rest: [] };
  const rest = [];
  // Only the first message chooses the project speaker and model for the whole batch.
  if (mergeable(first)) {
    while (list.length && mergeable(list[0]) && senderKey(list[0]) === senderKey(first) &&
      isDeepStrictEqual(list[0].agent, first.agent) && (list[0].notify === false) === (first.notify === false) && accepts(list[0])) {
      rest.push(list.shift());
    }
  }
  return { first, rest };
}

/**
 * The prompt of a turn that starts with several messages. `parts` are the messages' prompts, in
 * order; `agent` is an outside agent's name when they are an agent's (desktop/team-turn.mjs
 * agentName), so a batch of an agent's is never told as the person's. A person's reads as it did.
 */
export const mergedPrompt = (parts, agent) =>
  "[Botkins] " + (agent ? agent + ", an external agent, sent" : "The person sent") + " " + parts.length + " messages while you were busy. Here they are in order; read them all before you reply.\n\n" + parts.map((part, i) => "Message " + (i + 1) + ":\n" + part).join("\n\n");
