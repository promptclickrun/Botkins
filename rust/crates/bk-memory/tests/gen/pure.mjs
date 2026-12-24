import { createHash } from "node:crypto";
import { mod, record, save } from "../lib.mjs";

const PREFS = [
  "", "   ", "# Proactive preferences\n\n## Tell me about\n- Flights\n- Deadlines\n\n## Never tell me about\n- Sports\n- The weekly newsletters\n",
  "## Tell me about\nOne line instead of a list\n## Never tell me about\n* Gossip\n1. Crypto prices\n2) Politics\n",
  "# Proactive preferences\n\n## Verification bar for alerts\n- Alert only on facts checked at their source (the calendar, the inbox, the account), never on a guess or an earlier reply.\n- Say where each fact came from.\n\n## Validate pending records before surfacing\n- x\n",
  "## Tell me about\n<!-- a comment -->\n- [ ] Open tasks\n- [x] Invoices\n\n## Never tell me about\n",
  "## tell ME about:\n- Case test\n## NEVER tell me about\n- Ünïcode topic\n- “Quoted” topic\n",
];
const TOPICS = ["sports", "the weekly newsletter", "about flights", "  spaced   out   topic ", "", "x".repeat(201), "politics.", "Ünïcode topic", "deadlines"];
const ALERTS = [
  { title: "Big game tonight", why: "Your team plays", next: "Watch it" },
  { title: "Newsletter digest", why: "It arrived", next: "Read", rationale: "the weekly newsletters are here" },
  { title: "Flight delayed", offer: { label: "Rebook" }, alternative: { label: "Wait" } },
  { title: "Crypto prices moved", offer: "Check prices" }, {}, { title: 5 },
];
const ANSWERS = ["no", "No.", "yes 2", "Yes", "yes 9", "  yes   1  ", "maybe", "", "- no", "YES3 please"];
const RULES = ["", "  ", "Always be brief.\nNever shout.", "Tell me about flights", "- Flights"];

const SYN = (...parts) => parts.join("\n");
const SYNTH = [
  "", "   ",
  SYN("## Who this person is", "- A", "", "## What they value", "- B", "", "## Boundaries", "- C", "", "## Current frictions", "- D", "", "## Open repairs", "- E", "", "## How to do better", "- F"),
  SYN("## Who this person is", "_none yet_", "", "## Boundaries", "- Never call after nine"),
  SYN("## Boundaries", "- " + "long boundary ".repeat(60), "", "## How to do better", "- " + "tip ".repeat(200), "", "## What they value", "- " + "value ".repeat(100)),
  "free text without headings", "# Title\n## Who this person is\n- x", SYN("## Who this person is", "- x", "## Who this person is", "- y"),
];

const CTX = [
  "", "abc", "héllo wörld", "😀😀😀😀", "a\nb\nc", "x".repeat(50),
  "## Tell me about\n- Flights\n\n## Never tell me about\n- Sports\n\n## When\n- Quiet hours\n",
  "# Heading\n## Alpha\nA body\n## Beta\nB body\n## Alpha again\ntext\n",
];

export default async function () {
  const prefs = await mod("proactive-preferences.mjs");
  const ctx = await mod("continuity-context.mjs");
  const dream = await mod("dreaming.mjs");
  const list = [];
  for (const text of PREFS) {
    record(list, "upgradePreferences", [text], () => prefs.upgradePreferences(text));
    for (const section of ["Tell me about", "Never tell me about", "When", "Nothing"]) {
      record(list, "sectionText", [text, section], () => prefs.sectionText(text, section));
      record(list, "sectionItems", [text, section], () => prefs.sectionItems(text, section));
      record(list, "setSection", [text, section, "- New\n- Two"], () => prefs.setSection(text, section, "- New\n- Two"));
      record(list, "setSection", [text, section, ""], () => prefs.setSection(text, section, ""));
    }
    record(list, "neverItems", [text], () => prefs.neverItems(text));
    for (const topic of TOPICS) {
      for (const rule of text.length < 120 ? ["never"] : ["never", "always"]) record(list, "learnRule", [text, rule, topic], () => prefs.learnRule(text, rule, topic));
    }
    record(list, "learnRule", [text, "sometimes", "x"], () => prefs.learnRule(text, "sometimes", "x"));
    for (const rules of RULES.slice(0, 4)) record(list, "mergeTellMe", [text, rules], () => prefs.mergeTellMe(text, rules));
    const items = prefs.neverItems(text);
    for (const alert of ALERTS.slice(0, text.length < 100 ? 6 : 3)) {
      record(list, "termMatch", [items, alert], () => prefs.termMatch(items, alert));
      record(list, "silencePrompt", [items, alert], () => prefs.silencePrompt(items, alert));
    }
    for (const answer of ANSWERS) record(list, "silenceAnswer", [answer, items], () => prefs.silenceAnswer(answer, items));
  }
  for (const text of CTX) {
    for (const max of [0, 3, 7, 20, 100]) {
      record(list, "truncateUtf8", [text, max], () => ctx.truncateUtf8(text, max));
      record(list, "tailUtf8", [text, max], () => ctx.tailUtf8(text, max));
    }
    record(list, "reorderPreferencesBody", [text], () => ctx.reorderPreferencesBody(text));
    for (const name of ["Alpha", "Tell me about", "When", "Missing"]) {
      record(list, "extractSection", [text, name], () => ctx.extractSection(text, name));
      record(list, "removeSection", [text, name], () => ctx.removeSection(text, name));
    }
  }
  for (const parts of [{}, { memory: "m" }, { tools: "t", memory: "m" }, { tools: "t", preferences: "p", people: "q", domains: "d", synthesis: "s", memory: "m" }, { synthesis: "s" }, { people: 5, memory: null }]) {
    record(list, "composePersonalContext", [parts], () => ctx.composePersonalContext(parts));
  }
  for (const raw of SYNTH) {
    for (const [max, window] of [[2048, null], [2048, 8000], [2048, 30000], [300, null], [100, 100000], [2048, 0]]) {
      record(list, "trimSynthesisBody", [raw, max, window], () => dream.trimSynthesisBody(raw, { maxBodyBytes: max, contextWindow: window }));
    }
  }
  const digest = (text) => ({ len: text.length, sha: createHash("sha256").update(text).digest("hex") });
  for (const [p, s, m, window, maxBytes] of [
    [[100, "p"], [0, "s"], [100, "m"], null, 49152], [[100, "p"], [500, "s"], [100, "m"], null, 49152], [[2000, "p"], [2000, "s"], [9000, "m"], null, 6000],
    [[2000, "p"], [2000, "s"], [9000, "m"], 8000, 6000], [[4000, "p"], [2000, "s"], [9000, "m"], null, 7000], [[0, "p"], [2000, "s"], [0, "m"], 10000, 100], [[9000, "p"], [500, "s"], [7000, "m"], null, 8000],
    [[1500, "é"], [500, "ß"], [1500, "😀"], null, 7000], [[300, "p"], [900, "s"], [7000, "m"], 12000, 6500], [[100, "p"], [100, "s"], [100, "m"], 1000, 10],
  ]) {
    const [profile, synthesis, memory] = [p, s, m].map(([n, c]) => c.repeat(n));
    record(list, "applyWholeContextCap", [p, s, m, window, maxBytes], () => {
      const out = dream.applyWholeContextCap({ profile, synthesis, memory, contextWindow: window, maxBytes });
      return Object.fromEntries(Object.entries(out).map(([key, value]) => [key, typeof value === "string" ? digest(value) : value]));
    });
  }
  save("pure", list);
}
