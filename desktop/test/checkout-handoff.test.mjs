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
  assert.match(checkoutHelp('frame_unavailable'), /hosted card form/);

  for (const code of ['verification_required', '3ds_required']) {
    assert.equal(isCheckoutHandoffReason(code), true, code);
    const text = checkoutHandoffHelp(code);
    assert.match(text, /verification/);
    assert.doesNotMatch(text, new RegExp(code));
    assert.doesNotMatch(text, /https?:\/\/|screen|take control|hand back/i);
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

test('agent recovery: ordinary checkout problems never pause the viewer or offer a screen', async () => {
  const f = makeFixture();
  for (const reason of ['saved_card_only', 'no_card_fields', 'frame_unavailable', 'total_unreadable', 'duplicate_fields',
    'multiple_submit_buttons', 'no_token_target', 'no_submit_button', 'checkout_unverified', 'invalid_fields', 'ambiguous_scope']) {
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, reason), null, reason);
    assert.equal(f.workingTab.paused, false);
    assert.ok(!f.chat.pane?.panels.length);
  }
});

test('agent recovery: a bank check keeps Screen optional and resumes from the next instruction', async () => {
  const f = makeFixture();
  const step = await offerCheckoutHandoff(f.ws, f.state, '3ds_required');
  assert.ok(step && !step.opened && !f.chat.pane?.panels.length);
  assert.match(step.instructions, /bank verification/);
  assert.doesNotMatch(step.instructions, /screen|hand back/i);
  await f.workingTab.dismissCheckout(f.chat);
  assert.equal(f.workingTab.paused, false);
});

test("an optional owner viewer can control and return the exact tab reserved for verification", async (t) => {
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

  const result = await offerCheckoutHandoff(f.ws, f.state, 'verification_required');
  assert.ok(result);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.deepEqual(Object.keys(result).sort(), [
    "browser", "id", "instructions", "kind", "next", "opened", "paused", "reason", "sameTab", "tabId",
  ]);
  assert.equal(result.kind, "screen_tab");
  assert.equal(result.sameTab, true);
  assert.equal(result.browser, "native");
  assert.equal(result.tabId, 9);
  assert.equal(result.reason, 'verification_required');
  assert.equal(result.paused, true);
  assert.equal(result.opened, false);
  assert.match(result.instructions, /merchant verification/);
  assert.match(result.next, /Do not retry payment or submit/i);

  // Host state: verification tab protected. No viewer or pane created.
  assert.equal(f.workingTab.paused, true);
  assert.equal(f.workingTab.source.browser, "native");
  assert.equal(f.workingTab.source.tabId, 9);
  assert.equal(f.engine.workingTabPinned(), true);
  assert.equal(displayDrained, true);
  assert.equal(f.computerPauses(), 1);
  assert.equal(f.chat.pane, undefined);
  assert.equal(f.saves(), 0);

  // State was not mutated and no browser input/submit occurred during handoff.
  assert.equal(f.state.status, "created");
  assert.equal(f.state.dispatched, false);
  assert.equal(f.calls.length, 0);

  // Bot browser/computer tools are blocked while paused.
  await assert.rejects(withWorkingTab(f.ws, "browser_click", () => 1), /paused/i);

  const again = await offerCheckoutHandoff(f.ws, f.state, 'verification_required');
  assert.equal(again.id, result.id);
  assert.equal(f.chat.pane, undefined);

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
  const handoff = await offerCheckoutHandoff(f.ws, f.state, 'verification_required');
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
  f.ws.sidepane.add(f.chat, f.bot, f.run, { kind: 'screen', title: 'Screen' });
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
  const ask = () => offerCheckoutHandoff(f.ws, f.state, 'verification_required');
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
  const panel = f.ws.sidepane.add(f.chat, f.bot, f.run, { kind: 'screen', title: 'Screen' });
  f.ws.sidepane.act(f.chat.id, 'remove', panel.id);
  await f.workingTab.browserStep('native', 'browser_snapshot', { tabId: 7 }, () => ({ tabId: 7 }));
  assert.equal(f.workingTab.paused, false);
});

