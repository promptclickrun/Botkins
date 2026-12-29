import { PendingSends } from "../desktop/link/pending-sends.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { appCardSlot, chatDisplayEntries, filterRunEvents, isVoiceTranscriptInterim, orderedRunEvents, remoteReplyText } from "../src/chatTimeline.ts";
import { collectReplyMediaAndSurfaces, interimCanvasPayload } from "../src/interimMedia.ts";

const run = {
  id: "run-1",
  chatId: "chat-1",
  title: "Timeline",
  time: 100,
  status: "Completed",
  detail: "",
  reasoning: [{ id: "thought", text: "Planning", started: 120 }],
  steps: [
    { id: "step", name: "write_file", label: "Write file", status: "Done", started: 140 },
    { id: "helper-step", name: "helper", label: "Helper", status: "Done", started: 145, agentId: "helper-1" },
  ],
};

test("a standalone command stays before the next prompt and reply, with no pending copy below them", async () => {
  for (const text of ["/reload-tools", "/cost", "/cost turns"]) {
    const box = new PendingSends();
    await box.send(run.chatId, { role: "user", text, clientMessageId: "cmd" }, async () => {});
    const messages = [{ role: "command", plain: true, text: "result", time: 99 }];
    box.observe(run.chatId, 0, messages, []);
    const prompt = { role: "user", text: "next", clientMessageId: "next", time: 100, runId: run.id };
    await box.send(run.chatId, prompt, async () => {});
    messages.push(prompt, { role: "assistant", text: "reply", time: 101, runId: run.id });
    box.observe(run.chatId, 0, messages, []);
    const entries = chatDisplayEntries(messages, new Map([[run.id, run]]));
    const rows = entries.flatMap(entry => entry.kind === "message" ? [entry.message] :
      orderedRunEvents(entry.run, messages, { includeReplies: true }).filter(e => e.kind === "reply").map(e => e.value));
    assert.deepEqual([...rows, ...box.rows(run.chatId)].map(m => m.text), ["result", "next", "reply"], text);
  }
});

test("saved silent replies are omitted without moving later message indices", () => {
  const messages = [
    { role: "assistant", runId: run.id, text: " [SILENT] " },
    { role: "assistant", runId: run.id, text: "[SILENT] means no reply." },
  ];
  const replies = orderedRunEvents(run, messages, { includeReplies: true }).filter(event => event.kind === "reply");
  assert.deepEqual(replies.map(event => event.index), [1]);
});

test("timeline renderer orders thinking, interim text, steer and steps", () => {
  const messages = [
    { role: "user", text: "Start", runId: "run-1", time: 100 },
    { role: "assistant", text: "I am checking the files", interim: true, runId: "run-1", time: 130 },
    { role: "user", text: "Keep going", steeredRunId: "run-1", time: 135 },
    { role: "command", text: "generated.txt", runId: "run-1", time: 138 },
    { role: "assistant", text: "done", runId: "run-1", time: 160 },
  ];
  assert.deepEqual(orderedRunEvents(run, messages).map((event) => event.kind), ["reasoning", "interim", "person", "command", "step"]);
});

test("a proposal and its addendum stay visible after clarification with updates folded", () => {
  const { run, messages, replyLengths } = JSON.parse(readFileSync(new URL("../../contracts/answer-delivery.json", import.meta.url), "utf8"));
  const replies = messages.slice(-2);
  replies.forEach((reply, i) => { reply.text = reply.text.padEnd(replyLengths[i], "."); });
  const events = orderedRunEvents(run, messages, { includeReplies: true });
  assert.deepEqual(events.map(event => event.kind), ["interim", "person", "step", "reply", "reply"]);
  const visible = events.filter(event => event.kind === "reply");
  assert.deepEqual(visible.map(event => event.value.text), replies.map(reply => reply.text));
  assert.equal(remoteReplyText(messages), replies.map(reply => reply.text).join("\n\n"));
  // A smaller page after reconnect must keep both replies and their original row keys.
  const page = replies.map(({ answerGroup, ...message }) => message);
  const reloaded = orderedRunEvents(run, page, { from: messages.length - page.length, updates: false, tools: false, includeReplies: true });
  assert.deepEqual(reloaded.map(event => event.key), visible.map(event => event.key));
  assert.equal(remoteReplyText(page), replies[1].text, "older hosts keep the last reply");
});

