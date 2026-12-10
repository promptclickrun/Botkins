// Compiled voice context digest per bot (desktop/voice-context.mjs):
// format/frontmatter/permissions/symlink safety, 6 KiB UTF-8 cap, secret/control scrubbing,
// extensible source registry & hash-skip, sensitive-memory exclusion (pre & post compile),
// cheapModel + botkins-router off-path builder, debounced coalescing, fallback, and edit hooks.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_DIGEST_BYTES,
  VOICE_CONTEXT_FORMAT_VERSION,
  VoiceContext,
  filterSensitiveSource,
  findSensitiveMatch,
  formatVoiceDigest,
  parseVoiceDigest,
  readVoiceDigest,
  sanitizeAndValidateDigestBody,
  truncateUtf8Body,
  voiceDigestPath,
} from "../desktop/voice-context.mjs";
import { writeProfile } from "../desktop/bot-profile-files.mjs";
import { Memory } from "../desktop/memory.mjs";

const GOOD_DIGEST = [
  "## Bot",
  "Pip is a concise engineering partner who prefers direct answers.",
  "",
  "## Person",
  "Alex Example lives in Seattle and works on distributed build tools.",
  "",
  "## Active Projects",
  "- Migrating the cache pipeline to incremental builds.",
  "",
  "## Preferences & Communication",
  "- Keep voice answers under three sentences.",
  "",
  "## Standing Rules & Hard Silences",
  "- Never send notifications during sleep hours (10pm to 7am).",
  "- Never ping about stock prices or sports scores.",
  "",
  "## Recurring Commitments",
  "- Monday 9am roadmap check-in.",
].join("\n");

function makeWorkspace(
  dir,
  {
    botId = "bot-1",
    model = { provider: "openai", model: "gpt-4.1" },
    models = [
      { provider: "openai", id: "gpt-4.1-mini", name: "GPT-4.1 mini" },
      { provider: "openai", id: "gpt-4.1", name: "GPT-4.1" },
    ],
    routerResolve = null,
    run = async () => GOOD_DIGEST,
  } = {},
) {
  const profileDir = join(dir, "files", botId);
  const memDir = join(dir, "memory", botId);
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  mkdirSync(memDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(profileDir, "IDENTITY.md"), "# Pip\nDirect engineering partner.\n", { mode: 0o600 });
  writeFileSync(join(profileDir, "USER.md"), "Name: Alex Example\nLives in Seattle. Works on build tools.\n", { mode: 0o600 });
  writeFileSync(join(profileDir, "PROACTIVE_PREFERENCES.md"), "## Tell me about\n- Build breaks\n\n## Never tell me about\n- Stock prices\n", { mode: 0o600 });
  writeFileSync(join(memDir, "MEMORY.md"), "- Prefers three-sentence voice answers.\n- Monday 9am roadmap check-in.\n", { mode: 0o600 });

  const calls = [];
  const ws = {
    dir,
    state: {
      settings: { model },
      bots: [{ id: botId, name: "Pip", role: "Engineering partner", model }],
      chats: [{ id: "chat-1", botId }],
    },
    bot(id) {
      const found = ws.state.bots.find((b) => b.id === id);
      if (!found) throw new Error("Unknown bot");
      return found;
    },
    profileDir(id) {
      return join(dir, "files", id);
    },
    notify() {},
    models: async () => models,
    router: {
      resolve: (choice) => (routerResolve ? routerResolve(choice) : choice),
    },
    memory: null,
    async runnerFor(selectedModel) {
      return {
        provider: {
          async openSession(sessionOptions) {
            return {
              async send({ prompt }) {
                calls.push({ selectedModel, sessionOptions, prompt });
                const text = await run({ selectedModel, sessionOptions, prompt });
                return { text };
              },
              async close() {},
            };
          },
        },
        hosted: null,
      };
    },
    releaseBotSessions() {},
  };
  ws.memory = new Memory(ws);
  return { ws, calls, profileDir, memDir };
}

