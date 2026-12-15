import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createBashToolDefinition, createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  AUTO_COMPACT_DEFAULT_KEEP_PCT,
  AUTO_COMPACT_DEFAULT_TRIGGER_PCT,
  CLEARED_MARKER,
  compactionSettingsForWindow,
  microCompactionOptionsForWindow,
  planMicroCompaction,
} from "../desktop/providers/botkins/micro-compaction.mjs";
import {
  AUTO_COMPACT_PERCENT_DEFAULT,
  changeSettings,
  COMPACT_KEEP_PERCENT_DEFAULT,
  defaultSettings,
} from "../desktop/preferences.mjs";
import {
  BASH_DEFAULT_MAX_BYTES,
  BASH_DEFAULT_MAX_LINES,
  BASH_HARD_MAX_BYTES,
  capBashOutput,
  capBotkinsRead,
  capBotkinsShell,
  harnessRead,
  READ_DEFAULT_MAX_BYTES,
  READ_DEFAULT_MAX_LINES,
  READ_HARD_MAX_BYTES,
} from "../desktop/providers/botkins/output-caps.mjs";
import { harnessShell } from "../desktop/providers/botkins/shell.mjs";
import { SessionPool } from "../desktop/providers/botkins/legacy/pool.mjs";
import { LegacySession } from "../desktop/providers/botkins/legacy/runtime.mjs";

function makeProjected(entries) {
  return entries.map((e, i) => ({
    sourceEntry: { id: `e${i}`, type: "message" },
    messages: [e],
  }));
}

function makeToolPair(id, name, args, resultText) {
  return [
    { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
    { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: resultText }] },
  ];
}

test("compactionSettingsForWindow defaults to 50% trigger / 20% retention floor and honors custom user percentages", () => {
  assert.equal(AUTO_COMPACT_DEFAULT_TRIGGER_PCT, 50);
  assert.equal(AUTO_COMPACT_DEFAULT_KEEP_PCT, 20);

  // Default 50% trigger, 20% retention floor on 1M window.
  const big = compactionSettingsForWindow(1_000_000);
  assert.equal(1_000_000 - big.reserveTokens, 500_000);
  assert.equal(big.keepRecentTokens, 200_000);

  // Custom 65% trigger, 25% floor on 200k window.
  const custom = compactionSettingsForWindow(200_000, { triggerPercent: 65, keepPercent: 25 });
  assert.equal(200_000 - custom.reserveTokens, 130_000);
  assert.equal(custom.keepRecentTokens, 50_000);

  // Small window respects 16,384 reserve floor.
  const small = compactionSettingsForWindow(64_000, { triggerPercent: 90, keepPercent: 20 });
  assert.equal(small.reserveTokens, 16_384);
  assert.equal(small.keepRecentTokens, 12_800);

  // Micro-compaction options scale with window and trigger/keep percents.
  const micro = microCompactionOptionsForWindow(1_000_000, { triggerPercent: 50, keepPercent: 20 });
  assert.ok(micro.triggerTokens > 150_000 && micro.triggerTokens < 500_000);
  assert.ok(micro.targetTokens >= 100_000 && micro.targetTokens < micro.triggerTokens);
});

test("autoCompactPercent and compactKeepPercent preferences validate range and maintain >=10% gap", () => {
  assert.equal(defaultSettings.autoCompactPercent, AUTO_COMPACT_PERCENT_DEFAULT);
  assert.equal(defaultSettings.compactKeepPercent, COMPACT_KEEP_PERCENT_DEFAULT);
  assert.equal(defaultSettings.autoCompactPercent, 50);
  assert.equal(defaultSettings.compactKeepPercent, 20);

  const raised = changeSettings(defaultSettings, { autoCompactPercent: 70, compactKeepPercent: 30 });
  assert.equal(raised.autoCompactPercent, 70);
  assert.equal(raised.compactKeepPercent, 30);

  // Lowering trigger below keep+10 automatically clamps keep down to trigger-10.
  const lowered = changeSettings(raised, { autoCompactPercent: 35 });
  assert.equal(lowered.autoCompactPercent, 35);
  assert.equal(lowered.compactKeepPercent, 25);

  // Raising keep within 10% of current trigger throws cleanly.
  assert.throws(() => changeSettings(lowered, { compactKeepPercent: 30 }), /at least 10% below/);
  assert.throws(() => changeSettings(defaultSettings, { autoCompactPercent: 10 }), /25% to 95%/);
  assert.throws(() => changeSettings(defaultSettings, { compactKeepPercent: 60 }), /5% to 50%/);
});

