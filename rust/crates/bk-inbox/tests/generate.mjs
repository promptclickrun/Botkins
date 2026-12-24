// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript modules in desktop/desktop, run as they are.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(here, "../../../../desktop/desktop");
const load = (file) => import(join(host, file));
const policy = await load("external-agents/policy.mjs");
const contract = await load("external-inbox/contract.mjs");
const { InboxStore } = await load("external-inbox/store.mjs");
const inboxApi = await load("external-agents/inbox-api.mjs");
const mcpModule = await load("external-agents/mcp.mjs");
mkdirSync(join(here, "golden"), { recursive: true });
const write = (name, value) => writeFileSync(join(here, "golden", name), JSON.stringify(value));
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
// A long text is written as { $repeat: [text, times] } in the arguments and as "$long:<length>:<sha256 head>" in the answers.
const rep = (text, times) => ({ $repeat: [text, times] });
const expand = (value) => {
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$repeat") return value.$repeat[0].repeat(value.$repeat[1]);
    return Object.fromEntries(keys.map((key) => [key, expand(value[key])]));
  }
  return value;
};
const compact = (value) => {
  if (typeof value === "string") return value.length > 200 ? "$long:" + value.length + ":" + createHash("sha256").update(value).digest("hex").slice(0, 16) : value;
  if (Array.isArray(value)) return value.map(compact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, compact(item)]));
  return value;
};
const failure = (error) => ({ error: { code: error.code ?? null, message: String(error.message) } });

const cases = [];
const record = (fn, args, call) => {
  const copy = plain(args);
  try {
    const value = call(...expand(plain(args)));
    cases.push({ fn, args: copy, ...(value === undefined ? {} : { ok: compact(plain(value)) }) });
  } catch (error) {
    cases.push({ fn, args: copy, ...failure(error) });
  }
};

// ── policy ──────────────────────────────────────────────────────────────────────────────────────
const wikis = ["projects/website.md", "projects/website", " projects/website.md ", "projects/", "./projects/x", "/a/b.MD", "a\\b", "a//b", "a/../b", ".hidden", "a/.b", "a/b/c/d/e/f/g", "a/b/c/d/e/f", "", "  ", rep("x", 238), rep("x", 239),
  "é", "e\u0301", "a:b", "a|b", "a\u0000b", "a b.md", "Pages/Ünï.md", "a/ b", "a /b", 5, null, {}, "docs/"];
for (const value of wikis) record("wikiId", [value], policy.wikiId);
const selectors = [
  { mode: "none" }, { mode: "all" }, { mode: "all", ids: ["a"] }, { mode: "selected", ids: ["b", "a", "b"] }, { mode: "selected" }, { mode: "allExcept", ids: ["x"] },
  { mode: "none", ids: [5] }, { mode: "bogus" }, { ids: [] }, { mode: "selected", ids: "a" }, { mode: "selected", ids: [""] }, { mode: "selected", ids: ["*"] }, { mode: "selected", ids: ["a\nb"] },
  { mode: "selected", ids: [rep("a", 200)] }, { mode: "selected", ids: [rep("a", 201)] },  { mode: "selected", ids: ["é", "z", "10", "9", "\u{1F600}", "\uffff"] }, { mode: "selected", extra: 1 }, [], null, "x", 5,
  { mode: "selected", ids: ["a", 5] }, { mode: "selected", ids: ["a\u2028b"] }, { mode: "selected", ids: ["a\u200bb"] },
];
selectors.forEach((value, at) => { record("cleanSelector", [value, "bots.view"], policy.cleanSelector); if (at < 8) record("cleanSelector", [value], policy.cleanSelector); });
for (const length of [500, 501]) record("cleanSelector", [{ mode: "selected", ids: Array.from({ length }, (_, i) => "b" + i) }, "bots.view"], policy.cleanSelector);
const wholes = [
  {}, null, undefined, [], "x", { extra: 1 }, { bots: [] }, { bots: { fly: { mode: "all" } } }, { bots: { view: { mode: "all" }, send: { mode: "selected", ids: ["b", "a"] } } },
  { resources: { wiki: { mode: "selected", ids: ["Projects/A.md", "projects/a.md", "docs"], actions: ["write", "read"] } } },
  { resources: { wiki: { mode: "selected", ids: ["../x"], actions: ["read"] } } }, { resources: { wiki: { mode: "selected", ids: ["a"], actions: ["run"] } } },
  { resources: { chats: { mode: "none", actions: ["read"] } } }, { resources: { chats: { mode: "all", actions: [] } } }, { resources: { chats: { mode: "all" } } }, { resources: { chats: { mode: "all", actions: ["read", "read", "write"] } } },
  { resources: { workflows: { mode: "all", actions: ["run", "read"] } } }, { resources: { stuff: {} } }, { resources: [] }, { resources: { chats: 5 } }, { resources: { chats: { mode: "all", extra: 1 } } },
  { deny: {} }, { deny: [] }, { deny: { extra: 1 } }, { deny: { bots: { b1: ["send", "view"], "*": ["delegate"], b2: ["*", "send"] } } }, { deny: { bots: { b1: [] } } }, { deny: { bots: { b1: ["fly"] } } }, { deny: { bots: [] } },
  { deny: { bots: { "": ["view"] } } }, { deny: { bots: { constructor: ["view"], __proto__: ["send"] } } }, { deny: { resources: { wiki: ["Docs/", "docs/a.md", "*"], chats: ["c1", "c0"], tasks: [] } } }, { deny: { resources: { fake: ["a"] } } },
  { deny: { resources: { wiki: ["..\\x"] } } }, { deny: { resources: [] } },
  { bots: { view: { mode: "all" } }, resources: { projects: { mode: "allExcept", ids: ["p1"], actions: ["write"] } }, deny: { bots: { b: ["send"] } } },
];
wholes.forEach((value, at) => { for (const partial of at < 12 ? [false, true] : [at % 2 === 0]) record("cleanPolicy", [value, partial], (v, flag) => policy.cleanPolicy(v, { partial: flag })); });
const roles = [wholes[8], wholes[9], wholes[wholes.length - 1], { bots: { view: { mode: "selected", ids: ["b1"] }, send: { mode: "all" } }, deny: { bots: { b2: ["view"] }, resources: { chats: ["c9"] } } }, null, {}];
const overrides = [null, {}, { bots: { view: { mode: "none" } } }, { bots: { send: { mode: "allExcept", ids: ["b1"] } }, deny: { bots: { b1: ["send"], b2: ["*"] }, resources: { chats: ["c1", "c9"] } } }, { resources: { chats: { mode: "all", actions: ["read", "write"] } } }, { deny: {} }, { bad: 1 }];
for (const role of roles) for (const own of [overrides[0], overrides[3], overrides[4]]) record("effectivePolicy", [role, own], policy.effectivePolicy);
for (const template of policy.TEMPLATES) record("template", [template.id], (id) => policy.templateOf(id));
record("template", ["xt_other"], (id) => policy.templateOf(id));
const actions = [...Object.keys(policy.ACTIONS), "owner.x", "approval.grant", "team.add", "principal.remove", "settings.write", "admin.thing", "device.pair", "invitation.make", "role.edit", "credential.issue", "chat.delete", "", "constructor", "__proto__", "toString", 5, null, "owner", "owner."];
const contexts = [
  {}, null, "x", { botId: "b1" }, { botId: "b2" }, { botId: "" }, { botId: 5 }, { botId: null }, { botId: "b1", threadPrincipalId: "p1" }, { botId: null, threadPrincipalId: "p1" }, { threadPrincipalId: "p1" }, { botId: "b1", threadPrincipalId: "p2" },
  { id: "c1" }, { id: "c9" }, { id: "" }, { id: 5 }, { id: "Docs/a.md" }, { id: "docs/a.md" }, { id: "Projects/A.md" }, { id: "projects/a.md" }, { id: "p1" }, { id: "p2" }, { id: "docs/x.md" }, { id: "*" }, { id: "unknown" }, { id: "wf" }, { id: "b1" },
];
const decisionTable = [];
const decideTable = { policies: [], contexts: contexts.map(plain), actions: actions.map(plain), decisions: [], cases: [] };
for (const [role, own] of [[roles[2], overrides[0]], [roles[3], overrides[3]], [roles[1], overrides[0]]]) {
  {
    const effective = policy.effectivePolicy(role, own);
    decideTable.policies.push(plain(effective));
    const index = decideTable.policies.length - 1;
    actions.forEach((action, a) => contexts.forEach((ctx, c) => {
      const answer = plain(policy.decide(effective, "p1", action, plain(ctx)));
      const key = JSON.stringify(answer);
      let d = decisionTable.indexOf(key);
      if (d < 0) { decisionTable.push(key); decideTable.decisions.push(answer); d = decisionTable.length - 1; }
      decideTable.cases.push([index, a, c, d]);
    }));
  }
}
write("decide.json", decideTable);
const botIds = [["b1", "b2", "b3", "constructor", ""], [], null, undefined];
for (const role of roles) for (const own of overrides.slice(0, 2)) for (const grant of policy.BOT_GRANTS) for (const ids of botIds.slice(0, 2)) record("botsWith", [role, own, grant, ids], (r, o, g, i) => policy.botsWith(policy.effectivePolicy(r, o), g, i));
write("policy.json", cases.splice(0));

