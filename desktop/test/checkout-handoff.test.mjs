import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkoutHandoffHelp, checkoutHelp, isCheckoutHandoffReason } from "../desktop/browser/checkout-help.mjs";
import { offerCheckoutHandoff } from "../desktop/browser/checkout-handoff.mjs";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";
import { WorkingTab, withWorkingTab, guardWorkingTools } from "../desktop/browser/working-tab.mjs";
import { BrowserRouter } from "../desktop/browser/router.mjs";
import { BrowserExtensionTools } from "../desktop/browsertools.mjs";
import { AgentPayments } from "../desktop/agent-payments.mjs";
import { MAX_PANELS, SidePane } from "../desktop/sidepane.mjs";
import { Screen } from "../desktop/link/screen.mjs";

const JPEG = Buffer.concat([Buffer.from([255, 216, 255, 192, 0, 17, 8, 0, 10, 0, 20]), Buffer.alloc(12), Buffer.from([255, 217])]).toString("base64");

function makeEngine(tabId = 7, overrides = {}) {
  const tab = {
    id: tabId,
    targetId: `target-${tabId}`,
    sessionId: `session-${tabId}`,
    navigationVersion: 1,
    refMap: new Map([["e1", {}]]),
    prevRefKeys: new Map([["k1", "e1"]]),
    ...overrides.tab,
  };
  const calls = [];
  const engine = {
    cdp: {
      closed: false,
      async send(method, params, options) {
        calls.push({ method, params, options });
        if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800, pageX: 0, pageY: 0 } };
        if (method === "Page.captureScreenshot") return { data: JPEG };
        if (method === "Runtime.evaluate") return { result: { value: true } };
        return {};
      },
    },
    tabsById: new Map([[tabId, tab]]),
    tabIdByTarget: new Map([[tab.targetId, tabId]]),
    payments: { busy: false, locked: false, ...overrides.payments },
    async _getIsolatedWorld() { return { executionContextId: 1 }; },
    async call() { return { tabId }; },
    ...overrides.engine,
  };
  return { engine, tab, calls };
}

function makeFixture(overrides = {}) {
  const tabId = overrides.tabId ?? 7;
  const { engine, tab, calls } = makeEngine(tabId, overrides);
  const workingTab = new WorkingTab(engine);
  let computerPauses = 0;
  let saves = 0;
  workingTab.pauseComputer = async () => { computerPauses++; };
  workingTab.resumeComputer = async () => {};

  const bot = { id: "bot-1", name: "Glory", ...overrides.bot };
  const chat = { id: "chat-1", messages: [], ...overrides.chat };
  const run = { id: "run-1", chatId: chat.id, ...overrides.run };
  const task = { run, stopped: false, ended: false, ...overrides.task };

  const ws = {
    closing: false,
    active: new Map([[chat.id, task]]),
    state: { runs: [run] },
    chat: () => chat,
    workingTab,
    frames: { remove() {} },
    canControlBrowser: () => true,
    accessForTurn: () => ({ member: false, agent: false }),
    peopleOf: () => ({ invited: [] }),
    policyFor: () => "always",
    save: () => { saves++; },
    ...overrides.ws,
  };
  ws.sidepane = overrides.sidepane ?? new SidePane(ws);

  const state = {
    bot,
    chat,
    run,
    task,
    browserDeviceId: "native",
    tabId,
    tabOrigin: "https://shop.example",
    merchantUrl: "https://shop.example/checkout/secret-session?key=supersecret",
    merchantName: "Private Checkout Store DOM Title",
    approvalUrl: "https://app.link.com/approve/lsrq_secret_123",
    actionUrl: "https://app.link.com/action/lsrq_secret_456",
    handle: "pay_secret_handle",
    spendRequestId: "lsrq_secret_789",
    status: "created",
    credentialType: "card",
    localCard: true,
    dispatched: false,
    applied: false,
    submitted: false,
    secretTabProtected: false,
    order: {
      merchantName: "Private Checkout Store DOM Title",
      origin: "https://shop.example",
      delivery: "123 Secret Home Street",
      lineItems: [{ name: "Private Item Title", quantity: 1, unitAmount: 1999, variant: "Secret" }],
    },
    ...overrides.state,
  };

  return {
    ws,
    state,
    engine,
    tab,
    calls,
    workingTab,
    bot,
    chat,
    run,
    task,
    saves: () => saves,
    computerPauses: () => computerPauses,
  };
}

