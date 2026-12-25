// Desktop agent rail model & React SSR renderer tests:
// - incoming recipient rail card (teamwork, task handoff, remote host dispatch)
// - outgoing sender rail card (teamwork ask, remote ask, task handoff)
// - accessibility attributes (role/region, aria-label, aria-expanded, aria-controls)
// - no double rendering with activityModel / activityStory
import test from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "esbuild";
import { renderKitStub } from "./render-kit-stub.mjs";

globalThis.window ??= { botkins: {} };
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
// Bundle the desktop TSX/TS modules once via esbuild inside desktop/test (so node_modules resolves)
// so node:test can SSR-render the real components.
const outFile = join(new URL(".", import.meta.url).pathname, `.agent-rail-bundle-${process.pid}.mjs`);
const srcDir = new URL("../src/", import.meta.url).pathname;
await build({
  stdin: {
    contents: [
      `export * from "./agentRailModel";`,
      `export * from "./activityModel";`,
      `export * from "./activityStory";`,
      `export * from "./AgentMessageRail";`,
    ].join("\n"),
    resolveDir: srcDir,
    loader: "ts",
  },
  outfile: outFile,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "react/jsx-runtime"],
  plugins: [
    renderKitStub,
    {
      name: "test-stubs",
      setup(b) {
        b.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "js" }));
        b.onResolve({ filter: /^\.\.?\/Avatar$/ }, () => ({ path: "Avatar", namespace: "test-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "test-avatar" }, () => ({
          contents: `import React from "react";
export function BotAvatar(props) { return React.createElement("span", { className: "avatar-stub", "data-bot": props.bot?.id ?? "" }); }
export const useAvatarAnimations = () => false;
export const activityLabel = () => "";
export const botActivity = () => "idle";
export const chatActivity = () => "idle";`,
          loader: "js",
        }));
        b.onResolve({ filter: /^\.\/RichText$/ }, () => ({ path: "RichText", namespace: "test-richtext" }));
        b.onLoad({ filter: /.*/, namespace: "test-richtext" }, () => ({
          contents: `import React from "react"; export { RichText as UserText }; export function RichText(props) { return React.createElement("div", { className: "rich-text-stub" }, props.text); }`,
          loader: "js",
        }));
      },
    },
  ],
});
let mod;
try {
  mod = await import(pathToFileURL(outFile).href);
} finally {
  try { unlinkSync(outFile); } catch {}
}
const {
  answerReceiptLabel,
  askRowSummary,
  buildIncomingRail,
  buildOutgoingRail,
  buildTaskHandoffGroup,
  buildTaskHandoffRail,
  buildTurnDispatches,
  finishedDispatchesLine,
  foldPreview,
  formatCompactElapsed,
  groupAsks,
  hasDispatches,
  hasLiveDispatches,
  isAgentMessage,
  isAnswerReceipt,
  readableAgentBody,
  isStepCoveredByRail,
  crewOf,
  storySteps,
  AgentMessageRail,
  IncomingAgentRail,
} = mod;
const bots = [
  { id: "alfie", name: "Alfie", role: "Chief of staff", color: "#5f7161", accent: "#c7d4c8" },
  { id: "glory", name: "Glory", role: "Front-end", color: "#b66a4a", accent: "#e8cfc3" },
];