test("copying a remote reply stops at changes of speaker, run or answer and never crosses a draft", () => {
  const part = { role: "assistant", botId: "pip", runId: "r1", answerGroup: "group", text: "Answer" };
  const note = { ...part, text: "Note" };
  const draft = { ...part, interim: true, text: "Working" };
  assert.equal(remoteReplyText([draft]), undefined);
  assert.equal(remoteReplyText([part, note, draft]), "Answer\n\nNote");
  for (const boundary of [draft, { ...part, role: "user" }, { ...part, runId: "r2" }, { ...part, botId: "sam" }, { ...part, answerGroup: "other" }]) {
    assert.equal(remoteReplyText([part, boundary, note]), "Note");
  }
});

test("an MCP App goes above the first thing the person said after it, or stays at the turn's end", () => {
  const messages = [
    { role: "user", text: "Show me the map", runId: "run-1", time: 100 },
    { role: "assistant", text: "Here it is", interim: true, runId: "run-1", time: 130 },
    { role: "user", text: "That map loaded", steeredRunId: "run-1", time: 135 },
    { role: "user", text: "Yes", answer: { runId: "run-1", requestId: "req", kind: "question", title: "Go on?" }, time: 150 },
  ];
  const events = orderedRunEvents(run, messages);
  assert.equal(events[appCardSlot(events, 125)].value.text, "That map loaded");
  assert.equal(events[appCardSlot(events, 136)].value.text, "Yes");
  assert.equal(appCardSlot(events, 151), -1);
  assert.equal(appCardSlot(orderedRunEvents(run, messages.slice(0, 2)), 125), -1, "nothing said since");
});

test("timeline ordering is deterministic for equal timestamps and excludes helper steps", () => {
  const messages = [
    { role: "user", text: "Start", runId: "run-1", time: 100 },
    { role: "assistant", text: "First update", interim: true, runId: "run-1", time: 140 },
    { role: "user", text: "Answer", answer: { runId: "run-1", requestId: "req", kind: "question", title: "Question" }, time: 140 },
  ];
  const events = orderedRunEvents(run, messages);
  assert.equal(events.at(-1)?.kind, "step");
  assert.equal(events.filter((event) => event.kind === "step").length, 1);
  assert.deepEqual(events.filter((event) => event.at === 140).map((event) => event.kind), ["interim", "person", "step"]);
  assert.equal(events.find((event) => event.kind === "person")?.key, "person-2");
});

test("an event keeps its key while the loaded part of a long chat slides on", () => {
  const chat = [
    { role: "user", text: "Before", time: 50 },
    { role: "user", text: "Start", runId: "run-1", time: 100 },
    { role: "assistant", text: "First update", interim: true, runId: "run-1", time: 110 },
    { role: "command", text: "status", runId: "run-1", time: 120 },
    { role: "user", text: "Keep going", steeredRunId: "run-1", time: 130 },
    { role: "assistant", text: "Done", runId: "run-1", time: 140 },
  ];
  const keys = (from) => orderedRunEvents(run, chat.slice(from), { includeReplies: true, thinking: false, tools: false, from }).map((event) => event.key);
  assert.deepEqual(keys(0), ["interim-2", "command-3", "person-4", "reply-5"]);
  assert.deepEqual(keys(1), keys(0));
  assert.deepEqual(keys(2), keys(0));
});