// ── contract ────────────────────────────────────────────────────────────────────────────────────
const U1 = "0b2f5d1e-8a4c-4f3e-9d6b-1c2a3b4c5d6e", U2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", U3 = "AAAAAAAA-BBBB-4CCC-9DDD-EEEEEEEEEEEE";
const key = "key-1";
const meta = { name: "a.txt", mediaType: "text/plain", sizeBytes: 3, sha256: "a".repeat(64) };
const base = { version: 1, idempotencyKey: key };
const commands = [
  { ...base, type: "request", text: "hello" }, { ...base, type: "request", text: "hello", attachments: [meta], choices: [" yes ", "no"] },
  { type: "request", text: "hi", idempotencyKey: key, version: 1.0 }, { ...base, type: "request", text: "hello", extra: 1 }, { ...base, type: "request" }, { ...base, type: "request", text: "" }, { ...base, type: "request", text: "   " },
  { ...base, type: "request", text: rep("x", 65536) }, { ...base, type: "request", text: rep("x", 65537) }, { ...base, type: "request", text: rep("é", 32768) }, { ...base, type: "request", text: rep("é", 32769) },
  { ...base, type: "request", text: rep("\u{1F600}", 16384) }, { ...base, type: "request", text: rep("\u{1F600}", 16385) }, { ...base, type: "request", text: 5 },
  { ...base, type: "request", text: "a", conversationId: U1 }, { ...base, type: "request", text: "a", conversationId: "nope" }, { ...base, type: "request", text: "a", threadId: U3 }, { ...base, type: "request", text: "a", threadId: U1.replace("-4f3e-", "-3f3e-") },
  { ...base, type: "request", text: "a", conversationId: null }, { ...base, type: "request", text: "a", conversationId: U1.replace("9d6b", "7d6b") },
  { ...base, type: "request", text: "a", choices: ["x"] }, { ...base, type: "request", text: "a", choices: ["x", "x"] }, { ...base, type: "request", text: "a", choices: ["x", " x "] }, { ...base, type: "request", text: "a", choices: ["x", ""] }, { ...base, type: "request", text: "a", choices: ["x", "   "] },
  { ...base, type: "request", text: "a", choices: ["x", rep("y", 80)] }, { ...base, type: "request", text: "a", choices: ["x", rep("y", 81)] }, { ...base, type: "request", text: "a", choices: ["x", "y\nz"] }, { ...base, type: "request", text: "a", choices: ["x", "y\u200bz"] },
  { ...base, type: "request", text: "a", choices: ["a", "b", "c", "d", "e", "f"] }, { ...base, type: "request", text: "a", choices: ["a", "b", "c", "d", "e", "f", "g"] }, { ...base, type: "request", text: "a", choices: "ab" }, { ...base, type: "request", text: "a", choices: [1, 2] },
  { ...base, type: "request", text: "a", attachments: [] }, { ...base, type: "request", text: "a", attachments: Array(8).fill(meta) }, { ...base, type: "request", text: "a", attachments: Array(9).fill(meta) }, { ...base, type: "request", text: "a", attachments: null },
  { ...base, type: "request", text: "a", attachments: [{ ...meta, extra: 1 }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, name: "a/b" }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, name: "a\\b" }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, name: ".." }] },
  { ...base, type: "request", text: "a", attachments: [{ ...meta, name: " .. " }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, name: "." }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, name: "" }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, name: " " }] },
  { ...base, type: "request", text: "a", attachments: [{ ...meta, name: rep("n", 255) }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, name: rep("n", 256) }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, name: "a\u0000b" }] },
  { ...base, type: "request", text: "a", attachments: [{ ...meta, mediaType: "text" }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, mediaType: "a/b/c" }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, mediaType: "ä/b" }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, mediaType: "image/svg+xml" }] },
  { ...base, type: "request", text: "a", attachments: [{ ...meta, mediaType: "a/b\n" }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, mediaType: "x".repeat(60) + "/" + "y".repeat(66) }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, mediaType: "x".repeat(60) + "/" + "y".repeat(67) }] },
  { ...base, type: "request", text: "a", attachments: [{ ...meta, sizeBytes: 0 }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, sizeBytes: 26214400 }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, sizeBytes: 26214401 }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, sizeBytes: -1 }] },
  { ...base, type: "request", text: "a", attachments: [{ ...meta, sizeBytes: 1.5 }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, sizeBytes: "3" }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, sizeBytes: 3.0 }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, sha256: rep("A", 64) }] }, { ...base, type: "request", text: "a", attachments: [{ ...meta, sha256: "a".repeat(63) }] },
  { ...base, type: "request", text: "a", attachments: [{ name: "a" }] }, { ...base, type: "request", text: "a", attachments: ["x"] },
  { version: 1, type: "request", text: "a" }, { ...base, idempotencyKey: "" }, { ...base, idempotencyKey: rep("k", 128), type: "request", text: "a" }, { ...base, idempotencyKey: rep("k", 129), type: "request", text: "a" }, { ...base, idempotencyKey: "a b", type: "request", text: "a" },
  { ...base, idempotencyKey: "a\tb", type: "request", text: "a" }, { ...base, idempotencyKey: "a\u00a0b", type: "request", text: "a" }, { ...base, idempotencyKey: "a\u0085b", type: "request", text: "a" }, { ...base, idempotencyKey: "a\ufeffb", type: "request", text: "a" }, { ...base, idempotencyKey: "a\u200bb", type: "request", text: "a" },
  { ...base, idempotencyKey: "é\u{1F600}", type: "request", text: "a" }, { ...base, idempotencyKey: "a\u007fb", type: "request", text: "a" }, { ...base, idempotencyKey: 5, type: "request", text: "a" },
  { ...base, type: "claim", requestId: U1 }, { ...base, type: "claim", requestId: U1, leaseMs: 1000 }, { ...base, type: "claim", requestId: U1, leaseMs: 999 }, { ...base, type: "claim", requestId: U1, leaseMs: 3600000 }, { ...base, type: "claim", requestId: U1, leaseMs: 3600001 },
  { ...base, type: "claim", requestId: U1, leaseMs: 1500.5 }, { ...base, type: "claim", requestId: U1, leaseMs: "1500" }, { ...base, type: "claim", requestId: U1, leaseMs: 2e3 }, { ...base, type: "claim", requestId: U1, leaseMs: null }, { ...base, type: "claim" }, { ...base, type: "claim", requestId: U1, leaseId: U2 },
  { ...base, type: "renew", requestId: U1, leaseId: U2 }, { ...base, type: "renew", requestId: U1 }, { ...base, type: "renew", requestId: U1, leaseId: U2, leaseMs: 5000 }, { ...base, type: "acknowledge", requestId: U1, leaseId: U2 }, { ...base, type: "acknowledge", requestId: U1, leaseId: U2, text: "x" },
  { ...base, type: "progress", requestId: U1, leaseId: U2, text: "50%" }, { ...base, type: "progress", requestId: U1, leaseId: U2 }, { ...base, type: "reply", requestId: U1, leaseId: U2, text: "ok" }, { ...base, type: "reply", requestId: U1, leaseId: U2, text: "ok", attachments: [meta] },
  { ...base, type: "reply", requestId: U1, leaseId: U2 }, { ...base, type: "complete", requestId: U1, leaseId: U2 }, { ...base, type: "complete", requestId: U1, leaseId: U2, text: "done", attachments: [meta] }, { ...base, type: "complete", requestId: U1, leaseId: U2, text: "" },
  { ...base, type: "decline", requestId: U1, leaseId: U2 }, { ...base, type: "fail", requestId: U1, leaseId: U2, text: "no" }, { ...base, type: "decline", requestId: U1, leaseId: U2, text: "x", attachments: [] }, { ...base, type: "cancel", requestId: U1 }, { ...base, type: "cancel", requestId: U1, leaseId: U2 },
  { ...base, type: "other" }, { ...base, type: 5 }, { ...base }, { version: 2, type: "cancel" }, { version: "1", type: "cancel" }, { version: 1, idempotencyKey: key }, {}, [], null, undefined, "x", 1, true, { version: 1.0, type: "cancel", idempotencyKey: key, requestId: U1 },
  { type: "request", version: 1, text: "ordered", idempotencyKey: key, attachments: [{ sha256: "b".repeat(64), sizeBytes: 1, mediaType: "a/b", name: "n" }] },
];
for (const input of commands) record("command", [input ?? null], (v) => contract.command(v));
const callers = [
  { principalId: "p", botId: "b", actor: "external" }, { principalId: "p", botId: "b", actor: "bot" }, { principalId: "p", botId: "b", actor: "bot", origin: { chatId: "c", turnId: "t", unattended: false } },
  { principalId: "p", botId: "b", actor: "bot", origin: { chatId: "c", turnId: "t", unattended: false, extra: 1 } }, { principalId: "p", botId: "b", actor: "bot", origin: null }, { principalId: "p", botId: "b", actor: "bot", origin: { chatId: "c", turnId: "t" } },
  { principalId: "p", botId: "b", actor: "bot", origin: { chatId: "c", turnId: "t", unattended: "no" } }, { principalId: "p", botId: "b", actor: "robot" }, { principalId: "", botId: "b", actor: "bot" }, { principalId: "p q", botId: "b", actor: "bot" },
  { principalId: rep("p", 256), botId: "b", actor: "bot" }, { principalId: rep("p", 257), botId: "b", actor: "bot" }, { principalId: "p", actor: "bot" }, { botId: "b", actor: "bot" }, { principalId: "p", botId: "b" }, { principalId: "p", botId: "b", actor: "bot", extra: 1 },
  [], null, "x", { principalId: "é", botId: "\u{1F600}", actor: "external" }, { actor: "bot", botId: "b", principalId: "p" },
];
for (const input of callers) for (const hostOnly of [false, true]) record("caller", [input ?? null, hostOnly], (v, h) => contract.caller(v, h));
const pages = [{}, { limit: 1 }, { limit: 100 }, { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: "5" }, { limit: null }, { threadId: U1 }, { threadId: "x" }, { threadId: null }, { cursor: null }, { cursor: "abc" }, { cursor: rep("a", 128) }, { cursor: rep("a", 129) }, { cursor: 5 }, { extra: 1 }, [], null, undefined, "x"];
for (const input of pages) { record("page", [input ?? null], (v) => contract.parse(contract.page, v)); record("batch", [input ?? null], (v) => contract.parse(contract.batch, v)); }
write("contract.json", cases.splice(0));

