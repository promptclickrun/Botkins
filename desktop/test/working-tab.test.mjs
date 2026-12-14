import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { WorkingTab, withWorkingTab } from '../desktop/browser/working-tab.mjs';
import { NativeBrowserEngine } from '../desktop/browser/native-engine.mjs';
import { findChromiumExecutable } from '../desktop/browser/chromium.mjs';
import { Screen } from '../desktop/link/screen.mjs';
import { authorize } from '../desktop/link/team.mjs';
import { tabViewer } from '../src/shared/tabViewer.ts';

test('only owner phones and desktops can use the working tab', () => {
  const who = { kind: 'owner' };
  const access = (principal, flags = {}) => authorize(principal, {}, 'link.screen.tab', [], flags);
  assert.ok(!access(who));
  assert.ok(access({ kind: 'member', memberId: 'member' }));
  assert.ok(access(who, { gadget: true }));
  assert.ok(access(who, { browser: true }));
});

test('Screen applies grants, session binding, physical capture exclusion and disconnect pause even with no display', async t => {
  const { workingTab, ws } = setup();
  let mode = 'off';
  let paired = true;
  const screen = new Screen({ workingTab, mode: () => mode, paired: () => paired, dirs: [], platform: 'linux', idleMs: 50 });
  t.after(() => screen.dispose());
  const session = { deviceId: 'owner-phone' };
  const ask = (action, options, caller = session) => screen.tab.call(caller, action, options);
  await assert.rejects(ask('show'), /off/i);
  mode = 'view';
  const first = await ask('show');
  assert.ok(first.frame.jpeg);
  assert.equal(first.canControl, false);
  await assert.rejects(ask('take', { id: first.id }), /off/i);
  await assert.rejects(ask('frame', { id: first.id }, { ...session }));
  mode = 'control';
  screen.modeChanged();
  const { id } = await ask('show');
  await ask('take', { id });
  await assert.rejects(screen.frame('other', {}), /private|paused/i);
  await assert.rejects(screen.input('other', '1', []), /private|paused/i);
  await sleep(90);
  await assert.rejects(ask('frame', { id }));
  await assert.rejects(withWorkingTab(ws, 'browser_snapshot', () => ({})), /paused/i);
  paired = false;
  await assert.rejects(ask('show'), /paired/i);
});

function setup() {
  const calls = [];
  const tab = { id: 7, sessionId: 'synthetic', refMap: new Map([['r1', 1]]), prevRefKeys: new Set(['r1']) };
  const engine = { tabsById: new Map([[7, tab]]), activeTabId: 7, cdp: { send: async (method, params, options) => {
    calls.push({ method, params, options });
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } };
    if (method === 'Page.captureScreenshot') return { data: Buffer.from([255, 216, 1, 2, 255, 217]).toString('base64') };
    if (method === 'Runtime.evaluate') return { result: { value: true } };
    return {};
  } }, _getIsolatedWorld: async () => ({ executionContextId: 1 }) };
  const workingTab = new WorkingTab(engine);
  workingTab.target('native', 7);
  const ws = { workingTab };
  const request = (action, options = {}, token = 'viewer') => workingTab.request(action, token, options);
  return { calls, tab, engine, workingTab, ws, request };
}

test('take drains the active step, cancels queued work and fences both tool families, including stale approvals', async () => {
  const { request, ws, tab } = setup();
  const epoch = ws.workingTab.epoch;
  await request('show');
  const started = Promise.withResolvers();
  const active = Promise.withResolvers();
  const step = withWorkingTab(ws, 'browser_click', () => { started.resolve(); return active.promise; });
  await started.promise;
  const queued = withWorkingTab(ws, 'computer_act', () => assert.fail('queued click ran'));
  let granted = false;
  const take = request('take').then(v => { granted = true; return v; });
  await assert.rejects(queued, /paused/i);
  await assert.rejects(withWorkingTab(ws, 'browser_snapshot', () => 1), /paused/i);
  assert.equal(granted, false);
  active.resolve('old');
  await assert.rejects(step, /paused/i);
  const { lease } = await take;
  assert.ok(lease);
  await assert.rejects(request('input', { events: [], lease }, 'someone else'));
  await assert.rejects(request('back', { lease }), /finish|confirm/i);
  await request('back', { lease, confirmed: true });
  assert.equal(tab.refMap.size, 0);
  await assert.rejects(request('input', { events: [], lease }));
  await assert.rejects(withWorkingTab(ws, 'browser_click', () => 1), /fresh/i);
  await assert.rejects(withWorkingTab(ws, 'browser_snapshot', () => { throw Error('read failed'); }), /read failed/);
  await assert.rejects(withWorkingTab(ws, 'browser_click', () => 1), /fresh/i);
  await withWorkingTab(ws, 'browser_snapshot', () => ({ tabId: 7 }));
  await assert.rejects(withWorkingTab(ws, 'browser_click', () => 1, epoch), /changed/i);
  assert.equal(await withWorkingTab(ws, 'browser_click', () => 42), 42);
  await assert.rejects(withWorkingTab(ws, 'computer_act', () => 1), /fresh/i);
  await withWorkingTab(ws, 'computer_observe', () => ({}));
  assert.equal(await withWorkingTab(ws, 'computer_act', () => 2), 2);
});

