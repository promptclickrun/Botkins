// Rich questions: the provider-neutral question request, the card's view of it, the answer check
// and the words the bot gets back. Every rich field is optional: a plain request (a question, its
// choices, whether a typed answer is allowed) makes exactly the view it always made.
//
// Request (handlers.question, the ask_person tool):
//   question, choices, allowFreeform        the plain fields every harness sends
//   options [{ label, description?, recommended?, badge? }]   choices with more words
//   multiSelect, header (the card's topic), summary, defaultIfSkipped
//   context [{ heading, text } | { heading, table: { columns, rows } }]
//   links [{ label, url }]
//   questions [{ id?, question|prompt, header?, description?, options?, allowCustom?, skippable?, multiSelect? }]
// Two or more `questions` make a stepper; the answer is then `answers`, keyed by each question's id.

import { defineTool, PREPARE_INTERACTION } from "./providers/provider.mjs";
import { turnLive } from "./child-work.mjs";

const LIMIT = { title: 2000, text: 4000, label: 200, description: 1000, cell: 300, options: 12, questions: 12, sections: 12, rows: 50, columns: 8, links: 8, answer: 32000 };
const SECRET = /\b(password|passwd|passcode|passphrase|secret|token|api ?key|access ?key|private ?key|pin|otp|2fa|mfa|one ?time ?code|verification ?code)s?\b/i;

const str = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);

export function privateQuestion(view) {
  return SECRET.test(view.title) || view.questions?.some(q => SECRET.test(q.prompt));
}
const plain = (value) => !!value && typeof value === "object" && !Array.isArray(value);

function cleanOption(option) {
  if (typeof option === "string") {
    const label = str(option, LIMIT.label);
    return label ? { label } : null;
  }
  if (!plain(option)) return null;
  const label = str(option.label, LIMIT.label);
  if (!label) return null;
  const description = str(option.description, LIMIT.description);
  const badge = str(option.badge, 40);
  return { label, ...(description && { description }), ...(option.recommended === true && { recommended: true }), ...(badge && { badge }) };
}

/** Options with a label each, no label twice, at most twelve. Plain strings are options too. */
export function cleanOptions(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const option of list) {
    const clean = cleanOption(option);
    if (!clean || seen.has(clean.label)) continue;
    seen.add(clean.label);
    out.push(clean);
    if (out.length === LIMIT.options) break;
  }
  return out;
}

function cleanSection(section) {
  if (!plain(section)) return null;
  const heading = str(section.heading, LIMIT.label);
  const text = str(section.text, LIMIT.text);
  let table;
  if (plain(section.table) && Array.isArray(section.table.columns)) {
    const columns = section.table.columns.slice(0, LIMIT.columns).map((column) => String(column ?? "").slice(0, LIMIT.label));
    const rows = Array.isArray(section.table.rows)
      ? section.table.rows
          .filter(Array.isArray)
          .slice(0, LIMIT.rows)
          .map((row) => columns.map((_, i) => (row[i] == null ? "" : String(row[i]).slice(0, LIMIT.cell))))
      : [];
    if (columns.length && rows.length) table = { columns, rows };
  }
  if (!heading || (!text && !table)) return null;
  return { heading, ...(text && { text }), ...(table && { table }) };
}