test("planMicroCompaction does nothing while cache is warm and under triggerTokens (preserves prompt cache)", () => {
  const pairs = [];
  for (let i = 0; i < 12; i++) {
    pairs.push(...makeToolPair(`c${i}`, "read", { path: `/repo/file${i}.mjs` }, "x".repeat(4000)));
  }
  const plan = planMicroCompaction({
    contextEntries: makeProjected([{ role: "user", content: "go" }, ...pairs]),
    lastUsageTokens: 60_000,
    idleMs: 10_000,
    cacheRetention: "short",
    turnsSinceLastSweep: 50,
  });
  assert.equal(plan.drafts.length, 0);
  assert.equal(plan.reason, null);
});

test("planMicroCompaction sweeps old tool results and superseded duplicate reads in one batch when over triggerTokens", () => {
  const pairs = [];
  // Read same file twice early, plus 10 large bash outputs, plus 6 recent results that must be protected.
  pairs.push(...makeToolPair("r1", "read", { path: "/repo/tasks.mjs", offset: 1, limit: 200 }, "A".repeat(12_000)));
  pairs.push(...makeToolPair("r2", "read", { path: "/repo/tasks.mjs", offset: 1, limit: 200 }, "B".repeat(12_000)));
  for (let i = 0; i < 10; i++) {
    pairs.push(...makeToolPair(`b${i}`, "bash", { command: `npm test -- suite${i}` }, "L".repeat(20_000)));
  }
  for (let i = 0; i < 6; i++) {
    pairs.push(...makeToolPair(`recent${i}`, "read", { path: `/repo/recent${i}.mjs` }, "R".repeat(8_000)));
  }
  const entries = makeProjected([{ role: "user", content: "work" }, ...pairs]);

  const plan = planMicroCompaction({
    contextEntries: entries,
    lastUsageTokens: 200_000,
    idleMs: 2_000,
    cacheRetention: "short",
    turnsSinceLastSweep: 20,
  });

  assert.equal(plan.reason, "threshold");
  assert.ok(plan.drafts.length >= 6);
  assert.ok(plan.reclaimedTokens > 50_000);

  // First draft is the superseded duplicate read and mentions the file path.
  assert.match(plan.drafts[0].replacement.content[0].text, new RegExp(`^\\${CLEARED_MARKER}read output \\(/repo/tasks\\.mjs`));
  assert.match(plan.drafts[0].replacement.content[0].text, /Superseded by a newer read/);

  // Protected recent 6 tool results must never be touched.
  const recentIds = new Set(entries.slice(-12).filter((e) => e.messages[0].role === "toolResult").map((e) => e.sourceEntry.id));
  for (const draft of plan.drafts) {
    assert.equal(recentIds.has(draft.targetId), false, "protected recent tool result was pruned");
  }
});

test("planMicroCompaction sweeps for free when idle exceeds cache TTL and respects long cacheRetention", () => {
  const pairs = [];
  for (let i = 0; i < 10; i++) {
    pairs.push(...makeToolPair(`b${i}`, "bash", { command: `echo ${i}` }, "Z".repeat(4_000)));
  }
  const entries = makeProjected([{ role: "user", content: "hi" }, ...pairs]);

  // 10 minutes idle: cold for short cache (5m TTL), still warm for long cache (60m TTL).
  const shortPlan = planMicroCompaction({
    contextEntries: entries,
    lastUsageTokens: 40_000,
    idleMs: 10 * 60 * 1000,
    cacheRetention: "short",
    turnsSinceLastSweep: 1,
  });
  assert.equal(shortPlan.reason, "cache_cold");
  assert.equal(shortPlan.drafts.length, 4); // 10 - 6 protected

  const longPlan = planMicroCompaction({
    contextEntries: entries,
    lastUsageTokens: 40_000,
    idleMs: 10 * 60 * 1000,
    cacheRetention: "long",
    turnsSinceLastSweep: 1,
  });
  assert.equal(longPlan.drafts.length, 0);
});

