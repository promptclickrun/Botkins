import test from "node:test";
import assert from "node:assert/strict";
import { pageReadiness } from "../desktop/browser/page-readiness.mjs";
import { BrowserExtensionTools } from '../desktop/browsertools.mjs';
const page = { browser:"native", tabId:11, title:"Just a moment...", text:"store.example\nPerforming security verification" };
const opened = { ...page, snapshot:page };
const ready = { ...page, title:"Store", text:"Search for products", elements:[{role:"searchbox"}] };
const now = async () => {};
test('agent recovery: a real human check stops interaction without forcing a pane or controlling a tab', async () => {
  const chat = { id: 'chat' }, task = {}, run = { id: 'run', status: 'Working' };
  let screens = 0;
  const ws = { accessForTurn: () => ({}), active: new Map([[chat.id, task]]), chatPeople: () => ({invited:[]}),
    policyFor: () => 'always', canControlBrowser: () => true, workingTab: { source: page, run: (_, work) => work(), target() {} },
    sidepane: { pane: () => ({panels:[]}), add() { screens++; }, front() {} }, save() {} };
  const tools = new BrowserExtensionTools(ws, () => ({ tools: () => [{ name: 'browser_snapshot', description: 'Inspect this tab.', parameters: {type:'object'} }], call: async () => page }));
  const result = JSON.parse(await tools.tools({id:'bot'}, chat, run, task)[0].handler({tabId:11}));
  assert.equal(result.access, 'verification');
  assert.equal(result.ok, false);
  assert.equal(screens, 0);
  assert.doesNotMatch(result.note, /hand ?back|take control/i);
});
test("a pending page finishes on its own without repeated navigation", async () => {
  const reads = [page,ready];
  const result = await pageReadiness("browser_open",opened,()=>reads.shift(),undefined,now);
  assert.equal(result.snapshot,ready);
  assert.equal(result.title,"Store");
  assert.equal(result.needsTakeover,undefined);
  await assert.rejects(pageReadiness("browser_open",opened,()=>({...ready,tabId:99}),undefined,now),/tab changed/);
});
test("a persistent check requests human control; a denial is final", async () => {
  let count=0;
  const result = await pageReadiness("browser_navigate",opened,()=>{count++;return page;},undefined,now);
  assert.equal(count,2);
  assert.equal(result.needsTakeover,true);
  assert.equal(result.ok,false);
  const denied = await pageReadiness("browser_open",{...page,title:"Access denied"},assert.fail,undefined,now);
  assert.equal(denied.access,"denied");
  assert.equal(denied.needsTakeover,undefined);
  assert.equal(await pageReadiness("browser_click",opened,assert.fail),opened);
  assert.equal(await pageReadiness("browser_snapshot",ready,assert.fail),ready);
});
