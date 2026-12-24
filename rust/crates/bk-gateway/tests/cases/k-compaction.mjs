import { clone, digest, expand, load, rep, run, write } from "../lib.mjs";

const { planMicroCompaction, estimateProjectedTokens, microCompactionOptionsForWindow } = await load("providers/botkins/micro-compaction.mjs");

const call = (id, name, args) => ({ type: "toolCall", id, name, arguments: args });
const result = (id, name, text, extra = {}) => ({ sourceEntry: { id: "e-" + id, type: "message" }, messages: [{ role: "toolResult", toolCallId: id, toolName: name, content: typeof text === "string" || text === undefined ? text : text, ...extra }] });
const assistant = (...content) => ({ sourceEntry: { id: "a", type: "other" }, messages: [{ role: "assistant", content }] });
const user = (content) => ({ sourceEntry: { id: "u", type: "other" }, messages: [{ role: "user", content }] });
const big = (n) => [{ type: "text", text: rep("abcdefghij", n) }];

// A conversation: tool calls of every kind, each answered by a result of its own size.
const calls = [
  ["r1", "read", { path: "/a" }, 400], ["r2", "read", { path: "/a", offset: 5 }, 300], ["r3", "read", { path: "/a", limit: 20 }, 300], ["r4", "bash", { command: "ls  -la\n  /tmp/some/very/long/path/that/goes/on/and/on/and/on/and/on/and/on/and/on/and/on/and/on/and/on" }, 300], ["r5", "grep", { pattern: 'a"b', path: "/src" }, 300],
  ["r6", "find", { pattern: "*.rs" }, 300], ["r7", "ls", { path: "/x" }, 300], ["r8", "node_exec", { command: "  node   -e   1 " }, 300], ["r9", "mystery", { a: 1 }, 300], ["r10", "read", { path: "/a" }, 100], ["r11", "bash", { command: "make" }, 300], ["r12", "read", { path: "/b" }, 20],
  ["r13", "read", { path: "/c" }, 400], ["r14", "grep", { pattern: "p" }, 300], ["r15", "read", { path: "/d" }, 300], ["r16", "read", { path: "/e" }, 300], ["r17", "read", { path: "/f" }, 300], ["r18", "read", { path: "/g" }, 300],
];
const recipes = new WeakMap();
const callTable = calls.map(([id, name, args, size]) => [id, name, args, size]);
const make = (count, { sizes = {}, texts = {} } = {}) => {
  const entries = [user("go")];
  recipes.set(entries, { count, sizes, texts });
  for (const [id, name, args, size] of calls.slice(0, count)) {
    entries.push(assistant({ type: "text", text: "ok" }, call(id, name, args)));
    const content = texts[id] ?? big(sizes[id] ?? size);
    entries.push(result(id, name, content));
  }
  return entries;
};
const cases = [];
const bases = {};
const plan = (name, entries, args = {}) => {
  const recipe = recipes.get(entries);
  let base = null;
  if (!recipe) {
    base = "b" + Object.keys(bases).length;
    bases[base] = entries;
  }
  const input = { name, ...(recipe ? { recipe } : { base }), lastUsageTokens: args.lastUsageTokens ?? 0, idleMs: args.idleMs ?? 0, cacheRetention: args.cacheRetention ?? "short", turnsSinceLastSweep: args.turns === undefined ? null : args.turns, options: args.options ?? {} };
  const out = run(() => planMicroCompaction({ contextEntries: expand(clone(entries)), lastUsageTokens: input.lastUsageTokens, idleMs: input.idleMs, cacheRetention: input.cacheRetention, turnsSinceLastSweep: input.turnsSinceLastSweep === null ? Infinity : input.turnsSinceLastSweep, options: input.options }));
  cases.push({ i: input, o: digest(out) });
};
const all = make(18);
for (const idleMs of [0, 299_999, 300_000, 3_599_999, 3_600_000]) for (const cacheRetention of ["short", "long"]) plan(`idle ${idleMs} ${cacheRetention}`, all, { idleMs, cacheRetention });
plan("warm over trigger", all, { options: { triggerTokens: 1000, targetTokens: 500, minSavingsTokens: 100 } });
plan("warm over trigger, cooldown", all, { options: { triggerTokens: 1000, targetTokens: 500, minSavingsTokens: 100 }, turns: 11 });
plan("warm over trigger, cooldown met", all, { options: { triggerTokens: 1000, targetTokens: 500, minSavingsTokens: 100 }, turns: 12 });
plan("warm savings too small", all, { options: { triggerTokens: 1000, targetTokens: 500, minSavingsTokens: 100000 } });
plan("warm stops at target", all, { options: { triggerTokens: 1000, targetTokens: 4000, minSavingsTokens: 1 } });
plan("usage trusted", all, { lastUsageTokens: 500000, options: { triggerTokens: 400000, targetTokens: 100, minSavingsTokens: 1 } });
plan("usage stale", all, { lastUsageTokens: 10, options: { triggerTokens: 1000, targetTokens: 100, minSavingsTokens: 1 } });
plan("under trigger, warm", all, {});
plan("few results", make(6), { idleMs: 3_600_000 });
plan("seven results", make(7), { idleMs: 3_600_000 });
plan("no entries", [], { idleMs: 3_600_000 });
plan("keep more", all, { idleMs: 3_600_000, options: { keepRecentToolResults: 12 } });
plan("keep none", all, { idleMs: 3_600_000, options: { keepRecentToolResults: 0, minPruneChars: 1 } });
plan("small results only", make(18, { sizes: Object.fromEntries(calls.map(([id]) => [id, 100])) }), { idleMs: 3_600_000 });
plan("min prune chars", make(18), { idleMs: 3_600_000, options: { minPruneChars: 3500 } });
plan("duplicate reads", make(18), { idleMs: 3_600_000, options: { minDuplicateReadChars: 100000 } });
plan("already cleared", make(18, { texts: { r1: [{ type: "text", text: "[Micro-compacted read output: ~5 tokens cleared. x]" }], r2: "[Micro-compacted y" } }), { idleMs: 3_600_000 });
plan("string content", make(18, { texts: { r1: rep("s", 5000), r2: rep("t", 6000) } }), { idleMs: 3_600_000 });
plan("image content", make(18, { texts: { r1: [{ type: "image" }, { type: "image" }], r2: [{ type: "text", text: rep("q", 4000) }, { type: "image" }], r3: [null, 5, { type: "text" }, { type: "text", text: 5 }] } }), { idleMs: 3_600_000 });
plan("no content", make(18, { texts: { r1: undefined, r2: null, r3: 5 } }), { idleMs: 3_600_000 });
plan("spill path", make(18, { texts: { r4: [{ type: "text", text: "output... Full output saved to: /tmp/out-1.txt]" + "z".repeat(3000) }] } }), { idleMs: 3_600_000 });
plan("spill path 2", make(18, { texts: { r4: [{ type: "text", text: "Full output: /tmp/o2 ) " + "z".repeat(3000) }] } }), { idleMs: 3_600_000 });
plan("thousands", make(18, { sizes: { r1: 4000, r2: 3000 } }), { idleMs: 3_600_000 });
plan("tiny savings", make(18, { sizes: { r1: 15, r2: 15 } }), { idleMs: 3_600_000, options: { minPruneChars: 10 } });

