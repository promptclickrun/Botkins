import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { mod, record, save } from "../lib.mjs";

const NOW = Date.UTC(2026, 11, 21, 18, 0);
const DAY = 86_400_000;
const bigRefs = Array.from({ length: 12 }, (_, i) => "ev-" + i);
const INPUTS = {
  plain: { id: "trc_01", runId: "run-1", at: NOW - 3600_000, wakeReason: "signals", outcome: "alerted", sweep: false, sources: [{ tool: "local:memory", evidenceId: "memory-1" }, { tool: "web_fetch", evidenceId: "live-1", url: "https://example.com/a?token=1#x" }],
    candidates: [{ id: "cand_1", refs: ["memory-1", "live-1", "nope"], status: "selected", title: "Dentist visit at https://example.com/x today", body: "Leave by 8:30", verification: { status: "verified", evidenceId: "live-1", pending: false, rechecked: true } }],
    filters: [{ name: "dedupe", result: "pass" }, { name: "hard_silence", result: "pass" }], delivery: { to: "chat", chatId: "chat-1" } },
  second: { id: "trc_02", runId: "run-2", at: NOW - 2 * 3600_000, wakeReason: "manual", outcome: "silent", candidates: [{ id: "cand_2", status: "deduped", filter: "dedupe", refs: [] }], filters: [{ name: "dedupe", result: "drop", count: 1 }, { name: "bogus", result: "drop" }, { name: "freshness", result: "defer", reason: "unverified" }] },
  feed: { id: "trc_03", runId: "run-3", at: NOW - 5 * DAY, wakeReason: "sweep", outcome: "alerted", delivery: { to: "feed", itemId: "item-9", chatId: "bad id!" }, candidates: [{ id: "c3", status: "weird", filter: "ranking", reason: "RULE_MATCH", detailCode: "invalid_json", replyLength: 12, stopReason: "length", auditDropped: true, repair: "record_path", refIssue: "uncited_evidence_id" }] },
  old: { id: "trc_04", runId: "run-4", at: NOW - 40 * DAY, outcome: "alerted" },
  member: { id: "trc_05", runId: "run-5", at: NOW - 3600_000, person: "ana", outcome: "silent", candidates: [{ id: "x", title: "Private" }] },
  deferred1: { id: "trc_06", at: NOW - 600_000, person: "owner", outcome: "deferred", wakeReason: "check", filters: [{ name: "quiet_hours", result: "defer" }], firstSkip: true },
  deferred2: { id: "trc_07", at: NOW - 500_000, outcome: "deferred", wakeReason: "check", filters: [{ name: "quiet_hours", result: "defer" }], firstSkip: true },
  deferred3: { id: "trc_08", at: NOW - 400_000, outcome: "deferred", wakeReason: "check", filters: [{ name: "busy", result: "defer" }], firstSkip: true },
  junk: { id: "trc_09", at: "bad", wakeReason: "nonsense", outcome: "nonsense", sources: [null, 5, { tool: "bad tool!", evidenceId: "a" }, { tool: "t", evidenceId: "e", url: "ftp://x" }], candidates: ["x", { id: "" }, { id: "c", refs: bigRefs, verification: { status: "nope", evidenceId: "zzz", pending: "yes" } }], filters: [null, { name: "run", result: "silenced", count: 2.0, stage: "term", detailCode: "empty_reply", replyLength: 5, stopReason: "weird" }, { name: "run", count: -1, stage: "x" }], delivery: { to: "mail" } },
  many: { id: "trc_10", runId: "run-10", at: NOW - 1000, outcome: "failed", sources: Array.from({ length: 70 }, (_, i) => ({ tool: "t" + i, evidenceId: "ev-" + i })), candidates: Array.from({ length: 15 }, (_, i) => ({ id: "c" + i, status: "held", refs: ["ev-" + i, "ev-" + (i + 1)] })), filters: Array.from({ length: 30 }, () => ({ name: "run", result: "pass" })) },
  secret: { id: "trc_11", runId: "run-11", at: NOW - 900_000, outcome: "alerted", candidates: [{ id: "c", title: "Use key sk-abcdefghijklmnopqrstuvwxyz123456 now", body: "my password is hunter22" }, { id: "d", title: "At 12 Main Street, Springfield", body: "A  spaced \n text" }] },
  text: { id: "trc_12", runId: "run-12", at: NOW - 800_000, wakeReason: "geofence", outcome: "silenced", sweep: true, filters: [{ name: "hard_silence", result: "drop", stage: "model", reason: "model_match" }] },
};
const QUERIES = [{}, { runId: "run-1" }, { runId: "trc_02" }, { itemId: "item-9" }, { cardId: "item-9" }, { chatId: "chat-1" }, { outcome: "silent" }, { query: "dentist" }, { topic: "Dedupe drop" }, { query: "nothing here" }, { date: "2026-12-21" }, { since: "2026-12-21T17:30:00Z" }, { until: NOW - 3 * 3600_000 }, { limit: 1 }, { limit: 100 }, { limit: 0 }, { limit: 1.5 }, { since: "bad" }, { query: "card words" }];

