import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { LinkClient, pair, type FetchLike } from "../src/link/client";
import type { Workflow, WorkflowRun } from "../src/link/types";
import { sendShortcut, shortcutReply } from "../src/features/shortcuts/chat";
import { extractWorkflowOutput, runWorkflowShortcut, shortcutWorkflows } from "../src/features/shortcuts/workflow";

test("a shortcut sends over the paired link, returns its final reply, and can also send quietly without waiting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-shortcut-"));
  const backend = new MockBackend({ speed: 0.03 });
  const host = new LinkHost({ backend, dir, relay: false, port: 0, extraHosts: ["127.0.0.1"] });
  await host.setEnabled(true);
  t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });
  const fetcher = fetch as unknown as FetchLike;
  const pairing = await pair(fetcher, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Shortcuts", platform: "ios" });
  const link = new LinkClient(pairing, { fetch: fetcher, onState() {}, onParts() {} });
  t.after(() => link.stop());
  const request = { prompt: "Plan the launch week", notify: true, wait: true };
  const reply = await sendShortcut(link, request, new AbortController().signal);
  const first = backend.state.chats[0];
  assert.equal(first.botId, backend.state.bots[0].id);
  assert.ok(reply.trim());
  assert.equal(reply, first.messages.at(-1).text);
  const secondBot = backend.state.bots[1];
  const model = (await link.call<any[]>("models")).find(m => m.available && m.efforts.length);
  const key = model.id + "\n" + (model.provider ?? "");
  assert.equal(await sendShortcut(link, { ...request, bot: secondBot.id, model: key, effort: model.efforts[0], notify: false, wait: false }, new AbortController().signal), "");
  const second = backend.state.chats[0];
  assert.notEqual(first.id, second.id);
  assert.equal(second.botId, secondBot.id);
  assert.equal(second.model.model, model.id);
  assert.equal(second.model.reasoningEffort, model.efforts[0]);
  const run = backend.state.runs.find((r: any) => r.chatId === second.id);
  assert.equal(run.status, "Working");
  assert.equal(host.push.kindOf(run, second), null);
  assert.equal(host.push.kindOf(backend.state.runs.find((r: any) => r.chatId === first.id), first), "replies");

  const count = backend.state.chats.length;
  await assert.rejects(sendShortcut(link, { ...request, model: key, effort: "not offered" }, new AbortController().signal), /thinking level/i);
  backend.capabilities = backend.capabilities.filter((item: string) => item !== "quiet-replies-v1");
  backend.changed();
  await assert.rejects(sendShortcut(link, { ...request, notify: false }, new AbortController().signal), /update Botkins/i);
  assert.equal(backend.state.chats.length, count);
});

test("a wait returns only the requested run's final text and reports a failed turn", () => {
  const message = (runId: string, text: string, interim = false) => ({ role: "assistant", runId, text, interim });
  const detail = { messages: [message("r", "thinking", true), message("other", "wrong"), message("r", "answer")], runs: [{ id: "r", status: "Completed" }] };
  assert.equal(shortcutReply(detail as any, "r"), "answer");
  assert.equal(shortcutReply({ ...detail, runs: [] } as any, "r"), undefined);
  assert.throws(() => shortcutReply({ ...detail, runs: [{ id: "r", status: "Failed", detail: "Provider offline" }] } as any, "r"), /Provider offline/);
});