test("buildIncomingRail strips internal task boilerplate and formats sender + source link", () => {
  const longDetails = [
    "Audit the chat rail card spacing across compact desktop and phone viewports.",
    "Verify light and dark theme contrast for the accent bar, metadata badges, and collapsible reply.",
    "Line 3 with extra detail",
    "Line 4 with extra detail",
    "Line 5 with extra detail",
  ].join("\n");
  const msg = {
    role: "user",
    text: `Work on this task from the person's task board.\n\nTask: Rail polish\n\nDetails:\n${longDetails}\n\nDo the work with your tools. Finish with a short summary.`,
    time: 1730000000000,
    from: { kind: "bot", botId: "alfie", name: "Alfie", chatId: "chat-alfie-1", via: "task" },
  };
  assert.equal(isAgentMessage(msg), true);
  assert.equal(isAgentMessage({ role: "user", text: "Hi from person" }), false);

  const model = buildIncomingRail(msg);
  assert.ok(model);
  assert.equal(model.senderName, "Alfie");
  assert.equal(model.viaLabel, "Task Board");
  assert.equal(model.sourceChatId, "chat-alfie-1");
  assert.equal(model.ariaLabel, "Message from Alfie");
  assert.equal(model.taskTitle, "Rail polish");
  assert.equal(model.body.includes("Work on this task"), false, "task boilerplate stripped");
  assert.equal(model.body.includes("Do the work with your tools"), false, "trailing task instructions stripped");
  assert.equal(model.collapsible, true, "5-line message folds by default");
  assert.ok(model.preview.length < model.body.length);
});

test("buildIncomingRail includes host attribution for remote dispatches", () => {
  const msg = {
    role: "user",
    text: "Check disk space on Mac Studio",
    from: { kind: "bot", botId: "alfie", name: "Alfie", hostId: "vps-1", hostName: "Alfie VPS", via: "remote" },
  };
  const model = buildIncomingRail(msg);
  assert.ok(model);
  assert.equal(model.hostLabel, "Alfie VPS");
  assert.equal(model.viaLabel, "Remote · Alfie VPS");
  assert.equal(model.ariaLabel, "Message from Alfie on Alfie VPS");
  assert.equal(model.collapsible, false);
});

test("buildOutgoingRail and buildTaskHandoffRail expose live status and folded reply", () => {
  const ask = {
    id: "ask-1",
    botId: "glory",
    message: "Please verify the light/dark tokens for rail cards.",
    status: "answered",
    reply: "Checked tokens.css: --surface, --ink, --accent and --accent-soft all resolve cleanly in light and dark modes.",
    started: 1000,
    finished: 3500,
    from: { kind: "bot", botId: "alfie", name: "Alfie", chatId: "c1", via: "teamwork" },
  };
  const out = buildOutgoingRail(ask, bots);
  assert.equal(out.targetName, "Glory");
  assert.equal(out.statusLabel, "Answered");
  assert.equal(out.statusTone, "success");
  assert.equal(out.ariaLabel, "Message to Glory, Answered");
  assert.equal(out.reply, ask.reply);

  const handoff = buildTaskHandoffRail(
    {
      id: "t1",
      taskId: "t1",
      botId: "glory",
      fromBotId: "alfie",
      title: "Build rail cards",
      details: "Desktop and mobile light/dark.",
      status: "working",
      chatId: "task-chat-1",
      started: 2000,
      from: { kind: "bot", botId: "alfie", name: "Alfie", chatId: "c1", via: "task" },
    },
    { bots },
  );
  assert.equal(handoff.targetName, "Glory");
  assert.equal(handoff.statusLabel, "Working");
  assert.equal(handoff.taskChatId, "task-chat-1");
  assert.equal(handoff.ariaLabel, "Task handed to Glory: Build rail cards, Working");
});

test("desktop IncomingAgentRail renders semantic rail card with a11y labels, source link, and expand button", () => {
  const longText = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6";
  const html = renderToStaticMarkup(
    React.createElement(IncomingAgentRail, {
      message: {
        role: "user",
        text: longText,
        time: Date.UTC(2026, 10, 25, 14, 30),
        from: { kind: "bot", botId: "alfie", name: "Alfie", chatId: "chat-alfie", via: "teamwork" },
      },
      bots,
      accessibleChatIds: new Set(["chat-alfie"]),
      openChat: () => {},
    }),
  );
  assert.match(html, /<article[^>]*aria-label="Message from Alfie"/);
  assert.match(html, /agent-rail-incoming/);
  assert.match(html, />from<\/span>/);
  assert.match(html, /Alfie/);
  assert.match(html, /Teamwork/);
  assert.match(html, /Source chat/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /Show full message/);
  assert.equal(html.includes("user-bubble"), false, "never renders as a person bubble");
});