const capInput = (i) => ({ ...INPUTS.many, id: "trc_big" + i, runId: "run-big" + i, at: NOW - (40 - i) * 60_000, candidates: INPUTS.many.candidates.map((c) => ({ ...c, title: "T".repeat(110) + i, body: "B".repeat(230) })) });

async function scenario(list, t, name, ops) {
  const dir = mkdtempSync(join(tmpdir(), "traces-"));
  const ws = { dir, bot(id) { if (!["bot-1", "bot-2"].includes(id)) throw new Error("Unknown bot"); }, state: { bots: [{ id: "bot-1" }, { id: "bot-2" }] },
    board: { items: [{ id: "item-9", botId: "bot-1", proactiveRunId: "run-3", title: "Card words here", summary: "and more" }] }, spaces: { get: () => null } };
  const out = [];
  for (const op of ops) {
    try {
      let r;
      const now = op.now ?? NOW;
      if (op.op === "append") r = t.appendTrace(ws, op.bot ?? "bot-1", JSON.parse(JSON.stringify(typeof op.input === "string" ? INPUTS[op.input] : op.input)), now);
      else if (op.op === "read") r = t.readTraces(ws, op.bot ?? "bot-1", { now, ...(op.person !== undefined && { person: op.person }) });
      else if (op.op === "query") r = t.queryTraces(ws, op.bot ?? "bot-1", op.query, now);
      else if (op.op === "find") r = t.findTrace(ws, op.bot ?? "bot-1", op.runId, now);
      else if (op.op === "prune") r = t.pruneTraces(ws, op.bot ?? "bot-1", now);
      else if (op.op === "pruneAll") r = t.pruneAllTraces(ws, now);
      else if (op.op === "retained") r = t.readRetainedTracesRaw(ws, op.bot ?? "bot-1", now);
      else if (op.op === "rawWrite") { t.writeTracesRaw(ws, op.bot ?? "bot-1", op.fill ? "x".repeat(op.fill) : op.text); r = null; }
      else if (op.op === "cap") { for (let i = 0; i < op.n; i++) t.appendTrace(ws, "bot-1", capInput(i), now); r = null; }
      else if (op.op === "raw") r = t.readTracesRaw(ws, op.bot ?? "bot-1");
      else if (op.op === "rawFile") { mkdirSync(join(dir, "memory", op.bot), { recursive: true }); writeFileSync(join(dir, "memory", op.bot, "traces.jsonl"), op.text); r = null; }
      else if (op.op === "link") { mkdirSync(join(dir, "memory", op.bot), { recursive: true }); writeFileSync(join(dir, "elsewhere"), "{}"); symlinkSync(join(dir, "elsewhere"), join(dir, "memory", op.bot, "traces.jsonl")); r = null; }
      out.push({ r: op.quiet || r === undefined ? null : JSON.parse(JSON.stringify(r)) });
    } catch (error) {
      out.push({ err: String(error?.message ?? error) });
    }
  }
  const files = {};
  for (const bot of ["bot-1", "bot-2"]) { const p = join(dir, "memory", bot, "traces.jsonl"); if (existsSync(p)) { try { const text = readFileSync(p, "utf8"); files[bot] = text.length < 3000 ? text : { bytes: Buffer.byteLength(text), lines: text.split("\n").length, digest: createHash("sha256").update(text).digest("hex").slice(0, 20) }; } catch { files[bot] = null; } } }
  rmSync(dir, { recursive: true, force: true });
  list.push({ f: "scenario", a: [{ name, ops }], r: { out, files } });
}