test("group turns interleave each speaker's reply with activity without duplicating replies", () => {
  const groupRun = { ...run, id: "group-run", chatId: "group-chat", speakers: ["pip", "scout"] };
  const messages = [
    { role: "user", text: "Start", runId: "group-run", time: 100 },
    { role: "assistant", text: "Pip is checking", interim: true, runId: "group-run", botId: "pip", time: 110 },
    { role: "assistant", text: "Pip found an answer", runId: "group-run", botId: "pip", time: 120 },
    { role: "command", text: "scout-search", runId: "group-run", time: 125 },
    { role: "assistant", text: "Scout is checking", interim: true, runId: "group-run", botId: "scout", time: 130 },
    { role: "user", text: "Keep going", steeredRunId: "group-run", time: 135 },
    { role: "assistant", text: "Scout found an answer", runId: "group-run", botId: "scout", time: 140 },
  ];
  const events = orderedRunEvents(groupRun, messages, { includeReplies: true });
  assert.deepEqual(events.map((event) => event.kind), ["interim", "reasoning", "reply", "command", "interim", "person", "step", "reply"]);
  assert.deepEqual(events.filter((event) => event.kind === "reply").map((event) => event.value.botId), ["pip", "scout"]);
  assert.equal(events.filter((event) => event.kind === "reply").length, 2);
});

test("live voice transcripts render outside the running turn's work block in time order", () => {
  const working = { ...run, id: "run-live", status: "Working", finished: undefined };
  const messages = [
    { role: "user", text: "Refactor the parser", runId: "run-live", time: 100 },
    { role: "assistant", text: "Reading parser.ts", runId: "run-live", interim: true, time: 110 },
    { role: "user", text: "How is it going?", voiceId: "call:u1", time: 200 },
    { role: "assistant", text: "Still working on parser.ts.", voiceId: "call:a1", time: 205 },
  ];
  const entries = chatDisplayEntries(messages, new Map([[working.id, working]]), working);
  assert.deepEqual(
    entries.map((e) => (e.kind === "message" ? `${e.message.role}:${e.message.text}` : `timeline:${e.run.id}`)),
    [
      "user:Refactor the parser",
      "user:How is it going?",
      "assistant:Still working on parser.ts.",
      "timeline:run-live",
    ],
  );
  assert.deepEqual(
    orderedRunEvents(working, messages).filter((e) => e.kind === "interim").map((e) => e.value.text),
    ["Reading parser.ts"],
  );

  // When the turn finishes, its work block and final reply land at the end without reordering earlier voice lines.
  const finished = { ...working, status: "Completed", finished: 300 };
  const completedMessages = [...messages, { role: "assistant", text: "Refactor done.", runId: "run-live", time: 300 }];
  const after = chatDisplayEntries(completedMessages, new Map([[finished.id, finished]]));
  assert.deepEqual(
    after.map((e) => (e.kind === "message" ? `${e.message.role}:${e.message.text}` : `timeline:${e.run.id}`)),
    [
      "user:Refactor the parser",
      "user:How is it going?",
      "assistant:Still working on parser.ts.",
      "timeline:run-live",
    ],
  );
});

test("ask_bot voice acknowledgements (including legacy interim-tagged lines) stay outside the work block", () => {
  const working = { ...run, id: "run-ask", status: "Working", finished: undefined };
  const messages = [
    { role: "user", text: "Check my list", voiceId: "call:u1", runId: "run-ask", time: 100 },
    { role: "assistant", text: "Checking now.", voiceId: "call:a1", runId: "run-ask", interim: true, time: 102 },
    { role: "user", text: "Thanks", voiceId: "call:u2", time: 150 },
    { role: "assistant", text: "Sure thing.", voiceId: "call:a2", time: 155 },
  ];
  assert.equal(isVoiceTranscriptInterim(messages[1]), true);
  assert.deepEqual(
    orderedRunEvents(working, messages).filter((e) => e.kind === "interim"),
    [],
  );
  const entries = chatDisplayEntries(messages, new Map([[working.id, working]]), working);
  assert.deepEqual(
    entries.map((e) => (e.kind === "message" ? `${e.message.role}:${e.message.text}` : `timeline:${e.run.id}`)),
    [
      "user:Check my list",
      "assistant:Checking now.",
      "user:Thanks",
      "assistant:Sure thing.",
      "timeline:run-ask",
    ],
  );
});