test("Push.kindOf suppresses channel chat reply pushes unless the connection's notifyPhone policy is true", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-channel-push-"));
  const backend = new MockBackend({ speed: 0.03 }) as any;
  const host = new LinkHost({ backend, dir, relay: false, port: 0, extraHosts: ["127.0.0.1"] });
  t.after(async () => { await host.stop(); rmSync(dir, { recursive: true, force: true }); });

  backend.state.channels = [
    { id: "ch_quiet", kind: "telegram", label: "Quiet", policy: { dm: "pairing", notifyPhone: false } },
    { id: "ch_legacy", kind: "slack", label: "Legacy", policy: { dm: "pairing" } },
    { id: "ch_loud", kind: "telegram", label: "Loud", policy: { dm: "pairing", notifyPhone: true } },
  ];

  const run = { id: "run-1", chatId: "chat-1", status: "Completed", time: 1 };
  const scheduledRun = { id: "run-2", chatId: "chat-1", status: "Completed", trigger: "scheduled", time: 2 };
  const normalChat = { id: "chat-normal", botId: backend.state.bots[0].id, title: "Normal" };
  const quietChat = { id: "chat-1", botId: backend.state.bots[0].id, title: "Quiet: Alice", channel: { connectionId: "ch_quiet", kind: "telegram" } };
  const legacyChat = { id: "chat-2", botId: backend.state.bots[0].id, title: "Legacy: Bob", channel: { connectionId: "ch_legacy", kind: "slack" } };
  const loudChat = { id: "chat-3", botId: backend.state.bots[0].id, title: "Loud: Cara", channel: { connectionId: "ch_loud", kind: "telegram" } };
  const missingChat = { id: "chat-4", botId: backend.state.bots[0].id, title: "Removed: Dan", channel: { connectionId: "ch_gone", kind: "discord" } };

  assert.equal(host.push.kindOf(run, quietChat), null);
  assert.equal(host.push.kindOf(run, legacyChat), null);
  assert.equal(host.push.kindOf(run, missingChat), null);
  assert.equal(host.push.kindOf(run, loudChat), "replies");
  assert.equal(host.push.kindOf(scheduledRun, quietChat), "routines");
  assert.equal(host.push.kindOf(run, normalChat), "replies");
});

test("sendShortcut uploads attachments, allows empty prompt with attachments, and enforces the 10-file limit", async () => {
  const calls: { method: string; args: unknown[] }[] = [];
  const uploadedItems: { name: string; uri: string }[] = [];
  const fakeLink = {
    async call<T>(method: string, ...args: unknown[]): Promise<T> {
      calls.push({ method, args });
      if (method === "link.sync") {
        return {
          epoch: "e1",
          v: { bots: 1 },
          parts: {
            bots: [{ id: "bot-1", name: "Alfie" }],
            meta: { capabilities: ["quiet-replies-v1", "uploads-v1"] },
            settings: {},
          },
        } as T;
      }
      if (method === "createChat") return "chat-att" as T;
      if (method === "send") return undefined as T;
      throw new Error("Unexpected call: " + method);
    },
  };
  const upload = async (_link: unknown, item: { name: string; uri: string }) => {
    uploadedItems.push(item);
    return { name: item.name, path: "/uploads/" + item.name };
  };

  // Single attachment with prompt
  await sendShortcut(
    fakeLink,
    {
      prompt: "Summarize this screenshot",
      wait: false,
      notify: true,
      attachments: [{ name: "screen.png", uri: "file:///tmp/screen.png" }],
      upload,
    },
    new AbortController().signal,
  );
  assert.deepEqual(uploadedItems, [{ name: "screen.png", uri: "file:///tmp/screen.png" }]);
  const firstSend = calls.filter((c) => c.method === "send")[0];
  assert.deepEqual(firstSend.args, [
    "chat-att",
    "Summarize this screenshot",
    { attachments: [{ name: "screen.png", path: "/uploads/screen.png" }] },
  ]);

  // Multiple attachments with empty prompt + quiet notify
  uploadedItems.length = 0;
  await sendShortcut(
    fakeLink,
    {
      prompt: "   ",
      wait: false,
      notify: false,
      attachments: [
        { name: "a.jpg", uri: "file:///tmp/a.jpg" },
        { name: "b.pdf", uri: "file:///tmp/b.pdf" },
      ],
      upload,
    },
    new AbortController().signal,
  );
  assert.equal(uploadedItems.length, 2);
  const secondSend = calls.filter((c) => c.method === "send")[1];
  assert.deepEqual(secondSend.args, [
    "chat-att",
    "See the attached files.",
    {
      attachments: [
        { name: "a.jpg", path: "/uploads/a.jpg" },
        { name: "b.pdf", path: "/uploads/b.pdf" },
      ],
      notify: false,
    },
  ]);

  // Single attachment with empty prompt
  await sendShortcut(
    fakeLink,
    {
      prompt: "",
      wait: false,
      notify: true,
      attachments: [{ name: "only.txt", uri: "file:///tmp/only.txt" }],
      upload,
    },
    new AbortController().signal,
  );
  const thirdSend = calls.filter((c) => c.method === "send")[2];
  assert.equal(thirdSend.args[1], "See the attached file.");

  // Over-limit (>10 attachments) rejects before touching the link
  const beforeCalls = calls.length;
  const tooMany = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, uri: `file:///tmp/f${i}.txt` }));
  await assert.rejects(
    sendShortcut(fakeLink, { prompt: "hi", wait: false, notify: true, attachments: tooMany, upload }, new AbortController().signal),
    /up to 10 files/i,
  );
  await assert.rejects(
    sendShortcut(fakeLink, { prompt: "   ", wait: false, notify: true, attachments: [], upload }, new AbortController().signal),
    /prompt/i,
  );
  assert.equal(calls.length, beforeCalls);
});

