import { mod, save } from "../lib.mjs";

// Time is the one thing that differs between runs: totalMs, maxMs and meanMs of calls are zeroed.
function calm(view) {
  const out = JSON.parse(JSON.stringify(view));
  out.totalMs = 0; out.maxMs = 0; out.meanMs = 0;
  for (const row of Object.values(out.byTool)) row.totalMs = 0;
  return out;
}

const ctx = { botId: "bot-1", chatId: "chat-1" };
const other = { botId: "bot-2", chatId: "chat-1" };
const field = (autocomplete, ref, extra = {}) => ({ role: "textbox", inputType: "text", autocomplete, ref, ...extra });
const combo = (autocomplete, ref, extra = {}) => ({ role: "combobox", autocomplete, ref, ...extra });

async function run(M, steps) {
  const m = new M.AutomationMetrics();
  const out = [];
  for (const step of steps) {
    const s = structuredClone(step);
    const c = step.context ?? ctx;
    if (step.op === "wrap") {
      try {
        const r = await m.wrap(step.driver, step.name, s.args, async () => { if (step.throws) throw new Error("boom"); return s.result; }, c);
        out.push({ ok: r });
      } catch (e) { out.push({ threw: e.message }); }
    } else if (step.op === "takeover") { m.recordTakeover(step.reason, c); out.push(null); }
    else if (step.op === "goal") { m.recordGoal({ met: step.met, claimed: step.claimed, elapsedMs: step.elapsedMs }, c); out.push(null); }
    else if (step.op === "remember") out.push(m.rememberForm(s.steps, s.elements, s.result, c));
    else if (step.op === "resolve") out.push(await m.resolveForm(async () => s.snapshot, c));
    else if (step.op === "observe") { await m.observeForm(step.name, s.input, s.result, c); out.push(s.result); }
    else if (step.op === "snapshot") out.push(calm(step.scoped ? m.snapshot(c) : m.snapshot()));
    else if (step.op === "scopes") out.push(null);
  }
  return out;
}