test("a finished run without a reply stays between mid-turn and post-turn voice messages", () => {
  const stopped = { ...run, id: "run-stopped", status: "Stopped", finished: 200 };
  const messages = [
    { role: "user", text: "Run the build", runId: "run-stopped", time: 100 },
    { role: "user", text: "Still running?", voiceId: "call:u1", time: 150 },
    { role: "assistant", text: "Yep, compiling.", voiceId: "call:a1", time: 155 },
    { role: "user", text: "What happened?", voiceId: "call:u2", time: 250 },
  ];
  const entries = chatDisplayEntries(messages, new Map([[stopped.id, stopped]]));
  assert.deepEqual(
    entries.map((e) => (e.kind === "message" ? `${e.message.role}:${e.message.text}` : `timeline:${e.run.id}`)),
    [
      "user:Run the build",
      "user:Still running?",
      "assistant:Yep, compiling.",
      "timeline:run-stopped",
      "user:What happened?",
    ],
  );
});

test("interim MEDIA lines, A2UI surfaces, and action cards surface to canvas without duplicating final replies", () => {
  const surfaceA = { surfaceId: "s-a", catalogId: "cat", components: [], dataModel: {} };
  const surfaceB = { surfaceId: "s-b", catalogId: "cat", components: [], dataModel: {} };
  const actionCard = { kind: "workflow", id: "ac-1", title: "Approve deploy" };
  const messages = [
    { role: "user", text: "Render report", runId: "run-1", time: 100 },
    {
      role: "assistant",
      text: "Drafting chart...\nMEDIA: /tmp/chart.png\nMEDIA: /tmp/shared.png",
      runId: "run-1",
      interim: true,
      time: 120,
      a2uiSurfaces: [surfaceA, surfaceB],
      actionCard,
    },
    {
      role: "assistant",
      text: "All done.\nMEDIA: /tmp/shared.png",
      runId: "run-1",
      time: 180,
      a2uiSurfaces: [surfaceB],
    },
  ];
  const interimEvent = orderedRunEvents(run, messages).find((e) => e.kind === "interim");
  assert.equal(interimEvent?.index, 1);

  const seen = collectReplyMediaAndSurfaces(messages);
  const foldedPayload = interimCanvasPayload(messages[1], seen.mediaPaths, seen.surfaceIds, { includeMedia: true });
  assert.deepEqual(foldedPayload, {
    mediaText: "MEDIA: /tmp/chart.png",
    a2uiSurfaces: [surfaceA],
    actionCard,
  });

  // Duplicate call on the same seen sets does not re-emit already surfaced MEDIA or A2UI.
  const duplicate = interimCanvasPayload(messages[1], seen.mediaPaths, seen.surfaceIds, { includeMedia: true });
  assert.deepEqual(duplicate, { mediaText: "", a2uiSurfaces: [], actionCard });

  // When inline InterimUpdate is already visible on the canvas, omit MEDIA (drawn inline) but keep A2UI/actionCard.
  const seenInline = collectReplyMediaAndSurfaces(messages);
  const inlinePayload = interimCanvasPayload(messages[1], seenInline.mediaPaths, seenInline.surfaceIds, { includeMedia: false });
  assert.deepEqual(inlinePayload, {
    mediaText: "",
    a2uiSurfaces: [surfaceA],
    actionCard,
  });
});