// ── store ───────────────────────────────────────────────────────────────────────────────────────
const DAY = 86_400_000;
const ext = { principalId: "pr1", botId: "bot1", actor: "external" };
const bot = { principalId: "pr1", botId: "bot1", actor: "bot" };
const botFrom = (chat) => ({ ...bot, origin: { chatId: chat, turnId: "turn-" + chat, unattended: false } });
const other = { principalId: "pr2", botId: "bot1", actor: "external" };
const otherBot = { principalId: "pr2", botId: "bot1", actor: "bot" };
const m = (ctx, input) => ({ op: "mutate", ctx, input });
const scenarios = {
  lifecycle: [
    m(ext, { version: 1, idempotencyKey: "k1", type: "request", text: "Please summarise", attachments: [meta], choices: ["a", "b"] }),
    m(ext, { version: 1, idempotencyKey: "k1", type: "request", text: "Please summarise", attachments: [meta], choices: ["a", "b"] }),
    m(ext, { version: 1, idempotencyKey: "k1", type: "request", text: "Something else" }),
    { op: "get", ctx: ext, id: "$REQ1" }, { op: "get", ctx: other, id: "$REQ1" }, { op: "get", ctx: ext, id: "nope" },
    { op: "available", ctx: bot, input: {} }, { op: "available", ctx: ext, input: {} }, { op: "available", ctx: bot, input: { limit: 0 } },
    m(bot, { version: 1, idempotencyKey: "c1", type: "claim", requestId: "$REQ1" }),
    m(bot, { version: 1, idempotencyKey: "c2", type: "claim", requestId: "$REQ1" }),
    { op: "clock", at: 2000 },
    m(ext, { version: 1, idempotencyKey: "c3", type: "claim", requestId: "$REQ1" }),
    m(bot, { version: 1, idempotencyKey: "a1", type: "acknowledge", requestId: "$REQ1", leaseId: "$LEASE9" }),
    { op: "available", ctx: bot, input: {} },
    m(bot, { version: 1, idempotencyKey: "r0", type: "renew", requestId: "$REQ1", leaseId: "$LEASE", leaseMs: 5000 }),
    m(bot, { version: 1, idempotencyKey: "r0b", type: "renew", requestId: "$REQ1", leaseId: "$LEASE", leaseMs: 1000 }),
    m(bot, { version: 1, idempotencyKey: "a2", type: "acknowledge", requestId: "$REQ1", leaseId: "$LEASE" }),
    m(bot, { version: 1, idempotencyKey: "a3", type: "acknowledge", requestId: "$REQ1", leaseId: "$LEASE" }),
    m(bot, { version: 1, idempotencyKey: "p1", type: "progress", requestId: "$REQ1", leaseId: "$LEASE", text: "Working" }),
    m(bot, { version: 1, idempotencyKey: "p2", type: "reply", requestId: "$REQ1", leaseId: "$LEASE", text: "Partial", attachments: [meta] }),
    m(ext, { version: 1, idempotencyKey: "p3", type: "progress", requestId: "$REQ1", leaseId: "$LEASE", text: "Hacking" }),
    m(bot, { version: 1, idempotencyKey: "p4", type: "decline", requestId: "$REQ1", leaseId: "$LEASE" }),
    m(bot, { version: 1, idempotencyKey: "x1", type: "cancel", requestId: "$REQ1" }),
    m(bot, { version: 1, idempotencyKey: "d1", type: "complete", requestId: "$REQ1", leaseId: "$LEASE", text: "All done" }),
    m(bot, { version: 1, idempotencyKey: "d2", type: "complete", requestId: "$REQ1", leaseId: "$LEASE", text: "Again" }),
    m(ext, { version: 1, idempotencyKey: "x2", type: "cancel", requestId: "$REQ1" }),
    { op: "get", ctx: ext, id: "$REQ1" }, { op: "available", ctx: bot, input: {} },
    { op: "read", ctx: ext, input: { limit: 2 } }, { op: "read", ctx: ext, input: { limit: 3, cursor: "$CURSOR" } }, { op: "read", ctx: ext, input: {} }, { op: "read", ctx: ext, input: { cursor: "$CURSOR_LAST" } },
    { op: "read", ctx: ext, input: { cursor: "1.i.0.nothing" } }, { op: "read", ctx: other, input: {} }, { op: "read", ctx: bot, input: { limit: 100 } },
    { op: "read", ctx: ext, input: { threadId: "$THREAD1", limit: 2 } }, { op: "read", ctx: ext, input: { threadId: "$THREAD1", cursor: "$CURSOR_T" } }, { op: "read", ctx: ext, input: { threadId: "$THREAD1", cursor: "$CURSOR" } },
    { op: "read", ctx: ext, input: { cursor: "$CURSOR_T" } }, { op: "read", ctx: ext, input: { threadId: "$THREAD2", cursor: "$CURSOR_T" } }, { op: "read", ctx: ext, input: { cursor: null } },
    { op: "wait", ctx: ext, id: "$REQ1" }, { op: "wait", ctx: bot, id: "$REQ1" }, { op: "pendingResumes", ctx: bot, input: {} }, { op: "pendingResumes", ctx: ext, input: {} },
  ],
  conversations: [
    m(botFrom("chat-1"), { version: 1, idempotencyKey: "k1", type: "request", text: "from chat one" }),
    m(botFrom("chat-1"), { version: 1, idempotencyKey: "k2", type: "request", text: "again chat one" }),
    m(botFrom("chat-2"), { version: 1, idempotencyKey: "k3", type: "request", text: "chat two" }),
    m(bot, { version: 1, idempotencyKey: "k4", type: "request", text: "no chat" }),
    m(bot, { version: 1, idempotencyKey: "k5", type: "request", text: "no chat either" }),
    m(botFrom("chat-1"), { version: 1, idempotencyKey: "k6", type: "request", text: "in thread", threadId: "$THREAD1" }),
    m(botFrom("chat-2"), { version: 1, idempotencyKey: "k7", type: "request", text: "wrong chat", threadId: "$THREAD1" }),
    m(botFrom("chat-2"), { version: 1, idempotencyKey: "k8", type: "request", text: "wrong chat", conversationId: "$CONV1" }),
    m(bot, { version: 1, idempotencyKey: "k9", type: "request", text: "no chat to a chat", conversationId: "$CONV1" }),
    m(ext, { version: 1, idempotencyKey: "k10", type: "request", text: "outsider", conversationId: "$CONV1" }),
    m(ext, { version: 1, idempotencyKey: "k11", type: "request", text: "outsider", threadId: "$THREAD1" }),
    m(other, { version: 1, idempotencyKey: "k12", type: "request", text: "other scope", threadId: "$THREAD1" }),
    m(ext, { version: 1, idempotencyKey: "k13", type: "request", text: "outsider new" }),
    { op: "available", ctx: ext, input: {} }, { op: "available", ctx: bot, input: {} }, { op: "available", ctx: ext, input: { limit: 2 } },
    { op: "wait", ctx: bot, id: "$REQ1" }, { op: "wait", ctx: bot, id: "$REQ2" },
    { op: "removeConversation", ctx: bot, id: "$CONV1" }, { op: "removeConversation", ctx: ext, id: "$CONV1" }, { op: "removeConversation", ctx: bot, id: "$CONV1" }, { op: "removeConversation", ctx: bot, id: "nope" },
    m(bot, { version: 1, idempotencyKey: "k14", type: "request", text: "after removal", conversationId: "$CONV1" }),
    { op: "read", ctx: bot, input: {} }, { op: "read", ctx: bot, input: { cursor: "$CURSOR" } },
  ],
  resumes: [
    m(botFrom("chat-1"), { version: 1, idempotencyKey: "r1", type: "request", text: "ask outside" }),
    m(botFrom("chat-1"), { version: 1, idempotencyKey: "r2", type: "request", text: "ask again", threadId: "$THREAD1" }),
    m(ext, { version: 1, idempotencyKey: "c1", type: "claim", requestId: "$REQ1" }),
    m(ext, { version: 1, idempotencyKey: "c2", type: "claim", requestId: "$REQ2" }),
    m(ext, { version: 1, idempotencyKey: "a1", type: "acknowledge", requestId: "$REQ1", leaseId: "$LEASE1" }),
    m(ext, { version: 1, idempotencyKey: "p1", type: "reply", requestId: "$REQ1", leaseId: "$LEASE1", text: "Reply one" }),
    m(ext, { version: 1, idempotencyKey: "a2", type: "acknowledge", requestId: "$REQ2", leaseId: "$LEASE2" }),
    m(ext, { version: 1, idempotencyKey: "p2", type: "progress", requestId: "$REQ2", leaseId: "$LEASE2", text: "Progress two" }),
    { op: "pendingResumes", ctx: bot, input: {} }, { op: "pendingResumes", ctx: bot, input: { limit: 1 } }, { op: "pendingResumes", ctx: ext, input: {} },
    { op: "markResumed", ctx: bot, id: "$EVENT_P1" }, { op: "markResumed", ctx: bot, id: "$EVENT_P1" }, { op: "markResumed", ctx: ext, id: "$EVENT_P1" }, { op: "markResumed", ctx: bot, id: "$EVENT_P2" }, { op: "markResumed", ctx: bot, id: "nope" },
    { op: "pendingResumes", ctx: bot, input: {} },
    { op: "discardResume", ctx: bot, id: "$EVENT_P1" }, { op: "discardResume", ctx: ext, id: "$EVENT_P1" },
    m(ext, { version: 1, idempotencyKey: "d1", type: "complete", requestId: "$REQ1", leaseId: "$LEASE1", text: "Done one" }),
    m(ext, { version: 1, idempotencyKey: "d2", type: "complete", requestId: "$REQ2", leaseId: "$LEASE2", attachments: [meta] }),
    { op: "pendingResumes", ctx: bot, input: {} },
    { op: "discardResume", ctx: bot, id: "$EVENT_D1" }, { op: "pendingResumes", ctx: bot, input: {} },
    { op: "cleanup", ctx: bot, input: {} }, { op: "clock", at: 40 * DAY }, { op: "cleanup", ctx: bot, input: {} }, { op: "cleanup", ctx: ext, input: {} }, { op: "cleanup", ctx: bot, input: { limit: 0 } },
    { op: "pendingResumes", ctx: bot, input: {} }, { op: "markResumed", ctx: bot, id: "$EVENT_D2" }, { op: "cleanup", ctx: bot, input: {} },
    { op: "get", ctx: bot, id: "$REQ1" }, { op: "get", ctx: bot, id: "$REQ2" },
    { op: "read", ctx: bot, input: { cursor: "$CURSOR_OLD" } }, { op: "read", ctx: bot, input: {} },
    m(botFrom("chat-1"), { version: 1, idempotencyKey: "r1", type: "request", text: "ask outside" }),
  ],
  expiry: [
    m(ext, { version: 1, idempotencyKey: "k1", type: "request", text: "one" }),
    m(bot, { version: 1, idempotencyKey: "c1", type: "claim", requestId: "$REQ1", leaseMs: 1000 }),
    { op: "clock", at: 500 }, { op: "available", ctx: bot, input: {} },
    m(bot, { version: 1, idempotencyKey: "c2", type: "claim", requestId: "$REQ1" }),
    m(bot, { version: 1, idempotencyKey: "r1", type: "renew", requestId: "$REQ1", leaseId: "$LEASE1", leaseMs: 5000 }),
    m(bot, { version: 1, idempotencyKey: "r2", type: "renew", requestId: "$REQ1", leaseId: "$LEASE1", leaseMs: 2000 }),
    { op: "clock", at: 3000 }, { op: "available", ctx: bot, input: {} },
    m(bot, { version: 1, idempotencyKey: "a1", type: "acknowledge", requestId: "$REQ1", leaseId: "$LEASE1" }),
    { op: "clock", at: 7000 }, { op: "available", ctx: bot, input: {} },
    m(bot, { version: 1, idempotencyKey: "a2", type: "acknowledge", requestId: "$REQ1", leaseId: "$LEASE1" }),
    m(bot, { version: 1, idempotencyKey: "c3", type: "claim", requestId: "$REQ1", leaseMs: 60000 }),
    m(bot, { version: 1, idempotencyKey: "a3", type: "acknowledge", requestId: "$REQ1", leaseId: "$LEASE1" }),
    m(bot, { version: 1, idempotencyKey: "a4", type: "acknowledge", requestId: "$REQ1", leaseId: "$LEASE" }),
    m(bot, { version: 1, idempotencyKey: "f1", type: "fail", requestId: "$REQ1", leaseId: "$LEASE", text: "Could not" }),
    m(ext, { version: 1, idempotencyKey: "k2", type: "request", text: "two" }),
    m(bot, { version: 1, idempotencyKey: "c4", type: "claim", requestId: "$REQ2" }),
    m(bot, { version: 1, idempotencyKey: "d1", type: "decline", requestId: "$REQ2", leaseId: "$LEASE", text: "No thanks" }),
    m(ext, { version: 1, idempotencyKey: "k3", type: "request", text: "three" }),
    m(ext, { version: 1, idempotencyKey: "x1", type: "cancel", requestId: "$REQ3" }),
    m(ext, { version: 1, idempotencyKey: "k4", type: "request", text: "four" }),
    m(bot, { version: 1, idempotencyKey: "c5", type: "claim", requestId: "$REQ4" }),
    m(ext, { version: 1, idempotencyKey: "x2", type: "cancel", requestId: "$REQ4" }),
    { op: "read", ctx: ext, input: { limit: 100 } },
  ],
  retire: [
    m(ext, { version: 1, idempotencyKey: "k1", type: "request", text: "one" }),
    m(ext, { version: 1, idempotencyKey: "k2", type: "request", text: "two" }),
    m(bot, { version: 1, idempotencyKey: "k3", type: "request", text: "three" }),
    m(bot, { version: 1, idempotencyKey: "c1", type: "claim", requestId: "$REQ2" }),
    m(bot, { version: 1, idempotencyKey: "a1", type: "acknowledge", requestId: "$REQ2", leaseId: "$LEASE1" }),
    { op: "retireInbound", ctx: bot, id: "$REQ1" }, { op: "retireInbound", ctx: bot, id: "$REQ1" }, { op: "retireInbound", ctx: bot, id: "$REQ2" }, { op: "retireInbound", ctx: bot, id: "$REQ3" }, { op: "retireInbound", ctx: ext, id: "$REQ3" }, { op: "retireInbound", ctx: bot, id: "nope" },
    { op: "get", ctx: bot, id: "$REQ1" }, { op: "get", ctx: bot, id: "$REQ2" },
    m(ext, { version: 1, idempotencyKey: "c2", type: "claim", requestId: "$REQ3" }),
    m(ext, { version: 1, idempotencyKey: "m1", type: "claim", requestId: "$REQ3" }),
    { op: "endRemote", ctx: bot, id: "$REQ3", lease: "$LEASE2", outcome: "rejected" }, { op: "endRemote", ctx: ext, id: "$REQ3", lease: "$LEASE2", outcome: "bogus" },
    { op: "endRemote", ctx: ext, id: "$REQ3", lease: "$LEASE1", outcome: "rejected" }, { op: "endRemote", ctx: ext, id: "$REQ3", lease: "nope", outcome: "rejected" }, { op: "endRemote", ctx: ext, id: "$REQ3", lease: "$LEASE2", outcome: "rejected" }, { op: "endRemote", ctx: ext, id: "$REQ3", lease: "$LEASE2", outcome: "rejected" },
    { op: "get", ctx: ext, id: "$REQ3" },
    m(bot, { version: 1, idempotencyKey: "k4", type: "request", text: "four" }),
    m(ext, { version: 1, idempotencyKey: "c3", type: "claim", requestId: "$REQ4" }),
    { op: "endRemote", ctx: ext, id: "$REQ4", lease: "$LEASE3", outcome: "canceled", failRecord: true }, { op: "get", ctx: ext, id: "$REQ4" },
    { op: "endRemote", ctx: ext, id: "$REQ4", lease: "$LEASE3", outcome: "canceled" }, { op: "get", ctx: ext, id: "$REQ4" }, { op: "read", ctx: ext, input: {} },
  ],
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
// Runs the steps against the real store. Ids the store makes are random, so the golden file names each one by
// the order it first shows up ("uuid#1"), and the steps name them the same way.
function runScenario(steps) {
  const dir = mkdtempSync(join(tmpdir(), "inbox-golden-"));
  const BASE = 1_000_000;
  let clock = BASE;
  const store = new InboxStore(join(dir, "inbox.db"), { now: () => clock });
  const token = new Map();
  const names = new Map();
  const normalize = (text) => text.replace(UUID, (id) => {
    if (!token.has(id)) token.set(id, "uuid#" + (token.size + 1));
    return token.get(id);
  });
  const resolve = (value) => JSON.parse(JSON.stringify(value ?? null), (_, v) => (typeof v === "string" ? v.replace(/\$([A-Z_]+[0-9]*)/g, (all, name) => names.get(name) ?? all) : v));
  const out = [];
  for (const raw of steps) {
    const step = resolve(raw);
    const entry = { step: JSON.parse(normalize(JSON.stringify(step))) };
    if (step.op === "clock") { clock = BASE + step.at; out.push(entry); continue; }
    const { ctx, input } = step;
    try {
      let value;
      switch (step.op) {
        case "mutate": value = store.mutate(ctx, input); break;
        case "get": value = store.get(ctx, step.id); break;
        case "available": value = store.available(ctx, input); break;
        case "wait": value = store.wait(ctx, step.id); break;
        case "read": value = store.read(ctx, input); break;
        case "pendingResumes": value = store.pendingResumes(ctx, input); break;
        case "markResumed": value = store.markResumed(ctx, step.id) ?? null; break;
        case "discardResume": value = store.discardResume(ctx, step.id) ?? null; break;
        case "retireInbound": value = store.retireInbound(ctx, step.id); break;
        case "cleanup": value = store.cleanup(ctx, input); break;
        case "removeConversation": value = store.removeConversation(ctx, step.id) ?? null; break;
        case "endRemote": value = store.endRemote(ctx, step.id, step.lease, step.outcome, () => { if (step.failRecord) throw new Error("record failed"); }); break;
        default: throw new Error("unknown op " + step.op);
      }
      entry.ok = JSON.parse(normalize(JSON.stringify(value ?? null)));
      learn(names, raw, value);
    } catch (error) {
      entry.error = { code: error.code ?? null, message: normalize(String(error.message)) };
    }
    out.push(entry);
  }
  store.close();
  rmSync(dir, { recursive: true, force: true });
  return out;
}

// What later steps call what earlier steps made: REQn is the nth request, THREADn and CONVn its thread and conversation,
// LEASEn the nth lease, EVENT_Pk and EVENT_Dk the events of the commands with the keys "pk" and "dk".
function learn(names, step, value) {
  const set = (name, id) => { if (id) names.set(name, id); };
  if (step.op === "mutate" && value?.requestId) {
    const type = step.input.type;
    if (type === "request") {
      const n = [...names.keys()].filter((k) => /^REQ\d+$/.test(k)).length + 1;
      set("REQ" + n, value.requestId); set("THREAD" + n, value.threadId); set("CONV" + n, value.conversationId);
      if (n === 1) { set("THREAD", value.threadId); set("CONV", value.conversationId); }
    }
    if (value.leaseId) { const n = [...names.keys()].filter((k) => /^LEASE\d+$/.test(k)).length + 1; set("LEASE" + n, value.leaseId); set("LEASE", value.leaseId); }
    const key = step.input.idempotencyKey;
    if (/^[pd]\d$/.test(key)) set("EVENT_" + key.toUpperCase(), value.eventId);
  }
  if (step.op === "read" && value?.cursor) {
    if (step.input.threadId) { if (!names.has("CURSOR_T")) names.set("CURSOR_T", value.cursor); }
    else { if (!names.has("CURSOR")) names.set("CURSOR", value.cursor); names.set("CURSOR_LAST", value.cursor); }
    if (!names.has("CURSOR_OLD")) names.set("CURSOR_OLD", value.cursor);
  }
}
const all = {};
for (const [name, steps] of Object.entries(scenarios)) all[name] = runScenario(steps);
write("store.json", all);

// ── the API: operations and their tools ─────────────────────────────────────────────────────────
// The tools list is data the MCP server shows as it is; Rust embeds it (src/inbox_tools.json).
writeFileSync(join(here, "../src/inbox_tools.json"), JSON.stringify(inboxApi.tools));
// An API that says what it was asked, so the checks and the order of fields show.
const echo = (call) => (...args) => ({ call, args: args.map((arg) => (arg instanceof Uint8Array ? { bytes: Buffer.from(arg).toString("hex") } : arg)) });
const api = {
  bots: echo("bots"), read: echo("read"), available: (...args) => [echo("available")(...args)], get: echo("get"), mutate: echo("mutate"),
  upload: (_botId, bytes) => ({ sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length }),
  attachment: (...args) => ({ bytes: Buffer.from("hi"), name: "n.txt", mediaType: "text/plain", args }),
};
const botArgs = { botId: "bot1" };
const ids = { requestId: U1, leaseId: U2, eventId: U1, attachmentId: U2 };
const operationCases = [];
for (const name of ["bots", "read", "available", "get", "upload", "attachment", "request", "claim", "renew", "acknowledge", "progress", "reply", "complete", "decline", "fail", "cancel", "other", "", "constructor"]) {
  const bodies = [
    {}, botArgs, { ...botArgs, extra: 1 }, { botId: "" }, { botId: 5 }, { botId: "a b" }, { ...botArgs, ...ids }, { ...botArgs, requestId: "no" }, { ...botArgs, limit: 5 }, { ...botArgs, limit: 0 }, { ...botArgs, limit: 101 }, { ...botArgs, cursor: null }, { ...botArgs, cursor: "x" },
    { ...botArgs, threadId: U1 }, { ...botArgs, base64: "" }, { ...botArgs, base64: "aGk=" }, { ...botArgs, base64: "aGk" }, { ...botArgs, base64: "aGl=" }, { ...botArgs, base64: "a GU=" }, { ...botArgs, base64: "AAAA", extra: 1 }, { ...botArgs, base64: 5 },
    { ...botArgs, ...ids, text: "x" }, { ...botArgs, ...ids, text: "x", idempotencyKey: "k", version: 1 }, { ...botArgs, idempotencyKey: "k", version: 1, text: "hello", ...ids }, { ...botArgs, idempotencyKey: "k", version: 1, text: "hello" },
    { ...botArgs, idempotencyKey: "k", version: 1, text: "hello", attachments: [meta] }, { ...botArgs, idempotencyKey: "k", version: 1, ...ids, leaseMs: 5000 }, { ...botArgs, idempotencyKey: "k", version: 1, requestId: U1 }, { ...botArgs, idempotencyKey: "k", version: 2, requestId: U1 },
    { ...botArgs, idempotencyKey: "k", version: 1, requestId: U1, type: "cancel" }, { idempotencyKey: "k", version: 1, requestId: U1 }, null, [], "x",
    { ...botArgs, idempotencyKey: "k", version: 1, requestId: U1, leaseId: U2, text: "hello" }, { ...botArgs, idempotencyKey: "k", version: 1, requestId: U1, leaseId: U2, text: "hello", attachments: [meta] },
    { ...botArgs, idempotencyKey: "k", version: 1, requestId: U1, leaseId: U2, text: "hello", leaseMs: 5000 }, { ...botArgs, idempotencyKey: "k", version: 1, requestId: U1, leaseId: U2 },
  ];
  const commands = ["request", "claim", "renew", "acknowledge", "progress", "reply", "complete", "decline", "fail", "cancel", "bots", "read", "available", "get", "upload", "attachment"];
  const own = commands.indexOf(name);
  for (const body of ["other", "", "constructor"].includes(name) ? bodies.slice(0, 3) : own < 0 ? bodies : bodies.filter((_, at) => at < 12 || (at + own) % 2 === 0)) {
    const args = plain(body);
    try { operationCases.push({ name, args, ok: compact(plain(inboxApi.invoke(api, name, expand(args)))) }); }
    catch (error) { operationCases.push({ name, args, ...failure(error) }); }
  }
}
write("operations.json", operationCases);
const failures = [new contract.InboxError("CLAIMED", "x"), new contract.InboxError("NOT_FOUND", "x"), new contract.InboxError("FORBIDDEN", "x"), Object.assign(new Error("busy"), { errcode: 5 }), Object.assign(new Error("busy"), { errcode: 6 }),
  Object.assign(new Error("again"), { code: "EAGAIN" }), new Error("other"), null];
const failureCases = [];
{
  const { ExternalAgentError } = await load("external-agents/principals.mjs");
  for (const error of [...failures, new ExternalAgentError("bad", "BAD_REQUEST"), new ExternalAgentError("no", "REVOKED"), new ExternalAgentError("no")]) {
    const quiet = console.error; console.error = () => {};
    const out = inboxApi.failure(error);
    console.error = quiet;
    failureCases.push({ kind: error instanceof contract.InboxError ? "inbox" : error instanceof ExternalAgentError ? "agent" : "other", code: error?.code ?? null, errcode: error?.errcode ?? null, message: String(error?.message ?? ""), out });
  }
}
write("failures.json", failureCases);

// ── MCP ─────────────────────────────────────────────────────────────────────────────────────────
const mcpCases = [];
const init = (params, extra = {}) => ({ jsonrpc: "2.0", id: 1, method: "initialize", params, ...extra });
const goodInit = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } };
const rpc = (method, params, id = 7) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const bodies = [
  [rpc("ping"), undefined], [rpc("ping"), "2025-11-25"], [rpc("ping"), "2025-06-18"], [rpc("ping"), "2025-03-26"], [rpc("ping"), "2024-11-05"], [rpc("ping"), ""], [rpc("ping"), "latest"],
  [{ jsonrpc: "2.0", method: "notifications/initialized" }], [{ jsonrpc: "2.0", method: "notifications/initialized", params: {} }], [{ jsonrpc: "2.0", method: "x", params: { _meta: { progressToken: 3 } } }], [{ jsonrpc: "2.0", method: "x", params: { _meta: { progressToken: null } } }],
  [{ jsonrpc: "2.0", method: "x", params: [] }], [{ jsonrpc: "2.0", method: "x", params: null }], [{ jsonrpc: "2.0", method: "x", extra: 1 }], [{ jsonrpc: "2.0", method: 5 }], [{ jsonrpc: "1.0", method: "x" }], [{ method: "x" }],
  [rpc("ping", {}, "abc")], [rpc("ping", {}, 1.5)], [rpc("ping", {}, null)], [rpc("ping", {}, true)], [rpc("ping", {}, 9007199254740993)], [rpc("ping", {}, 2.0)], [rpc("ping", {}, 0)], [rpc("ping", {}, -4)], [rpc("ping", { _meta: { progressToken: "t" } })], [rpc("ping", { _meta: [] })],
  [rpc("ping", { _meta: { "io.modelcontextprotocol/related-task": { taskId: 5 } } })], [rpc("ping", { _meta: { "io.modelcontextprotocol/related-task": { taskId: "x" } } })], [rpc("ping", "x")], [rpc("ping", null)], [{ ...rpc("ping"), extra: 1 }], [{ ...rpc("ping"), result: {} }],
  [rpc("nope")], [rpc("")], [rpc(5)], [{ jsonrpc: "2.0", id: 1 }], [{}], [[]], [null], ["x"], [5],
  [init(goodInit)], [init({ ...goodInit, protocolVersion: "2024-11-05" })], [init({ ...goodInit, protocolVersion: "2025-11-25" })], [init({ ...goodInit, protocolVersion: 5 })], [init({ ...goodInit, capabilities: undefined })], [init({ ...goodInit, capabilities: null })], [init({ ...goodInit, capabilities: [] })],
  [init({ ...goodInit, clientInfo: { name: "c" } })], [init({ ...goodInit, clientInfo: { version: "1" } })], [init({ ...goodInit, clientInfo: { name: "c", version: "1", title: "t", description: "d", websiteUrl: "u", icons: [{ src: "s", mimeType: "m", sizes: ["1x1"], theme: "dark" }] } })],
  [init({ ...goodInit, clientInfo: { name: "c", version: "1", icons: [{ src: "s", theme: "red" }] } })], [init({ ...goodInit, clientInfo: { name: "c", version: "1", icons: [{ mimeType: "m" }] } })], [init({ ...goodInit, clientInfo: { name: "c", version: "1", icons: "x" } })], [init({ ...goodInit, clientInfo: { name: "c", version: 1 } })], [init({ ...goodInit, clientInfo: { name: "c", version: "1", extra: 1 } })],
  [init({ ...goodInit, clientInfo: undefined })], [init({ ...goodInit, capabilities: { experimental: { a: {} } } })], [init({ ...goodInit, capabilities: { experimental: { a: 1 } } })], [init({ ...goodInit, capabilities: { experimental: [] } })], [init({ ...goodInit, capabilities: { sampling: {} } })], [init({ ...goodInit, capabilities: { sampling: { context: {}, tools: {} } } })],
  [init({ ...goodInit, capabilities: { sampling: { context: 5 } } })], [init({ ...goodInit, capabilities: { elicitation: {} } })], [init({ ...goodInit, capabilities: { elicitation: { form: {} } } })], [init({ ...goodInit, capabilities: { elicitation: { form: { applyDefaults: true }, url: {} } } })],
  [init({ ...goodInit, capabilities: { elicitation: { form: { applyDefaults: "yes" } } } })], [init({ ...goodInit, capabilities: { elicitation: { url: 5 } } })], [init({ ...goodInit, capabilities: { elicitation: { other: 1 } } })], [init({ ...goodInit, capabilities: { elicitation: [] } })], [init({ ...goodInit, capabilities: { elicitation: null } })], [init({ ...goodInit, capabilities: { elicitation: 5 } })],
  [init({ ...goodInit, capabilities: { roots: {} } })], [init({ ...goodInit, capabilities: { roots: { listChanged: true } } })], [init({ ...goodInit, capabilities: { roots: { listChanged: 1 } } })], [init({ ...goodInit, capabilities: { tasks: {} } })], [init({ ...goodInit, capabilities: { tasks: { list: {}, cancel: {}, requests: { sampling: { createMessage: {} }, elicitation: { create: {} } } } } })],
  [init({ ...goodInit, capabilities: { tasks: { list: 1 } } })], [init({ ...goodInit, capabilities: { tasks: { requests: { sampling: { createMessage: 1 } } } } })], [init({ ...goodInit, capabilities: { tasks: { requests: 5 } } })], [init({ ...goodInit, capabilities: { extensions: { x: {} } } })], [init({ ...goodInit, capabilities: { extensions: { x: [] } } })], [init({ ...goodInit, capabilities: { unknown: 1 } })],
  [init({ ...goodInit, _meta: { progressToken: 1 } })], [init({ ...goodInit, _meta: 5 })], [init({ ...goodInit, extra: 1 })], [init(undefined)], [init(null)],
  [rpc("tools/list")], [rpc("tools/list", {})], [rpc("tools/call", { name: "inbox_bots" })], [rpc("tools/call", { name: "inbox_bots", arguments: {} })], [rpc("tools/call", { name: "inbox_bots", arguments: { extra: 1 } })], [rpc("tools/call", { name: "inbox_bots", arguments: null })], [rpc("tools/call", { name: "inbox_bots", arguments: [] })],
  [rpc("tools/call", { name: "nope" })], [rpc("tools/call", { name: "bots" })], [rpc("tools/call", { name: 5 })], [rpc("tools/call", {})], [rpc("tools/call")], [rpc("tools/call", { name: "inbox_bots", task: {} })], [rpc("tools/call", { name: "inbox_bots", task: { ttl: 5 } })], [rpc("tools/call", { name: "inbox_bots", task: { ttl: "5" } })], [rpc("tools/call", { name: "inbox_bots", task: 5 })],
  [rpc("tools/call", { name: "inbox_read", arguments: { botId: "b1" } })], [rpc("tools/call", { name: "inbox_read", arguments: { botId: "b1", limit: 500 } })], [rpc("tools/call", { name: "inbox_get", arguments: { botId: "b1", requestId: U1 } })], [rpc("tools/call", { name: "inbox_cancel", arguments: { botId: "b1", version: 1, idempotencyKey: "k", requestId: U1 } })],
  [rpc("tools/call", { name: "inbox_bots", _meta: { progressToken: 2 } }, 2.0)], [rpc("tools/call", { name: "inbox_upload", arguments: { botId: "b1", base64: "aGk=" } })], [rpc("tools/call", { name: "inbox_upload", arguments: { botId: "b1", base64: "aGk" } })],
  [rpc("resources/list")], [rpc("prompts/list")], [rpc("tools/call", { name: "inbox_bots" }, "id-1")],
];
for (const [body, version] of bodies) {
  const response = { statusCode: 200, headersSent: false, writeHead(code) { this.statusCode = code; return { end() {} }; } };
  const request = { headers: { ...(version === undefined ? {} : { "mcp-protocol-version": version }) } };
  const quiet = console.error; console.error = () => {};
  const value = mcpModule.mcp({ api, body: expand(plain(body ?? null)), request, response });
  console.error = quiet;
  mcpCases.push({ body: plain(body ?? null), version: version ?? null, status: response.statusCode, ...(value === undefined ? {} : { out: compact(plain(value)) }) });
}
write("mcp.json", mcpCases);