export default async function () {
  const t = await mod("proactive-traces.mjs");
  const list = [];
  const all = Object.values(INPUTS);
  const nameOf = (input) => Object.keys(INPUTS).find((key) => INPUTS[key] === input);
  const appendAll = (inputs, bot = "bot-1", quiet = false) => inputs.map((input) => ({ op: "append", bot, input: nameOf(input) ?? input, ...(quiet && { quiet }) }));
  await scenario(list, t, "append-read", [...appendAll(all.slice(0, 4)), { op: "read" }, { op: "read", person: null }, { op: "read", person: "ana" }, { op: "raw" }]);
  await scenario(list, t, "member-and-junk", [...appendAll([INPUTS.member, INPUTS.junk, INPUTS.many, INPUTS.secret, INPUTS.text]), { op: "read" }, { op: "read", person: "ana" }, { op: "raw" }]);
  await scenario(list, t, "skip-dedupe", [...appendAll([INPUTS.deferred1, INPUTS.deferred2, INPUTS.deferred3, INPUTS.plain, INPUTS.plain]), { op: "read" }]);
  for (const [i, query] of QUERIES.entries()) await scenario(list, t, "query-" + i, [...appendAll(all.slice(0, 4).concat([INPUTS.secret, INPUTS.text]), "bot-1", true), { op: "query", query }, ...(i < 2 ? [{ op: "find", runId: "run-3" }, { op: "find", runId: "trc_02" }, { op: "find", runId: "" }] : [])]);
  await scenario(list, t, "unknown-bot", [{ op: "append", bot: "nope", input: "plain" }, { op: "read", bot: "nope" }, { op: "append", bot: "../x", input: "plain" }]);
  await scenario(list, t, "prune", [...appendAll(all.slice(0, 4)), { op: "prune", now: NOW + 26 * DAY }, { op: "read", now: NOW + 26 * DAY }, { op: "prune", now: NOW + 60 * DAY }, { op: "raw" }, { op: "pruneAll", now: NOW + 60 * DAY }]);
  await scenario(list, t, "retained", [...appendAll([INPUTS.plain, INPUTS.member, INPUTS.feed]), { op: "retained" }]);
  await scenario(list, t, "raw-edge", [{ op: "rawFile", bot: "bot-1", text: "garbage\n{\"kind\":\"trace\"}\n" + JSON.stringify({ kind: "trace", id: "t1", observedAt: new Date(NOW - 1000).toISOString(), bots: ["bot-1"], outcome: "alerted", runId: "r", sources: [{ tool: "a", evidenceId: "b" }] }) + "\n\n" }, { op: "read" }, { op: "raw" }, { op: "rawWrite", text: "" }, { op: "raw" }, { op: "rawWrite", fill: 1024 * 1024 + 1 }]);
  await scenario(list, t, "link", [{ op: "link", bot: "bot-1" }, { op: "raw" }, { op: "append", input: "plain" }, { op: "rawWrite", text: "a" }]);
  await scenario(list, t, "cap", [{ op: "cap", n: 40 }, { op: "raw", quiet: true }]);
  // Stand-alone helpers
  const urls = ["https://user:pw@example.com/a/b?q=1#f", "http://example.com", "ftp://example.com", "javascript:alert(1)", "not a url", "", 5, null, "https://example.com/" + "x".repeat(600), " https://EXAMPLE.com:8080/Path ", "https://example.com/é ü?x"];
  for (const u of urls) record(list, "safeFetchedUrl", [u], () => t.safeFetchedUrl(u));
  const results = [null, {}, { isError: true, url: "https://a.com" }, { ok: false }, { error: "x", url: "https://a.com" }, { fetchedUrl: "https://a.com/f" }, { fetched: true, finalUrl: "https://a.com/final", url: "https://a.com/u" }, { status: 200, url: "https://a.com/u" }, { status: "200", url: "https://a.com/u" }, "text", { url: "https://a.com/u" }];
  const tools = ["web_fetch", "WEB_FETCH", "mcp__web__fetch_url", "search", "x__http_get", "my_read_url", "fetch", "", "read_url_now", "server__fetch"];
  for (const tool of tools) for (const result of results.slice(0, 4).concat([results[9], results[10]])) for (const args of [null, { url: "https://b.com/p?x=1" }, { uri: "https://b.com/u" }, { url: "ftp://b" }, "str"]) record(list, "extractFetchedUrl", [tool, args, result], () => t.extractFetchedUrl(tool, args, result));
  for (const result of results) record(list, "extractFetchedUrl", ["search", { url: "https://b.com" }, result], () => t.extractFetchedUrl("search", { url: "https://b.com" }, result));
  const previews = ["", "plain text", "See https://example.com/x?y=1 and ftp://host/a b", "key sk-abcdefghijklmnopqrstuvwxyz123456", "my password is hunter22", "lives at 12 Main Street", "a\n\n b\t c", "x".repeat(5000), "ünï  cødé  ", 5, null];
  for (const p of previews) for (const max of [4000, 20]) record(list, "tracePreview", [p, max], () => t.tracePreview(p, max));
  record(list, "makeUlid", [NOW], () => { const id = t.makeUlid(NOW); return { len: id.length, prefix: id.slice(0, 10), ok: /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) }; });
  record(list, "makeUlid", [-5], () => { const id = t.makeUlid(-5); return { len: id.length, prefix: id.slice(0, 10), ok: /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) }; });
  record(list, "makeUlid", [1e15], () => { const id = t.makeUlid(1e15); return { len: id.length, prefix: id.slice(0, 10), ok: /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) }; });
  for (const input of all) record(list, "buildTraceRecord", ["bot-1", input], () => t.buildTraceRecord("bot-1", input, NOW));
  const rawLines = [all[0], all[1], all[2], all[3], all[4]].map((i) => JSON.stringify(t.buildTraceRecord("bot-1", i, i.at && typeof i.at === "number" ? i.at : NOW))).join("\n") + "\n";
  for (const local of [true, false]) record(list, "sanitizeTracesRaw", [rawLines, local], () => t.sanitizeTracesRaw("bot-1", rawLines, NOW, { local }));
  record(list, "sanitizeTracesRaw", [rawLines, "map"], () => t.sanitizeTracesRaw("bot-1", rawLines, NOW, { local: true, chatIdMap: new Map([["chat-1", "chat-new"]]), runIdMap: new Map([["run-1", "run-new"]]) }));
  record(list, "sanitizeTracesRaw", ["", true], () => t.sanitizeTracesRaw("bot-1", "", NOW, { local: true }));
  list.unshift({ f: "sets", a: [{ inputs: INPUTS, cap: Array.from({ length: 40 }, (_, i) => capInput(i)).slice(0, 0) }], r: null });
  save("traces", list, 10);
}