test('only a requested tab is captured; pinned session, input validation, deduplication and private lock', async () => {
  const { calls, request, engine, tab } = setup();
  assert.equal(calls.length, 0);
  const first = await request('show');
  assert.ok(first.frame.jpeg);
  assert.equal((await request('frame', { after: first.frame.seq })).frame.jpeg, undefined);
  const { lease } = await request('take');
  const click = { type: 'click', x: .5, y: .25 };
  await assert.rejects(request('input', { lease, events: [click, { type: 'eval' }] }));
  assert.equal(calls.some(c => c.method.startsWith('Input.')), false);
  await request('input', { lease, events: [click] });
  const press = calls.find(c => c.params.type === 'mousePressed');
  assert.equal(press.params.x, 400);
  assert.equal(press.params.y, 150);
  assert.ok(calls.every(c => c.options.sessionId === 'synthetic'));
  tab.secretLock = { hasVisibleSecret: true };
  await assert.rejects(request('frame'), /private|secret/i);
  tab.secretLock = null;
  engine.tabsById.set(7, { ...tab, sessionId: 'wrong' });
  await assert.rejects(request('frame'), /closed|available/i);
  assert.ok(calls.every(c => c.options.sessionId === 'synthetic'));
});

test('paired viewer uses only the pinned extension channel, deduplicates frames and checks the exclusive lease', async () => {
  const { workingTab, request, calls } = setup();
  const actions = [];
  let online = true;
  workingTab.pairedTransport = (browser, tabId) => {
    assert.equal(browser, 'extension-1'); assert.equal(tabId, 11);
    const send = async ({ action }) => {
      actions.push(action);
      return action === 'frame' ? { jpeg: '/9gBAv/Z', width: 800, height: 600 } : { ok: true };
    };
    send.available = () => online;
    return send;
  };
  workingTab.target('extension-1', 11);
  const first = await request('show');
  assert.ok(first.frame.jpeg);
  assert.equal((await request('frame',{after:first.frame.seq})).frame.jpeg, undefined);
  const events = [{ type: 'click', x:.25, y:.5 }];
  await assert.rejects(request('input', { events }));
  const { lease } = await request('take');
  await request('input', { lease, events });
  await request('back', { lease, confirmed: true });
  assert.deepEqual(actions, ['frame','frame','input','input','release','back']);
  online = false;
  await assert.rejects(request('frame'), /disconnect|closed|available/);
  assert.deepEqual(calls, []);
});

test('lost viewer never resumes bots or allows replay; extension hands off locally without display capture', async () => {
  const { ws, workingTab, request, calls } = setup();
  workingTab.target('browser-device', 12, 'Fixture browser');
  const status = await request('show');
  assert.equal(status.kind, 'extension');
  assert.equal(status.tabId, 12);
  assert.equal(status.frame, undefined);
  const { lease } = await request('take');
  await assert.rejects(request('input', { lease, events: [{ type: 'text', text: 'fixture' }] }));
  await request('stop');
  await assert.rejects(withWorkingTab(ws, 'computer_observe', () => 1), /paused/i);
  assert.equal((await request('show', {}, 'next')).phase, 'paused');
  const next = await request('take', {}, 'next');
  assert.notEqual(next.lease, lease);
  await assert.rejects(request('back', { lease, confirmed: true }, 'next'));
  await request('back', { lease: next.lease, confirmed: true }, 'next');
  assert.deepEqual(calls, []);
});

test('local viewer obeys grants, clears on stop, reconnects paused and uses a new lease', async t => {
  const { workingTab, calls } = setup();
  let mode = 'view';
  const screen = new Screen({ workingTab, mode: () => mode, dirs: [] });
  t.after(() => screen.dispose());
  const connect = async () => {
    const opened = Promise.withResolvers();
    let view;
    const viewer = tabViewer((action, options) => screen.tab.call(screen.tab.local, action, options), state => { view = state; opened.resolve(); });
    t.after(viewer.stop);
    await opened.promise;
    return { ...viewer, state: () => view };
  };
  const watch = await connect();
  assert.ok(watch.state().picture);
  assert.equal(watch.state().canTake, false);
  await watch.take();
  assert.equal(workingTab.paused, false);
  watch.stop();
  mode = 'control';
  const first = await connect();
  await first.take();
  const lease = workingTab.viewer.lease;
  assert.ok(lease);
  await first.input({ type: 'click', x: .25, y: .25 });
  first.stop();
  const next = await connect();
  assert.match(next.state().message, /paused/);
  await next.input({ type: 'click', x: .5, y: .5 });
  assert.equal(calls.filter(c => c.params.type === 'mousePressed').length, 1);
  await next.take();
  assert.notEqual(workingTab.viewer.lease, lease);
  await next.back();
  assert.equal(workingTab.paused, false);
  assert.equal(next.state().canTake, true);
});

test('headless Chromium: first frame without a display, input through its pipe, idle pin, private entry and hand back', async t => {
  const executable = findChromiumExecutable();
  if (!executable) return t.skip('No Chromium installed');
  const engine = new NativeBrowserEngine({ executable, displayMode: 'headless', persist: false, idleMs: 300 });
  t.after(() => engine.close());
  await engine.ensureStarted();
  const tab = engine.tabsById.get(engine.activeTabId);
  const working = new WorkingTab(engine);
  working.target('native', tab.id);
  const page = expression => engine.cdp.send('Runtime.evaluate', { expression, returnByValue: true }, { sessionId: tab.sessionId });
  await page(`document.body.innerHTML='<input type="password">';document.querySelector('input').focus()`);
  const first = await working.request('show', 'test');
  assert.ok(first.frame.jpeg.startsWith('/9j/'));
  const { lease } = await working.request('take', 'test');
  await sleep(450);
  await working.request('input', 'test', { lease, events: [{ type: 'text', text: 'fixture' }] });
  assert.equal((await page(`document.querySelector('input').value.length`)).result.value, 7);
  await assert.rejects(working.request('back', 'test', { lease, confirmed: true }), /private/i);
  await page(`document.querySelector('input').value=''`);
  await working.request('back', 'test', { lease, confirmed: true });
  await working.request('stop', 'test');
});
