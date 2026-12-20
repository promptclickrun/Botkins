import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  breakpoints,
  ClaudeRelay,
  dropMessageBreakpoints,
  LOOKBACK,
  MAX_BREAKPOINTS,
  pinMessageBreakpoint,
  QueriedTurnMismatch,
  restoreQueriedTurn,
  stableRequestContext,
  transformMessagesBody,
} from "../desktop/harness/claude-relay.mjs";
import { assemble, ClaudePool, claudeTurn, frames, toolNames } from "../desktop/harness/claude.mjs";
import { Gateway } from "../desktop/harness/gateway.mjs";
import { skillSupport } from "../desktop/providers/skills.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";

const FAKE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const MARK = { type: "ephemeral", ttl: "1h" };
const OTHER = { type: "ephemeral", ttl: "5m" };
const ENV = "# Environment\nPrimary working directory: /tmp/botkins-claude-cwd\nPlatform: linux";
const DATE_BARE = "Today's date is 2026-12-02.";
const DATE_WRAPPED = "<system-reminder>\nToday's date is 2026-12-02.\n</system-reminder>";
const EMAIL_REMINDER = {
  type: "text",
  text: "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# userEmail\nThe user's email address is user@example.invalid.\n</system-reminder>\n",
};
const ASSISTANT = {
  role: "assistant",
  content: [
    { type: "thinking", thinking: "plan", signature: "sig-1" },
    { type: "tool_use", id: "t1", name: "mcp__botkins__read", input: { path: "a.txt" } },
  ],
};
const RESULT = { type: "tool_result", tool_use_id: "t1", content: "file body line 1" };
const FRAME = { type: "text", text: "Follow-up user message" };

const wire = (body) => Buffer.from(JSON.stringify(body), "utf8");
const msgMarks = (body) => {
  const out = [];
  for (let i = 0; i < body.messages.length; i++) {
    const content = body.messages[i].content;
    if (!Array.isArray(content)) continue;
    for (let j = 0; j < content.length; j++) if (Object.hasOwn(content[j], "cache_control")) out.push([i, j]);
  }
  return out;
};
const stripMarks = (value) => {
  if (Array.isArray(value)) return value.map(stripMarks);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (k !== "cache_control") out[k] = stripMarks(v);
    return out;
  }
  return value;
};
const prefixThrough = (body, [msgIdx, blockIdx]) => {
  const head = [
    ...body.messages.slice(0, msgIdx),
    { ...body.messages[msgIdx], content: body.messages[msgIdx].content.slice(0, blockIdx + 1) },
  ];
  return JSON.stringify(stripMarks({ tools: body.tools ?? [], system: body.system ?? [], messages: head }));
};

function startUpstream(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: "http://127.0.0.1:" + server.address().port,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(done);
          }),
      });
    });
  });
}

test("stableRequestContext moves trailing date-line system message into Environment and transfers cache_control with setdefault", () => {
  for (const envContent of [ENV, [{ type: "text", text: "Header" }, { type: "text", text: ENV }]]) {
    for (const tail of [DATE_BARE, DATE_WRAPPED, [{ type: "text", text: DATE_BARE, cache_control: MARK }]]) {
      const messages = [
        { role: "user", content: [{ type: "text", text: "First prompt" }] },
        { role: "system", content: structuredClone(envContent) },
        structuredClone(ASSISTANT),
        { role: "user", content: [EMAIL_REMINDER, FRAME] },
        { role: "system", content: structuredClone(tail) },
      ];
      const out = JSON.parse(stableRequestContext(wire({ model: "claude-opus", messages }), [FRAME]).toString("utf8"));
      assert.equal(out.messages.length, 4);
      const line = typeof tail === "string" ? tail : tail[0].text;
      if (typeof envContent === "string") {
        assert.equal(out.messages[1].content, ENV + "\n\n" + line);
      } else {
        assert.deepEqual(out.messages[1].content, [envContent[0], { type: "text", text: ENV + "\n\n" + line }]);
      }
      if (Array.isArray(tail)) {
        assert.deepEqual(out.messages[3].content, [{ ...FRAME, cache_control: MARK }]);
      } else {
        assert.deepEqual(out.messages[3].content, [FRAME]);
      }
    }
  }

  // setdefault never overwrites an existing cache_control on the previous message's last block.
  const withExisting = {
    model: "claude-opus",
    messages: [
      { role: "system", content: ENV },
      structuredClone(ASSISTANT),
      { role: "user", content: [{ ...EMAIL_REMINDER, cache_control: MARK }, { ...FRAME, cache_control: OTHER }] },
      { role: "system", content: [{ type: "text", text: DATE_BARE, cache_control: MARK }] },
    ],
  };
  const outExisting = JSON.parse(stableRequestContext(wire(withExisting), [FRAME]).toString("utf8"));
  assert.deepEqual(outExisting.messages.at(-1).content, [{ ...FRAME, cache_control: OTHER }]);
  assert.equal(breakpoints(outExisting), 1);

  // Idempotent when run twice; already-ending Environment does not duplicate date.
  const again = stableRequestContext(wire(outExisting), [FRAME]);
  assert.equal(again.toString("utf8"), wire(outExisting).toString("utf8"));
});

test("stableRequestContext moves date block out of a multi-block trailing system message (date plus per-step reminder)", () => {
  const reminder = { type: "text", text: "Per-step reminder text" };
  const messages = [
    { role: "user", content: [{ type: "text", text: "First prompt" }] },
    { role: "system", content: ENV },
    structuredClone(ASSISTANT),
    { role: "user", content: [RESULT] },
    { role: "system", content: [{ type: "text", text: DATE_WRAPPED, cache_control: MARK }, reminder] },
  ];
  const out = JSON.parse(stableRequestContext(wire({ model: "claude-opus", messages }), [RESULT]).toString("utf8"));
  assert.equal(out.messages[1].content, ENV + "\n\n" + DATE_WRAPPED);
  assert.deepEqual(out.messages[3].content, [{ ...RESULT, cache_control: MARK }]);
  assert.deepEqual(out.messages[4], { role: "system", content: [reminder] });

  // Non-date trailing text stays untouched.
  const otherTail = {
    model: "claude-opus",
    messages: [
      { role: "system", content: ENV },
      structuredClone(ASSISTANT),
      { role: "user", content: [FRAME] },
      { role: "system", content: "Per-request note" },
    ],
  };
  const rawOther = wire(otherTail);
  assert.equal(stableRequestContext(rawOther, [FRAME]), rawOther);
});

