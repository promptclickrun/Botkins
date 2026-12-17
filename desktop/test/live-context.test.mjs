import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveContextFor } from "../desktop/live-context.mjs";
import { formatVoiceDigest, voiceDigestPath } from "../desktop/voice-context.mjs";

test("liveContextFor returns the person's chosen name and complete profiles when no digest exists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-live-context-"));
  try {
    const profile = join(dir, "files", "bot-1");
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    writeFileSync(join(profile, "IDENTITY.md"), "# Pip\n\n" + "identity ".repeat(500));
    writeFileSync(join(profile, "PERSONALITY.md"), "Use dry humor.");
    writeFileSync(join(profile, "USER.md"), "Name: Alex Example\n\nPrefers short answers.");
    const scheduled = [];
    const workspace = {
      dir,
      state: {
        settings: {},
        userName: "machine-login-must-not-win",
        bots: [{ id: "bot-1", name: "Pip" }],
        chats: [{ id: "chat-1", botId: "bot-1" }],
      },
      voiceContext: {
        read: () => null,
        checkDriftAndSchedule: (id) => {
          scheduled.push(id);
          return true;
        },
      },
      bot(id) {
        if (id !== "bot-1") throw new Error("unknown bot");
      },
    };
    const context = liveContextFor(workspace, { chatId: "chat-1", botId: "bot-1" });
    assert.equal(context.userName, "Alex Example");
    assert.equal(context.user.length, "Name: Alex Example\n\nPrefers short answers.".length);
    assert.equal(context.identity, "# Pip\n\n" + "identity ".repeat(500).trim());
    assert.equal(context.personality, "Use dry humor.");
    assert.equal(context.digest, undefined);
    assert.deepEqual(scheduled, ["bot-1"], "missing digest schedules an off-path build without blocking");
    assert.ok(!JSON.stringify(context).includes("machine-login"));
    assert.deepEqual(liveContextFor(workspace, { chatId: "missing", botId: "bot-1" }), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("liveContextFor serves the compiled digest body to the owner, schedules on drift, and isolates members", async () => {
  const dir = await mkdtemp(join(tmpdir(), "botkins-live-digest-"));
  try {
    const profile = join(dir, "files", "bot-1");
    const derived = join(dir, "memory", "bot-1", "derived");
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    mkdirSync(derived, { recursive: true, mode: 0o700 });
    writeFileSync(join(profile, "IDENTITY.md"), "# Pip\nGarden assistant.\n");
    writeFileSync(join(profile, "USER.md"), "Name: Alex Example\nOwner private preferences.\n");
    const body = "## Bot\nPip is a concise garden assistant.\n\n## Standing Rules\n- Quiet after 10pm.";
    const formatted = formatVoiceDigest({
      generatedAt: "2026-12-10T12:00:00.000Z",
      sourceHashes: { "IDENTITY.md": "a".repeat(64) },
      body,
    });
    writeFileSync(voiceDigestPath({ dir }, "bot-1"), formatted.full, { mode: 0o600 });

    const scheduled = [];
    let stale = false;
    const workspace = {
      dir,
      state: {
        settings: {},
        bots: [{ id: "bot-1", name: "Pip" }],
        chats: [{ id: "chat-1", botId: "bot-1" }],
      },
      voiceContext: {
        checkDriftAndSchedule: (id) => {
          if (!stale) return false;
          scheduled.push(id);
          return true;
        },
      },
      bot(id) {
        if (id !== "bot-1") throw new Error("unknown bot");
      },
    };

    // Owner receives compiled digest body (without YAML frontmatter) instead of raw profile slices.
    const ownerCtx = liveContextFor(workspace, { chatId: "chat-1", botId: "bot-1" });
    assert.equal(ownerCtx.userName, "Alex Example");
    assert.equal(ownerCtx.digest, body);
    assert.ok(!ownerCtx.digest.includes("format_version"));
    assert.equal(ownerCtx.identity, undefined);
    assert.equal(ownerCtx.user, undefined);
    assert.deepEqual(scheduled, []);

    // External-edit drift schedules a background rebuild while still serving the existing digest immediately.
    stale = true;
    const staleCtx = liveContextFor(workspace, { chatId: "chat-1", botId: "bot-1" });
    assert.equal(staleCtx.digest, body);
    assert.deepEqual(scheduled, ["bot-1"]);

    // Member isolation: a team member NEVER receives the digest, userName, or USER.md, and does not schedule.
    scheduled.length = 0;
    const memberCtx = liveContextFor(workspace, { chatId: "chat-1", botId: "bot-1", memberId: "member-1" });
    assert.equal(memberCtx.digest, undefined);
    assert.equal(memberCtx.userName, undefined);
    assert.equal(memberCtx.user, undefined);
    assert.match(memberCtx.identity, /Garden assistant/);
    assert.deepEqual(scheduled, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