const odd = [...make(18)];
odd[2] = { sourceEntry: { id: "", type: "message" }, messages: odd[2].messages };
odd[4] = { sourceEntry: { id: "x", type: "other" }, messages: odd[4].messages };
odd[6] = { messages: odd[6].messages };
odd[8] = { sourceEntry: { id: "y", type: "message" } };
odd[10] = { sourceEntry: { id: "z", type: "message" }, messages: [{ role: "user", content: "x" }] };
plan("odd entries", odd, { idleMs: 3_600_000 });
plan("not a list", "x", { idleMs: 3_600_000 });
plan("tool name from call", make(18).map((e) => (e.messages?.[0]?.role === "toolResult" ? { ...e, messages: [{ ...e.messages[0], toolName: undefined }] } : e)), { idleMs: 3_600_000 });
plan("duplicate read same entry order", [user("x"), assistant(call("a", "read", { path: "/p" }), call("b", "read", { path: "/p" })), result("a", "read", big(300)), result("b", "read", big(300)), ...make(18).slice(1)], { idleMs: 3_600_000 });
plan("filePath arg", [assistant(call("a", "read", { filePath: "/p" })), result("a", "read", big(300)), ...make(18).slice(1)], { idleMs: 3_600_000 });
write("compaction-plan", { calls: callTable, bases, cases });

const estimates = [
  [], [user("hello")], [user([{ type: "text", text: "abc" }, { type: "image" }, { type: "thinking", thinking: "xxxxxxxx" }])],
  [{ messages: [{ role: "assistant", content: [{ type: "text", text: "abcd" }, { type: "thinking", thinking: "efghij" }, call("c", "read", { path: "/a" }), call("d", "bash", undefined), null, { type: "other" }] }] }],
  [{ messages: [{ role: "assistant", content: "plain string" }] }], [{ messages: [null, { role: "toolResult", content: big(5) }] }], [{}], [{ messages: [{ role: "assistant", content: [{ type: "toolCall", id: "x", arguments: { a: "é日本" } }] }] }],
  [user("x".repeat(7)), user("y".repeat(7))], [user("日本語")], [user(rep("z", 3500))], [user(rep("z", 3501))],
].map((entries) => ({ i: entries, o: digest(run(() => estimateProjectedTokens(expand(entries)))) }));
write("compaction-estimate", estimates);

const windows = [undefined, null, 0, -5, NaN, "big", 1000, 16000, 32000, 40000, 100000, 200000, 500000, 1_000_000, 2_000_000];
const comps = [{}, { triggerPercent: 25 }, { triggerPercent: 95 }, { triggerPercent: 10 }, { triggerPercent: 99 }, { keepPercent: 5 }, { keepPercent: 60 }, { keepPercent: 1 }, { triggerPercent: 40, keepPercent: 35 }, { triggerPercent: "x", keepPercent: "y" }, { triggerPercent: 33.3, keepPercent: 12.5 }];
const opts = [];
for (const w of windows) for (const c of comps) opts.push({ i: { window: w === undefined ? { undefined: true } : Number.isNaN(w) ? { nan: true } : w, compaction: c }, o: run(() => microCompactionOptionsForWindow(w, c)) });
write("compaction-options", opts);
