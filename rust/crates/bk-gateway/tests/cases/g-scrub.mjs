import { clone, load, run, write } from "../lib.mjs";

const { TrustedPrompts, scrubSystemText, scrubBotkinsRequest, UntrustedPrompt } = await load("harness/botkins-scrub.mjs");

const T1 = "You are Botkins, a helpful bot.";
const T2 = "You are Botkins, a helpful bot. Be brief.";
const COMPACT = "Summarise the conversation.";
const identity = "# Your Model\n- Name: GPT\n- Provider ID: botkins\n- Model ID: gpt-6";
const env = "Today's date: Mon Jan 05 2026\n\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /x\n  Platform: darwin\n</env>";
const worktree = "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session_move` and make the worktree the session's working directory.";
const trusted = (...items) => { const t = new TrustedPrompts(); items.forEach((x, i) => t.set("k" + i, x)); return t; };
const registries = [[T1, T2, COMPACT], [T1], []];

const texts = [
  T1, T2, T1 + "\n" + identity, T1 + "\n" + identity + "\n" + env, T1 + "\n" + env + "\n" + worktree, T1 + "\n" + worktree + "\n" + identity,
  T1 + "\n" + identity + "\nextra", T1 + "\n", T1 + "\n\n" + identity, T1 + " tail", "other", "", T1.slice(0, 10), T2 + "\n" + identity, COMPACT, COMPACT + "\n" + env,
  T1 + "\n# Your Model\n- Name: A\n- Provider ID: B", T1 + "\n" + env.replace("</env>", "  more\n</env>"), T1 + "\n" + env.replace("\n<env>", "\n<env>\n  a\n  b"),
  T1 + "\n" + identity + "\n", 5, null, undefined, ["x"], { a: 1 },
];
write("scrub-text", registries.flatMap((reg, ri) => texts.map((text) => ({ i: { trusted: reg, text: text === undefined ? { undefined: true } : text }, o: run(() => scrubSystemText(text, trusted(...reg))) }))));

const tools = (names, extra = {}) => names.map((n) => ({ type: "function", function: { name: n, description: "d " + n, parameters: { type: "object" } }, ...extra }));
const mtools = (names) => names.map((n) => ({ name: n, description: "d " + n, input_schema: { type: "object" } }));
const part = (t, extra = {}) => ({ type: "text", text: t, ...extra });
const user = { role: "user", content: "hi" };
const bodies = {
  messages: [
    { model: "m", system: T1, messages: [user] },
    { model: "m", system: T1 + "\n" + identity, messages: [user], tools: mtools(["b", "a", "webfetch"]) },
    { model: "m", system: [part(T1), part(identity), part(env), part(worktree)], messages: [user] },
    { model: "m", system: [part(identity), part(T1 + "\n" + env, { cache_control: { type: "ephemeral", ttl: "1h" } })], messages: [user] },
    { model: "m", system: [part(T1), part(T2)], messages: [user] },
    { model: "m", system: [part(identity)], messages: [user] },
    { model: "m", system: [{ type: "image" }, part(T1)], messages: [user] },
    { model: "m", system: [part(T1)], messages: [user, { role: "system", content: "x" }] },
    { model: "m", messages: [user] },
    { model: "m", system: 5, messages: [user] },
    { model: "m", system: "other", messages: [user] },
    { model: "m", system: [part(T1)], messages: [user], tools: [{ name: "z", cache_control: { type: "ephemeral" } }, { name: "y", description: "Run it. The current session ID is available in the OPENCODE_SESSION_ID environment variable." }, { name: "opencode_thing" }, { name: "task" }] },
    { model: "m", system: [part(T1)], messages: [user], tools: [{ name: "b" }, { name: "a", cache_control: { type: "ephemeral" } }] },
    { model: "m", system: [part(T1)], messages: [user], tools: [] },
    { model: "m", system: [part(T1)], messages: [user], tools: "no" },
  ],
  responses: [
    { model: "m", instructions: T1, input: [user] },
    { model: "m", instructions: T1 + "\n" + identity, input: [user], tools: [{ type: "function", name: "w" }, { type: "function", name: "v", description: "x The current session ID is available in the OPENCODE_SESSION_ID environment variable." }] },
    { model: "m", input: [{ role: "developer", content: T1 }, user] },
    { model: "m", input: [{ role: "system", content: [{ type: "input_text", text: T1 + "\n" + env }, { type: "input_text", text: identity }] }, user] },
    { model: "m", instructions: T1, input: [{ role: "system", content: T1 }, user] },
    { model: "m", input: [user] },
    { model: "m", instructions: null, input: [{ role: "system", content: T1 }] },
    { model: "m", instructions: "other", input: [user] },
    { model: "m", input: [{ role: "system", content: T1 }, { role: "developer", content: T1 }] },
    { model: "m", input: [{ role: "system", content: 5 }] },
    { model: "m", input: [{ role: "system", content: [{ type: "image" }] }] },
    { model: "m", input: "string input", instructions: T1 },
  ],
  chat: [
    { model: "m", messages: [{ role: "system", content: T1 }, user] },
    { model: "m", messages: [{ role: "system", content: T1 + "\n" + identity + "\n" + worktree }, user], tools: tools(["b", "a"]) },
    { model: "m", messages: [{ role: "developer", content: [part(T1), part(env)] }, user], tools: tools(["x", "opencode_x", "browser"]) },
    { model: "m", messages: [user] },
    { model: "m", messages: [{ role: "system", content: T1 }, { role: "system", content: T1 }] },
    { model: "m", messages: [{ role: "system", content: "other" }] },
    { model: "m" },
    { model: "m", messages: "x" },
    { model: "m", messages: [{ role: "system" }] },
    { model: "m", messages: [{ role: "system", content: T2 }], tools: [{ type: "function", function: { name: "q", description: "The current session ID is available in the OPENCODE_SESSION_ID environment variable." } }] },
  ],
};
const odd = [null, 5, "x", [], undefined];
const cases = [];
for (const reg of registries.slice(0, 2)) {
  for (const [api, list] of Object.entries(bodies)) {
    for (const body of list) {
      const copy = clone(body);
      const result = run(() => ({ dropped: scrubBotkinsRequest(copy, api, trusted(...reg)), body: copy }));
      cases.push({ i: { trusted: reg, api, body }, o: result });
    }
  }
}
for (const o of odd) cases.push({ i: { trusted: [T1], api: "chat", body: o === undefined ? { undefined: true } : o }, o: run(() => scrubBotkinsRequest(clone(o), "chat", trusted(T1))) });
cases.push({ i: { trusted: [T1], api: "weird", body: { model: "m" } }, o: run(() => scrubBotkinsRequest({ model: "m" }, "weird", trusted(T1))) });
write("scrub-request", cases);

