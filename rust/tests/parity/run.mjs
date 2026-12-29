// The same steps on both hosts, and where their answers differ.
//
//   node run.mjs [--rust-only] [--area <file name>] [--only <scenario>] [--show] [--bin-ready]
// CI runs the scenarios and their assertions on Rust alone. Comparing transcripts is a local diagnostic.
//
// A scenario is { name, run(h), model?, host?, ignore? } in scenarios/<area>.mjs. `ignore` holds
// paths that may differ, each with its reason. `model(text, body)` answers the bots (model.mjs), and
// `host.env` is given to both hosts. It ends with status 1 when anything else differs.
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildRust, differences, hostFor, normaliser, startJs, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

const args = process.argv.slice(2);
const rustOnly = args.includes("--rust-only");
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const folder = join(dirname(fileURLToPath(import.meta.url)), "scenarios");
const areas = readdirSync(folder).filter((file) => file.endsWith(".mjs") && (!option("--area") || file === option("--area") + ".mjs")).sort();
if (!args.includes("--bin-ready")) buildRust();

const EARLY = "(the scenario ended early)";
/** Where the hosts differ on purpose, in every scenario. */
const MEANT = {
  "\\.harnessOptions$": "the Rust host has one harness, and says so",
  "capabilities\\[pi-packages(-remove)?-v1\\]$": "the packages of Pi went with that harness",
  "\\.dock$": "the dock came after the JavaScript host was frozen",
  "capabilities\\[voice-place-v1\\]$": "only the Rust host takes a call from a car",
  "capabilities\\[page-preview-v1\\]$": "only the Rust host keeps a page's versions",
  "capabilities\\[card-dismiss-v1\\]$": "only the Rust host closes every card that waits",
  "capabilities\\[channel-own-account-v1\\]$": "only the Rust host keeps the person's own channel accounts",
  "capabilities\\[channel-webhook-check-v1\\]$": "only the Rust host verifies channel webhook posts",
};
/** What JavaScript says about several harnesses, and what the Rust host says there. */
const WORDS = [
  // Both the one-line catalog and the full session_search definition now describe the return value.
  [
    "Search your past chats with the person (every harness, every chat you are in, and the chats of tasks you handed out) for words or a \"quoted phrase\". Returns matching messages with chatId, title, index, time and a snippet, newest and best first. Use it before saying something doesn't exist or asking for context given before.",
    "Search past chats for words or a \"quoted phrase\" and get {results: Message[], matches: number, chats: number}. Read rows from result.results (chatId, title, bot, index, role, time, snippet), best and newest first. Totals count matching messages (matches) and distinct chats (chats) before limits. Includes your chats and tasks you handed out. Use it before saying something doesn't exist or asking for context given before.",
  ],
  [
    "Search your past chats with the person (every harness, every chat you are in, and the chats of tasks you handed out) for words or a \"quoted phrase\".",
    "Search past chats for words or a \"quoted phrase\" and get {results: Message[], matches: number, chats: number}.",
  ],
  ["your past chats with the person, on every harness;", "your past chats with the person;"],
  // Keep the new reaction and batched plan guidance explicit against the frozen host.
  [
    "React once to the most recent person message in this turn. Choose after other tools. Never announce it or replace an owed answer or task.",
    "React once to the person's latest message, if natural. Choose after other tools. Never mirror automatically, announce it or replace an owed answer or task.",
  ],
  [
    "React once to the most recent person message in this turn.",
    "React once to the person's latest message, if natural.",
  ],
  [
    "Update it as you finish steps. An empty list clears the plan.",
    "Send it in the same reply as the next step's tool calls. An empty list clears the plan.",
  ],
  [
    "The Botkins harness loads skills, slash commands and subagent profiles. Both built-in harnesses and Pi support plugin hooks and MCP servers. Copilot loads skills, agents and commands and can run command hooks and MCP servers. Direct Claude, Codex, OpenCode and ACP sessions use plugin skills only.",
    "Bots use its skills, slash commands and subagent profiles, and Botkins runs its hooks and MCP servers.",
  ],
  [" Pi, for example, lists browser_click as mcp__botkins__browser_click.", ""],
  // A computer sequence here can also name its controls and drag.
  [
    "Use current element_token handles only, never secrets. Each step needs its own permission and fresh verification. Stops at the first failed check. Returns",
    'Name each control by a current element_token, or by the exact role and label the window shows, both together; never secrets. A named control is looked up on a fresh read just before its input, so a sequence can go on into a dialog that opens on the way. A step can drag: x, y, to_x and to_y in window screenshot pixels. A click or key that only opens, closes or saves something needs expect "delivered". Each step needs its own permission and fresh verification. Stops at the first failed check, and at a name that matches no control or two, and says which steps ran. Returns',
  ],
];
// A harness can't be chosen here: one that an older app sends is no error, and changes nothing.
const HEARD = ["Choose a harness", "Choose botkins or legacy for the Botkins harness engine."];
/** A sequence step as version 1 of computer.step takes it: what the Rust host's schema adds is taken out. */
const asThere = (items) => {
  if (!items?.properties?.to_x) return items;
  const { role, label, x, y, to_x, to_y, ...properties } = items.properties;
  properties.action = { ...properties.action, enum: properties.action.enum.filter((name) => name !== "drag") };
  properties.element_token = { type: "string", minLength: 1, maxLength: 256 };
  properties.expect = { ...properties.expect, enum: properties.expect.enum.filter((name) => name !== "delivered"), description: "Required outcome on the target. Text always requires value_matches. Otherwise defaults to changed." };
  return { ...items, required: ["action", "element_token"], properties };
};
const older = (value) => {
  if (Array.isArray(value)) return value.map(older);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, older(key === "items" ? asThere(inner) : inner)]));
};
const asHere = (value) => {
  if (HEARD.includes(value?.error)) return { ok: null };
  if (typeof value === "string") return WORDS.reduce((text, [there, here]) => text.replaceAll(there, here), value);
  if (Array.isArray(value)) return value.map(asHere);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, asHere(inner)]));
  return value;
};
let passed = 0;
const failed = [];
for (const file of areas) {
  const area = file.slice(0, -4);
  const scenarios = (await import(join(folder, file))).default.filter((scenario) => !option("--only") || scenario.name === option("--only"));
  for (const scenario of scenarios) {
    const said = {};
    const run = async ([kind, start]) => {
      const host = await start(scenario.host ?? {});
      let model, h;
      try {
        // The Link process can bind before the workspace has published its
        // identity. Repeat only the public hello, never a pairing or send.
        if (rustOnly || args.includes("--serial")) {
          try {
            const signal = AbortSignal.timeout(30000);
            const hello = async () => {
              const reply = await fetch("http://127.0.0.1:" + host.port + "/botkins/v1/hello", { signal, redirect: "error" });
              if (!reply.ok) throw new Error("Link hello HTTP " + reply.status);
              return (await reply.json()).serverId;
            };
            if (kind === "rust") await host.until("the Link identity", hello);
            else if (!(await hello())) throw new Error("Missing Link identity");
          } catch (error) {
            throw new Error(kind + " Link listener did not start on port " + host.port, { cause: error });
          }
        }
        model = scenario.model && (await startModel(scenario.model, { border: host.border }));
        h = await hostFor(host, model);
        try {
          await scenario.run(h);
        } catch (error) {
          if (rustOnly) throw error;
          h.keep(EARLY, error?.message ?? String(error));
        }
        if (process.env.HOST_LOG) console.error("--- " + kind + "\n" + host.log().slice(-4000));
        if (rustOnly && !args.includes("--show")) return;
        const known = { "<computer>": h.parts.meta?.serverId, "<device>": h.pairing.deviceId, "<model>": model && new URL(model.baseUrl).host, "<serverKey>": h.pairing.serverKey, "<port>": host.port, ...h.known };
        said[kind] = normaliser(host.root, known)(h.transcript);
      } finally {
        try { h?.client.stop(); } finally {
          try { await host.stop(); } finally { await model?.close(); }
        }
      }
    };
    if (rustOnly) {
      const label = `${area}: ${scenario.name}`;
      try {
        await run(["rust", startRust]);
        if (args.includes("--show")) console.log(JSON.stringify(said.rust, null, 1));
        console.log(`PASS ${label}`);
        passed++;
      } catch (error) {
        failed.push(label);
        console.error(`FAIL ${label}`, error);
      }
      continue;
    }
    const hosts = [["js", startJs], ["rust", startRust]];
    if (args.includes("--serial")) {
      for (const entry of hosts) await run(entry);
    } else {
      // A failure in setup must not exit while the other host is still running.
      const settled = await Promise.allSettled(hosts.map(run));
      const failure = settled.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    }
    const labels = (transcript) => transcript.map(([label], index) => "#" + index + " " + label);
    const named = Object.fromEntries(Object.entries(said).map(([kind, transcript]) => [kind, Object.fromEntries(transcript.map(([, value], index) => [labels(transcript)[index], value]))]));
    const ignored = Object.keys({ ...MEANT, ...scenario.ignore });
    const different = differences(asHere(named.js), older(named.rust)).filter(([path]) => !ignored.some((rule) => new RegExp(rule).test(path)));
    if (args.includes("--show")) console.log(JSON.stringify(named.js, null, 1));
    // A scenario that JavaScript doesn't get through proves nothing.
    const early = said.js.find(([label]) => label === EARLY);
    if (early) different.unshift(["(the scenario itself)", early[1], "—"]);
    const rustEarly = said.rust.find(([label]) => label === EARLY);
    if (rustEarly) different.unshift(["(the scenario itself, on the Rust host)", "—", rustEarly[1]]);
    if (different.length) {
      failed.push(area + ": " + scenario.name);
      console.log(`DIFF ${area}: ${scenario.name} (${different.length}${different.length >= 1000 ? "+" : ""})`);
      for (const [path, js, rs] of different.slice(0, Number(option("--max") ?? 40))) console.log(`   ${path}\n      js   ${js}\n      rust ${rs}`);
    } else {
      passed++;
      console.log(`same ${area}: ${scenario.name} (${said.js.length} answers)`);
    }
  }
}
if (rustOnly && !passed && !failed.length) throw new Error("No Rust host scenarios matched the selection.");
console.log(rustOnly ? `\n${passed} passed, ${failed.length} failed` : `\n${passed} same, ${failed.length} different`);
process.exit(failed.length ? 1 : 0);