test("desktop AgentMessageRail collapses all turn dispatches into one Option B card and expands cleanly", () => {
  const run = {
    id: "r1",
    chatId: "c1",
    title: "Turn",
    time: 1000,
    status: "Completed",
    teamwork: [
      {
        id: "a1",
        botId: "glory",
        message: "Audit the sidebar spacing.",
        status: "answered",
        reply: "Spacing matches #259 tokens.",
        started: 1000,
        finished: 2500,
        from: { kind: "bot", botId: "alfie", name: "Alfie", chatId: "c1", via: "teamwork" },
      },
      {
        id: "a2",
        botId: "alfie",
        message: "Confirm release date.",
        status: "working",
        started: 1100,
        from: { kind: "bot", botId: "glory", name: "Glory", chatId: "c1", via: "teamwork" },
      },
    ],
    taskHandoffs: [
      {
        id: "t1",
        taskId: "t1",
        botId: "glory",
        fromBotId: "alfie",
        title: "Ship rail cards",
        status: "review",
        chatId: "task-chat-1",
        started: 1200,
        from: { kind: "bot", botId: "alfie", name: "Alfie", chatId: "c1", via: "task" },
      },
    ],
  };

  // Default collapsed Option B hairline card: single <article> with summary and live status.
  const collapsed = renderToStaticMarkup(
    React.createElement(AgentMessageRail, { run, bots, openChat: () => {} }),
  );
  assert.equal((collapsed.match(/<article\b/g) ?? []).length, 1, "renders exactly one unified card per turn");
  assert.match(collapsed, /2 asks · 1 task/);
  assert.match(collapsed, /1 running/);
  assert.match(collapsed, /aria-expanded="false"/);
  assert.equal(collapsed.includes("agent-rail-pill"), false, "no status pills in quiet cards");

  // Expanded multi-category card shows collapsible sub-sections for asks and tasks.
  const expanded = renderToStaticMarkup(
    React.createElement(AgentMessageRail, { run, bots, openChat: () => {}, defaultOpen: true }),
  );
  assert.match(expanded, /aria-expanded="true"/);
  assert.match(expanded, /2 asks to Glory and Alfie · 1 answered · 1 working/);
  assert.match(expanded, /1 task to Glory · ready for review/);

  // Single-category expanded card opens straight to individual ask rows.
  const singleCategory = renderToStaticMarkup(
    React.createElement(AgentMessageRail, {
      run: { ...run, taskHandoffs: [] },
      bots,
      openChat: () => {},
      defaultOpen: true,
    }),
  );
  assert.match(singleCategory, /aria-label="Message to Glory, Answered"/);
  assert.match(singleCategory, /aria-label="Message to Alfie, Working"/);
  assert.match(singleCategory, /Spacing matches #259 tokens\./);
});

test("groupAsks and buildTurnDispatches consolidate alternating asks and node calls into one summary", () => {
  const nodeCall = (id, status = "answered") => ({
    id,
    botId: "node:system.run",
    fromBotId: "alfie",
    remote: { hostId: "mac", hostName: "Mac Studio", botName: "system.run" },
    message: "system.run: check " + id,
    status,
    started: 1000,
    finished: status === "working" ? undefined : 1500,
  });
  const teamAsk = (id, botId, status = "answered") => ({
    id,
    botId,
    message: "Review " + id,
    status,
    reply: status === "answered" ? "Looks good" : undefined,
    error: status === "failed" ? "Timed out" : undefined,
    started: 1000,
    finished: status === "working" ? undefined : 1800,
  });

  // Alternating node calls and teammate asks collapse into 2 consolidated sections (not 5).
  const interleaved = [
    nodeCall("n1"),
    teamAsk("a1", "alfie"),
    nodeCall("n2"),
    teamAsk("a2", "glory", "failed"),
    nodeCall("n3"),
  ];
  const groups = groupAsks(interleaved, bots);
  assert.deepEqual(groups.map((g) => g.kind), ["node-group", "ask-group"]);
  assert.equal(groups[0].asks.length, 3);
  assert.equal(groups[1].asks.length, 2);

  const run = { teamwork: interleaved, taskHandoffs: [] };
  assert.equal(hasDispatches(run), true);
  assert.equal(hasLiveDispatches(run), false);
  const dispatches = buildTurnDispatches(run, { bots });
  assert.ok(dispatches);
  assert.equal(dispatches.title, "2 asks · 3 node calls");
  assert.equal(dispatches.failedCount, 1);
  assert.equal(dispatches.receiptLine, "2 asks · 3 node calls · 1 failed");
  assert.equal(finishedDispatchesLine(run), "2 asks · 3 node calls · 1 failed");

  // Active task handoffs keep hasLiveDispatches true until resolved.
  assert.equal(
    hasLiveDispatches({
      teamwork: [teamAsk("a1", "alfie", "answered")],
      taskHandoffs: [{ id: "th1", taskId: "t1", botId: "glory", fromBotId: "alfie", title: "Ship", status: "working", started: 1000 }],
    }),
    true,
  );
  assert.equal(
    hasLiveDispatches(
      {
        teamwork: [teamAsk("a1", "alfie", "answered")],
        taskHandoffs: [{ id: "th1", taskId: "t1", botId: "glory", fromBotId: "alfie", title: "Ship", status: "working", started: 1000 }],
      },
      [{ id: "t1", status: "done" }],
    ),
    false,
  );
});

test("groupAsks, isAnswerReceipt, answerReceiptLabel match across desktop and mobile", () => {
  const grouped = groupAsks(
    [
      { id: "a1", botId: "alfie", message: "First", status: "answered", reply: "Reply one", started: 1000, finished: 2000 },
      { id: "a2", botId: "glory", message: "Second", status: "failed", error: "Timed out", started: 1100, finished: 2100 },
    ],
    bots,
  );
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].kind, "ask-group");
  assert.equal(grouped[0].header, "2 asks to Alfie and Glory · 1 answered · 1 failed");
  assert.equal(askRowSummary(buildOutgoingRail(grouped[0].asks[0], bots)), "Reply one");
  assert.equal(askRowSummary(buildOutgoingRail(grouped[0].asks[1], bots)), "Timed out");
  assert.equal(formatCompactElapsed(65_000), "1m");

  const handoffGroup = buildTaskHandoffGroup(
    [{ id: "t1", taskId: "t1", botId: "glory", fromBotId: "alfie", title: "Ship it", status: "done", started: 1000 }],
    { bots },
  );
  assert.equal(handoffGroup?.header, "1 task to Glory · done");

  assert.equal(isAnswerReceipt({ role: "user", text: "Allow once", receipt: true }), true);
  assert.equal(answerReceiptLabel({ role: "user", text: "Allow once", receipt: true }), "You answered · Allow once");
  assert.equal(
    isAnswerReceipt({ role: "user", text: "Deny" }, { role: "assistant", text: "Run command?", request: { id: "r1" } }),
    true,
  );
  assert.equal(isAnswerReceipt({ role: "user", text: "Deny" }, { role: "assistant", text: "Ordinary reply" }), false);
  assert.equal(
    isAnswerReceipt({ role: "user", text: "Deny", steeredRunId: "r1" }, { role: "assistant", interim: true, runId: "r1" }),
    false,
    "a typed steer after an interim update is not a receipt",
  );
});