test("restoreQueriedTurn strips native reminder appended to tool_result and fails open when unmatched", () => {
  const withEmail = { ...RESULT, content: RESULT.content + "\n\n" + EMAIL_REMINDER.text, cache_control: MARK };
  const body = {
    model: "claude-opus",
    messages: [
      structuredClone(ASSISTANT),
      { role: "user", content: [withEmail] },
      { role: "system", content: [{ type: "text", text: DATE_BARE }] },
    ],
  };
  const restored = JSON.parse(restoreQueriedTurn(wire(body), [RESULT]).toString("utf8"));
  assert.deepEqual(restored.messages[1].content, [{ ...RESULT, cache_control: MARK }]);

  // Preserves original <system-reminder> already inside the host's tool output.
  const originalWithTag = { ...RESULT, content: "data\n<system-reminder>user content</system-reminder>" };
  const nativeWithBoth = { ...originalWithTag, content: originalWithTag.content + "\n" + EMAIL_REMINDER.text };
  const preserved = JSON.parse(
    restoreQueriedTurn(wire({ model: "claude-opus", messages: [structuredClone(ASSISTANT), { role: "user", content: [nativeWithBoth] }] }), [originalWithTag]).toString("utf8"),
  );
  assert.deepEqual(preserved.messages[1].content, [originalWithTag]);

  // Parallel tool results with reminder on the last one restore cleanly.
  const r2 = { type: "tool_result", tool_use_id: "t2", content: "second output" };
  const parallelNative = [RESULT, { ...r2, content: r2.content + "\n" + EMAIL_REMINDER.text }, { type: "text", text: "trailing note" }];
  const restoredParallel = JSON.parse(
    restoreQueriedTurn(wire({ model: "claude-opus", messages: [structuredClone(ASSISTANT), { role: "user", content: parallelNative }] }), [RESULT, r2]).toString("utf8"),
  );
  assert.deepEqual(restoredParallel.messages[1].content, [RESULT, r2]);

  // Unmatched tool_use_id throws QueriedTurnMismatch; transformMessagesBody fails open.
  const mismatched = wire({
    model: "claude-opus",
    messages: [structuredClone(ASSISTANT), { role: "user", content: [{ ...RESULT, tool_use_id: "wrong" }] }],
  });
  assert.throws(() => restoreQueriedTurn(mismatched, [RESULT]), QueriedTurnMismatch);
  assert.equal(transformMessagesBody(mismatched, [RESULT]), mismatched);
});

test("opening turn with prepended email reminder drops preamble (_frame_first) so call 2 replays call 1's cached prefix", () => {
  const openingFrame = { type: "text", text: "Analyze the logs and call read." };
  const call1 = {
    model: "claude-opus",
    system: [{ type: "text", text: "System prompt", cache_control: MARK }],
    tools: [{ name: "mcp__botkins__read", description: "read", input_schema: { type: "object" }, cache_control: MARK }],
    messages: [
      { role: "user", content: [EMAIL_REMINDER, openingFrame] },
      { role: "system", content: [{ type: "text", text: ENV + "\n\n" + DATE_BARE, cache_control: MARK }] },
    ],
  };
  const call2 = {
    model: "claude-opus",
    system: [{ type: "text", text: "System prompt", cache_control: MARK }],
    tools: [{ name: "mcp__botkins__read", description: "read", input_schema: { type: "object" }, cache_control: MARK }],
    messages: [
      { role: "user", content: [openingFrame] },
      { role: "system", content: ENV },
      { role: "assistant", content: [ASSISTANT.content[0], { ...ASSISTANT.content[1], cache_control: MARK }] },
      { role: "user", content: [{ ...RESULT, content: RESULT.content + "\n\n" + EMAIL_REMINDER.text }] },
      { role: "system", content: [{ type: "text", text: DATE_BARE, cache_control: MARK }] },
    ],
  };

  const sent1 = JSON.parse(transformMessagesBody(wire(call1), [openingFrame]).toString("utf8"));
  const sent2 = JSON.parse(transformMessagesBody(wire(call2), [RESULT]).toString("utf8"));

  assert.deepEqual(sent1.messages[0].content, [{ ...openingFrame, cache_control: MARK }]);
  assert.deepEqual(msgMarks(sent1), [[0, 0]]);
  assert.equal(breakpoints(sent1), 3);

  // Call 2's prefix through call 1's breakpoint (0, 0) is byte-identical to call 1's cached prefix.
  assert.equal(prefixThrough(sent2, [0, 0]), prefixThrough(sent1, [0, 0]));
  // Call 2 moved date into Environment and restored RESULT, pinning its final breakpoint at (3, 0).
  assert.equal(sent2.messages[1].content, ENV + "\n\n" + DATE_BARE);
  assert.deepEqual(sent2.messages[3].content, [{ ...RESULT, cache_control: MARK }]);
  assert.deepEqual(msgMarks(sent2), [
    [2, 1],
    [3, 0],
  ]);
  assert.equal(breakpoints(sent2), 4);
});