// ── external-work: the pure helpers ─────────────────────────────────────────────────────────────
const work = await load("external-work.mjs");
const workCases = [];
const note = (fn, args, call) => {
  const copy = plain(args);
  try { const value = call(...expand(plain(args))); workCases.push({ fn, args: copy, ...(value === undefined ? {} : { ok: compact(plain(value)) }) }); }
  catch (error) { workCases.push({ fn, args: copy, ...failure(error) }); }
};
for (const state of ["completed", "failed", "cancelled", "rejected", "declined", "submitted", "working", "input-required", "", "constructor"]) note("isTerminal", [state], work.isTerminalExternalState);
for (const actor of [{ kind: "external", id: "p1" }, { kind: "external", id: " " }, { kind: "external", id: 5 }, { kind: "bot", id: "b" }, null, "external:p1", [], { kind: "external" }]) note("isActor", [actor], work.isExternalActor);
for (const by of [{ kind: "external", id: " p1 " }, "external:p1", "external: p1 ", "external:", "external:  ", "p1", "EXTERNAL:p1", null, 5, {}, { kind: "external", id: "" }]) note("parseByRef", [by], work.parseExternalByRef);
note("byRef", ["p1"], work.externalByRef);
const lineages = [null, undefined, "x", 5, [], {}, { depth: 3 }, { depth: 0 }, { depth: -1 }, { depth: 1.5 }, { depth: "2" }, { depth: 7, workflows: ["a", " a ", "b", "", 5, "a"], tasks: ["t1"], actors: ["x", "x"] },
  { workflows: "a" }, { tasks: { 0: "a" } }, { workflows: Array.from({ length: 40 }, (_, i) => "w" + i) }, { tasks: Array.from({ length: 33 }, (_, i) => "t" + (i % 33)) }];