test("planMicroCompaction respects cooldown between warm-cache sweeps and skips already-cleared entries", () => {
  const pairs = [
    ...makeToolPair("c0", "read", { path: "/a.mjs" }, `${CLEARED_MARKER}read output (/a.mjs): ~3,000 tokens cleared.]`),
    ...Array.from({ length: 10 }, (_, i) => makeToolPair(`c${i + 1}`, "bash", { command: `cmd${i}` }, "Q".repeat(20_000))).flat(),
  ];
  const entries = makeProjected([{ role: "user", content: "go" }, ...pairs]);

  const cooled = planMicroCompaction({
    contextEntries: entries,
    lastUsageTokens: 210_000,
    idleMs: 1_000,
    turnsSinceLastSweep: 3,
  });
  assert.equal(cooled.drafts.length, 0);

  const ready = planMicroCompaction({
    contextEntries: entries,
    lastUsageTokens: 210_000,
    idleMs: 1_000,
    turnsSinceLastSweep: 20,
  });
  const alreadyId = entries[2].sourceEntry.id;
  assert.equal(ready.drafts.some((d) => d.targetId === alreadyId), false);
});

test("harnessRead defaults to 500 lines / 20 KB, gives clean offset continuation, and allows larger slices via maxBytes/limit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-read-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "big.txt");
  const lines = Array.from({ length: 800 }, (_, i) => `line-${String(i + 1).padStart(4, "0")}: ${"abcdefghij".repeat(6)}`);
  writeFileSync(file, lines.join("\n"));

  const readTool = harnessRead(createReadToolDefinition(dir));

  // Default read caps at <= 20 KB (~280 lines here) and provides exact next offset.
  const def = await readTool.execute("r1", { path: file }, undefined, undefined, { cwd: dir });
  const defText = def.content[0].text;
  assert.ok(Buffer.byteLength(defText, "utf8") < READ_DEFAULT_MAX_BYTES + 400);
  assert.match(defText, /Use offset=\d+ to continue/);
  assert.match(defText, /maxBytes/);

  // Larger chunk via explicit maxBytes + limit works up to 50 KB.
  const big = await readTool.execute("r2", { path: file, offset: 1, limit: 700, maxBytes: READ_HARD_MAX_BYTES }, undefined, undefined, { cwd: dir });
  const bigText = big.content[0].text;
  assert.ok(Buffer.byteLength(bigText, "utf8") > READ_DEFAULT_MAX_BYTES * 1.8);
  assert.ok(Buffer.byteLength(bigText, "utf8") <= READ_HARD_MAX_BYTES + 400);
  assert.equal(READ_DEFAULT_MAX_LINES, 500);
});

test("harnessShell defaults to 500 lines / 20 KB, saves complete output to a readable spill file, and supports maxBytes escape hatch", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-bash-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const bashTool = harnessShell(createBashToolDefinition(dir, { exposeSessionEnvironment: false }), dir);
  // Generate ~36 KB of output (600 lines * ~60 bytes) — over our 20 KB cap, under Pi's 50 KB cap.
  const cmd = `node -e 'for (let i = 1; i <= 600; i++) console.log("row-" + String(i).padStart(4, "0") + " " + "x".repeat(50))'`;
  const res = await bashTool.execute("b1", { command: cmd }, undefined, undefined, { cwd: dir });
  const text = res.content[0].text;
  assert.ok(Buffer.byteLength(text, "utf8") < BASH_DEFAULT_MAX_BYTES + 500);
  assert.match(text, /row-0600/);
  assert.doesNotMatch(text, /row-0001/);
  assert.match(text, /Full output saved to /);
  const spillPath = res.details?.fullOutputPath;
  assert.ok(spillPath && existsSync(spillPath));
  t.after(() => rmSync(join(spillPath, ".."), { recursive: true, force: true }));
  const full = readFileSync(spillPath, "utf8");
  assert.match(full, /row-0001/);
  assert.match(full, /row-0600/);

  // Explicit maxBytes=50KB returns the full ~36 KB directly without truncation.
  const big = await bashTool.execute("b2", { command: cmd, maxBytes: BASH_HARD_MAX_BYTES }, undefined, undefined, { cwd: dir });
  assert.match(big.content[0].text, /row-0001/);
  assert.match(big.content[0].text, /row-0600/);
  assert.equal(BASH_DEFAULT_MAX_LINES, 500);

  // Non-zero exit code preserves exit suffix after the spill notice.
  const fakeErr = capBashOutput({ content: [{ type: "text", text: "y\n".repeat(600) + "\n\nCommand exited with code 2" }], isError: true });
  assert.match(fakeErr.content[0].text, /Full output saved to /);
  assert.match(fakeErr.content[0].text, /Command exited with code 2$/);
  if (fakeErr.details?.fullOutputPath) rmSync(join(fakeErr.details.fullOutputPath, ".."), { recursive: true, force: true });
});