test("pinMessageBreakpoint respects MAX_BREAKPOINTS=4, never touches system/tools, and keeps turn-start mark past LOOKBACK", () => {
  // Parallel tool results where the last one cannot be restored fall back to preceding assistant's last cacheable block.
  const r1 = { type: "tool_result", tool_use_id: "t1", content: "out 1" };
  const r2 = { type: "tool_result", tool_use_id: "t2", content: "out 2" };
  const parallel = {
    model: "claude-opus",
    system: [{ type: "text", text: "sys", cache_control: MARK }],
    tools: [{ name: "t", description: "d", input_schema: { type: "object" }, cache_control: MARK }],
    messages: [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t", signature: "s" },
          { type: "tool_use", id: "t1", name: "t", input: {} },
          { type: "tool_use", id: "t2", name: "t", input: {}, cache_control: MARK },
        ],
      },
      { role: "user", content: [r1, { ...r2, content: r2.content + "\n<system-reminder>extra</system-reminder>", cache_control: MARK }] },
    ],
  };
  const pinnedParallel = JSON.parse(pinMessageBreakpoint(wire(parallel), [r1, r2]).toString("utf8"));
  assert.deepEqual(msgMarks(pinnedParallel), [[0, 2]]);
  assert.deepEqual(pinnedParallel.system, parallel.system);
  assert.deepEqual(pinnedParallel.tools, parallel.tools);

  // Long tool loop (> LOOKBACK blocks) with thinking: adds turn-start mark when < 4, or relocates spare mark when at 4.
  const buildLongLoop = ({ twoSystemMarks, assistantMark }) => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Start long loop" }] },
      { role: "system", content: ENV },
    ];
    for (let i = 0; i < 12; i++) {
      messages.push({
        role: "assistant",
        content: [
          { type: "thinking", thinking: "step " + i, signature: "sig" + i },
          { type: "tool_use", id: "id" + i, name: "t", input: {} },
        ],
      });
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "id" + i, content: "ok " + i }] });
    }
    messages.push({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "final", signature: "sigf" },
        { type: "text", text: "All done", ...(assistantMark && { cache_control: MARK }) },
      ],
    });
    const followUp = { type: "text", text: "Next question" };
    messages.push({ role: "user", content: [followUp] });
    messages.push({ role: "system", content: [{ type: "text", text: DATE_BARE, cache_control: MARK }] });
    return {
      queried: [followUp],
      body: {
        model: "claude-opus",
        tools: [{ name: "t", description: "d", input_schema: { type: "object" }, ...(twoSystemMarks ? {} : { cache_control: MARK }) }],
        system: twoSystemMarks
          ? [{ type: "text", text: "s1", cache_control: MARK }, { type: "text", text: "s2", cache_control: MARK }]
          : [{ type: "text", text: "s1", cache_control: MARK }],
        messages,
      },
    };
  };

  assert.equal(MAX_BREAKPOINTS, 4);
  assert.equal(LOOKBACK, 20);

  // Case A: 3 total marks before pin -> adds 4th mark on turn-start (0, 0).
  const underCap = buildLongLoop({ twoSystemMarks: true, assistantMark: false });
  const outUnder = JSON.parse(pinMessageBreakpoint(wire(underCap.body), underCap.queried).toString("utf8"));
  assert.equal(breakpoints(outUnder), 4);
  assert.ok(msgMarks(outUnder).some(([i, j]) => i === 0 && j === 0));
  assert.deepEqual(outUnder.system, underCap.body.system);
  assert.deepEqual(outUnder.tools, underCap.body.tools);

  // Case B: already at 4 total marks (tools + system + assistant + tail) -> relocates spare assistant mark to (0, 0), never exceeds 4.
  const atCap = buildLongLoop({ twoSystemMarks: false, assistantMark: true });
  const outAtCap = JSON.parse(pinMessageBreakpoint(wire(atCap.body), atCap.queried).toString("utf8"));
  assert.equal(breakpoints(outAtCap), 4);
  assert.deepEqual(msgMarks(outAtCap), [
    [0, 0],
    [outAtCap.messages.length - 2, 0],
  ]);
  assert.deepEqual(outAtCap.system, atCap.body.system);
  assert.deepEqual(outAtCap.tools, atCap.body.tools);

  // dropMessageBreakpoints removes only message marks, never system or tools marks.
  const dropped = JSON.parse(dropMessageBreakpoints(wire(outAtCap)).toString("utf8"));
  assert.deepEqual(msgMarks(dropped), []);
  assert.deepEqual(dropped.system, outAtCap.system);
  assert.deepEqual(dropped.tools, outAtCap.tools);
});