export default async function () {
  const M = await mod("automation-metrics.mjs");
  const list = [];
  const add = async (steps, f = "scenario") => list.push({ f, a: [steps], r: await run(M, steps) });
  const tail = [{ op: "snapshot" }, { op: "snapshot", scoped: true }, { op: "snapshot", scoped: true, context: other }];

  // Single calls over many shapes of arguments and results.
  const results = [
    undefined, null, {}, { ok: true }, { ok: false }, { ok: true, verified: true }, { ok: true, verified: false }, { success: false }, { isError: true },
    { error: "x" }, { ok: true, verification: { ok: true } }, { ok: true, verification: { matched: false } }, { clicked: true, goal: { met: false } },
    { ok: true, goal: { ok: true }, outcome: { matched: true } }, { ok: true, check: { ok: false } }, { typed: true, check: { matched: true } },
    { falseSuccess: true }, { takeoverReason: "captcha" }, { takeoverReason: "private words" }, { takeover: { reason: "payment" } }, { takeover: true },
    { needsTakeover: true }, { requiresTakeover: true }, { handoff: { reason: "stale" } }, { dialog: { text: "x" } }, { takeoverReason: 5 },
    { ok: true, results: [{ ok: true }, { ok: false }] }, { ok: true, results: [{ verified: true }, { verified: false }] },
    { ok: true, results: [{ result: { ok: false } }] }, { results: [] }, { status: "paused" }, { status: "paused", ok: true }, "text", 5, [],
    { ok: true, results: [{ result: { verified: true } }, { result: { goal: { met: true } } }] }, { ok: true, selected: true, verified: false },
  ];
  const calls = [
    ["browser", "browser_click", { ref: "e1", text: "private" }], ["browser", "browser_type", { ref: "e1" }], ["computer", "computer_act", { action: "type_text", text: "x" }],
    ["computer", "computer_act", { action: "nonsense" }], ["computer", "computer_act", {}], ["browser", "private-tool", { a: 1 }], ["computer", "browser_click", {}],
    ["browser", "browser_batch", { steps: [{ action: "click" }, { action: "fill", fields: [{ text: "a" }, { value: "b" }, null] }, { action: "press" }] }],
    ["browser", "browser_batch", { actions: [{ action: "click" }, { action: "wait" }] }], ["browser", "browser_batch", {}], ["browser", "browser_batch", { steps: "abc" }],
    ["computer", "computer_sequence", { steps: [{ action: "click" }, { action: "set_value" }, { action: "hotkey" }] }], ["computer", "computer_batch", { steps: [{ action: "drag" }, 5] }],
    ["computer", "computer_task", { goal: "x" }], ["node", "node_computer_task", {}], ["computer", "computer_goal", {}], ["browser", "browser_snapshot", null],
  ];
  for (const [driver, name, args] of calls) {
    for (const result of results) {
      await add([{ op: "wrap", driver, name, args, result: result === undefined ? undefined : result }, tail[0]], "call");
    }
    await add([{ op: "wrap", driver, name, args, throws: true }, tail[0]], "call");
  }

  // Scopes: other contexts, missing ones, goals, takeovers and the order of what is kept.
  await add([{ op: "wrap", driver: "computer", name: "computer_act", args: { action: "type_text", text: "private-text", url: "https://private.invalid" }, result: { ok: true, verified: false, takeoverReason: "private-message" } },
    { op: "wrap", driver: "browser", name: "private-tool", args: {}, throws: true, context: other }, ...tail]);
  await add([{ op: "wrap", driver: "browser", name: "browser_click", args: {}, result: { ok: true }, context: {} }, { op: "wrap", driver: "browser", name: "browser_click", args: {}, result: { ok: true }, context: { botId: "b" } },
    { op: "wrap", driver: "browser", name: "browser_click", args: {}, result: { ok: true }, context: { botId: "", chatId: "c" } }, { op: "wrap", driver: "browser", name: "browser_click", args: {}, result: { ok: true }, context: { botId: 5, chatId: "c" } },
    { op: "snapshot" }, { op: "snapshot", scoped: true, context: {} }]);
  for (const goal of [{ met: true, elapsedMs: 10.4 }, { met: false, claimed: true, elapsedMs: 123 }, { met: false, claimed: false, elapsedMs: 5 }, { met: true, elapsedMs: 2.5 }, { met: true, elapsedMs: -1 }, { met: true, elapsedMs: NaN }, { met: true, elapsedMs: 0.49 }, { met: "yes", elapsedMs: 1 }]) {
    await add([{ op: "goal", ...goal }, { op: "goal", ...goal, context: {} }, ...tail]);
  }
  for (const reason of ["manual", "approval", "captcha", "authentication", "payment", "sensitive", "ambiguous", "stale", "dialog", "timeout", "verification_failed", "blocked", "private", "", "Manual"]) {
    await add([{ op: "takeover", reason }, { op: "takeover", reason: "manual", context: other }, ...tail]);
  }
  const many = [];
  for (let i = 0; i < 135; i++) many.push({ op: "wrap", driver: "browser", name: "browser_click", args: {}, result: { ok: true }, context: { botId: "b" + i, chatId: "c" } });
  await add([...many, { op: "snapshot", scoped: true, context: { botId: "b0", chatId: "c" } }, { op: "snapshot", scoped: true, context: { botId: "b6", chatId: "c" } }, { op: "snapshot", scoped: true, context: { botId: "b7", chatId: "c" } }, { op: "snapshot", scoped: true, context: { botId: "b134", chatId: "c" } }]);
  await add([...many.slice(0, 127), { op: "wrap", driver: "browser", name: "browser_click", args: {}, result: { ok: true }, context: { botId: "b0", chatId: "c" } }, ...many.slice(127, 135),
    { op: "snapshot", scoped: true, context: { botId: "b0", chatId: "c" } }, { op: "snapshot", scoped: true, context: { botId: "b1", chatId: "c" } }]);

  // Form shapes.
  const step = { action: "type", ref: "e1", text: "private" };
  const good = { ok: true, verified: true, completedSteps: 1 };
  const postal = field("postal-code", "e1");
  for (const invalid of [{ submit: true }, { key: "Enter" }, { action: "press" }, { action: "click" }, { selector: "input" }, { clear: true }, { text: "x" }, { ref: "" }, { ref: "e9" }]) {
    await add([{ op: "remember", steps: [{ ...step, ...invalid }], elements: [postal], result: good }]);
  }
  for (const autocomplete of ["cc-number", "one-time-code", "current-password", "username", "private", "given-name", "country", "country-name"]) {
    await add([{ op: "remember", steps: [step], elements: [{ ...postal, autocomplete }], result: good }]);
  }
  const results2 = [{ ...good, verified: false }, { ...good, ok: false }, { ...good, completedSteps: 2 }, { ...good, completedSteps: undefined }, { ...good, dialog: {} }, { ...good, takeover: true }, { ...good, takeoverReason: "x" },
    { ...good, falseSuccess: true }, { ...good, results: [{ ok: false }] }, { ...good, results: [{ verified: false }] }, { ...good, results: [{ result: { ok: false } }] }, { ...good, results: [{ ok: true, verified: true }] },
    { ok: true, completedSteps: 1 }, { ok: true, goal: { met: true }, completedSteps: 1 }, { ok: true, error: "x", verified: true, completedSteps: 1 }, { ok: true, verification: { ok: true, matched: false }, completedSteps: 1 }];
  for (const result of results2) await add([{ op: "remember", steps: [step], elements: [postal], result }]);
  const variants = [
    [[step], [postal]], [[], [postal]], [null, [postal]], [[step], null], [[step], []], [[step], [postal, field("postal-code", "e2")]], [[step], [{ ...postal, disabled: true }]], [[step], [{ ...postal, readOnly: true }]],
    [[step], [{ ...postal, value: "x" }]], [[step], [{ ...postal, hasValue: true }]], [[step], [{ ...postal, secure: true }]], [[step], [{ ...postal, isSecret: true }]], [[step], [{ ...postal, ref: "x1" }]],
    [[step], [{ ...postal, ref: "e" }]], [[step], [{ ...postal, ref: "e1\n" }]], [[step], [{ ...postal, inputType: "password" }]], [[step], [{ ...postal, role: "combobox" }]],
    [[{ action: "select", ref: "e1", value: "a" }], [combo("country", "e1")]], [[{ action: "select", ref: "e1", value: "a" }], [combo("country", "e1", { inputType: "select-one" })]], [[{ action: "select", ref: "e1", value: "a" }], [combo("country", "e1", { inputType: "text" })]],
    [[{ action: "select", ref: "e1", value: "a", clear: true }], [combo("country", "e1")]], [[step, { action: "type", ref: "e2", text: "x" }], [postal, field("family-name", "e2")]],
    [[step, { action: "type", ref: "e2", text: "x" }], [postal, field("postal-code", "e2")]], [[step, step], [postal]], [[step, 5], [postal]],
    [Array.from({ length: 10 }, (_, i) => ({ action: "type", ref: "e" + i })), [postal]],
    [[{ action: "type", ref: 1, text: "x" }], [{ ...postal, ref: 1 }]],
  ];
  for (const [steps, elements] of variants) await add([{ op: "remember", steps, elements, result: good }, { op: "resolve", snapshot: { elements: [{ ...postal, ref: "e4" }] } }, { op: "resolve", snapshot: { elements: [{ ...postal, ref: "e4" }] }, context: other }]);
  const fresh = { ...postal, ref: "e4" };
  for (const elements of [[], [postal, fresh], [{ ...fresh, inputType: "password" }], [{ ...fresh, disabled: true }], [fresh], [{ ...fresh, ref: "e12" }], [{ ...fresh, ref: "bad" }], null]) {
    await add([{ op: "remember", steps: [step], elements: [postal], result: good }, { op: "resolve", snapshot: { elements } }, { op: "resolve", snapshot: { dialog: { x: 1 }, elements: [fresh] } }]);
  }
  await add([{ op: "remember", steps: [step, { action: "select", ref: "e2", value: "a" }], elements: [postal, combo("country", "e2")], result: { ...good, completedSteps: 2 } },
    { op: "resolve", snapshot: { elements: [fresh, combo("country", "e7")] } }, { op: "resolve", snapshot: { elements: [fresh, combo("country", "e4")] } },
    { op: "resolve", snapshot: { elements: [fresh] } }]);

  // Observing pages: what is kept, and the bindings that come back for a site that had a form that went well.
  const page = (url, elements, extra = {}) => ({ url, elements, ...extra });
  const snap = (p, extra = {}) => ({ ok: true, browser: "chromium", tabId: 1, ...extra, snapshot: p });
  const els = [field("postal-code", "e1"), field("family-name", "e2"), { role: "link", ref: "e3" }, combo("country", "e4"), { ...field("given-name", "e5"), value: "Ann" }];
  for (const url of ["https://shop.example/cart", "http://shop.example:8080/x", "ftp://x/y", "not a url", undefined, "about:blank", "https://shop.example/cart?x=1#f"]) {
    await add([{ op: "observe", name: "browser_open", input: {}, result: snap(page(url, els)) }]);
    await add([{ op: "observe", name: "browser_snapshot", input: {}, result: page(url, els, { tabId: 1, browser: "chromium" }) }]);
  }
  for (const [input, result] of [[{ delta: true }, snap(page("https://a.example/", els))], [{}, snap(page("https://a.example/", els, { dialog: { x: 1 } }))], [{}, snap(page("https://a.example/", els), { ok: false })],
    [{}, { ok: true }], [{}, snap(page("https://a.example/", "no"))], [{}, snap(null)], [{}, snap(page("https://a.example/", [null, 5, ...els]))]]) {
    await add([{ op: "observe", name: "browser_open", input, result }]);
  }
  const shape = [{ action: "type", ref: "e1", text: "x" }];
  const batchOk = { ok: true, verified: true, completedSteps: 1, browser: "chromium", tabId: 1 };
  const same = [
    { op: "observe", name: "browser_snapshot", input: {}, result: page("https://shop.example/cart", els, { browser: "chromium", tabId: 1 }) },
    { op: "observe", name: "browser_batch", input: { steps: shape, verify: ["x"] }, result: batchOk },
    { op: "observe", name: "browser_snapshot", input: {}, result: page("https://shop.example/cart", [field("postal-code", "e7"), els[3]], { browser: "chromium", tabId: 1 }) },
    { op: "resolve", snapshot: { elements: [field("postal-code", "e9")] } },
  ];
  await add(same);
  await add([same[0], { ...same[1], result: { ...batchOk, tabId: 2 } }, same[2]]);
  await add([same[0], { ...same[1], result: { ...batchOk, browser: "other" } }, same[2]]);
  await add([same[0], { ...same[1], input: { steps: shape } }, same[2]]);
  await add([same[0], { ...same[1], input: { steps: shape, verify: [] } }, same[2]]);
  await add([same[0], { ...same[1], input: { steps: shape, verify: "abc" } }, same[2]]);
  await add([same[0], { ...same[1], result: { ...batchOk, verified: false } }, same[2]]);
  await add([same[0], { ...same[1], result: { ...batchOk, completedSteps: 2 } }, same[2]]);
  await add([same[0], same[1], { ...same[2], result: page("https://other.example/cart", [field("postal-code", "e7")], { browser: "chromium", tabId: 1 }) }]);
  await add([same[0], same[1], { ...same[2], result: page("https://shop.example/cart", [els[1]], { browser: "chromium", tabId: 1 }) }, same[3]]);
  await add([same[0], same[1], { ...same[2], result: page("https://shop.example/cart", [{ ...els[0], ref: "e7" }, { ...els[3], ref: "e4" }], { browser: "chromium", tabId: 1 }) }, same[3]]);
  await add([same[0], same[1], { ...same[2], result: page("https://shop.example/cart", [], { browser: "chromium", tabId: 1 }) }, same[3]]);
  await add([same[0], same[1], { ...same[2], result: page("https://shop.example/cart", [field("postal-code", "e7")], { browser: "chromium", tabId: 1, dialog: { x: 1 } }) }, same[3]]);
  await add([same[0], same[1], { ...same[2], context: other, result: page("https://shop.example/cart", [field("postal-code", "e7")], { browser: "chromium", tabId: 1 }) }, same[3]]);
  const open = (extra) => ({ op: "observe", name: "browser_open", input: {}, result: snap(page("https://shop.example/cart", els), extra) });
  await add([open(), { op: "observe", name: "browser_batch", input: { steps: shape, verify: ["x"] }, result: batchOk }, open({ tabId: 1 }), { op: "resolve", snapshot: { elements: [field("postal-code", "e8")] } }]);
  await add([open(), { op: "observe", name: "browser_batch", input: { steps: shape, verify: ["x"] }, result: { ...batchOk, snapshot: page("https://shop.example/cart", els) } },
    { op: "observe", name: "browser_click", input: {}, result: snap(page("https://shop.example/cart", [{ ...els[0], ref: "e6" }])) }]);
  await add([open(), { op: "observe", name: "browser_batch", input: { steps: shape, verify: ["x"] }, result: batchOk }, { op: "observe", name: "browser_click", input: {}, result: { ok: true, browser: "chromium", tabId: 1 } }, { op: "resolve", snapshot: { elements: [field("postal-code", "e8")] } }]);
  save("automation", list, 30);
}