test("checkoutHelp and checkoutHandoffHelp provide clear owner instructions without leaking codes or URLs", () => {
  const saved = checkoutHelp("saved_card_only");
  assert.ok(saved.length > 15);
  assert.doesNotMatch(saved, /saved_card_only|https?:\/\//i);
  assert.match(saved, /security code/i);
  assert.match(saved, /Add new card/);
  assert.match(checkoutHelp("duplicate_fields"), /Close the extra payment form/);
  assert.match(checkoutHelp('frame_unavailable'), /leave checkout open for you to finish/);

  const eligible = [
    "saved_card_only", "no_card_fields", "invalid_fields", "duplicate_fields",
    "multiple_submit_buttons", "ambiguous_scope", "no_submit_button",
    "no_token_target", "total_unreadable", "checkout_unverified", "unverified",
  ];
  for (const code of eligible) {
    assert.equal(isCheckoutHandoffReason(code), true, code);
    const openText = checkoutHandoffHelp(code, { opened: true });
    const closedText = checkoutHandoffHelp(code, { opened: false });
    assert.ok(openText && closedText, code);
    for (const text of [openText, closedText]) {
      assert.doesNotMatch(text, new RegExp(code), `raw code leaked in ${code}`);
      assert.doesNotMatch(text, /https?:\/\/|—/, `URL or em-dash in ${code}`);
      assert.match(text, /Screen/);
      assert.match(text, /Show browser/);
      assert.match(text, /Take control/);
      assert.match(text, /Hand back/);
    }
    assert.match(closedText, /Reopen the side pane/);
  }

  for (const blocked of [
    "cross_site_action", "origin_changed", "frame_origin",
    "order_mismatch", "amount_mismatch", "total_mismatch",
    "order_changed", "checkout_changed", "unknown_reason", "", null, undefined, 42,
  ]) {
    assert.equal(isCheckoutHandoffReason(blocked), false, String(blocked));
    assert.equal(checkoutHandoffHelp(blocked), null, String(blocked));
  }
});

test("offerCheckoutHandoff pins and pauses the same native tab, fronts Screen, and supports live owner control + handback", async (t) => {
  const f = makeFixture({ tabId: 9 });
  // Simulate an older working tab before checkout cleaned/replaced or switched tabs.
  f.workingTab.source = { browser: "native", tabId: 3, page: { live: () => false } };
  const screen = new Screen({ workingTab: f.workingTab, mode: () => "control", dirs: [] });
  t.after(() => screen.dispose());

  let displayDrained = false;
  const origOnPause = f.workingTab.onPause;
  f.workingTab.onPause = async () => {
    displayDrained = true;
    return origOnPause?.();
  };

  const result = await offerCheckoutHandoff(f.ws, f.state, "saved_card_only");
  assert.ok(result);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.deepEqual(Object.keys(result).sort(), [
    "browser", "id", "instructions", "kind", "next", "opened", "panelId", "paused", "reason", "sameTab", "tabId",
  ]);
  assert.equal(result.kind, "screen_tab");
  assert.equal(result.sameTab, true);
  assert.equal(result.browser, "native");
  assert.equal(result.tabId, 9);
  assert.equal(result.reason, "saved_card_only");
  assert.equal(result.paused, true);
  assert.equal(result.opened, true);
  assert.match(result.instructions, /merchant-saved card security code/i);
  assert.match(result.instructions, /Show browser/);
  assert.match(result.instructions, /Take control/);
  assert.match(result.instructions, /Hand back/);
  assert.match(result.next, /Do not retry payment or submit/i);

  // Host state: exact same tab pinned, tools paused, display & computer drained, Screen panel fronted.
  assert.equal(f.workingTab.paused, true);
  assert.equal(f.workingTab.source.browser, "native");
  assert.equal(f.workingTab.source.tabId, 9);
  assert.equal(f.engine.workingTabPinned(), true);
  assert.equal(displayDrained, true);
  assert.equal(f.computerPauses(), 1);
  assert.equal(f.saves(), 1);
  assert.equal(f.chat.pane.panels.length, 1);
  assert.equal(f.chat.pane.panels[0].id, result.panelId);
  assert.equal(f.chat.pane.panels[0].kind, "screen");
  assert.equal(f.chat.pane.active, result.panelId);
  assert.equal(f.chat.pane.ask.panelId, result.panelId);

  // State was not mutated and no browser input/submit occurred during handoff.
  assert.equal(f.state.status, "created");
  assert.equal(f.state.dispatched, false);
  assert.equal(f.calls.length, 0);

  // Bot browser/computer tools are blocked while paused.
  await assert.rejects(withWorkingTab(f.ws, "browser_click", () => 1), /paused/i);

  // Idempotent repeat call reuses the single Screen panel on the same tab.
  const again = await offerCheckoutHandoff(f.ws, f.state, "saved_card_only");
  assert.equal(again.panelId, result.panelId);
  assert.equal(again.id, result.id);
  assert.equal(f.chat.pane.panels.length, 1);

  // Owner opens the exact same tab via Screen -> Show browser -> Take control -> input -> Hand back.
  const shown = await screen.tab.call(screen.tab.local, "show");
  assert.equal(shown.kind, "native");
  assert.equal(shown.tabId, 9);
  assert.equal(shown.phase, "paused");
  assert.equal(shown.canControl, true);
  assert.ok(shown.frame?.jpeg);

  const taken = await screen.tab.call(screen.tab.local, "take", { id: shown.id });
  assert.equal(taken.phase, "control");
  assert.ok(taken.lease);

  await screen.tab.call(screen.tab.local, "input", { id: shown.id, lease: taken.lease, events: [{ type: "text", text: "123" }] });
  assert.ok(f.calls.some((c) => c.method === "Input.insertText" && c.params.text === "123"));

  await screen.tab.call(screen.tab.local, "back", { id: shown.id, lease: taken.lease, confirmed: true });
  assert.equal(f.workingTab.paused, false);
  await assert.rejects(withWorkingTab(f.ws, "browser_click", () => 1), /fresh browser_snapshot/i);
  await withWorkingTab(f.ws, "browser_snapshot", () => ({ ok: true }));
  assert.equal(await withWorkingTab(f.ws, "browser_click", () => "ok"), "ok");
});

test("#1130 a pending offer parks the resolved tab, including an implicit pin, not other browser tabs", async () => {
  const f = makeFixture();
  const calls = [];
  f.engine.activeTabId = f.tab.id;
  f.engine.call = async (name, args) => {
    calls.push(name);
    return { tabId: name === 'browser_open' ? 8 : args.tabId ?? f.engine.activeTabId };
  };
  const router = new BrowserRouter({ nativeEngine: f.engine, nativeEnabled: true });
  guardWorkingTools(f.ws, f.workingTab, router);
  const tools = new BrowserExtensionTools(f.ws, () => router).tools(f.bot, f.chat, f.run, f.task);
  const call = (name, args = {}) => tools.find(t => t.name === name).handler({ browser: 'native', ...args });
  await call('browser_snapshot', { tabId: 7 });
  const handoff = await offerCheckoutHandoff(f.ws, f.state, 'no_card_fields');
  await assert.rejects(call('browser_snapshot'), /paused|owner/i);
  await assert.rejects(call('browser_click', { tabId: 7 }), /paused|owner/i);
  await assert.rejects(call('browser_batch', { tabId: 7 }), /paused|owner/i);
  await assert.rejects(call('browser_cdp', { tabId: 8 }), /paused|owner/i);
  await assert.rejects(withWorkingTab(f.ws, 'computer_observe', () => assert.fail()), /paused/i);
  assert.equal(JSON.parse(await call('browser_open', { url: 'https://elsewhere.example' })).tabId, 8);
  assert.equal(JSON.parse(await call('browser_snapshot')).tabId, 8);
  await call('browser_click', { tabId: 8 });
  assert.deepEqual(calls, ['browser_snapshot', 'browser_open', 'browser_snapshot', 'browser_click']);
  assert.equal(f.workingTab.source.tabId, handoff.tabId);
  f.ws.sidepane.act(f.chat.id, 'closed');
  await assert.rejects(call('browser_click', { tabId: 7 }), /fresh browser_snapshot/);
  await call('browser_open', { url: 'https://elsewhere.example' });
  await call('browser_snapshot', { tabId: 8 });
  await assert.rejects(call('browser_click', { tabId: 7 }), /fresh browser_snapshot/);
  await call('browser_snapshot', { tabId: 7 });
  assert.equal(f.tab.refMap.size, 0);
  await call('browser_click', { tabId: 7 });
});

test("#1130 handoff status and cancel use a chat-bound id without a payment handle", async t => {
  const f = makeFixture();
  const agent = new AgentPayments(f.ws);
  t.after(() => { agent.receipts.close(); agent.plans.close(); });
  const tools = (bot = f.bot) => Object.fromEntries(agent.tools(bot, f.chat, f.run, f.task).map(tool => [tool.name, tool.handler]));
  const ask = () => offerCheckoutHandoff(f.ws, f.state, 'no_card_fields');
  const handoff = await ask();
  const args = { handle: handoff.id };
  const { payment_status, payment_cancel } = tools();
  assert.equal(JSON.parse(await payment_status(args)).status, 'manual_step');
  await assert.rejects(tools({ id: 'other' }).payment_cancel(args));
  f.chat.activeFork = 'other-fork';
  await assert.rejects(payment_cancel(args));
  delete f.chat.activeFork;
  assert.equal(f.workingTab.paused, true);
  assert.equal(JSON.parse(await payment_cancel(args)).status, 'canceled');
  assert.equal(f.workingTab.paused, false);
  const next = await ask();
  assert.notEqual(next.id, handoff.id);
  await assert.rejects(payment_cancel(args));
  f.ws.sidepane.act(f.chat.id, 'remove', next.panelId);
  await f.workingTab.browserStep('native', 'browser_snapshot', { tabId: 7 }, () => ({ tabId: 7 }));
  assert.equal(f.workingTab.paused, false);
});

test("#1130 automatic release never preempts private control or a disconnected lease", async () => {
  const f = makeFixture();
  const handoff = await offerCheckoutHandoff(f.ws, f.state, 'no_card_fields');
  const request = (action, options) => f.workingTab.request(action, 'viewer', options);
  await request('show');
  await request('take');
  const simulate = (tabId, name = 'browser_click') => f.workingTab.browserStep('native', name, { tabId }, () => ({ tabId }));
  assert.equal((await simulate(8)).tabId, 8);
  await assert.rejects(simulate(7), /paused/);
  f.ws.sidepane.act(f.chat.id, 'closed');
  await request('stop');
  assert.equal(await f.workingTab.releaseCheckout(handoff.id), false);
  assert.equal(f.workingTab.paused, true);
  await assert.rejects(f.workingTab.browserStep('native', 'browser_snapshot', { tabId: 7 }, () => assert.fail()), /paused|owner/i);
  await request('show', { recovery: true });
  await request('back', { confirmed: true, recovery: true });
  assert.equal(f.workingTab.paused, false);
  assert.ok(!f.workingTab.checkout);
  await simulate(8, 'browser_open');
  await simulate(8, 'browser_snapshot');
  await assert.rejects(simulate(7), /fresh browser_snapshot/);
  await simulate(7, 'browser_snapshot');
  await simulate(7);
});

test("#1130 only a new owner instruction in the offering chat withdraws the pending offer", async t => {
  const { Workspace } = await import('./starter.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'checkout-chat-'));
  const ws = new Workspace(dir, async () => assert.fail(), () => {});
  t.after(() => { ws.close(); rmSync(dir, { recursive: true, force: true }); });
  ws.startTurn = async () => {};
  const id = ws.createChat('pip');
  const f = makeFixture({ chat: { id }, bot: { id: 'pip' } });
  ws.workingTab = f.workingTab;
  const handoff = await offerCheckoutHandoff(f.ws, f.state, 'no_card_fields');
  const owner = { ownerInstruction: true };
  await ws.send(ws.createChat('pip'), 'Other chat', owner);
  await ws.send(id, 'Card event');
  await ws.send(id, 'Not a human message', { ...owner, internal: true });
  await ws.send(id, 'Automated event', { ...owner, reaction: true });
  assert.ok(handoff && ws.workingTab.paused);
  await ws.submit(id, 'Reload the checkout', owner);
  await ws.workingTab.browserStep('native', 'browser_snapshot', { tabId: 7 }, () => ({ tabId: 7 }));
  assert.equal(ws.workingTab.paused, false);
  const task = { run: { id: 'active', chatId: id, botId: 'pip', status: 'Working' }, deliverSteer: async () => true };
  ws.active.set(id, task);
  ws.submit(id, 'Earlier message', { ...owner, delivery: 'queue' });
  assert.equal(ws.queues.get(id).length, 1);
  const newer = await offerCheckoutHandoff(f.ws, f.state, 'no_card_fields');
  ws.active.delete(id);
  ws.drain(id);
  assert.ok(newer && !ws.workingTab.checkout.releasing);
  ws.active.set(id, task);
  ws.submit(id, 'Resume this tab', { ...owner, delivery: 'steer' });
  await task.steering;
  await ws.workingTab.checkout?.releasing;
  ws.active.delete(id);
  assert.equal(ws.workingTab.paused, false);
});

test("#1130 a failed Screen offer does not leave an orphan pause", async () => {
  const f = makeFixture();
  f.ws.sidepane.front = () => { throw new Error('panel closed'); };
  assert.equal(await offerCheckoutHandoff(f.ws, f.state, 'no_card_fields'), null);
  assert.equal(f.workingTab.paused, false);
});

test("offerCheckoutHandoff respects a side pane closed by the owner during this turn", async () => {
  const f = makeFixture();
  f.chat.pane = { panels: [], active: null, closed: { runId: f.run.id, at: Date.now() } };

  const result = await offerCheckoutHandoff(f.ws, f.state, "no_submit_button");
  assert.ok(result);
  assert.equal(result.opened, false);
  assert.equal(result.paused, true);
  assert.match(result.instructions, /Reopen the side pane/);
  assert.match(result.panelNote, /closed the side pane/);
  assert.equal(f.chat.pane.panels[0].unseen, true);
  assert.equal(f.chat.pane.ask, undefined);
});

test("offerCheckoutHandoff never exposes page content, credential values, or URLs", async () => {
  const f = makeFixture();
  f.state.card = { number: "4242424242429876", cvc: "847", last4: "9876" };
  f.state.token = "lpt_SUPER_SECRET_TOKEN";

  const result = await offerCheckoutHandoff(f.ws, f.state, "saved_card_only");
  assert.match(result.id, /^handoff_[\da-f-]{36}$/);
  const serialized = JSON.stringify({ ...result, id: undefined, panelId: undefined });
  for (const forbidden of [
    "https://", "http://", "shop.example", "app.link.com", "supersecret",
    "Private Checkout Store", "Private Item Title", "123 Secret Home Street",
    "4242424242429876", "9876", "847", "lpt_SUPER_SECRET_TOKEN",
    "pay_secret_handle", "lsrq_secret_",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }
});

test("offerCheckoutHandoff refuses ineligible reasons, non-native tabs, dispatched/locked checkouts, and unsafe turns with zero side effects", async () => {
  const cases = [
    ["security refusal: cross_site_action", {}, "cross_site_action"],
    ["security refusal: origin_changed", {}, "origin_changed"],
    ["security refusal: frame_origin", {}, "frame_origin"],
    ["term mismatch: order_mismatch", {}, "order_mismatch"],
    ["term mismatch: amount_mismatch", {}, "amount_mismatch"],
    ["term mismatch: total_mismatch", {}, "total_mismatch"],
    ["state drift: checkout_changed", {}, "checkout_changed"],
    ["unknown reason", {}, "something_else"],
    ["non-native browser", { state: { browserDeviceId: "ext-1" } }, "saved_card_only"],
    ["ACP checkout", { state: { acp: {} } }, "saved_card_only"],
    ["invalid tabId", { state: { tabId: 0 } }, "saved_card_only"],
    ["already dispatched", { state: { dispatched: true } }, "saved_card_only"],
    ["journal dispatched", { state: { journal: { dispatched: () => true } } }, "saved_card_only"],
    ["already applied", { state: { applied: true } }, "saved_card_only"],
    ["already submitted", { state: { submitted: true } }, "saved_card_only"],
    ["secretTabProtected", { state: { secretTabProtected: true } }, "saved_card_only"],
    ["orderId present", { state: { orderId: "ord_1" } }, "saved_card_only"],
    ["uncertain status", { state: { status: "uncertain" } }, "saved_card_only"],
    ["submitting status", { state: { status: "submitting" } }, "saved_card_only"],
    ["engine payment locked", { payments: { locked: true } }, "saved_card_only"],
    ["engine payment busy", { payments: { busy: true } }, "saved_card_only"],
    ["visible secret lock", { tab: { secretLock: { hasVisibleSecret: true } } }, "saved_card_only"],
    ["Screen control off", { ws: { canControlBrowser: () => false } }, "saved_card_only"],
    ["side_pane_show policy off", { ws: { policyFor: () => "off" } }, "saved_card_only"],
    ["side_pane_show policy ask", { ws: { policyFor: () => "ask" } }, "saved_card_only"],
    ["shared chat", { ws: { peopleOf: () => ({ invited: ["guest-1"] }) } }, "saved_card_only"],
    ["member access", { ws: { accessForTurn: () => ({ member: true }) } }, "saved_card_only"],
    ["stopped task", { task: { stopped: true } }, "saved_card_only"],
    ["ended task", { task: { ended: true } }, "saved_card_only"],
    ["closing workspace", { ws: { closing: true } }, "saved_card_only"],
    ["inactive turn", { ws: { active: new Map() } }, "saved_card_only"],
    ["scheduled run", { run: { scheduleId: "sched-1" } }, "saved_card_only"],
    ["proactive run", { run: { proactive: true } }, "saved_card_only"],
    ["helper chat", { chat: { helper: true } }, "saved_card_only"],
    ["subagent task", { task: { subagent: true } }, "saved_card_only"],
  ];

  for (const [label, overrides, reason] of cases) {
    const f = makeFixture(overrides);
    const prevSource = { browser: "native", tabId: 99, page: { live: () => true } };
    f.workingTab.source = prevSource;
    const out = await offerCheckoutHandoff(f.ws, f.state, reason);
    assert.equal(out, null, label);
    assert.equal(f.workingTab.paused, false, `${label}: must not pause`);
    assert.equal(f.workingTab.source, prevSource, `${label}: must not change workingTab.source`);
    assert.equal(f.saves(), 0, `${label}: must not save`);
    assert.equal(f.chat.pane?.panels?.length ?? 0, 0, `${label}: must not add Screen panel`);
  }
});

test("offerCheckoutHandoff never clobbers a closed tab, another paused/viewed tab, or a full pinned side pane", async () => {
  // 1. Missing/closed tab in engine
  {
    const f = makeFixture({ tabId: 7 });
    f.engine.tabsById.clear();
    const prevSource = { browser: "native", tabId: 5, page: { live: () => true } };
    f.workingTab.source = prevSource;
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, "saved_card_only"), null);
    assert.equal(f.workingTab.source, prevSource);
    assert.equal(f.workingTab.paused, false);
  }

  // 2. Closed CDP pipe
  {
    const f = makeFixture({ tabId: 7 });
    f.engine.cdp.closed = true;
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, "saved_card_only"), null);
    assert.equal(f.workingTab.paused, false);
  }

  // 3. Another tab is already paused
  {
    const f = makeFixture({ tabId: 7 });
    f.workingTab.source = { browser: "native", tabId: 5, page: { live: () => true } };
    f.workingTab.paused = true;
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, "saved_card_only"), null);
    assert.equal(f.workingTab.source.tabId, 5);
    assert.equal(f.saves(), 0);
  }

  // 4. Another tab has an active viewer
  {
    const f = makeFixture({ tabId: 7 });
    const otherSource = { browser: "native", tabId: 5, page: { live: () => true } };
    f.workingTab.source = otherSource;
    f.workingTab.viewer = { token: "v1", source: otherSource };
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, "saved_card_only"), null);
    assert.equal(f.workingTab.source, otherSource);
    assert.equal(f.workingTab.paused, false);
  }

  // 5. All MAX_PANELS slots are pinned and none is Screen: must NOT leave workingTab paused
  {
    const f = makeFixture({ tabId: 7 });
    f.chat.pane = {
      panels: Array.from({ length: MAX_PANELS }, (_, i) => ({ id: `p${i}`, kind: "table", title: `T${i}`, pinned: true })),
      active: "p0",
    };
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, "saved_card_only"), null);
    assert.equal(f.workingTab.paused, false);
    assert.equal(f.saves(), 0);
  }

  // 6. Calling after state.controller is aborted (e.g. after #stop(state, "invalid")) still works while turn is live
  {
    const f = makeFixture({ tabId: 7 });
    const controller = new AbortController();
    controller.abort();
    f.state.controller = controller;
    f.state.status = "invalid";
    const out = await offerCheckoutHandoff(f.ws, f.state, "saved_card_only");
    assert.ok(out);
    assert.equal(out.paused, true);
    assert.equal(out.tabId, 7);
  }
});