test("Copilot-shaped request (multi-block user, harness cache_control, string and nested tool_result, trailing date, email reminder)", () => {
  const copilotSystem = [
    { type: "text", text: "Copilot base instructions", cache_control: { type: "ephemeral" } },
    { type: "text", text: "Botkins instructions", cache_control: { type: "ephemeral" } },
  ];
  const copilotTools = [
    { name: "fetch_chunk", description: "Fetch chunk", input_schema: { type: "object", properties: { id: { type: "string" } } }, cache_control: { type: "ephemeral" } },
  ];
  const names = toolNames(copilotTools);
  const sandboxBlock = { type: "text", text: "<system_reminder>\nSandbox guidance\n</system_reminder>" };
  const promptBlock = { type: "text", text: "Call fetch_chunk with id 1", cache_control: { type: "ephemeral" } };
  const promptPlain = { type: "text", text: "Call fetch_chunk with id 1" };

  // Call 1: Copilot sends multi-block user turn with harness-supplied cache_control on system, tools, and last user block.
  const queried1 = frames([{ role: "user", content: [sandboxBlock, promptBlock] }], names).at(-1).message.content;
  const native1 = {
    model: "claude-opus-5-5",
    system: structuredClone(copilotSystem),
    tools: [{ name: names.native("fetch_chunk"), description: "Fetch chunk", input_schema: { type: "object", properties: { id: { type: "string" } } }, cache_control: MARK }],
    messages: [
      { role: "user", content: [EMAIL_REMINDER, sandboxBlock, promptPlain] },
      { role: "system", content: [{ type: "text", text: ENV + "\n\n" + DATE_BARE, cache_control: MARK }] },
    ],
  };
  const sent1 = JSON.parse(transformMessagesBody(wire(native1), queried1).toString("utf8"));
  assert.deepEqual(sent1.messages[0].content, [sandboxBlock, { ...promptPlain, cache_control: MARK }]);
  assert.deepEqual(msgMarks(sent1), [[0, 1]]);
  assert.equal(breakpoints(sent1), 4);
  assert.deepEqual(sent1.system, copilotSystem);

  // Call 2: Copilot sends string tool_result with harness cache_control; Claude Code attaches email reminder to tool_result and trailing date system message.
  const assistantUse = { role: "assistant", content: [{ type: "tool_use", id: "toolu_c1", name: "fetch_chunk", input: { id: "1" } }] };
  const assistantNative = { role: "assistant", content: [{ type: "tool_use", id: "toolu_c1", name: names.native("fetch_chunk"), input: { id: "1" }, cache_control: MARK }] };
  const toolResult1 = { type: "tool_result", tool_use_id: "toolu_c1", content: "Chunk 1 inline payload", cache_control: { type: "ephemeral" } };
  const queried2 = frames(
    [
      { role: "user", content: [sandboxBlock, promptPlain] },
      assistantUse,
      { role: "user", content: [toolResult1] },
    ],
    names,
  ).at(-1).message.content;
  const native2 = {
    model: "claude-opus-5-5",
    system: [{ type: "text", text: "Copilot base instructions", cache_control: MARK }],
    tools: [{ name: names.native("fetch_chunk"), description: "Fetch chunk", input_schema: { type: "object", properties: { id: { type: "string" } } }, cache_control: MARK }],
    messages: [
      { role: "user", content: [sandboxBlock, promptPlain] },
      { role: "system", content: ENV },
      assistantNative,
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_c1", content: "Chunk 1 inline payload\n\n" + EMAIL_REMINDER.text }] },
      { role: "system", content: [{ type: "text", text: DATE_BARE, cache_control: MARK }] },
    ],
  };
  const sent2 = JSON.parse(transformMessagesBody(wire(native2), queried2).toString("utf8"));
  assert.equal(sent2.messages.length, 4);
  assert.equal(sent2.messages[1].content, ENV + "\n\n" + DATE_BARE);
  assert.deepEqual(sent2.messages[3].content, [{ type: "tool_result", tool_use_id: "toolu_c1", content: "Chunk 1 inline payload", cache_control: MARK }]);
  assert.equal(breakpoints(sent2), 4);

  // Call 3: Nested array tool_result (image + text) with email reminder appended inside tool_result.content and trailing date system message.
  const nestedContent = [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
    { type: "text", text: "Screenshot caption" },
  ];
  const nestedResult = { type: "tool_result", tool_use_id: "toolu_c2", content: nestedContent, cache_control: { type: "ephemeral" } };
  const queried3 = frames(
    [
      { role: "user", content: [sandboxBlock, promptPlain] },
      assistantUse,
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_c1", content: "Chunk 1 inline payload" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_c2", name: "fetch_chunk", input: { id: "2" } }] },
      { role: "user", content: [nestedResult] },
    ],
    names,
  ).at(-1).message.content;
  const native3 = {
    model: "claude-opus-5-5",
    system: [{ type: "text", text: "Copilot base instructions", cache_control: MARK }],
    tools: [{ name: names.native("fetch_chunk"), description: "Fetch chunk", input_schema: { type: "object", properties: { id: { type: "string" } } }, cache_control: MARK }],
    messages: [
      { role: "user", content: [sandboxBlock, promptPlain] },
      { role: "system", content: ENV },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_c1", name: names.native("fetch_chunk"), input: { id: "1" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_c1", content: "Chunk 1 inline payload" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_c2", name: names.native("fetch_chunk"), input: { id: "2" }, cache_control: MARK }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_c2", content: [...nestedContent, EMAIL_REMINDER] }] },
      { role: "system", content: [{ type: "text", text: DATE_BARE, cache_control: MARK }] },
    ],
  };
  const sent3 = JSON.parse(transformMessagesBody(wire(native3), queried3).toString("utf8"));
  assert.equal(sent3.messages.length, 6);
  assert.equal(sent3.messages[1].content, ENV + "\n\n" + DATE_BARE);
  assert.deepEqual(sent3.messages[5].content, [{ type: "tool_result", tool_use_id: "toolu_c2", content: nestedContent, cache_control: MARK }]);
  assert.equal(prefixThrough(sent3, [3, 0]), prefixThrough(sent2, [3, 0]));
  assert.equal(breakpoints(sent3), 4);
});

test("a Pi-qualified tool has one Claude gateway prefix and returns to Pi by its offered name", () => {
  const name = "mcp__botkins__ask_person";
  const names = toolNames([{ name }]);
  assert.equal(names.native(name), name);
  assert.equal(names.original(names.native(name)), name);
});

test("every name a model may write for a Pi tool comes back to Pi as the offered name", () => {
  const name = "mcp__botkins__ask_person";
  const names = toolNames([{ name }, { name: "bash" }]);
  for (const written of [name, "ask_person", "mcp__botkins__mcp__botkins__ask_person"]) assert.equal(names.called(written), name, written);
  assert.equal(names.called("bash"), "bash");
  assert.equal(names.called("mcp__botkins__bash"), "bash");
  // A name that is not offered is left as written, so the harness reports it as unknown.
  assert.equal(names.called("mcp__botkins__nope"), "mcp__botkins__nope");
});

test("a caller that offers both the bare and the prefixed name keeps each distinct", () => {
  const names = toolNames([{ name: "ask_person" }, { name: "mcp__botkins__ask_person" }]);
  assert.notEqual(names.native("ask_person"), names.native("mcp__botkins__ask_person"));
  assert.equal(names.called(names.native("mcp__botkins__ask_person")), "mcp__botkins__ask_person");
  assert.equal(names.called(names.native("ask_person")), "ask_person");
});