test("renders a promoted A2UI surface on a non-interim reply event while omitting vacated [SILENT] shells", () => {
  const surface = { surfaceId: "disk-card", version: "1.0", catalogId: "cat", components: [], dataModel: { used: "38%" } };
  const run1 = { id: "r1", status: "Completed", time: 10, finished: 20, steps: [] };
  const run2 = { id: "r2", status: "Completed", time: 30, finished: 50, steps: [{ id: "s1", name: "bash", status: "Done", started: 35 }] };
  const messages = [
    { role: "user", text: "Disk space?", runId: "r1", time: 10 },
    { role: "assistant", text: "[SILENT]", runId: "r1", time: 15 },
    { role: "user", text: "Clean it", runId: "r2", time: 30 },
    { role: "assistant", text: "Running cleanup...", interim: true, runId: "r2", time: 32 },
    { role: "assistant", text: "Done.", runId: "r2", time: 48, a2uiSurfaces: [surface] },
  ];

  const run1Events = orderedRunEvents(run1, messages, { includeReplies: true });
  assert.equal(run1Events.some((e) => e.kind === "reply"), false, "vacated [SILENT] shell must not render as a reply");

  const run2Events = orderedRunEvents(run2, messages, { includeReplies: true });
  const interims = run2Events.filter((e) => e.kind === "interim");
  const replies = run2Events.filter((e) => e.kind === "reply");
  assert.equal(interims.length, 1);
  assert.equal(interims[0].value.a2uiSurfaces, undefined);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].value.a2uiSurfaces?.[0]?.surfaceId, "disk-card");
});

test("model-switch dividers stay standalone, in order, between the turns they came between", async () => {
  const { isModelSwitch, modelSwitchLine } = await import("../src/shared/modelSwitch.ts");
  const side = (model, label) => ({ model, label });
  const divider = (from, to, time) => ({ role: "command", plain: true, time, text: from + " → " + to, modelSwitch: { from: side(from, from), to: side(to, to), cause: "picker" } });
  const r1 = { ...run, id: "r1", time: 100, finished: 120, steps: [] };
  const r2 = { ...run, id: "r2", time: 200, finished: 220, steps: [] };
  const messages = [
    { role: "user", text: "first", runId: "r1", time: 100 },
    { role: "assistant", text: "one", runId: "r1", time: 110 },
    divider("A", "B", 150),
    divider("B", "C", 160),
    { role: "user", text: "second", runId: "r2", time: 200 },
    { role: "assistant", text: "two", runId: "r2", time: 210 },
  ];
  const entries = chatDisplayEntries(messages, new Map([["r1", r1], ["r2", r2]]));
  const picture = entries.map((e) => (e.kind === "timeline" ? "turn:" + e.run.id : isModelSwitch(e.message) ? "switch:" + modelSwitchLine(e.message) : e.message.role));
  assert.deepEqual(picture, ["user", "turn:r1", "switch:A → B", "switch:B → C", "user", "turn:r2"]);
  // Never part of a turn's own events.
  assert.equal(orderedRunEvents(r1, messages, { includeReplies: true }).some((e) => e.value?.modelSwitch), false);
  // A chat saved before dividers existed has none and draws as before.
  assert.equal(chatDisplayEntries(messages.filter((m) => !m.modelSwitch), new Map([["r1", r1], ["r2", r2]])).length, 4);
  // A side with no label still names its model.
  assert.equal(modelSwitchLine({ modelSwitch: { from: { model: "mid-1", label: "" }, to: side("big-1", "Big") } }), "mid-1 → Big");
});

test("each Settings > Chat switch hides only its own kind in orderedRunEvents and filterRunEvents", () => {
  const messages = [
    { role: "user", text: "Ship it", runId: "run-1", time: 100 },
    { role: "assistant", text: "Checking config first.", runId: "run-1", time: 125, interim: true },
    { role: "user", text: "Use staging", steeredRunId: "run-1", time: 130 },
    { role: "command", text: "Compacted", runId: "run-1", time: 135 },
    { role: "assistant", text: "Done.", runId: "run-1", time: 150 },
  ];
  const kinds = (events) => events.map((event) => event.kind);
  const all = orderedRunEvents(run, messages, { includeReplies: true });
  assert.deepEqual(kinds(all), ["reasoning", "interim", "person", "command", "step", "reply"]);

  // Updates off hides only interim messages.
  assert.deepEqual(
    kinds(orderedRunEvents(run, messages, { includeReplies: true, updates: false })),
    ["reasoning", "person", "command", "step", "reply"],
  );
  // Thinking off hides only reasoning.
  assert.deepEqual(
    kinds(orderedRunEvents(run, messages, { includeReplies: true, thinking: false })),
    ["interim", "person", "command", "step", "reply"],
  );
  // Tool calls off hides only steps.
  assert.deepEqual(
    kinds(orderedRunEvents(run, messages, { includeReplies: true, tools: false })),
    ["reasoning", "interim", "person", "command", "reply"],
  );
  // All three off hides interim, reasoning, and steps while keeping person steers, commands, and replies.
  assert.deepEqual(
    kinds(orderedRunEvents(run, messages, { includeReplies: true, updates: false, thinking: false, tools: false })),
    ["person", "command", "reply"],
  );
  assert.deepEqual(
    kinds(filterRunEvents(all, { updates: true, thinking: false, tools: false })),
    ["interim", "person", "command", "reply"],
  );
});