test("no double rendering: mixed run hides only correlated rail steps and keeps uncovered task_create and failed rows visible", () => {
  const run = {
    status: "Completed",
    teamwork: [{ id: "tw1", toolCallId: "s2", botId: "glory", message: "Check", status: "answered", started: 10 }],
    taskHandoffs: [{ id: "th1", taskId: "t1", toolCallId: "s3", botId: "glory", fromBotId: "alfie", title: "Ship it", status: "ready", started: 20 }],
  };
  const steps = [
    { id: "s1", name: "read", label: "Read file", status: "Done", started: 5 },
    { id: "s2", name: "ask_teammate", label: "Ask Glory", status: "Done", started: 10 },
    { id: "s3", name: "task_create", label: "Create task for Glory", status: "Done", started: 20 },
    { id: "s3-self", name: "task_create", label: "Create self task", status: "Done", started: 25 },
    { id: "s4", name: "ask_teammate", label: "Ask failed", status: "Failed", started: 30 },
  ];
  assert.equal(isStepCoveredByRail(steps[1], run), true);
  assert.equal(isStepCoveredByRail(steps[2], run), true);
  assert.equal(isStepCoveredByRail(steps[3], run), false, "uncovered self/unassigned task_create stays visible");
  assert.equal(isStepCoveredByRail(steps[4], run), false, "failed ask_teammate stays visible");
  // An entry with no call id is matched by the task its call made, also when it is another computer's.
  const made = { ...steps[2], output: JSON.stringify({ id: "t1" }) };
  const handed = (taskId) => ({ ...run, taskHandoffs: [{ ...run.taskHandoffs[0], toolCallId: undefined, taskId }] });
  assert.deepEqual(["t1", "rh~studio~t1", "rh~studio~t2"].map((id) => isStepCoveredByRail(made, handed(id))), [true, true, false]);

  const kept = storySteps(steps, run);
  assert.deepEqual(kept.map((s) => s.id), ["s1", "s3-self", "s4"]);

  const feed = mod.formatFeedWork({ ...run, steps });
  assert.equal(feed.stepCount, 3);
  assert.equal(feed.failedCount, 1);
  assert.deepEqual(feed.kinds, ["read", "tool"]);
});