test("Pi-shaped request (string vs block content, harness cache_control, is_error and nested tool_result, trailing date, email reminder)", () => {
  const piSystem = [{ type: "text", text: "Pi system prompt", cache_control: { type: "ephemeral" } }];
  const piTools = [
    { name: "fetch_chunk", description: "Fetch chunk", input_schema: { type: "object", properties: { id: { type: "string" } } }, cache_control: { type: "ephemeral" } },
  ];
  const names = toolNames(piTools);

  // Call 1: String user message content normalized by frames() to a single text block.
  const queried1 = frames([{ role: "user", content: "Call fetch_chunk with id 1" }], names).at(-1).message.content;
  const native1 = {
    model: "claude-opus-5-5",
    system: structuredClone(piSystem),
    tools: [{ name: names.native("fetch_chunk"), description: "Fetch chunk", input_schema: { type: "object", properties: { id: { type: "string" } } }, cache_control: MARK }],
    messages: [
      { role: "user", content: [EMAIL_REMINDER, { type: "text", text: "Call fetch_chunk with id 1" }] },
      { role: "system", content: [{ type: "text", text: ENV + "\n\n" + DATE_BARE, cache_control: MARK }] },
    ],
  };
  const sent1 = JSON.parse(transformMessagesBody(wire(native1), queried1).toString("utf8"));
  assert.deepEqual(sent1.messages[0].content, [{ type: "text", text: "Call fetch_chunk with id 1", cache_control: MARK }]);
  assert.equal(breakpoints(sent1), 3);

  // Call 2: Pi tool_result with is_error: false, string content, harness cache_control; Claude Code omits is_error,
  // expands tool_result.content to a text array with the email reminder, and appends a trailing date system message.
  const queried2 = frames(
    [
      { role: "user", content: "Call fetch_chunk with id 1" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_p1", name: "fetch_chunk", input: { id: "1" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_p1", content: "Pi chunk 1 payload", is_error: false, cache_control: { type: "ephemeral" } }] },
    ],
    names,
  ).at(-1).message.content;
  const native2 = {
    model: "claude-opus-5-5",
    system: structuredClone(piSystem),
    tools: [{ name: names.native("fetch_chunk"), description: "Fetch chunk", input_schema: { type: "object", properties: { id: { type: "string" } } }, cache_control: MARK }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Call fetch_chunk with id 1" }] },
      { role: "system", content: ENV },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_p1", name: names.native("fetch_chunk"), input: { id: "1" }, cache_control: MARK }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_p1",
            content: [{ type: "text", text: "Pi chunk 1 payload" }, EMAIL_REMINDER],
          },
        ],
      },
      { role: "system", content: [{ type: "text", text: DATE_BARE, cache_control: MARK }] },
    ],
  };
  const sent2 = JSON.parse(transformMessagesBody(wire(native2), queried2).toString("utf8"));
  assert.equal(sent2.messages.length, 4);
  assert.equal(sent2.messages[1].content, ENV + "\n\n" + DATE_BARE);
  assert.deepEqual(sent2.messages[3].content, [
    { type: "tool_result", tool_use_id: "toolu_p1", content: "Pi chunk 1 payload", is_error: false, cache_control: MARK },
  ]);
  assert.equal(prefixThrough(sent2, [0, 0]), prefixThrough(sent1, [0, 0]));
  assert.equal(breakpoints(sent2), 4);

  // Call 3: Pi nested array tool_result with is_error: true, email reminder appended inside nested text blocks, and wrapped trailing date.
  const ompNested = [
    { type: "text", text: "Error line 1" },
    { type: "text", text: "Error line 2" },
  ];
  const queried3 = frames(
    [
      { role: "user", content: "Call fetch_chunk with id 1" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_p1", name: "fetch_chunk", input: { id: "1" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_p1", content: "Pi chunk 1 payload", is_error: false }] },
      { role: "assistant", content: [{ type: "text", text: "done1" }] },
      { role: "user", content: "Try id 2" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_p2", name: "fetch_chunk", input: { id: "2" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_p2", content: ompNested, is_error: true, cache_control: { type: "ephemeral" } }] },
    ],
    names,
  ).at(-1).message.content;
  const native3 = {
    model: "claude-opus-5-5",
    system: structuredClone(piSystem),
    tools: [{ name: names.native("fetch_chunk"), description: "Fetch chunk", input_schema: { type: "object", properties: { id: { type: "string" } } }, cache_control: MARK }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Call fetch_chunk with id 1" }] },
      { role: "system", content: ENV },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_p1", name: names.native("fetch_chunk"), input: { id: "1" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_p1", content: "Pi chunk 1 payload", is_error: false }] },
      { role: "assistant", content: [{ type: "text", text: "done1" }] },
      { role: "user", content: [{ type: "text", text: "Try id 2" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_p2", name: names.native("fetch_chunk"), input: { id: "2" }, cache_control: MARK }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_p2",
            is_error: true,
            content: [
              { type: "text", text: "Error line 1" },
              { type: "text", text: "Error line 2\n" + EMAIL_REMINDER.text },
            ],
          },
        ],
      },
      { role: "system", content: [{ type: "text", text: DATE_BARE, cache_control: MARK }] },
    ],
  };
  const sent3 = JSON.parse(transformMessagesBody(wire(native3), queried3).toString("utf8"));
  assert.equal(sent3.messages.length, 8);
  assert.equal(sent3.messages[1].content, ENV + "\n\n" + DATE_BARE);
  assert.deepEqual(sent3.messages[7].content, [
    { type: "tool_result", tool_use_id: "toolu_p2", content: ompNested, is_error: true, cache_control: MARK },
  ]);
  assert.equal(prefixThrough(sent3, [3, 0]), prefixThrough(sent2, [3, 0]));
  assert.equal(breakpoints(sent3), 4);

  // Wrapped <system-reminder> trailing date variant also folds cleanly on the same Pi shape.
  const wrappedNative3 = structuredClone(native3);
  wrappedNative3.messages.at(-1).content[0].text = DATE_WRAPPED;
  const sent3Wrapped = JSON.parse(transformMessagesBody(wire(wrappedNative3), queried3).toString("utf8"));
  assert.equal(sent3Wrapped.messages.length, 8);
  assert.equal(sent3Wrapped.messages[1].content, ENV + "\n\n" + DATE_WRAPPED);
  assert.deepEqual(sent3Wrapped.messages[7].content, [
    { type: "tool_result", tool_use_id: "toolu_p2", content: ompNested, is_error: true, cache_control: MARK },
  ]);
  assert.equal(breakpoints(sent3Wrapped), 4);
});

test("unparseable or unexpectedly shaped bodies pass through byte-for-byte unchanged", () => {
  const badPayloads = [
    Buffer.from("not json at all", "utf8"),
    Buffer.from([0xff, 0xfe, 0x00]),
    Buffer.from("{}", "utf8"),
    Buffer.from("null", "utf8"),
    Buffer.from('{"messages":[null]}', "utf8"),
    wire({ model: "m", messages: [{ role: "system", content: ENV }, { role: "system", content: [{ type: "text", text: 42 }] }] }),
  ];
  for (const raw of badPayloads) {
    assert.equal(stableRequestContext(raw, [FRAME]), raw);
    assert.equal(pinMessageBreakpoint(raw, [FRAME]), raw);
    assert.equal(dropMessageBreakpoints(raw), raw);
    assert.equal(transformMessagesBody(raw, [FRAME]), raw);
  }
});