test("LegacySession executes live micro-compaction context_edit sweeps and reclaims context on subsequent turns", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-micro-e2e-"));
  const files = [];
  for (let i = 0; i < 8; i++) {
    const f = join(dir, `f${i}.txt`);
    writeFileSync(f, `FILE_${i}_START\n` + "a".repeat(2_000) + `\nFILE_${i}_END\n`);
    files.push(f);
  }
  const faux = createFauxCore({ provider: "offline", models: [{ id: "one", contextWindow: 1_000_000 }], tokensPerSecond: 100000 });
  class TestProvider extends SessionPool {
    createSession(spec) { return new LegacySession(this, spec); }
  }
  const provider = new TestProvider({
    dataDir: dir,
    toolsFor: () => ({ tools: [], names: [] }),
    mcpFor: () => ({}),
    gateFor: () => ({ prompt: (p) => ({ prompt: p }), sessionStart() {}, agentStop() {}, errorOccurred() {}, before: () => true, after: () => null }),
  });
  t.after(async () => { await provider.stop(); rmSync(dir, { recursive: true, force: true }); });
  const spec = {
    sessionId: "chat-micro",
    folder: dir,
    sourcesOnly: false,
    coding: true,
    model: { model: "one", source: "offline" },
    cacheRetention: "short",
    compaction: { triggerPercent: 40, keepPercent: 15 },
    inference: { providers: [{ name: "offline", config: { baseUrl: "https://invalid.invalid", apiKey: "test", api: faux.api, models: faux.models, streamSimple: faux.streamSimple } }] },
  };
  const session = await provider.openSession(spec);
  await session.warm();

  // Verify user's custom 40% trigger / 15% retention floor applied on the 1M model.
  const compactCfg = session.agentSession.settingsManager.getCompactionSettings(session.agentSession.model);
  assert.equal(1_000_000 - compactCfg.reserveTokens, 400_000);
  assert.equal(compactCfg.keepRecentTokens, 150_000);

  // Verify read tool is wrapped with our 20 KB default cap and maxBytes parameter.
  const readDef = session.agentSession.getToolDefinition("read");
  assert.ok(readDef.parameters.properties.maxBytes);

  // Drive a real tool loop reading 15 files (each 48 KB via maxBytes=50 KB, total ~720 KB = ~205k estimated tokens,
  // crossing the 200k micro-compaction trigger derived from 40% of 1M) including duplicate reads of f0.txt.
  const responses = [];
  const readOrder = [0, 0, 1, 2, 3, 4, 5, 6, 7, 1, 2, 3, 4, 5, 6];
  for (let i = 0; i < readOrder.length; i++) {
    const filePath = files[readOrder[i]];
    const line = `FILE_${readOrder[i]}_${i}: ${"x".repeat(90)}\n`;
    writeFileSync(filePath, line.repeat(480)); // ~48 KB per file
    responses.push(fauxAssistantMessage(fauxToolCall("read", { path: filePath, limit: 500, maxBytes: READ_HARD_MAX_BYTES }), { stopReason: "toolUse" }));
  }
  let seenMessages = null;
  responses.push((ctx) => {
    seenMessages = ctx.messages;
    return fauxAssistantMessage("done");
  });
  faux.setResponses(responses);
  assert.deepEqual(await session.send({ prompt: "Read the files" }), { text: "done" });

  assert.ok(seenMessages, "final model call saw context messages");
  const toolResults = seenMessages.filter((m) => m.role === "toolResult");
  assert.equal(toolResults.length, readOrder.length);
  const clearedCount = toolResults.filter((m) => m.content?.[0]?.text?.startsWith(CLEARED_MARKER)).length;
  assert.ok(clearedCount >= 4, `expected at least 4 old toolResults micro-compacted, got ${clearedCount}`);
  // The newest 6 tool results must stay intact.
  for (const recent of toolResults.slice(-6)) {
    assert.equal(recent.content?.[0]?.text?.startsWith(CLEARED_MARKER), false, "recent toolResult must remain intact");
  }
  // Verify the context_edit entries were persisted to the session JSONL branch.
  const branch = session.agentSession.sessionManager.getBranch();
  assert.ok(branch.some((e) => e.type === "context_edit"), "context_edit persisted to session branch");
});