test("#1130 automatic release never preempts private control or a disconnected lease", async () => {
  const f = makeFixture();
  const handoff = await offerCheckoutHandoff(f.ws, f.state, 'verification_required');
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
  const handoff = await offerCheckoutHandoff(f.ws, f.state, 'verification_required');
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
  const newer = await offerCheckoutHandoff(f.ws, f.state, 'verification_required');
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

test('chat resume: the original chat can request a fresh snapshot without reopening a disconnected Screen', async t => {
  const f = makeFixture();
  const { ws, engine, bot, chat, run, task, workingTab } = f;
  const screen = new Screen({ workingTab, mode: () => 'control', dirs: [] });
  t.after(() => screen.dispose());
  engine.call = async (_name, args) => ({ browser: 'native', tabId: args.tabId, ok: true });
  const router = new BrowserRouter({ nativeEngine: engine, nativeEnabled: true });
  guardWorkingTools(ws, workingTab, router);
  const snapshot = new BrowserExtensionTools(ws, () => router).tools(bot, chat, run, task).find(x => x.name === 'browser_snapshot');
  const read = (id = 7) => snapshot.handler({ browser: 'native', tabId: id });
  await read();
  const session = {deviceId:'owner-phone'};
  const shown = await screen.tab.call(session, 'show');
  await screen.tab.call(session, 'take', {id:shown.id});
  await screen.tab.call(session, 'stop', {id:shown.id});
  let asks = 0;
  ws.interactions = { async request(c, item, view, timeout, options) {
    assert.equal(c, chat);
    assert.equal(item, task);
    assert.equal(view.ownerOnly, true);
    assert.equal(view.kind, 'question');
    assert.equal(options.resumeDevice, session.deviceId);
    assert.equal(workingTab.viewer, null);
    return {action:'answer', value:view.choices[++asks === 1 ? 1 : 0]};
  } };
  await assert.rejects(read(8), /paused/i);
  assert.equal(asks, 0);
  await assert.rejects(read(), /paused/i);
  assert.equal(asks, 1);
  assert.ok(workingTab.paused);
  f.tab.secretLock = { hasVisibleSecret: true };
  await assert.rejects(read(), /private/i);
  assert.ok(workingTab.paused);
  delete f.tab.secretLock;
  assert.equal(JSON.parse(await read()).tabId, 7);
  assert.equal(workingTab.paused, false);
  assert.equal(workingTab.viewer, null);
  assert.equal(f.tab.refMap.size, 0);
  assert.equal(f.chat.pane, undefined);
});

test('late review: chat resume ends a live Screen viewer and removes the previous device reservation', async t => {
  const {workingTab, bot, chat} = makeFixture();
  const screen = new Screen({ workingTab, mode: () => 'control', dirs: [] });
  t.after(() => screen.dispose());
  const first = {deviceId:'first'}, next = {deviceId:'second'};
  workingTab.target('native', 7, undefined, { botId:bot.id, chatId:chat.id });
  const {id} = await screen.tab.call(first,'show');
  await screen.tab.call(first,'take',{id});
  await workingTab.resumeForSnapshot({bot, chat, input:{tabId:7}, allowed:() => true, confirm:async () => true});
  assert.equal(workingTab.viewer, null);
  assert.equal(screen.tab.viewer, null);
  assert.ok(!screen.tab.privateTo);
  assert.equal(screen.viewing.has(first.deviceId), false);
  await assert.rejects(screen.tab.call(first,'frame',{id}), /closed/);
  await workingTab.pause({browser:'native', tabId:7});
  assert.equal((await screen.tab.call(next,'show')).tabId, 7);
});

test('late review: watching follows the active turn and clears ownership when a non-owner route touches the tab', async t => {
  const {ws, engine, workingTab, bot, chat, run, task} = makeFixture();
  const router = new BrowserRouter({nativeEngine:engine,nativeEnabled:true});
  guardWorkingTools(ws,workingTab,router);
  const snapshot = new BrowserExtensionTools(ws, () => router).tools(bot,chat,run,task).find(x => x.name === 'browser_snapshot');
  const screen = new Screen({ workingTab, mode: () => 'control', dirs: [] });
  t.after(() => screen.dispose());
  workingTab.target('native',7,undefined,{botId:'old',chatId:'old'});
  const {id} = await screen.tab.call(screen.tab.local,'show');
  await snapshot.handler({browser:'native',tabId:7});
  assert.equal(workingTab.source.owner?.chatId,chat.id);
  await engine.call('browser_snapshot',{tabId:7});
  assert.equal(workingTab.source.owner,undefined);
  await snapshot.handler({browser:'native',tabId:7});
  await screen.tab.call(screen.tab.local,'take',{id});
  await screen.tab.call(screen.tab.local,'stop',{id});
  assert.ok(!screen.tab.viewer && screen.tab.privateTo);
  await workingTab.resumeForSnapshot({bot,chat,input:{tabId:7},allowed:() => true,confirm:async () => true});
  assert.equal(workingTab.paused,false);
  assert.ok(!screen.tab.privateTo);
});

test('late review: failure to take an unclaimed checkout never converts it to private control', async t => {
  const {ws, state, workingTab} = makeFixture();
  const screen = new Screen({workingTab,mode:() => 'control',dirs:[]});
  t.after(() => screen.dispose());
  const handoff = await offerCheckoutHandoff(ws,state,'verification_required');
  const {id} = await screen.tab.call(screen.tab.local,'show');
  workingTab.source.page.acquire = async () => { throw new Error('not acquired'); };
  await assert.rejects(screen.tab.call(screen.tab.local,'take',{id}));
  assert.ok(!workingTab.checkout.controlled && !workingTab.privateControl);
  assert.ok(!screen.tab.privateTo);
  assert.equal(await workingTab.releaseCheckout(handoff.id),true);
  assert.equal(workingTab.paused,false);
});

test('disconnection during takeover does not admit another viewer until the original request settles', async t => {
  const {ws,state,workingTab} = makeFixture();
  const screen = new Screen({workingTab,mode:() => 'control',dirs:[]});
  t.after(() => screen.dispose());
  const offer = await offerCheckoutHandoff(ws,state,'verification_required');
  const first = {deviceId:'first'}, next = {deviceId:'next'};
  const {id} = await screen.tab.call(first,'show');
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  workingTab.source.page.acquire = () => { started.resolve(); return finish.promise; };
  const pending = screen.tab.call(first,'take',{id});
  await started.promise;
  await screen.tab.call(first,'stop',{id});
  await assert.rejects(screen.tab.call(next,'show'), /other device/);
  finish.resolve();
  await assert.rejects(pending, /closed|stopped/);
  assert.equal(await workingTab.releaseCheckout(offer.id),true);
  assert.equal((await screen.tab.call(next,'show')).tabId,7);
});

test('chat resume: a new takeover invalidates an earlier answer and a different fork cannot request one', async () => {
  const f = makeFixture();
  const { workingTab, bot, chat } = f;
  workingTab.target('native', 7, undefined, { botId: bot.id, chatId: chat.id });
  async function take(token) {
    await workingTab.request('show', token);
    await workingTab.request('take', token, { controllerDevice:'phone' });
  }
  await take('first');
  const start = confirm => workingTab.resumeForSnapshot({ bot, chat, input:{tabId:7}, allowed:() => true, confirm });
  chat.activeFork = 'different';
  assert.equal(await start(assert.fail), undefined);
  delete chat.activeFork;
  const answer = Promise.withResolvers();
  const pending = start(() => answer.promise);
  await workingTab.request('stop', 'first');
  await take('second');
  answer.resolve(true);
  await assert.rejects(pending, /changed/i);
  assert.equal(workingTab.paused, true);
  assert.ok(workingTab.viewer.lease);
  const { tabId, browser, delta } = await start(async () => true);
  assert.deepEqual({tabId,browser,delta}, {tabId:7,browser:'native',delta:false});
  assert.equal(workingTab.paused, false);
  assert.equal(workingTab.viewer, null);
  await assert.rejects(workingTab.request('input', 'second', { events: [] }), /stopped|closed/i);
});

test("#1130 a failed verification reservation does not leave an orphan pause", async () => {
  const f = makeFixture();
  const pause = f.workingTab.pause.bind(f.workingTab);
  f.workingTab.pause = async args => { await pause(args); f.task.stopped = true; };
  assert.equal(await offerCheckoutHandoff(f.ws, f.state, 'verification_required'), null);
  assert.equal(f.workingTab.paused, false);
});

test("offerCheckoutHandoff respects a side pane closed by the owner during this turn", async () => {
  const f = makeFixture();
  f.chat.pane = { panels: [], active: null, closed: { runId: f.run.id, at: Date.now() } };

  const result = await offerCheckoutHandoff(f.ws, f.state, 'verification_required');
  assert.ok(result);
  assert.equal(result.opened, false);
  assert.equal(result.paused, true);
  assert.doesNotMatch(result.instructions, /side pane/);
  assert.equal(f.chat.pane.panels.length, 0);
  assert.equal(f.chat.pane.ask, undefined);
});

test("offerCheckoutHandoff never exposes page content, credential values, or URLs", async () => {
  const f = makeFixture();
  f.state.card = { number: "4242424242429876", cvc: "847", last4: "9876" };
  f.state.token = "lpt_SUPER_SECRET_TOKEN";

  const result = await offerCheckoutHandoff(f.ws, f.state, 'verification_required');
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
    const out = await offerCheckoutHandoff(f.ws, f.state, reason === 'saved_card_only' ? 'verification_required' : reason);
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
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, 'verification_required'), null);
    assert.equal(f.workingTab.source, prevSource);
    assert.equal(f.workingTab.paused, false);
  }

  // 2. Closed CDP pipe
  {
    const f = makeFixture({ tabId: 7 });
    f.engine.cdp.closed = true;
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, 'verification_required'), null);
    assert.equal(f.workingTab.paused, false);
  }

  // 3. Another tab is already paused
  {
    const f = makeFixture({ tabId: 7 });
    f.workingTab.source = { browser: "native", tabId: 5, page: { live: () => true } };
    f.workingTab.paused = true;
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, 'verification_required'), null);
    assert.equal(f.workingTab.source.tabId, 5);
    assert.equal(f.saves(), 0);
  }

  // 4. Another tab has an active viewer
  {
    const f = makeFixture({ tabId: 7 });
    const otherSource = { browser: "native", tabId: 5, page: { live: () => true } };
    f.workingTab.source = otherSource;
    f.workingTab.viewer = { token: "v1", source: otherSource };
    assert.equal(await offerCheckoutHandoff(f.ws, f.state, 'verification_required'), null);
    assert.equal(f.workingTab.source, otherSource);
    assert.equal(f.workingTab.paused, false);
  }

  // 5. Verification never competes for a side pane slot.
  {
    const f = makeFixture({ tabId: 7 });
    f.chat.pane = {
      panels: Array.from({ length: MAX_PANELS }, (_, i) => ({ id: `p${i}`, kind: "table", title: `T${i}`, pinned: true })),
      active: "p0",
    };
    const panels = [...f.chat.pane.panels];
    assert.ok(await offerCheckoutHandoff(f.ws, f.state, 'verification_required'));
    assert.deepEqual(f.chat.pane.panels, panels);
    await f.workingTab.dismissCheckout(f.chat);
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
    const out = await offerCheckoutHandoff(f.ws, f.state, 'verification_required');
    assert.ok(out);
    assert.equal(out.paused, true);
    assert.equal(out.tabId, 7);
  }
});

test("real headless Chromium: a saved card does not force Screen and voluntary control protects private entry", { skip: !findChromiumExecutable(), timeout: 20000 }, async (t) => {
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
  assert.equal(handoff, null);
  assert.equal(workingTab.paused, false);
  assert.equal(chat.pane, undefined);
  workingTab.target('native', tabId);

  // Owner views and controls that exact same tab through Screen.
  const shown = await screen.tab.call(screen.tab.local, "show");
  assert.equal(shown.tabId, tabId);
  assert.equal(shown.phase, "watch");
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