for (const lineage of lineages) note("normalizeLineage", [lineage], work.normalizeLineage);
for (const lineage of [null, {}, { depth: 2, workflows: ["a"], tasks: ["t"], actors: ["x"] }, { depth: 1, workflows: Array.from({ length: 32 }, (_, i) => "w" + i) }])
  for (const hop of [{}, { wfId: "a", taskId: "t", actor: "x" }, { wfId: "new", taskId: "t2", actor: "y" }, { wfId: "", taskId: null }])
    note("advanceLineage", [lineage, hop], work.advanceLineage);
const assigned = (kind, id) => ({ assignee: { kind, id } });
const tasks = [null, {}, { externalHops: 8 }, { externalHops: 7 }, { externalHops: "9" }, { externalHops: "x" }, { externalHops: null }, { externalLineage: { depth: 8 } }, { externalLineage: { depth: 7 } }, assigned("external", "p1"), assigned("external", "p2"), { externalAttribution: { agentId: "p1" } }, { externalAttribution: { agentId: "p2" } }, { assignees: [{ kind: "external", id: "p1" }] }, { assignee: "external:p1" }];
for (const task of tasks) for (const role of ["review", "work"]) note("checkTaskCycle", [task, "p1", role], work.checkTaskExternalCycle);
for (const task of [null, {}, { externalLineage: { workflows: ["w1"] } }, { externalLineage: { workflows: ["w2"], depth: 8 } }, { externalLineage: { depth: 7 } }]) note("checkWorkflowTriggerCycle", ["w1", task], work.checkWorkflowTriggerCycle);
for (const run of [null, {}, { lineage: { depth: 8 } }, { lineage: { tasks: ["t1"] } }]) for (const action of ["move", "assign", "comment"].slice(0, run && run.lineage?.tasks ? 3 : 2)) for (const task of ["t1", "t2", null]) note("checkWorkflowOutputCycle", [run, task, action], work.checkWorkflowOutputTaskCycle);
const promptBodies = ["do it", "  padded  ", "", null, undefined, 5, rep("é", 40000), rep("x", 59990), rep("x", 60000), rep("x", 60001), rep("\u{1F600}", 16000), rep("a\u{1F600}", 20000), rep("line\n", 13000)];
for (const name of ["Pip", "  Pip  ", "", null, undefined, "Ünï"]) for (const body of promptBodies.slice(0, 5)) note("formatPrompt", [name, body], work.formatExternalPrompt);
for (const body of promptBodies.slice(5)) note("formatPrompt", ["Pip", body], work.formatExternalPrompt);
const mentions = ["@Pip hello", "@pip, hello", "@PIP: do", "@Pipette hello", "@Pip", "  @Pip  ", "@Pip\nnext", "hello @Pip", "@Pip!!hi", "@Pip...hi", "@Pip -hi", "@Pip\u00a0hi", "@Pip_x", "@Pip.", "", "   ", null, 5, {}, "@Pip ,;: - x", "@Pip\u3000x"];
mentions.forEach((text, at) => { for (const bot of at < 4 ? ["Pip", "", null, "pip"] : ["Pip"]) note("stripMention", [text, bot], work.stripLeadingMention); });
const verdicts = ["approved", "@Pip approved", "{\"decision\":\"approved\",\"note\":\"ok\"}", "{\"verdict\":\"Changes Requested\",\"feedback\":\"fix\"}", "{\"decision\":\" LGTM \"}", "{\"decision\":\"maybe\"}", "{\"decision\":5}", "{\"decision\":\"fail\",\"reason\":null}", "{\"decision\":\"pass\",\"note\":5}", "{not json", "[1]", "{}", "{\"verdict\":\"reject\",\"comment\":\"c\"}",
  "verdict: approved", "Verdict: Approved - looks fine", "decision: request changes: tests\nmore text", "Decision : rejected\nbecause", "intro\nverdict: pass\nafter", "verdict: passing", "verdict: approvedx", "verdict:fail.", "verdict: fail\u2014 no", "VERDICT: LGTM", "verdict: lgtm", "I approve", "", "   ", null, "approved\nverdict: fail", "@Pip {\"decision\":\"approve\"}", "@Pip verdict: changes_requested - x"];