test("real headless Chromium: saved_card_only refusal hands off the same checkout tab to the owner", { skip: !findChromiumExecutable(), timeout: 20000 }, async (t) => {
  const executable = findChromiumExecutable();
  const server = http.createServer((_, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<!doctype html><main data-checkout-id="saved-card-checkout">
      <h1 data-testid="merchant-name">Saved Card Store</h1>
      <div data-line-item data-one-time="true"><span class="item-name">Notebook</span>
        <span class="item-quantity">1</span> at <span class="unit-price">$14.00</span></div>
      <div class="delivery-summary">Standard delivery</div>
      <span id="total" data-testid="order-total" data-currency="USD">Order total: $14.00</span>
      <input id="cvv" autocomplete="cc-csc" placeholder="Security code">
      <button type="button" onclick="window.clicks=(window.clicks||0)+1">Place order</button>
    </main>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const engine = new NativeBrowserEngine({ executable, persist: false, displayMode: "headless", allowPrivate: true });
  t.after(async () => {
    await engine.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const { id: tabId } = await engine.call("browser_open", { url: `${origin}/checkout` });
  const inspection = await engine.paymentInspect({ tabId, origin, credentialType: "card", currency: "usd", phase: "review" });
  assert.equal(inspection.supported, false);
  assert.equal(inspection.refusalCode, "saved_card_only");

  const workingTab = new WorkingTab(engine);
  const screen = new Screen({ workingTab, mode: () => "control", dirs: [] });
  t.after(() => screen.dispose());

  const bot = { id: "bot-1", name: "Glory" };
  const chat = { id: "chat-1", messages: [] };
  const run = { id: "run-1", chatId: chat.id };
  const task = { run, stopped: false, ended: false };
  const ws = {
    closing: false,
    active: new Map([[chat.id, task]]),
    state: { runs: [run] },
    workingTab,
    frames: { remove() {} },
    canControlBrowser: () => true,
    accessForTurn: () => ({ member: false, agent: false }),
    peopleOf: () => ({ invited: [] }),
    policyFor: () => "always",
    save() {},
  };
  ws.sidepane = new SidePane(ws);

  const handoff = await offerCheckoutHandoff(ws, {
    bot, chat, run, task, browserDeviceId: "native", tabId, tabOrigin: origin, status: "created",
  }, inspection.refusalCode);
  assert.ok(handoff);
  assert.equal(handoff.sameTab, true);
  assert.equal(handoff.tabId, tabId);
  assert.equal(handoff.paused, true);
  assert.equal(JSON.stringify(handoff).includes(origin), false);

  // Owner views and controls that exact same tab through Screen.
  const shown = await screen.tab.call(screen.tab.local, "show");
  assert.equal(shown.tabId, tabId);
  assert.equal(shown.phase, "paused");
  assert.ok(shown.frame.jpeg.startsWith("/9j/"));

  const taken = await screen.tab.call(screen.tab.local, "take", { id: shown.id });
  const sessionId = engine.tabsById.get(tabId).sessionId;
  const evalPage = (expression) => engine.cdp.send("Runtime.evaluate", { expression, returnByValue: true }, { sessionId });
  await evalPage(`document.querySelector('#cvv').focus()`);
  await screen.tab.call(screen.tab.local, "input", { id: shown.id, lease: taken.lease, events: [{ type: "text", text: "739" }] });
  assert.equal((await evalPage(`document.querySelector('#cvv').value.length`)).result.value, 3);
  assert.equal((await evalPage(`window.clicks || 0`)).result.value, 0);

  // Hand back refuses while the private CVV field still holds a value, then succeeds once cleared.
  await assert.rejects(screen.tab.call(screen.tab.local, "back", { id: shown.id, lease: taken.lease, confirmed: true }), /private/i);
  await evalPage(`document.querySelector('#cvv').value = ''`);
  await screen.tab.call(screen.tab.local, "back", { id: shown.id, lease: taken.lease, confirmed: true });
  assert.equal(workingTab.paused, false);
  await screen.tab.call(screen.tab.local, "stop", { id: shown.id });
});
