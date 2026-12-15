import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Workspace } from "../desktop/workspace.mjs";
import { Panels } from "../desktop/panels.mjs";
import { applyBotA2uiMessages, applyPaymentReview } from "../desktop/a2ui-host.mjs";
import { buildPaymentApprovalA2uiMessages } from "../desktop/payment-review.mjs";
import { withInboxActions } from "../desktop/inbox-actions.mjs";
import { decide } from "../desktop/notify.mjs";
import { gadgetPart } from "../desktop/link/gadget.mjs";
import { botCard } from "../desktop/link/cards.mjs";
import { transcriptOf } from "../desktop/link/chat-export.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
function fixture() {
  const now = Date.now(),
    bot = { id: "b", name: "Scout", look: {} },
    device = { gadget: { botId: bot.id } };
  const chat = {
    id: "c",
    botId: bot.id,
    title: "Local",
    messages: [{ role: "user", text: "Show", runId: "r", time: now - 2000 }],
    time: now,
  };
  const run = { id: "r", chatId: chat.id, time: now - 1500, status: "Working" },
    task = { run, stream: "", speaker: bot.id, replyFrom: 1 };
  const ws = {
    state: {
      bots: [bot],
      runs: [run],
      chats: [chat],
      requests: [],
      tasks: [],
      panels: [],
      settings: {},
      workflowRuns: [],
      projects: [],
    },
    active: new Map([[chat.id, task]]),
    frames: { create: () => "f" },
    events: new EventEmitter(),
    save() {},
    recordHumanMentions() {},
    chat: () => chat,
    bot: () => bot,
    turnPeople: () => ({ starter: "owner", writer: "owner", people: ["owner"], needs() {} }),
  };
  const commit = (text = "") => {
    run.status = "Completed";
    run.finished = now - 500;
    Workspace.prototype.commitAssistantReply.call(ws, chat, run, task, text, bot);
  };
  const gadget = (...requests) => gadgetPart({ device, bots: [bot], chat, live: { requests }, now });
  return { ws, bot, chat, run, task, commit, now, gadget };
}
for (const [name, input] of [
  ["render_card", { title: "Weekly total", blocks: [{ type: "metric", label: "Score", value: "42" }] }],
  ["render_widget", { title: "Weekly total", kind: "metric", items: [{ label: "Score", value: 42 }] }],
])
  test(`${name} has one compact preview after real host commit`, async () => {
    const { ws, bot, chat, run, task, commit, now, gadget } = fixture();
    await new Panels(ws)
      .tools(bot, chat, run, task)
      .find((t) => t.name === name)
      .handler(input);
    commit();
    assert.equal(chat.messages.length, 2);
    assert.equal(chat.messages[1].textFromCards, true);
    assert.match(gadget().reply.text, /Weekly total/);
    assert.equal(decide({ type: "turn", chat, bot, run }, { focused: false, now: new Date(now) }).body, "Weekly total");
    assert.equal(botCard(ws.state, bot.id, { now }).detail.c[0].r, "Weekly total");
    const delivered = baseParts(ws.state, { serverId: "fixture", name: "fixture", capabilities: [] }, { b: {} });
    assert.match(delivered.chats[0].last.text, /Weekly total/);
    const exported = transcriptOf(chat, { runs: [run], now });
    assert.deepEqual(exported.turns.at(-1).cards, ["Weekly total"]);
  });
test("deleteSurface removes only the deleted summary; the last shell is never spoken", () => {
  const { ws, bot, chat, run, commit, gadget } = fixture();
  const events = ["First", "Second"].map((surfaceId) => ({
    version: "1.0",
    createSurface: {
      surfaceId,
      catalogId: "https://botkins.app/a2ui/catalog/v1.json",
      components: [{ id: "root", component: "Text", text: surfaceId }],
    },
  }));
  applyBotA2uiMessages(ws, bot, chat, run, events);
  commit();
  for (const id of ["First", "Second"]) {
    applyBotA2uiMessages(ws, bot, chat, { id: "delete" + id, chatId: chat.id }, [
      { version: "1.0", deleteSurface: { surfaceId: id } },
    ]);
    if (id === "First") assert.equal(chat.messages.at(-1).text, "Second");
  }
  assert.equal(gadget().reply, undefined);
  assert.equal(chat.messages.at(-1).text, "[SILENT]");
});
test("Gadget skips expired requests and sends complex decisions to the app", () => {
  const { chat, now, gadget } = fixture();
  const req = { id: "q", chatId: chat.id, kind: "question", title: "Prompt" };
  assert.equal(gadget({...req,review:true}).request,undefined);
  for (const extra of [{ group: {} }, { questions: [{}, {}] }]) {
    const data = gadget({ ...req, id: "stale", expiresAt: now - 1 }, { ...req, ...extra }).request;
    assert.equal(data.id, "q");
    assert.equal(data.kind, "open");
  }
  const data = gadget({ ...req, kind: "secure", preview: "private", choices: ["private"] }).request;
  assert.ok(!JSON.stringify(data).includes("private"));
  assert.notEqual(data.title, req.title);
});
test("the unopened Watch fallback never repeats an answer receipt or silent shell", () => {
  const { ws, chat } = fixture();
  chat.messages.push(
    { role: "assistant", text: "Visible" },
    { role: "user", text: "Private decision", answer: { requestId: "q" }, receipt: true },
    { role: "assistant", text: "[SILENT]" },
  );
  const summary = baseParts(ws.state, { serverId: "fixture", name: "fixture", capabilities: [] }, { b: {} }).chats[0];
  assert.equal(summary.last.text, "Visible");
  assert.equal(summary.count, 4);
});
test("legacy fallback never repeats user-visible prose, duplicates a reply, or narrates HTML", async () => {
  const { ws, bot, chat, run, task, commit } = fixture();
  run.cards = [{ title: "Local chart", blocks: [{ type: "html", html: "<div>do not announce</div>" }] }];
  const { attachRunLegacyCards } = await import("../desktop/a2ui-host.mjs");
  commit();
  attachRunLegacyCards(chat, run, bot.id, 1);
  assert.equal(chat.messages.length, 2);
  assert.equal(chat.messages.at(-1).text, "Local chart");
  const second = fixture();
  second.run.cards = run.cards;
  second.commit("Plain reply");
  assert.equal(second.chat.messages.length, 2);
  assert.equal(second.chat.messages.at(-1).text, "Plain reply");
});
test("only a host-issued open checkout enters the Inbox, once, with no data or order action", () => {
  const { ws, bot, chat, run, commit } = fixture();
  const surfaceId = "payment_approval_fixture";
  const inputs = {
    surfaceId,
    merchant: "Local fixture",
    amount: 100,
    currency: "usd",
    status: "created",
    canReview: true,
    canCancel: true,
    order: { lineItems: [{ name: "Sample", quantity: 1, unitAmount: 100 }] },
  };
  const actions = () => withInboxActions([chat], [run])[0].inboxActions ?? [];
  applyPaymentReview(ws, bot, chat, run, buildPaymentApprovalA2uiMessages(inputs));
  assert.equal(actions().length, 1);
  commit();
  assert.equal(actions().length, 1);
  assert.equal(actions()[0].kind, "approval");
  assert.ok(!JSON.stringify(actions()).includes(inputs.merchant));
  const surface = chat.messages.at(-1).a2uiSurfaces[0];
  surface.hostPayment = false;
  assert.equal(actions().length, 0);
  surface.hostPayment = true;
  surface.state = "dismissed";
  assert.equal(actions().length, 0);
});