test("ClaudeRelay transforms POST /v1/messages, streams SSE unbuffered, preserves headers, and proxies everything else verbatim", async () => {
  const seen = [];
  let releaseSecondSseChunk = null;
  const upstream = await startUpstream(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });

    if (req.url.startsWith("/base/v1/messages") && req.headers["x-mode"] === "sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-upstream-id": "req_123" });
      res.write("event: ping\ndata: first\n\n");
      await new Promise((resolve) => (releaseSecondSseChunk = resolve));
      res.end("event: done\ndata: second\n\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "x-echo-method": req.method });
    res.end(body);
  });

  const relay = new ClaudeRelay();
  await relay.start();
  try {
    const { runId, url } = relay.openRun(upstream.url + "/base");
    relay.setQueried(runId, [RESULT]);

    // 1. Browser origin is rejected with 403; unknown runId returns 404.
    const originRes = await fetch(url + "/v1/messages", { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" });
    assert.equal(originRes.status, 403);
    const unknownRes = await fetch(relay.baseUrl + "/r/unknown-run/v1/messages", { method: "POST", body: "{}" });
    assert.equal(unknownRes.status, 404);

    // 2. Non-/v1/messages GET and POST proxy verbatim with headers and query string intact.
    const helloRes = await fetch(url + "/api/hello?foo=bar", {
      method: "GET",
      headers: { authorization: "Bearer oauth-secret-token", "x-custom": "keep-me" },
    });
    assert.equal(helloRes.status, 200);
    assert.equal(seen.at(-1).method, "GET");
    assert.equal(seen.at(-1).url, "/base/api/hello?foo=bar");
    assert.equal(seen.at(-1).headers.authorization, "Bearer oauth-secret-token");
    assert.equal(seen.at(-1).headers["x-custom"], "keep-me");

    const rawCountBody = '{"not_transformed":true,"messages":[{"role":"system","content":"Today\'s date is 2026-12-02."}]}';
    const countRes = await fetch(url + "/v1/messages/count_tokens", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer oauth-secret-token" },
      body: rawCountBody,
    });
    assert.equal(countRes.status, 200);
    assert.equal(await countRes.text(), rawCountBody);
    assert.equal(seen.at(-1).url, "/base/v1/messages/count_tokens");

    // 3. POST /v1/messages transforms body, keeps OAuth headers, and streams SSE unbuffered.
    const reqBody = {
      model: "claude-opus",
      system: [{ type: "text", text: "sys", cache_control: MARK }],
      messages: [
        { role: "user", content: [{ type: "text", text: "First" }] },
        { role: "system", content: ENV },
        structuredClone(ASSISTANT),
        { role: "user", content: [{ ...RESULT, content: RESULT.content + "\n\n" + EMAIL_REMINDER.text }] },
        { role: "system", content: [{ type: "text", text: DATE_BARE, cache_control: MARK }] },
      ],
    };
    const sseRes = await fetch(url + "/v1/messages?beta=true", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer oauth-secret-token",
        "anthropic-beta": "claude-code-20250219",
        "x-mode": "sse",
      },
      body: JSON.stringify(reqBody),
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("x-upstream-id"), "req_123");

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    assert.equal(decoder.decode(firstChunk.value), "event: ping\ndata: first\n\n");
    // Upstream has NOT finished yet: proves streaming is unbuffered!
    assert.equal(typeof releaseSecondSseChunk, "function");
    releaseSecondSseChunk();
    const rest = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      rest.push(decoder.decode(next.value));
    }
    assert.equal(rest.join(""), "event: done\ndata: second\n\n");

    const forwarded = seen.at(-1);
    assert.equal(forwarded.url, "/base/v1/messages?beta=true");
    assert.equal(forwarded.headers.authorization, "Bearer oauth-secret-token");
    assert.equal(forwarded.headers["anthropic-beta"], "claude-code-20250219");
    const parsed = JSON.parse(forwarded.body.toString("utf8"));
    assert.equal(parsed.messages.length, 4);
    assert.equal(parsed.messages[1].content, ENV + "\n\n" + DATE_BARE);
    assert.deepEqual(parsed.messages[3].content, [{ ...RESULT, cache_control: MARK }]);

    // 4. Gzipped POST /v1/messages is decompressed, transformed, and sent cleanly without stale content-encoding.
    const gzRes = await fetch(url + "/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: gzipSync(wire(reqBody)),
    });
    assert.equal(gzRes.status, 200);
    assert.equal(seen.at(-1).headers["content-encoding"], undefined);
    const parsedGz = JSON.parse(seen.at(-1).body.toString("utf8"));
    assert.equal(parsedGz.messages.length, 4);

    // 5. Unparseable POST /v1/messages body forwards verbatim unchanged.
    const badRes = await fetch(url + "/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not valid json",
    });
    assert.equal(badRes.status, 200);
    assert.equal(seen.at(-1).body.toString("utf8"), "{not valid json");

    // 6. Released runId is rejected with 404.
    relay.release(runId);
    const afterRelease = await fetch(url + "/v1/messages", { method: "POST", body: "{}" });
    assert.equal(afterRelease.status, 404);
  } finally {
    await relay.stop();
    await upstream.close();
  }
});

test("only a dispatched main request emits schema telemetry, from the actual provider body", async (t) => {
  const upstream = await startUpstream(async (req, res) => { for await (const _ of req); res.end("ok"); });
  t.after(() => upstream.close());
  const relay = new ClaudeRelay();
  await relay.start();
  t.after(() => relay.stop());
  const { url, runId } = relay.openRun(upstream.url);
  const samples = [];
  const post = async (text, tools) => {
    const answer = await fetch(url + "/v1/messages", { method: "POST", headers: { "content-encoding": "gzip" },
      body: gzipSync(wire({ messages: [{ role: "user", content: text }], tools })) });
    assert.equal(await answer.text(), "ok");
  };
  const tools = [{ name: "native", input_schema: {} }];
  for (const first of [undefined, tools]) {
    samples.length = 0;
    relay.setQueried(runId, [FRAME], { onDispatch: (schema) => samples.push(schema) });
    await post("Give this conversation a title", undefined);
    assert.deepEqual(samples, []);
    await post(FRAME.text, first);
    await post(FRAME.text, first ? undefined : tools);
    const chars = JSON.stringify(tools[0]).length;
    assert.deepEqual(samples, [first ? { tools: 1, chars, tokens: Math.round(chars / 4) } : null]);
  }
});