test("a collapsed, reconnected turn keeps the ordered answer and its addendum", async () => {
  const { deliveries } = await import("../../contracts/answer-delivery.mjs");
  for (const { name, messages, expected } of deliveries(run.id, run.time)) {
    const collapsed = rows => orderedRunEvents(run, rows, { includeReplies: true, updates: false, thinking: false, tools: false })
      .filter(event => event.kind === "reply");
    const live = collapsed(messages);
    const again = collapsed(JSON.parse(JSON.stringify(messages)));
    assert.deepEqual(live.map(event => event.value.text), expected, name);
    assert.deepEqual(again.map(event => event.key), live.map(event => event.key), name);
    assert.equal(new Set(live.map(event => event.key)).size, expected.length);
  }
});

test("copy and a repeated Link page preserve the whole ordered reply once", async () => {
  const { deliveries } = await import("../../contracts/answer-delivery.mjs");
  const { latestReply } = await import("../src/shared/answerParts.ts");
  for (const { name, messages, expected } of deliveries(run.id, run.time)) {
    const parts = messages.filter((m) => m.segmentId);
    const repeated = [...messages, ...structuredClone(parts)];
    const displayed = orderedRunEvents(run, repeated, { includeReplies: true, updates: false }).filter((e) => e.kind === "reply");
    assert.deepEqual(
      displayed.map((e) => e.value.text),
      expected,
      name,
    );
    assert.equal(latestReply(repeated), expected.join("\n\n") || undefined, name);
    const standalone = chatDisplayEntries(repeated, new Map()).filter((e) => e.message.segmentId);
    assert.equal(standalone.length, parts.length);
  }
});

test("copy stops at a different speaker, turn, interim or answer, and keeps identical words on separate parts", async () => {
  const { latestReply } = await import("../src/shared/answerParts.ts");
  const m = { role: "assistant", botId: "b", runId: "r", answerId: "a", segmentId: "one", text: "Again." };
  const n = { ...m, segmentId: "two" };
  assert.equal(latestReply([m, n, m]), "Again.\n\nAgain.");
  assert.equal(latestReply([{ ...m, text: "First" }, n, { ...n, text: "", segmentId: "attachment" }]), "First\n\nAgain.");
  for (const change of [{ botId: "b2" }, { runId: "r2" }, { answerId: "a2" }, { answerId: undefined }, { interim: true }, { role: "user" }]) {
    assert.equal(latestReply([{ ...m, ...change }, n]), "Again.");
  }
  assert.equal(latestReply([]), undefined);
});

test("a work update in a multipart answer stays out of the clipboard without losing a part", async () => {
  const { latestReply } = await import("../src/shared/answerParts.ts");
  const m = { role: "assistant", botId: "b", runId: "r", answerId: "a", segmentId: "one", text: "Plan" };
  const work = { ...m, segmentId: "update", interim: true, text: "Checking." };
  const n = { ...m, segmentId: "two", text: "Cost", answerPartCount: 2 };
  assert.equal(latestReply([m, work, n]), "Plan\n\nCost");
  for (const change of [{ role: "user" }, { botId: "b2" }, { runId: "r2" }, { answerId: "a2" }, { segmentId: undefined }]) {
    assert.equal(latestReply([m, { ...work, ...change }, n]), "Cost");
  }
});