test("mixed legacy run: ambiguous duplicate-text ask_teammate steps stay visible while exact toolCallId and unambiguous legacy matches hide", () => {
  const steps = [
    { id: "s-exact", name: "ask_teammate", label: "Ask Glory", status: "Done", started: 10, input: JSON.stringify({ teammate: "Glory", message: "Deploy status" }) },
    { id: "s-dup-1", name: "ask_teammate", label: "Ask Glory", status: "Done", started: 20, input: JSON.stringify({ teammate: "Glory", message: "Check logs" }) },
    { id: "s-dup-2", name: "ask_teammate", label: "Ask Scout", status: "Done", started: 30, input: JSON.stringify({ teammate: "Scout", message: "Check logs" }) },
    { id: "s-uniq", name: "ask_teammate", label: "Ask Scout", status: "Done", started: 40, input: JSON.stringify({ teammate: "Scout", message: "Verify release" }) },
  ];
  const run = {
    status: "Completed",
    steps,
    teamwork: [
      { id: "tw-exact", toolCallId: "s-exact", botId: "glory", message: "Deploy status", status: "answered", started: 10 },
      { id: "tw-ambig", botId: "glory", message: "Check logs", status: "answered", started: 20 },
      { id: "tw-uniq", botId: "scout", message: "Verify release", status: "answered", started: 40 },
    ],
  };
  assert.equal(isStepCoveredByRail(steps[0], run), true);
  assert.equal(isStepCoveredByRail(steps[1], run), false, "ambiguous duplicate-text legacy ask stays visible");
  assert.equal(isStepCoveredByRail(steps[2], run), false, "second duplicate-text legacy ask stays visible");
  assert.equal(isStepCoveredByRail(steps[3], run), true, "unambiguous legacy ask is covered");

  const kept = storySteps(steps, run);
  assert.deepEqual(kept.map((s) => s.id), ["s-dup-1", "s-dup-2"]);

  const feed = mod.formatFeedWork(run);
  assert.equal(feed.stepCount, 2);
  assert.equal(feed.summary, "Used 2 tools");
});

test("readableAgentBody and foldPreview handle empty/legacy text gracefully", () => {
  assert.deepEqual(readableAgentBody("Simple teammate question", "teamwork"), { body: "Simple teammate question" });
  const short = foldPreview("Short line");
  assert.equal(short.collapsible, false);
  assert.equal(short.preview, "Short line");
});