const sessions = [
  { prompt: "SESSION", compactionPrompt: COMPACT },
  { prompt: "SESSION", compactionPrompt: COMPACT, outputSchema: { type: "object" } },
  { prompt: "  " },
  { prompt: 5 },
  { prompt: "SESSION", allowedPlanTools: ["a", "b"] },
  { prompt: "SESSION", deniedNativeTools: ["a"] },
  { prompt: "SESSION", allowedPlanTools: ["a"], deniedNativeTools: ["b"], outputSchema: { type: "object", properties: {} } },
];
const live = (s) => ({ ...s, ...(s.allowedPlanTools && { allowedPlanTools: new Set(s.allowedPlanTools) }), ...(s.deniedNativeTools && { deniedNativeTools: new Set(s.deniedNativeTools) }) });
const sbodies = {
  messages: [
    { model: "m", system: T1, messages: [user], tools: mtools(["c", "a", "b"]) },
    { model: "m", system: [part(identity), part(COMPACT)], messages: [user], tools: [{ name: "c" }, { name: "a" }, { name: "b", cache_control: { type: "ephemeral" } }] },
    { model: "m", system: COMPACT + "\nmore", messages: [user, { role: "user", content: "<system-update>\nToday's date is now: Mon Jan 05 2026\n</system-update>" }, { role: "user", content: "n" }] },
    { model: "m", system: COMPACT + "x", messages: [user] },
    { model: "m", messages: [user], tools: [{ name: "c", cache_control: { type: "ephemeral" } }, { name: "a", cache_control: { type: "ephemeral" } }] },
  ],
  responses: [
    { model: "m", instructions: COMPACT, input: [user], tools: [{ type: "function", name: "z" }, { type: "function", name: "a" }] },
    { model: "m", input: [{ role: "developer", content: "x" }, user], tools: [{ type: "function", name: "k" }] },
    { model: "m", instructions: "x", input: [user], text: { verbosity: "low" } },
  ],
  chat: [
    { model: "m", messages: [{ role: "system", content: COMPACT + "\nrest" }, user], tools: tools(["b", "a"]) },
    { model: "m", messages: [{ role: "system", content: "x" }, { role: "user", content: [part("<system-update>\nToday's date is now: Mon Jan 05 2026\n</system-update>")] }, { role: "user", content: "next" }] },
    { model: "m", messages: [user], tools: [...tools(["b"]), { type: "function" }] },
    { model: "m" },
  ],
};
const scases = [];
for (const [ri, reg] of [[T1, COMPACT], [T1]].entries()) {
  for (const session of ri ? sessions.slice(0, 1) : sessions) {
    for (const [api, list] of Object.entries(sbodies)) {
      for (const body of list) {
        const copy = clone(body);
        const result = run(() => ({ dropped: scrubBotkinsRequest(copy, api, trusted(...reg), live(session)), body: copy }));
        scases.push({ i: { trusted: reg, session, api, body }, o: result });
      }
    }
  }
}
scases.push({ i: { trusted: [T1], session: { prompt: "S" }, api: "weird", body: { model: "m" } }, o: run(() => scrubBotkinsRequest({ model: "m" }, "weird", trusted(T1), live({ prompt: "S" }))) });
write("scrub-session", scases);

write("scrub-trusted", (() => {
  const t = new TrustedPrompts();
  const log = [];
  const step = (name, fn) => log.push({ step: name, o: run(() => fn()) });
  step("size0", () => t.size);
  t.set("a", "abc"); t.set("b", "abcdef"); t.set("c", ""); t.set("d", 5); t.set("e", "xyz");
  step("size", () => t.size);
  for (const text of ["abcdefg", "abcd", "ab", "xyz", "", "zzz"]) { step("prefix " + text, () => t.prefixOf(text)); step("has " + text, () => t.has(text)); }
  t.delete("b");
  step("prefix after delete", () => t.prefixOf("abcdefg"));
  t.set("a", "new");
  step("replace", () => [t.prefixOf("abc"), t.prefixOf("new"), t.size]);
  t.clear();
  step("cleared", () => t.size);
  return log;
})());
