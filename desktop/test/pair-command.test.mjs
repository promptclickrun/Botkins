import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Workspace } from "../desktop/workspace.mjs";
import { buildPairA2uiSurface, parsePairCommand } from "../desktop/pair-command.mjs";
import { handleChatA2uiAction } from "../desktop/a2ui-host.mjs";
import { A2UI_BOTKINS_CATALOG_ID } from "../desktop/link/a2ui.mjs";
import { RESERVED_COMMANDS } from "../desktop/script-commands.mjs";

function makeWorkspace(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-pair-cmd-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let sessionStarts = 0;
  const connect = async () => ({
    session: async () => {
      sessionStarts++;
      throw new Error("Model session should not be opened for /pair");
    },
    inventory: async () => ({ choices: [] }),
  });
  const ws = new Workspace(dir, connect, () => {}, options);
  const botId = ws.addBot({ name: "Alfie", role: "Assistant", instructions: "Help." });
  const chat = ws.chat(ws.createChat(botId));
  return { ws, botId, chat, sessionStarts: () => sessionStarts };
}

test("parsePairCommand accepts default, positional minutes, and --ttl flag; rejects invalid values", () => {
  assert.equal(parsePairCommand("hello"), null);
  assert.equal(parsePairCommand("/pairing"), null);
  assert.deepEqual(parsePairCommand("/pair"), { minutes: undefined });
  assert.deepEqual(parsePairCommand("  /PAIR  "), { minutes: undefined });
  assert.deepEqual(parsePairCommand("/pair 15"), { minutes: 15 });
  assert.deepEqual(parsePairCommand("/pair --ttl 60"), { minutes: 60 });
  assert.deepEqual(parsePairCommand("/pair -t 1440"), { minutes: 1440 });

  for (const bad of ["/pair 0", "/pair 1441", "/pair -5", "/pair abc", "/pair 10 extra", "/pair --foo 10"]) {
    assert.throws(() => parsePairCommand(bad), /Usage: \/pair \[minutes\]/);
  }
});

test("buildPairA2uiSurface builds a validated A2UI v1.0 card with Copy link, Copy code, Copy address, and Dismiss", () => {
  const now = 1_700_000_000_000;
  const { surface, text } = buildPairA2uiSurface(
    {
      code: "ABCD1234EFGH",
      url: "botkins://pair?code=ABCD1234EFGH&host=192.168.1.10:47610",
      expiresAt: now + 5 * 60_000,
      hostName: "Mac Studio",
      addresses: ["192.168.1.10:47610", "100.64.0.5:47610"],
      relayEnabled: true,
      relayConnected: true,
    },
    { now, surfaceId: "pair-test-1" },
  );

  assert.equal(surface.surfaceId, "pair-test-1");
  assert.equal(surface.catalogId, A2UI_BOTKINS_CATALOG_ID);
  assert.equal(surface.state, undefined);

  const byId = new Map(surface.components.map((c) => [c.id, c]));
  assert.equal(byId.get("btn_copy_link").action.functionCall["@call"], "copyToClipboard");
  assert.equal(
    byId.get("btn_copy_link").action.functionCall.args.text,
    "botkins://pair?code=ABCD1234EFGH&host=192.168.1.10:47610",
  );
  assert.equal(byId.get("btn_copy_code").action.functionCall["@call"], "copyToClipboard");
  assert.equal(byId.get("btn_copy_code").action.functionCall.args.text, "ABCD-1234-EFGH");
  assert.equal(byId.get("btn_copy_address").action.functionCall["@call"], "copyToClipboard");
  assert.equal(byId.get("btn_copy_address").action.functionCall.args.text, "192.168.1.10:47610");
  assert.deepEqual(byId.get("btn_dismiss").action, { event: { name: "dismiss" } });

  assert.match(text, /ABCD-1234-EFGH/);
  assert.match(text, /192\.168\.1\.10:47610/);
  assert.match(text, /botkins:\/\/pair\?/);

  // Relay-only host without local addresses omits Copy address button.
  const relayOnly = buildPairA2uiSurface(
    {
      code: "ZZZZ9999AAAA",
      url: "botkins://pair?code=ZZZZ9999AAAA&relay=1",
      expiresAt: now + 10 * 60_000,
      hostName: "Cloud VPS",
      addresses: [],
      relayEnabled: true,
      relayConnected: true,
    },
    { now },
  );
  assert.equal(
    relayOnly.surface.components.some((c) => c.id === "btn_copy_address"),
    false,
  );
});