test("a gateway relay startup failure emits no schema telemetry", async () => {
  const gateway = new Gateway({ claude: async () => ({}) });
  gateway.relay.start = async () => { throw Error("relay startup failed"); };
  const samples = [];
  gateway.onClaudeRequest((...args) => samples.push(args));
  await assert.rejects(gateway.claudeRequest({ model: "opus", messages: [{ role: "user", content: "hi" }], tools: [] }, {}, new AbortController().signal, false, "test"), /relay startup failed/);
  assert.deepEqual(samples, []);
});

test("Claude Code receives signed thinking again after a tool call at unchanged effort", async (t) => {
  const file = join(import.meta.dirname, "../node_modules/@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === "win32" ? "claude.exe" : "claude");
  if (!existsSync(file)) return t.skip("The optional Claude SDK binary is not installed for this platform");
  const home = mkdtempSync(join(tmpdir(), "botkins-claude-thinking-"));
  const bridge = new ToolBridge();
  const requests = [];
  const upstream = await startUpstream(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url.split("?")[0] !== "/v1/messages") return res.writeHead(404).end();
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw);
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({ type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } });
    send({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
    send({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Inspect file" } });
    for (const signature of ["signed-", "block"]) send({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } });
    send({ type: "content_block_stop", index: 0 });
    send({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__botkins__read", input: {} } });
    send({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"file"}' } });
    send({ type: "content_block_stop", index: 1 });
    send({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12 } });
    send({ type: "message_stop" });
    res.end();
  });
  const env = {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, "config"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ANTHROPIC_BASE_URL: upstream.url, ANTHROPIC_API_KEY: "synthetic-local-test-key", PATH: process.env.PATH,
    ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
  };
  const gateway = new Gateway({ waiting: 0, claude: async () => ({ file, env, cwd: join(home, "cwd"), bridge }) });
  t.after(async () => {
    await gateway.stop();
    await bridge.stop();
    await upstream.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const messages = [{ role: "user", content: "Read file" }];
  const body = {
    model: "opus", messages, system: "Test tools", stream: false, max_tokens: 128000,
    thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "xhigh" },
    tools: [{ name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
  };
  const ask = async () => {
    let reply;
    const response = { writeHead() { return this; }, end(text) { reply = JSON.parse(text); } };
    await gateway.claudeRequest(body, response, AbortSignal.timeout(30000), false, "thinking-test");
    return reply;
  };
  const first = await ask();
  messages.push({ role: "assistant", content: first.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] });
  await ask();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].output_config.effort, "xhigh");
  const replay = requests[1].messages.find((m) => m.role === "assistant");
  assert.deepEqual(replay.content[0], { type: "thinking", thinking: "Inspect file", signature: "signed-block" });
  assert.equal(replay.content[1].id, "toolu_1");
});

test("the bundled Claude SDK sends current and replayed Botkins skills verbatim and returns the skill_read call", async (t) => {
  const file = join(import.meta.dirname, "../node_modules/@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === "win32" ? "claude.exe" : "claude");
  if (!existsSync(file)) return t.skip("The optional Claude SDK binary is not installed for this platform");
  const home = mkdtempSync(join(tmpdir(), "botkins-claude-skill-"));
  // claudeTurn returns at message_stop, before the CLI finishes writing its logs.
  let closed;
  const launch = (...args) => {
    const child = spawn(...args);
    closed = new Promise((resolve) => child.once("close", resolve));
    return child;
  };
  t.after(async () => {
    await closed;
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const skills = join(home, "skills");
  mkdirSync(join(skills, "weekly-report"), { recursive: true });
  writeFileSync(join(skills, "weekly-report/SKILL.md"), "---\nname: weekly-report\ndescription: Write the weekly report.\n---\nUse the weekly template.");
  const { instructions, tools: [tool] } = skillSupport({ skills: { directories: [skills] } });
  const bridge = new ToolBridge();
  t.after(() => bridge.stop());
  const requests = [];
  const upstream = await startUpstream(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url.split("?")[0] !== "/v1/messages") return res.writeHead(404).end();
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw);
    requests.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } });
    send({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__botkins__skill_read", input: {} } });
    send({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"name":"weekly-report"}' } });
    send({ type: "content_block_stop", index: 0 });
    send({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } });
    send({ type: "message_stop" });
    res.end();
  });
  t.after(() => upstream.close());
  const env = {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, "config"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ANTHROPIC_BASE_URL: upstream.url, ANTHROPIC_API_KEY: "synthetic-local-test-key", PATH: process.env.PATH,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const earlier = "/weekly-report draft --week 1";
  const current = [
    { type: "text", text: "<system-reminder>Keep this note.</system-reminder>" },
    { type: "text", text: '/weekly-report  edit "week 2"\nKeep both lines.' },
  ];
  const messages = [{ role: "user", content: earlier }, { role: "assistant", content: "Draft ready." }, { role: "user", content: current }];
  const reply = assemble();
  // Inspect the SDK output before the relay can remove a prepended reminder from the newest turn.
  await claudeTurn(
    { model: "sonnet", system: instructions, messages, tools: [{ name: tool.name, description: tool.description, input_schema: tool.parameters }] },
    { file, env, cwd: join(home, "cwd"), bridge, launch, relay: false, emit: reply.take, signal: AbortSignal.timeout(30_000) },
  );
  assert.equal(requests.length, 1);
  const [sent] = requests;
  assert.doesNotMatch(JSON.stringify(sent), /no command with that name is available/);
  assert.deepEqual(stripMarks(sent.messages.filter((m) => m.role === "user").map((m) => m.content)), [[{ type: "text", text: earlier }], current]);
  assert.match(JSON.stringify(sent.system), /weekly-report/);
  assert.ok(sent.tools.some((t) => t.name === "mcp__botkins__skill_read"));
  const [call] = reply.message().content;
  assert.equal(call.name, tool.name);
  assert.equal(JSON.parse(tool.handler(call.input)).instructions, "Use the weekly template.");
});

test("ClaudePool and Gateway give each Claude Code run its own relay prefix and register queried frame", async () => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-relay-pool-"));
  const logFile = join(dir, "fake.json");
  const bridge = { open: async () => ({ url: "http://127.0.0.1:1", headers: {}, close() {} }) };
  const launch = (file, args, options) => {
    // Launch node with fake-claude.mjs while keeping the exact env passed by ClaudePool / claudeTurn.
    return new ClaudePool().launch(process.execPath, [file, ...args], options);
  };
  const gateway = new Gateway({
    claude: async () => ({
      file: FAKE,
      cwd: dir,
      bridge,
      env: { ...process.env, FAKE_CLAUDE_LOG: logFile, ANTHROPIC_BASE_URL: "http://127.0.0.1:9999" },
    }),
    waiting: 2,
    settleMs: 0,
    launch,
  });
  try {
    const gatewayUrl = await gateway.start();
    await gateway.warm("claude-opus");
    assert.ok(gateway.relay?.baseUrl);
    assert.equal(gateway.relay.runs.size, 2);

    const res = await fetch(gatewayUrl + "/claude/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": gateway.secret },
      body: JSON.stringify({ model: "claude-opus", stream: false, messages: [{ role: "user", content: "Hello relay" }] }),
    });
    assert.equal(res.status, 200);
    const record = JSON.parse(readFileSync(logFile, "utf8"));
    assert.ok(record.env.ANTHROPIC_BASE_URL.startsWith(gateway.relay.baseUrl + "/r/"));

    // A cold claudeTurn without a shared relay also runs through an ephemeral relay and tears it down.
    const coldLog = join(dir, "cold.json");
    const events = [];
    await claudeTurn(
      { model: "claude-opus", messages: [{ role: "user", content: "Cold turn" }] },
      {
        file: FAKE,
        cwd: dir,
        bridge,
        env: { ...process.env, FAKE_CLAUDE_LOG: coldLog },
        emit: (e) => events.push(e),
        launch,
      },
    );
    const coldRecord = JSON.parse(readFileSync(coldLog, "utf8"));
    assert.match(coldRecord.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+\/r\/[A-Za-z0-9_-]+$/);
    // The ephemeral relay was stopped in finally.
    await assert.rejects(() => fetch(coldRecord.env.ANTHROPIC_BASE_URL + "/v1/messages", { method: "POST", body: "{}" }));
  } finally {
    await gateway.stop();
    assert.equal(gateway.relay.baseUrl, null);
    assert.equal(gateway.relay.runs.size, 0);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the 1h cache upgrade changes only Anthropic's cache marks, never a tool's input or schema", async () => {
  const { upgradeCacheTtl } = await import("../desktop/harness/claude-relay.mjs");
  const body = {
    cache_control: { type: "ephemeral" },
    system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "t", input_schema: { type: "object", properties: { cache_control: { type: "ephemeral" } } }, cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "x", name: "t", input: { cache_control: { type: "ephemeral", ttl: "5m" } } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "text", text: "r", cache_control: { type: "ephemeral" } }] }, { type: "text", text: "u", cache_control: { type: "ephemeral" } }] },
    ],
  };
  const out = JSON.parse(upgradeCacheTtl(JSON.stringify(body), "1h"));
  assert.equal(out.cache_control.ttl, "1h", "the request's own top-level mark");
  assert.equal(out.system[0].cache_control.ttl, "1h");
  assert.equal(out.tools[0].cache_control.ttl, "1h");
  assert.equal(out.tools[0].input_schema.properties.cache_control.ttl, undefined, "a schema property is the app's");
  assert.equal(out.messages[0].content[0].input.cache_control.ttl, "5m", "a tool's input is the model's");
  assert.equal(out.messages[1].content[0].content[0].cache_control.ttl, "1h");
  assert.equal(out.messages[1].content[1].cache_control.ttl, "1h");
});