verdicts.forEach((text, at) => { for (const bot of at < 4 || at > 28 ? ["Pip", ""] : ["Pip"]) note("parseVerdict", [text, bot], work.parseExternalReviewVerdict); });
write("work.json", workCases);
// ── the address check an outside agent's address goes through ──────────────────────────────────
const { isPrivateAddress } = await load("linkpreview.mjs");
const { isIP } = await import("node:net");
const addresses = ["127.0.0.1", "10.0.0.1", "172.15.0.1", "172.16.0.1", "172.31.255.255", "172.32.0.1", "192.168.1.1", "192.167.1.1", "169.254.1.1", "100.64.0.1", "100.63.0.1", "100.127.255.255", "100.128.0.1", "0.0.0.0", "0.1.2.3", "8.8.8.8", "1.1.1.1", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", "192.0.0.1", "192.0.2.1", "198.18.0.1", "198.19.255.255", "198.20.0.1", "198.51.100.1", "203.0.113.9", "93.184.216.34",
  "::", "::1", "::2", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "::ffff:7f00:1", "::ffff:808:808", "64:ff9b::808:808", "2002::1", "2001:db8::1", "2001:4860:4860::8888", "2606:4700::1111", "fc00::1", "fd12::1", "fe80::1", "fe80::1%en0", "febf::1", "fec0::1", "ff02::1", "[::1]", "localhost", "example.com", "", "256.1.1.1", "1.2.3", "1.2.3.4.5", " 8.8.8.8", "0x7f.1", "2130706433", "::ffff:0:1"];