test("a session opened again for its chat takes up where it was: no second batch at once, and a long pause is still a cold cache", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-micro-resume-"));
  const faux = createFauxCore({ provider: "offline", models: [{ id: "one", contextWindow: 1_000_000 }], tokensPerSecond: 100000 });
  class TestProvider extends SessionPool {
    createSession(spec) { return new LegacySession(this, spec); }
  }
  const provider = new TestProvider({
    dataDir: dir,
    toolsFor: () => ({ tools: [], names: [] }),
    mcpFor: () => ({}),
    gateFor: () => ({ prompt: (p) => ({ prompt: p }), sessionStart() {}, agentStop() {}, errorOccurred() {}, before: () => true, after: () => null }),
  });
  t.after(async () => { await provider.stop(); rmSync(dir, { recursive: true, force: true }); });
  const spec = (id, over = {}) => ({
    sessionId: id, folder: dir, sourcesOnly: false, coding: true, model: { model: "one", source: "offline" }, cacheRetention: "short",
    compaction: { triggerPercent: 40, keepPercent: 15 },
    inference: { providers: [{ name: "offline", config: { baseUrl: "https://invalid.invalid", apiKey: "test", api: faux.api, models: faux.models, streamSimple: faux.streamSimple } }] },
    ...over,
  });
  let made = 0;
  /** One turn that reads `count` new 48 KB files; resolves with the tool results the model saw at its end. */
  const readTurn = async (session, count) => {
    const responses = [];
    for (let i = 0; i < count; i++) {
      const file = join(dir, "r" + made++ + ".txt");
      writeFileSync(file, ("LINE " + made + ": " + "x".repeat(90) + "\n").repeat(480));
      responses.push(fauxAssistantMessage(fauxToolCall("read", { path: file, limit: 500, maxBytes: READ_HARD_MAX_BYTES }), { stopReason: "toolUse" }));
    }
    let seen = null;
    responses.push((ctx) => ((seen = ctx.messages), fauxAssistantMessage("done")));
    faux.setResponses(responses);
    assert.deepEqual(await session.send({ prompt: "Read " + count + " files" }), { text: "done" });
    return seen.filter((m) => m.role === "toolResult").map((m) => m.content?.[0]?.text ?? "");
  };
  const clearedIn = (results) => results.filter((text) => text.startsWith(CLEARED_MARKER)).length;

  // 1. Past the trigger a batch is cleared. Six more reads pass it again inside the cooldown (twelve
  //    results): no second batch, in the same session or in one opened again after the idle one was let go.
  let session = await provider.openSession(spec("chat-resume"));
  const first = await readTurn(session, 15);
  const cleared = clearedIn(first);
  assert.ok(cleared >= 4, "a batch was cleared past the trigger");
  await session.close();
  await provider.releaseSession("chat-resume");
  session = await provider.openSession(spec("chat-resume", { established: true, hasReplies: true }));
  const later = await readTurn(session, 6);
  assert.equal(clearedIn(later), cleared, "a session opened again clears no second batch inside the cooldown");
  assert.deepEqual(later.slice(0, first.length), first, "and what it sends starts as before");
  await session.close();

  // 2. Under the trigger nothing is cleared while the cache is warm. After a pause past the cache's
  //    life the cache is cold, also when the idle session was let go meanwhile: stale output goes for free.
  session = await provider.openSession(spec("chat-idle"));
  assert.equal(clearedIn(await readTurn(session, 8)), 0);
  await session.close();
  await provider.releaseSession("chat-idle");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 20 * 60 * 1000 });
  session = await provider.openSession(spec("chat-idle", { established: true, hasReplies: true }));
  const afterPause = await readTurn(session, 2);
  t.mock.timers.reset();
  assert.ok(clearedIn(afterPause) > 0, "old tool output is cleared when the chat is taken up after a long pause");
  for (const recent of afterPause.slice(-6)) assert.equal(recent.startsWith(CLEARED_MARKER), false);
});