test("voice-context: writes valid frontmatter, 0o600/0o700 permissions, and hash-skips unchanged sources", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-"));
  try {
    const { ws, calls } = makeWorkspace(dir);
    const vc = new VoiceContext(ws, { debounceMs: 5 });
    const first = await vc.runPass("bot-1");
    assert.equal(first.status, "built");
    assert.equal(calls.length, 1);

    // No-tools background session using cheapModel.
    assert.equal(calls[0].sessionOptions.temporary, true);
    assert.equal(calls[0].sessionOptions.unattended, true);
    assert.equal(calls[0].sessionOptions.coding, false);
    assert.deepEqual(calls[0].sessionOptions.tools, []);
    assert.deepEqual(calls[0].sessionOptions.skills, { directories: [], disabled: [] });
    assert.deepEqual(calls[0].sessionOptions.mcpServers, {});
    assert.equal(calls[0].selectedModel.model, "gpt-4.1-mini");

    // Path, permissions, and YAML frontmatter.
    const file = voiceDigestPath(ws, "bot-1");
    assert.equal(file, join(dir, "memory", "bot-1", "derived", "voice-context.md"));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "memory", "bot-1", "derived")).mode & 0o777, 0o700);
    const raw = readFileSync(file, "utf8");
    const parsed = parseVoiceDigest(raw);
    assert.ok(parsed);
    assert.equal(parsed.formatVersion, VOICE_CONTEXT_FORMAT_VERSION);
    assert.match(parsed.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.deepEqual(Object.keys(parsed.sourceHashes).sort(), ["IDENTITY.md", "MEMORY.md", "PROACTIVE_PREFERENCES.md", "USER.md"]);
    for (const hash of Object.values(parsed.sourceHashes)) {
      assert.match(hash, /^[a-f0-9]{64}$/);
    }
    assert.ok(Buffer.byteLength(raw, "utf8") <= MAX_DIGEST_BYTES);

    // Owner view matches the canonical BotVoiceContext contract (desktop UI, mobile UI, CLI).
    const initialView = vc.view("bot-1");
    assert.equal(initialView.body, parsed.body);
    assert.equal(initialView.generatedAt, parsed.generatedAt);
    assert.equal(initialView.formatVersion, VOICE_CONTEXT_FORMAT_VERSION);
    assert.equal(initialView.bytes, Buffer.byteLength(raw, "utf8"));
    assert.equal(initialView.maxBytes, MAX_DIGEST_BYTES);
    assert.equal(initialView.stale, false);
    assert.equal(initialView.building, false);
    assert.deepEqual([...initialView.sourceKeys].sort(), ["IDENTITY.md", "MEMORY.md", "PROACTIVE_PREFERENCES.md", "USER.md"]);
    assert.equal(initialView.lastError, null);

    // Hash-skip: calling runPass again makes zero model calls.
    const second = await vc.runPass("bot-1");
    assert.equal(second.status, "skipped");
    assert.equal(calls.length, 1);

    // Updating a source changes its hash and triggers a rebuild.
    writeFileSync(join(dir, "files", "bot-1", "USER.md"), "Name: Alex Example\nLives in Portland now.\n");
    const viewBefore = vc.view("bot-1");
    assert.equal(viewBefore.stale, true);
    const third = await vc.runPass("bot-1");
    assert.equal(third.status, "built");
    assert.equal(calls.length, 2);
    assert.notEqual(third.digest.sourceHashes["USER.md"], first.digest.sourceHashes["USER.md"]);
    assert.equal(vc.view("bot-1").stale, false);

    // Manual rebuild forces recompilation even when hashes match and reports rebuilt: true.
    const manual = await vc.rebuild("bot-1");
    assert.equal(manual.rebuilt, true);
    assert.equal(manual.body, parsed.body);
    assert.equal(manual.stale, false);
    assert.equal(calls.length, 3);
    vc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-context: extensible sources (SYNTHESIS.md, people/INDEX.md, custom) trigger rebuild on add and remove", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-ext-"));
  try {
    const { ws, calls, memDir } = makeWorkspace(dir);
    const vc = new VoiceContext(ws);
    await vc.runPass("bot-1");
    assert.equal(calls.length, 1);

    // Add alignment/SYNTHESIS.md (Continuity 7 future source) without modifying compiler code.
    mkdirSync(join(memDir, "alignment"), { recursive: true, mode: 0o700 });
    writeFileSync(join(memDir, "alignment", "SYNTHESIS.md"), "Alex values calm, concise updates.\n");
    const withSynth = await vc.runPass("bot-1");
    assert.equal(withSynth.status, "built");
    assert.equal(calls.length, 2);
    assert.ok(withSynth.digest.sourceHashes["alignment/SYNTHESIS.md"]);
    assert.match(calls[1].prompt, /alignment\/SYNTHESIS\.md/);

    // Add people/INDEX.md (future source).
    mkdirSync(join(memDir, "people"), { recursive: true, mode: 0o700 });
    writeFileSync(join(memDir, "people", "INDEX.md"), "- Jordan: engineering manager.\n");
    const withPeople = await vc.runPass("bot-1");
    assert.equal(withPeople.status, "built");
    assert.equal(calls.length, 3);
    assert.ok(withPeople.digest.sourceHashes["people/INDEX.md"]);

    // Register a custom source dynamically.
    vc.registerSource({ key: "custom/NOTES.md", label: "Custom notes", read: () => "Always verify builds." });
    const withCustom = await vc.runPass("bot-1");
    assert.equal(withCustom.status, "built");
    assert.equal(calls.length, 4);
    assert.ok(withCustom.digest.sourceHashes["custom/NOTES.md"]);

    // Removing an optional source changes hash map and rebuilds.
    rmSync(join(memDir, "people", "INDEX.md"));
    const removed = await vc.runPass("bot-1");
    assert.equal(removed.status, "built");
    assert.equal(calls.length, 5);
    assert.equal(removed.digest.sourceHashes["people/INDEX.md"], undefined);
    vc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-context: enforces strict <= 6,144 UTF-8 byte cap cleanly on oversized multibyte output and rejects oversized disk files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-cap-"));
  try {
    // 10 KB of emoji + CJK + ASCII lines to exercise multibyte boundary truncation.
    const hugeBody = Array.from({ length: 180 }, (_, i) => `- Line ${i}: 🌿 こんにちは testing multibyte truncation safely here.`).join("\n");
    const { ws } = makeWorkspace(dir, { run: async () => hugeBody });
    const vc = new VoiceContext(ws);
    const res = await vc.runPass("bot-1");
    assert.equal(res.status, "built");
    const file = voiceDigestPath(ws, "bot-1");
    const raw = readFileSync(file, "utf8");
    assert.ok(Buffer.byteLength(raw, "utf8") <= MAX_DIGEST_BYTES, `expected <= ${MAX_DIGEST_BYTES}, got ${Buffer.byteLength(raw, "utf8")}`);
    // Ensure valid UTF-8 (no U+FFFD replacement chars) and intact frontmatter.
    assert.ok(!raw.includes("\uFFFD"));
    const parsed = parseVoiceDigest(raw);
    assert.ok(parsed && parsed.body.length > 0);
    assert.equal(parsed.formatVersion, VOICE_CONTEXT_FORMAT_VERSION);

    // Direct truncation unit check on multibyte string.
    const truncated = truncateUtf8Body("é".repeat(100), 15);
    assert.ok(Buffer.byteLength(truncated, "utf8") <= 15);
    assert.ok(!truncated.includes("\uFFFD"));

    // Oversized file manually placed on disk is rejected on read.
    writeFileSync(file, raw + "\n" + "x".repeat(7000));
    assert.equal(readVoiceDigest(ws, "bot-1"), null);
    vc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-context: scrubs secrets, strips hidden/bidi control characters, and rejects empty output", () => {
  const dirty = "Bot: Pip\u200B\u202E\u0007\nSecret key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\nToken: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
  // Secrets trigger sensitive fail-closed rejection.
  assert.throws(() => sanitizeAndValidateDigestBody(dirty), /sensitive/i);

  const invisibleOnly = "\u200B\u200C\u202E\u0007   \n  ";
  assert.throws(() => sanitizeAndValidateDigestBody(invisibleOnly), /empty/i);

  const embeddedFrontmatter = "---\nformat_version: 99\n---\nBody";
  assert.throws(() => sanitizeAndValidateDigestBody(embeddedFrontmatter), /frontmatter/i);

  const hiddenChars = sanitizeAndValidateDigestBody("Bot: Pip\u200B is\u202E concise\u0007.");
  assert.equal(hiddenChars, "Bot: Pip is concise.");
});