test("shortcutWorkflows returns workflow metadata for the picker", async () => {
  const workflows: Workflow[] = [
    { id: "wf-1", name: "Morning Brief", description: "Daily digest", enabled: true, nodes: [], edges: [], createdAt: 1, updatedAt: 2 },
    { id: "wf-2", name: "Release Check", enabled: false, nodes: [], edges: [], createdAt: 1, updatedAt: 2 },
  ];
  const fakeLink = {
    async call<T>(method: string): Promise<T> {
      assert.equal(method, "workflowsList");
      return { workflows, runs: [] } as T;
    },
  };
  const catalog = await shortcutWorkflows(fakeLink);
  assert.deepEqual(catalog, {
    workflows: [
      { id: "wf-1", name: "Morning Brief", description: "Daily digest", enabled: true },
      { id: "wf-2", name: "Release Check", description: "", enabled: false },
    ],
  });
});

test("runWorkflowShortcut handles no-wait, completion, failure, approval, and invalid JSON inputs", async () => {
  const makeRun = (overrides: Partial<WorkflowRun>): WorkflowRun => ({
    id: "wfr-1",
    workflowId: "wf-1",
    workflowName: "Morning Brief",
    status: "running",
    triggerNodeId: "t1",
    startedAt: 100,
    steps: {
      t1: { nodeId: "t1", kind: "trigger", label: "Manual", status: "completed", startedAt: 100, finishedAt: 100, outputs: { topic: "ai" } },
    },
    ...overrides,
  });

  // Invalid JSON inputs fail fast without calling the link
  let called = false;
  const untouched = {
    async call<T>(): Promise<T> {
      called = true;
      throw new Error("should not call");
    },
  };
  await assert.rejects(runWorkflowShortcut(untouched, { workflow: "wf-1", inputs: "{bad", wait: false }, new AbortController().signal), /JSON object/i);
  await assert.rejects(runWorkflowShortcut(untouched, { workflow: "wf-1", inputs: "[1, 2]", wait: false }, new AbortController().signal), /JSON object/i);
  await assert.rejects(runWorkflowShortcut(untouched, { workflow: "wf-1", inputs: '"str"', wait: false }, new AbortController().signal), /JSON object/i);
  assert.equal(called, false);

  // No-wait passes parsed inputs and returns confirmation
  const runCalls: unknown[][] = [];
  const noWaitLink = {
    async call<T>(method: string, ...args: unknown[]): Promise<T> {
      runCalls.push([method, ...args]);
      return makeRun({ status: "running" }) as T;
    },
  };
  assert.equal(
    await runWorkflowShortcut(noWaitLink, { workflow: "wf-1", inputs: '{"topic":"news"}', wait: false }, new AbortController().signal),
    "Started workflow.",
  );
  assert.deepEqual(runCalls, [["workflowRun", "wf-1", { inputs: { topic: "news" } }]]);

  // Wait for completion via link.sync and extract agent reply
  let syncCount = 0;
  const waitSuccessLink = {
    async call<T>(method: string): Promise<T> {
      if (method === "workflowRun") return makeRun({ status: "running" }) as T;
      if (method === "link.sync") {
        syncCount++;
        if (syncCount === 1) return { epoch: "e1", v: { workflowRuns: 1 }, parts: { workflowRuns: [] } } as T;
        if (syncCount === 2) return { epoch: "e1", v: { workflowRuns: 2 }, parts: { workflowRuns: [makeRun({ status: "running" })] } } as T;
        return {
          epoch: "e1",
          v: { workflowRuns: 3 },
          parts: {
            workflowRuns: [
              makeRun({
                status: "completed",
                finishedAt: 300,
                steps: {
                  t1: { nodeId: "t1", kind: "trigger", label: "Manual", status: "completed", startedAt: 100, finishedAt: 100, outputs: { topic: "news" } },
                  a1: { nodeId: "a1", kind: "agent", label: "Research", status: "completed", startedAt: 110, finishedAt: 250, outputs: { agent_reply: "Top 3 stories today." }, summary: "Top 3 stories today." },
                  o1: { nodeId: "o1", kind: "output", label: "Post", status: "completed", startedAt: 260, finishedAt: 300, summary: "Posted to Main" },
                },
              }),
            ],
          },
        } as T;
      }
      throw new Error("Unexpected: " + method);
    },
  };
  assert.equal(
    await runWorkflowShortcut(waitSuccessLink, { workflow: "wf-1", wait: true }, new AbortController().signal),
    "Top 3 stories today.",
  );

  // Wait for failure surfaces error
  const waitFailLink = {
    async call<T>(method: string): Promise<T> {
      if (method === "workflowRun") return makeRun({ status: "running" }) as T;
      if (method === "link.sync") {
        return { epoch: "e1", v: { workflowRuns: 2 }, parts: { workflowRuns: [makeRun({ status: "failed", error: "Research: Model offline" })] } } as T;
      }
      throw new Error("Unexpected: " + method);
    },
  };
  await assert.rejects(
    runWorkflowShortcut(waitFailLink, { workflow: "wf-1", wait: true }, new AbortController().signal),
    /Research: Model offline/,
  );

  // Wait for approval surfaces approval message
  const waitApprovalLink = {
    async call<T>(method: string): Promise<T> {
      if (method === "workflowRun") return makeRun({ status: "waiting_approval" }) as T;
      if (method === "link.sync") return { epoch: "e1", v: {}, parts: {} } as T;
      throw new Error("Unexpected: " + method);
    },
  };
  await assert.rejects(
    runWorkflowShortcut(waitApprovalLink, { workflow: "wf-1", wait: true }, new AbortController().signal),
    /waiting for your approval/i,
  );

  // Output extraction fallback checks
  assert.equal(
    extractWorkflowOutput(makeRun({ status: "completed" })),
    "Workflow completed.",
  );
  assert.equal(
    extractWorkflowOutput(
      makeRun({
        status: "completed",
        steps: {
          t1: { nodeId: "t1", kind: "trigger", label: "Manual", status: "completed", startedAt: 100, finishedAt: 100 },
          o1: { nodeId: "o1", kind: "output", label: "Notify", status: "completed", startedAt: 110, finishedAt: 120, summary: "Sent notification: Ready" },
        },
      }),
    ),
    "Sent notification: Ready",
  );
});