test("/pair runs without a model turn, attaches an A2UI pairing card, echoes clientMessageId, and dismisses cleanly", async (t) => {
  const calls = [];
  const { ws, chat, sessionStarts } = makeWorkspace(t, {
    startPairing: async ({ minutes }) => {
      calls.push(minutes);
      return {
        code: "WXYZ5678QRST",
        url: "botkins://pair?code=WXYZ5678QRST&host=10.0.0.4:47610",
        expiresAt: Date.now() + (minutes ?? 5) * 60_000,
        hostName: "Colt's VPS",
        addresses: ["10.0.0.4:47610"],
        relayEnabled: true,
        relayConnected: true,
      };
    },
  });

  await ws.submit(chat.id, "/pair 15", { allowScript: true, clientMessageId: "client-msg-1" });

  assert.deepEqual(calls, [15]);
  assert.equal(sessionStarts(), 0, "no model session opened");
  assert.equal(ws.state.runs.length, 0, "no model run recorded");
  assert.equal(chat.messages.length, 2);
  assert.equal(chat.messages[0].role, "user");
  assert.equal(chat.messages[0].text, "/pair 15");
  assert.equal(chat.messages[0].clientMessageId, "client-msg-1");

  const reply = chat.messages[1];
  assert.equal(reply.role, "command");
  assert.equal(reply.textFromCards, true);
  assert.equal(reply.a2uiSurfaces?.length, 1);
  assert.equal(reply.a2uiSurfaces[0].state, undefined);

  // Built-in Dismiss collapses the card without starting a model turn.
  const res = await handleChatA2uiAction(ws, chat.id, {
    surfaceId: reply.a2uiSurfaces[0].surfaceId,
    name: "dismiss",
    sourceComponentId: "btn_dismiss",
    actionId: "dismiss-1",
    actor: "owner",
  });
  assert.equal(res.route, "builtin");
  assert.equal(res.state, "dismissed");
  assert.equal(chat.messages[1].a2uiSurfaces[0].state, "dismissed");
  assert.equal(ws.state.runs.length, 0);
});

test("/pair enforces owner-only, interactive, private-chat boundaries and is reserved", async (t) => {
  assert.equal(RESERVED_COMMANDS.has("pair"), true);

  let invited = [];
  const { ws, chat } = makeWorkspace(t, {
    people: () => ({ createdBy: "owner", invited }),
    startPairing: async () => ({
      code: "AAAA1111BBBB",
      url: "botkins://pair?code=AAAA1111BBBB",
      expiresAt: Date.now() + 300_000,
      hostName: "Host",
      addresses: [],
      relayEnabled: false,
      relayConnected: false,
    }),
  });

  // Non-interactive (no allowScript) refused.
  await assert.rejects(() => ws.submit(chat.id, "/pair"), /Only the host owner can run \/pair interactively/);
  // Member author refused even if allowScript is set.
  await assert.rejects(
    () => ws.submit(chat.id, "/pair", { allowScript: true, author: { memberId: "m1", name: "Guest" } }),
    /Only the host owner can run \/pair interactively/,
  );
  // Routine run refused.
  await assert.rejects(
    () => ws.submit(chat.id, "/pair", { allowScript: true, scheduleId: "sched-1" }),
    /Only the host owner can run \/pair interactively/,
  );
  // Shared chat with invited people refused.
  invited = ["m1"];
  await assert.rejects(
    () => ws.submit(chat.id, "/pair", { allowScript: true }),
    /private owner chat/,
  );
  assert.equal(ws.canRunPairInChat(chat, "owner"), false);
  assert.equal(ws.canRunPairInChat(chat, "m1"), false);
  invited = [];
  assert.equal(ws.canRunPairInChat(chat, "owner"), true);
});