write("net.json", addresses.map((address) => ({ address, ip: isIP(address), private: isPrivateAddress(address) })));
// ── the webhook destinations the operator chose ────────────────────────────────────────────────
const { webhookDelivery } = await load("external-agents/webhooks.mjs");
const agent = (n) => "agent_" + String(n).repeat(32);
const raws = [undefined, "", "{}", "[]", "null", "5", "not json", JSON.stringify({ [agent(1)]: "https://hooks.example.com/in" }), JSON.stringify({ [agent(1)]: "https://hooks.example.com/in?x=1" }), JSON.stringify({ [agent(1)]: "https://hooks.example.com/in#f" }),
  JSON.stringify({ [agent(1)]: "https://hooks.example.com:8443/in" }), JSON.stringify({ [agent(1)]: "https://hooks.example.com:443/in" }), JSON.stringify({ [agent(1)]: "https://u:p@hooks.example.com/in" }), JSON.stringify({ [agent(1)]: "http://hooks.example.com/in" }), JSON.stringify({ [agent(1)]: "https://localhost/in" }),
  JSON.stringify({ [agent(1)]: "https://nodots/in" }), JSON.stringify({ [agent(1)]: "https://10.0.0.1/in" }), JSON.stringify({ [agent(1)]: "https://[::1]/in" }), JSON.stringify({ [agent(1)]: "https://printer.local/in" }), JSON.stringify({ [agent(1)]: "https://printer.local./in" }), JSON.stringify({ [agent(1)]: "https://a.INTERNAL/in" }), JSON.stringify({ [agent(1)]: "https://a.lan/in" }),
  JSON.stringify({ [agent(1)]: "https://hooks.example.com/in", [agent(2)]: "https://Other.Example.com/Path/../x" }), JSON.stringify({ [agent(1)]: "https://hooks.example.com/in", bad: "https://x.example.com/" }), JSON.stringify({ [agent(1)]: "https://hooks.example.com/in", [agent(2)]: 5 }),
  JSON.stringify({ [agent("A")]: "https://hooks.example.com/in" }), JSON.stringify({ "agent_1": "https://hooks.example.com/in" }), JSON.stringify({ [agent(3)]: "https://münchen.example.com/ü" }), JSON.stringify({ [agent(3)]: "not a url" }), JSON.stringify({ [agent(3)]: "https://1.2.3.4.example.com/" }), JSON.stringify({ [agent(3)]: "https://123/" })];
const webhookCases = [];
for (const raw of raws) {
  if (raw === undefined) delete process.env.BOTKINS_EXTERNAL_WEBHOOKS; else process.env.BOTKINS_EXTERNAL_WEBHOOKS = raw;
  const quiet = console.error; console.error = () => {};
  const targets = webhookDelivery({ webhooks: {} }).targets;
  console.error = quiet;
  webhookCases.push({ raw: raw ?? null, targets: [...targets].map(([id, target]) => [id, target.url.href, target.fingerprint]) });
}
delete process.env.BOTKINS_EXTERNAL_WEBHOOKS;
write("webhooks.json", webhookCases);
const http = await import(join(here, "http.mjs"));
const results = await http.run(load);
write("http.json", http.STEPS.map((step, at) => ({ step, result: results[at] })));
console.log("policy+contract+store+api+http written");