function cleanLink(link) {
  if (!plain(link) || typeof link.url !== "string") return null;
  let url;
  try {
    url = new URL(link.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return { label: str(link.label, LIMIT.label) ?? url.host, url: url.href };
}

const list = (value, clean, max) => (Array.isArray(value) ? value.map(clean).filter(Boolean).slice(0, max) : []);

function cleanQuestions(value) {
  const ids = new Set();
  const out = [];
  for (const q of Array.isArray(value) ? value : []) {
    if (!plain(q)) continue;
    const prompt = str(q.prompt ?? q.question, LIMIT.title);
    if (!prompt) continue;
    let id = str(q.id, LIMIT.label) ?? prompt;
    for (let n = 2; ids.has(id); n++) id = (str(q.id, LIMIT.label) ?? prompt) + " (" + n + ")";
    ids.add(id);
    const options = cleanOptions(q.options ?? q.choices);
    const header = str(q.header, 60);
    const description = str(q.description, LIMIT.description);
    out.push({
      id,
      prompt,
      ...(header && { header }),
      ...(description && { description }),
      options,
      allowCustom: q.allowCustom !== false || !options.length,
      ...(q.skippable === true && { skippable: true }),
      ...(q.multiSelect === true && options.length > 1 && { multiSelect: true }),
    });
    if (out.length === LIMIT.questions) break;
  }
  return out;
}

/** The rich fields a view may carry, cleaned (also used for a question restored from the workspace file). */
function richFields(source) {
  const summary = str(source.summary, LIMIT.text);
  const context = list(source.context, cleanSection, LIMIT.sections);
  const links = list(source.links, cleanLink, LIMIT.links);
  const defaultIfSkipped = str(source.defaultIfSkipped, LIMIT.description);
  const topic = str(source.topic ?? source.header, 60);
  return {
    ...(topic && { topic }),
    ...(summary && { summary }),
    ...(context.length && { context }),
    ...(links.length && { links }),
    ...(defaultIfSkipped && { defaultIfSkipped }),
  };
}

/** The card's view of a question request. A plain request gives { kind, title, choices, freeform } and nothing else. */
export function questionView(req) {
  const questions = cleanQuestions(req.questions);
  const rich = richFields(req);
  if (questions.length > 1) {
    const title = str(req.question, LIMIT.title) ?? questions.map((q) => q.header ?? q.prompt).join(" · ").slice(0, LIMIT.title);
    // An older phone sees a question with a typed answer; what it sends is read as one answer to all of them.
    return { kind: "question", title, choices: [], freeform: true, questions, ...rich };
  }
  const [one] = questions;
  const options = one ? one.options : cleanOptions(req.options ?? req.choices);
  const freeform = one ? one.allowCustom : req.allowFreeform !== false || !options.length;
  const multiSelect = (one ? one.multiSelect : req.multiSelect === true) && options.length > 1;
  const view = {
    kind: "question",
    title: one ? one.prompt : typeof req.question === "string" ? req.question : String(req.question ?? ""),
    choices: options.map((option) => option.label),
    freeform: freeform || !options.length,
    ...(options.some((option) => option.description || option.recommended || option.badge) && { options }),
    ...(multiSelect && { multiSelect: true }),
    ...rich,
  };
  if (one?.header && !view.topic) view.topic = one.header;
  if (one?.description && !view.summary) view.summary = one.description;
  return view;
}

/** A detached question read back from the workspace file: its plain fields as they were, its rich ones cleaned again. */
export function restoredQuestion(view) {
  const { summary, context, links, defaultIfSkipped, topic, options, questions, multiSelect, ...rest } = view;
  const opts = cleanOptions(options);
  const qs = cleanQuestions(questions);
  return {
    ...rest,
    ...(opts.length && { options: opts }),
    ...(qs.length > 1 && { questions: qs }),
    ...(multiSelect === true && { multiSelect: true }),
    ...richFields({ summary, context, links, defaultIfSkipped, topic }),
  };
}

/** Whether a picked answer is one of the options, or several joined by ", " when more than one may be picked. */
function fitsOptions(labels, multiSelect, value) {
  if (labels.includes(value)) return true;
  return !!multiSelect && value.split(", ").every((part) => labels.includes(part));
}

const fail = () => {
  throw new Error("Choose an answer or enter a response.");
};

/** Checks an answer to a question card and returns it as the bot should get it. Throws a sentence for the person. */
export function checkQuestionAnswer(view, answer) {
  if (answer.action === "cancel") return answer;
  if (answer.action !== "answer") fail();
  if (view.questions?.length && answer.answers !== undefined) {
    if (!plain(answer.answers)) fail();
    const known = new Set(view.questions.map((q) => q.id));
    if (Object.keys(answer.answers).some((key) => !known.has(key))) throw new Error("That answer is for a question this card doesn't ask.");
    const answers = {};
    for (const q of view.questions) {
      const value = answer.answers[q.id];
      if (value == null || (typeof value === "string" && !value.trim())) {
        if (!q.skippable) throw new Error("Answer \"" + (q.header ?? q.prompt) + "\" before you send.");
        continue;
      }
      if (typeof value !== "string" || value.length > LIMIT.answer) fail();
      if (!q.allowCustom && !fitsOptions(q.options.map((o) => o.label), q.multiSelect, value)) fail();
      answers[q.id] = value;
    }
    return { action: "answer", answers, value: answersText(view, answers) };
  }
  if (typeof answer.value !== "string" || !answer.value.trim() || answer.value.length > LIMIT.answer) fail();
  if (!view.freeform && !fitsOptions(view.choices ?? [], view.multiSelect, answer.value)) fail();
  return answer;
}

/** What the bot reads for a card of several questions: each question and its answer, or that it was skipped. */
export function answersText(view, answers) {
  const skipped = view.defaultIfSkipped ? "(skipped: use your default, " + view.defaultIfSkipped + ")" : "(skipped)";
  return view.questions
    .map((q) => "Q: " + q.prompt + "\nA: " + (Object.hasOwn(answers, q.id) ? answers[q.id] : skipped))
    .join("\n\n");
}

const OPTION = {
  type: "object",
  properties: {
    label: { type: "string", description: "The choice, short. This exact text is the answer when it is picked." },
    description: { type: "string", description: "One line on what this choice means or costs." },
    recommended: { type: "boolean", description: "True on the one choice you recommend." },
  },
  required: ["label"],
  additionalProperties: false,
};
const SECTION = {
  type: "object",
  properties: {
    heading: { type: "string" },
    text: { type: "string", description: "Plain text." },
    table: {
      type: "object",
      properties: { columns: { type: "array", items: { type: "string" } }, rows: { type: "array", items: { type: "array", items: { type: "string" } } } },
      required: ["columns", "rows"],
      additionalProperties: false,
    },
  },
  required: ["heading"],
  additionalProperties: false,
};

export const ASK_PERSON_DESCRIPTION =
  "Ask the person a question and wait for the answer, on a rich card in the chat (desktop and phone). Use it when the person needs context to decide: give a one-paragraph `summary`, optional `context` sections (text or a small table, folded by default) and `links`, and `options` each with a `description`, marking the one you recommend. A typed answer is always possible unless allowCustom is false. For several related decisions, pass `questions` (2 to 12): the person steps through them and every answer comes back at once, keyed by question. If the person answers late, the answer comes as a new message.";

/** The ask_person tool: a question card with the rich fields above. Only where the person can answer (see tool-policy.mjs). */
export function askPersonTool(ws, bot, chat, run, task, ask) {
  if (!run || !ask || chat.helper || chat.channel || run.panelId) return [];
  return [
    defineTool("ask_person", {
      interactionScope: "question",
      family: "help",
      description: ASK_PERSON_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "The question, one sentence. With `questions`, a short title for the whole card." },
          topic: { type: "string", description: "Two to four words on what it is about, shown under the title." },
          summary: { type: "string", description: "One short paragraph: what you found and why you are asking." },
          options: { type: "array", items: OPTION, maxItems: LIMIT.options },
          allowCustom: { type: "boolean", description: "Whether the person may type their own answer. Default true." },
          multiSelect: { type: "boolean", description: "Whether more than one option may be picked; the answer joins them with \", \"." },
          context: { type: "array", items: SECTION, maxItems: LIMIT.sections, description: "Background, folded under Show context." },
          links: { type: "array", items: { type: "object", properties: { label: { type: "string" }, url: { type: "string" } }, required: ["url"], additionalProperties: false }, maxItems: LIMIT.links },
          questions: {
            type: "array",
            minItems: 2,
            maxItems: LIMIT.questions,
            description: "Several questions on one card, asked in order.",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "A short key for this answer. Default: the prompt." },
                prompt: { type: "string" },
                header: { type: "string", description: "One or two words naming it, for the stepper and the receipt." },
                description: { type: "string" },
                options: { type: "array", items: OPTION, maxItems: LIMIT.options },
                allowCustom: { type: "boolean" },
                skippable: { type: "boolean", description: "Whether the person may skip it." },
                multiSelect: { type: "boolean" },
              },
              required: ["prompt"],
              additionalProperties: false,
            },
          },
          defaultIfSkipped: { type: "string", description: "What you will do for a skipped question, shown on the card." },
        },
        additionalProperties: false,
      },
      handler: async (args, invocation) => {
        if (ws.closing || task?.stopped || task?.ended || !turnLive(ws, chat, task)) throw new Error("This turn is no longer active.");
        const req = { ...(args ?? {}), allowFreeform: args?.allowCustom !== false, signal: invocation?.signal };
        if (!str(req.question, LIMIT.title) && !(Array.isArray(req.questions) && req.questions.length > 1)) throw new Error("Give a question, or two or more questions.");
        const finish = reply => reply.answers ? JSON.stringify({ answers: reply.answers, text: reply.answer }) : reply.answer;
        if (invocation?.[PREPARE_INTERACTION]) {
          delete req.signal;
          return { kind: "question", request: req, finish };
        }
        return finish(await ask(req));
      },
    }),
  ];
}

/** The receipt of a card of several questions: each answer quoted under its short name. A secret-looking one isn't. */
export function answersReceipt(view, answers) {
  return view.questions
    .map((q) => {
      const name = q.header ?? q.prompt;
      if (!Object.hasOwn(answers, q.id)) return name + ": Skipped";
      return name + ": " + (SECRET.test(q.prompt) ? "Answered" : answers[q.id]);
    })
    .join("\n");
}