test("voice-context: excludes sensitive entries before compilation and fails closed on sensitive model output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-sens-"));
  try {
    const { ws, calls, memDir } = makeWorkspace(dir);
    // Mix safe entries with inline-marked sensitive entries and §6.2 sensitive categories.
    writeFileSync(
      join(memDir, "MEMORY.md"),
      [
        "- Prefers concise summaries in voice.",
        "- [sensitive] Private journal note about personal feelings.",
        "- <!-- sensitive --> Never surface this entry.",
        "- SSN 123-45-6789 for tax filing.",
        "- Prescribed metformin 500mg for blood sugar.",
        "- Routing number 021000021 for checking account.",
        "- Lives at 742 Evergreen Terrace, Apt 4B.",
        "- Child Sam attends Lincoln Elementary School.",
        "- Ongoing custody lawsuit with former partner.",
        "- Votes straight democrat in state elections.",
        "- Works on the distributed build cache project.",
      ].join("\n"),
    );

    // Also add an optional source marked sensitive: true in frontmatter.
    mkdirSync(join(memDir, "alignment"), { recursive: true, mode: 0o700 });
    writeFileSync(join(memDir, "alignment", "SYNTHESIS.md"), "---\nsensitive: true\n---\nPrivate alignment notes.\n");

    const vc = new VoiceContext(ws);
    const ok = await vc.runPass("bot-1");
    assert.equal(ok.status, "built");
    const sentPrompt = calls[0].prompt;
    assert.match(sentPrompt, /Prefers concise summaries in voice/);
    assert.match(sentPrompt, /distributed build cache project/);
    for (const forbidden of ["Private journal note", "Never surface this entry", "123-45-6789", "metformin", "021000021", "742 Evergreen Terrace", "Lincoln Elementary", "custody lawsuit", "democrat", "Private alignment notes"]) {
      assert.ok(!sentPrompt.includes(forbidden), `prompt must exclude sensitive text: ${forbidden}`);
    }

    // Fail-closed post-compile validation: if the model hallucinates or leaks a sensitive item,
    // the rebuild fails and the previous valid digest stays untouched on disk.
    const savedBefore = readFileSync(voiceDigestPath(ws, "bot-1"), "utf8");
    const leakyWs = makeWorkspace(dir, {
      run: async () => "## Person\nAlex takes metformin 500mg daily for diabetes.\n",
    }).ws;
    const leakyVc = new VoiceContext(leakyWs);
    const failed = await leakyVc.runPass("bot-1", { force: true });
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /sensitive/i);
    assert.equal(readFileSync(voiceDigestPath(ws, "bot-1"), "utf8"), savedBefore);

    // Direct matcher checks across §6.2 categories.
    assert.ok(findSensitiveMatch("API key: sk-ant-api03-abcdefgh1234567890"));
    assert.ok(findSensitiveMatch("Home address: 1600 Pennsylvania Ave"));
    assert.ok(findSensitiveMatch("Coordinates: 47.60621, -122.33207"));
    assert.ok(findSensitiveMatch("My child's pediatrician appointment"));
    assert.equal(findSensitiveMatch(GOOD_DIGEST), null);
    assert.equal(filterSensitiveSource("---\nsensitive: true\n---\nsecret"), "");
    vc.close();
    leakyVc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-context: rejects symlinked digest file, symlinked derived dir, and hardlinked file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-sym-"));
  try {
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "DO NOT TOUCH");

    // 1. Symlinked derived directory.
    const { ws } = makeWorkspace(dir);
    const derivedDir = join(dir, "memory", "bot-1", "derived");
    const targetDir = join(dir, "escape-dir");
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, derivedDir);
    const vc = new VoiceContext(ws);
    const r1 = await vc.runPass("bot-1");
    assert.equal(r1.status, "failed");
    assert.equal(existsSync(join(targetDir, "voice-context.md")), false);
    assert.equal(readVoiceDigest(ws, "bot-1"), null);

    // 2. Symlinked voice-context.md file.
    rmSync(derivedDir);
    mkdirSync(derivedDir, { recursive: true, mode: 0o700 });
    symlinkSync(outside, join(derivedDir, "voice-context.md"));
    assert.equal(readVoiceDigest(ws, "bot-1"), null);
    const r2 = await vc.runPass("bot-1");
    assert.equal(r2.status, "failed");
    assert.equal(readFileSync(outside, "utf8"), "DO NOT TOUCH");

    // 3. Hardlinked voice-context.md (nlink > 1).
    rmSync(join(derivedDir, "voice-context.md"));
    const validText = formatVoiceDigest({
      generatedAt: "2026-12-10T12:00:00.000Z",
      sourceHashes: { "IDENTITY.md": "a".repeat(64) },
      body: GOOD_DIGEST,
    }).full;
    writeFileSync(outside, validText, { mode: 0o600 });
    linkSync(outside, join(derivedDir, "voice-context.md"));
    assert.equal(lstatSync(join(derivedDir, "voice-context.md")).nlink, 2);
    assert.equal(readVoiceDigest(ws, "bot-1"), null);
    const r3 = await vc.runPass("bot-1");
    assert.equal(r3.status, "failed");
    assert.equal(readFileSync(outside, "utf8"), validText);
    vc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-context: resolves botkins-router cheapModel, coalesces debounced edits, handles failure fallback, and hooks profile/memory writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-sched-"));
  try {
    let failNext = false;
    let releaseBuild;
    let buildEntered;
    const { ws, calls } = makeWorkspace(dir, {
      model: { provider: "botkins-router", model: "router" },
      models: [
        { provider: "anthropic", id: "claude-sonnet-4-6", name: "Sonnet" },
        { provider: "anthropic", id: "claude-haiku-4-5", name: "Haiku" },
      ],
      routerResolve: () => ({ provider: "anthropic", model: "claude-sonnet-4-6" }),
      run: async () => {
        if (buildEntered) buildEntered();
        if (releaseBuild) await releaseBuild;
        if (failNext) throw new Error("provider 503");
        return GOOD_DIGEST;
      },
    });
    const vc = new VoiceContext(ws, { debounceMs: 25 });
    ws.voiceContext = vc;

    // botkins-router resolves through router.resolve then cheapModel picks Haiku.
    const first = await vc.runPass("bot-1");
    assert.equal(first.status, "built");
    assert.equal(calls[0].selectedModel.model, "claude-haiku-4-5");

    // Failure fallback keeps existing digest intact on disk and surfaces lastError.
    failNext = true;
    const savedBefore = readFileSync(voiceDigestPath(ws, "bot-1"), "utf8");
    const failed = await vc.rebuild("bot-1");
    assert.equal(failed.rebuilt, false);
    assert.match(failed.lastError, /provider 503/);
    assert.equal(failed.body, first.digest.body);
    assert.equal(readFileSync(voiceDigestPath(ws, "bot-1"), "utf8"), savedBefore);
    failNext = false;

    // Debounce coalescing: overlapping edits trigger only one rebuild.
    writeFileSync(join(dir, "files", "bot-1", "IDENTITY.md"), "# Pip v2\n");
    vc.schedule("bot-1");
    vc.schedule("bot-1");
    vc.schedule("bot-1");
    assert.ok(vc.jobs.get("bot-1")?.timer);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(calls.length, 3); // 1 initial + 1 failed + 1 coalesced debounced build

    // Single-flight coalescing while a build is in flight + shutdown cleanup.
    writeFileSync(join(dir, "files", "bot-1", "IDENTITY.md"), "# Pip v2b\n");
    let resolveGate;
    releaseBuild = new Promise((r) => (resolveGate = r));
    let entered;
    const enteredPromise = new Promise((r) => (entered = r));
    buildEntered = () => entered();
    const p1 = vc.runPass("bot-1");
    await enteredPromise;
    const p2 = vc.runPass("bot-1");
    resolveGate();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.status, "built");
    assert.equal(res2.status, "built");
    assert.equal(calls.length, 4, "concurrent non-forced passes coalesce into one in-flight model call");
    releaseBuild = null;
    buildEntered = null;

    // Source edit hooks: IDENTITY/USER/PROACTIVE_PREFERENCES + Memory.write schedule; AGENTS/TOOLS do not.
    const scheduled = [];
    ws.voiceContext = {
      schedule: (id) => scheduled.push(id),
      removeBot: (id) => scheduled.push("remove:" + id),
    };
    const oldIdentity = readFileSync(join(dir, "files", "bot-1", "IDENTITY.md"), "utf8");
    writeProfile(ws, "bot-1", { file: "IDENTITY.md", previous: oldIdentity, text: "# Pip v3\n" });
    writeProfile(ws, "bot-1", { file: "AGENTS.md", previous: "", text: "# Agents note\n" });
    writeProfile(ws, "bot-1", { file: "TOOLS.md", previous: "", text: "# Tools note\n" });
    ws.memory.write("bot-1", "- Updated memory line.\n");
    ws.memory.remove("bot-1");
    assert.deepEqual(scheduled, ["bot-1", "bot-1", "remove:bot-1"]);

    // Timer cleanup on close.
    vc.schedule("bot-1");
    assert.ok(vc.jobs.get("bot-1")?.timer);
    vc.close();
    assert.equal(vc.jobs.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-context: graceful failure when no usable provider/model exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-nomodel-"));
  try {
    const { ws } = makeWorkspace(dir, { model: null, models: [] });
    const vc = new VoiceContext(ws);
    const res = await vc.runPass("bot-1");
    assert.equal(res.status, "failed");
    assert.match(res.error, /No model provider/i);
    assert.equal(readVoiceDigest(ws, "bot-1"), null);
    vc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-context: clearing all sources marks digest stale and safely unlinks it from disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-clear-"));
  try {
    const { ws, calls, profileDir, memDir } = makeWorkspace(dir);
    const vc = new VoiceContext(ws, { debounceMs: 5_000 });
    const built = await vc.runPass("bot-1");
    assert.equal(built.status, "built");
    const file = voiceDigestPath(ws, "bot-1");
    assert.equal(existsSync(file), true);
    assert.equal(vc.isStale("bot-1"), false);
    assert.equal(vc.view("bot-1").stale, false);

    // Clear every source file.
    for (const name of ["IDENTITY.md", "USER.md", "PROACTIVE_PREFERENCES.md"]) {
      writeFileSync(join(profileDir, name), "   \n");
    }
    rmSync(join(memDir, "MEMORY.md"), { force: true });

    // Drift checks and view must report stale while the old digest still sits on disk.
    assert.equal(vc.isStale("bot-1"), true);
    assert.equal(vc.view("bot-1").stale, true);
    assert.equal(vc.checkDriftAndSchedule("bot-1"), true);

    // Running the pass removes the stale digest without calling the model.
    const cleared = await vc.runPass("bot-1");
    assert.equal(cleared.status, "empty");
    assert.equal(cleared.bytes, 0);
    assert.equal(calls.length, 1);
    assert.equal(existsSync(file), false);
    assert.equal(readVoiceDigest(ws, "bot-1"), null);
    assert.equal(vc.isStale("bot-1"), false);
    assert.equal(vc.view("bot-1").stale, false);
    assert.equal(vc.checkDriftAndSchedule("bot-1"), false);

    // Symlink safety on unlink: if voice-context.md is a symlink to an outside file, never unlink the target.
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "KEEP ME");
    symlinkSync(outside, file);
    const afterSymlink = await vc.runPass("bot-1");
    assert.equal(afterSymlink.status, "empty");
    assert.equal(readFileSync(outside, "utf8"), "KEEP ME");
    assert.equal(lstatSync(file).isSymbolicLink(), true);
    vc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-context: marking all sources sensitive unlinks existing digest while transient failures keep it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-allsens-"));
  try {
    const { ws, calls, profileDir, memDir } = makeWorkspace(dir);
    const vc = new VoiceContext(ws, { debounceMs: 5_000 });
    const built = await vc.runPass("bot-1");
    assert.equal(built.status, "built");
    const file = voiceDigestPath(ws, "bot-1");
    assert.equal(existsSync(file), true);

    // Rewrite every source so all remaining lines/sections are marked sensitive.
    writeFileSync(join(profileDir, "IDENTITY.md"), "---\nsensitive: true\n---\nPrivate identity.\n");
    writeFileSync(join(profileDir, "USER.md"), "- [sensitive] Private user detail.\n");
    writeFileSync(join(profileDir, "PROACTIVE_PREFERENCES.md"), "## Private [sensitive]\n- Do not share.\n");
    writeFileSync(join(memDir, "MEMORY.md"), "- [sensitive] Secret note.\n");

    assert.equal(vc.isStale("bot-1"), true);
    assert.equal(vc.view("bot-1").stale, true);

    const res = await vc.runPass("bot-1");
    assert.equal(res.status, "failed");
    assert.match(res.error, /No non-sensitive context/i);
    assert.equal(calls.length, 1);
    assert.equal(existsSync(file), false);
    assert.equal(readVoiceDigest(ws, "bot-1"), null);
    assert.equal(vc.isStale("bot-1"), false);
    assert.equal(vc.view("bot-1").stale, false);
    vc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("voice-context: token prefix delimiters block real secrets while preserving ordinary identifiers", async () => {
  const realTokens = [
    "sk-ant-api03-abcdefghijkl1234",
    "sk_live_abcdefghijkl1234",
    "pk_live_abcdefghijkl1234",
    "pk-test-abcdefghijkl1234",
    "rk_live_abcdefghijkl1234",
    "rk-test-abcdefghijkl1234",
    "ghp_abcdefghijkl1234",
    "gho_abcdefghijkl1234",
    "github_pat_abcdefghijkl1234",
    "npm_abcdefghijkl1234",
    "hf_abcdefghijkl1234",
    "shpat_abcdefghijkl1234",
    "whsec_abcdefghijkl1234",
    "glpat-abcdefghijkl1234",
    "xoxb-abcdefghijkl1234",
    "ya29.abcdefghijkl1234",
    "AKIAIOSFODNN7EXAMPLE",
    "ASIAIOSFODNN7EXAMPLE",
    "AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe",
  ];
  for (const token of realTokens) {
    assert.equal(findSensitiveMatch(`Token ${token}`), "credentials", `expected real token to match: ${token}`);
    assert.throws(() => sanitizeAndValidateDigestBody(`## Notes\n- ${token}`), /sensitive/i, `expected fail-closed for: ${token}`);
  }

  const benignLines = [
    "Maintains the skill-marketplace catalog.",
    "Works on skills-catalog-v1.",
    "Uses npm-run-typecheck before pushing.",
    "Checks pk-config-loader and hf-cache-warmup during CI.",
  ];
  for (const line of benignLines) {
    assert.equal(findSensitiveMatch(line), null, `benign identifier must not trigger sensitive filter: ${line}`);
  }
  const benignDoc = ["## Active Projects", ...benignLines.map((l) => `- ${l}`)].join("\n");
  assert.equal(filterSensitiveSource(benignDoc), benignDoc);
  assert.equal(sanitizeAndValidateDigestBody(benignDoc), benignDoc);

  // Full compile + disk round-trip preserves benign identifiers without [redacted].
  const dir = await mkdtemp(join(tmpdir(), "botkins-vc-benign-"));
  try {
    const { ws, profileDir } = makeWorkspace(dir, { run: async () => benignDoc });
    writeFileSync(join(profileDir, "USER.md"), `# Alex\n${benignLines.join("\n")}\n`);
    const vc = new VoiceContext(ws);
    const res = await vc.runPass("bot-1");
    assert.equal(res.status, "built");
    for (const line of benignLines) {
      assert.ok(res.digest.body.includes(line), `compiled digest must keep benign text verbatim: ${line}`);
    }
    const reread = readVoiceDigest(ws, "bot-1");
    assert.equal(reread?.body, benignDoc);
    assert.ok(!reread.body.includes("[redacted]"));
    vc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