test("capBotkinsRead uses the same limits as Botkins legacy and keeps the continuation", () => {
  const lines = Array.from({ length: 733 }, (_, i) => `${i + 1}: line ${i} ` + "y".repeat(60));
  const engine = "Read file /a/big.txt, lines 1-733\n" + lines.join("\n") + "\n[Output truncated. Continue reading with offset: 734]";
  const cut = capBotkinsRead(engine, {});
  assert.ok(Buffer.byteLength(cut) <= READ_DEFAULT_MAX_BYTES + 300);
  const shown = cut.split("\n").filter((line) => /^\d+: /.test(line)).length;
  assert.match(cut, new RegExp(`^Read file /a/big.txt, lines 1-${shown}\n`));
  assert.match(cut, new RegExp(`Continue reading with offset: ${shown + 1}\\.`));
  // An explicit limit gets its lines, within the hard byte cap.
  const asked = capBotkinsRead(engine, { limit: 700 });
  assert.ok(Buffer.byteLength(asked) <= READ_HARD_MAX_BYTES + 300 && asked.split("\n").length > shown);
  // A read within the caps, a folder or an error is left as it is.
  // A later slice keeps its own line numbers, and a path holding ", lines 1-2" is read as a path.
  const later = capBotkinsRead("Read file /a/x, lines 1-2.txt, lines 501-1233\n" + lines.map((line, i) => line.replace(/^\d+/, String(i + 501))).join("\n"), {});
  assert.match(later, /^Read file \/a\/x, lines 1-2\.txt, lines 501-\d+\n501: /);
  // An explicit limit cut by bytes gets no advice to raise the limit.
  assert.doesNotMatch(capBotkinsRead(engine.replace(/y{60}/g, "y".repeat(200)), { limit: 700 }), /larger limit/);
  // A read within the caps, a folder, a PDF or an error is left as it is.
  for (const text of ["Read file /a, lines 1-2\n1: a\n2: b", "Read directory /a, entries 1-2\nx\ny", "Read file /d, lines 1-2.pdf, pages 1-10\n" + "p".repeat(30000), "File not found: /a"]) assert.equal(capBotkinsRead(text, {}), text);
});

test("capBotkinsShell keeps the last 20 KB of the Botkins harness's shell output with its notes after it, and cuts once", () => {
  const saved = "; full output saved to /x/sh.out]";
  const many = Array.from({ length: 1422 }, (_, i) => `${i + 3579} ` + "x".repeat(30)).join("\n") + "\n";
  const shapes = [
    many + "\n[showing lines 3579-5000 of 5000" + saved,
    many + "\n[showing lines 3579-5000 of 5000" + saved + "\nExit code: 3",
    many + "\n[showing the last 1422 lines" + saved + "\n[output file /x/sh.out stopped early: disk full]\nCommand timed out after 60 seconds.\nExit code: 124",
    "q".repeat(51200) + "\n\n[showing the last 50 KB of line 1 (88 KB)" + saved,
    "z".repeat(30000),
  ];
  for (const text of shapes) {
    const cut = capBotkinsShell(text);
    assert.ok(Buffer.byteLength(cut) < BASH_DEFAULT_MAX_BYTES + 300, "cut to the cap");
    assert.equal(capBotkinsShell(cut), cut, "a cut result is left as it is on every later request");
    if (text.includes(saved)) assert.ok(cut.includes(saved), "the engine's saved file is kept");
  }
  assert.match(capBotkinsShell(shapes[0]), /\n5000 x+\n\n\[showing lines \d+-5000 of 5000; full output saved to \/x\/sh\.out\]$/);
  assert.match(capBotkinsShell(shapes[2]), /\[showing the last \d+ lines; full output saved to \/x\/sh\.out\]\n\[output file \/x\/sh\.out stopped early: disk full\]\nCommand timed out after 60 seconds\.\nExit code: 124$/);
  assert.match(capBotkinsShell(shapes[3]), /^q+\n\n\[showing the last 20\.0KB of the last line \(50\.0KB\); full output saved/);
  assert.equal(capBotkinsShell("short\nExit code: 0"), "short\nExit code: 0");
});