test("the Claude relay restores the Botkins system prompt only on the matching model request", async (t) => {
  const upstream = await startUpstream(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    res.end(req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body);
  });
  t.after(() => upstream.close());
  const relay = new ClaudeRelay();
  await relay.start();
  t.after(() => relay.stop());
  const { url, runId } = relay.openRun(upstream.url);
  relay.setQueried(runId, [FRAME], { systemPrompt: "Botkins owns this prompt.", cacheTtl: "1h" });
  for (const gzip of [false, true]) {
    const send = async (text) => {
      const body = wire({
        system: [{ type: "text", text: "FOREIGN preamble" }, { type: "text", text: "FOREIGN SDK directions", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "system", content: "FOREIGN system" }, { role: "user", content: text }],
      });
      const result = await fetch(url + "/v1/messages", {
        method: "POST", headers: gzip ? { "content-encoding": "gzip" } : {}, body: gzip ? gzipSync(body) : body,
      });
      return result.json();
    };
    const other = await send("Unrelated request");
    assert.doesNotMatch(JSON.stringify(other), /Botkins owns/);
    const main = await send(FRAME.text);
    assert.doesNotMatch(JSON.stringify(main), /FOREIGN/);
    assert.deepEqual(main.system, [{ type: "text", text: "Botkins owns this prompt.", cache_control: MARK }]);
    assert.deepEqual(main.messages, [{ role: "user", content: FRAME.text }]);
  }
});

test("Claude Code keeps its native billing block and preamble when given the verified Botkins prompt", () => {
  const systemPrompt = "Botkins fixture instructions";
  const billing = { type: "text", text: "x-anthropic-billing-header: fixture" };
  const system = [billing, { type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.", cache_control: OTHER }, { type: "text", text: systemPrompt, cache_control: OTHER }];
  const send = (blocks) => JSON.parse(transformMessagesBody(wire({
    system: blocks, messages: [{ role: "system", content: "FOREIGN" }, { role: "user", content: [FRAME] }],
  }), [FRAME], { systemPrompt }));
  const result = send(system);
  assert.deepEqual(result.system, system);
  assert.doesNotMatch(JSON.stringify(result.messages), /FOREIGN/);
  assert.doesNotMatch(JSON.stringify(send([billing, { type: "text", text: "FOREIGN" }, system[2]])), /FOREIGN/);
  assert.deepEqual(send([billing, { type: "text", text: "FOREIGN" }]).system, [billing, { type: "text", text: systemPrompt }]);
});
