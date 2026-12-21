import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { PaymentFollowup } from "../desktop/payment-followup.mjs";
import { Vault } from "../desktop/vault.mjs";
import { tempDir } from "./fake-copilot.mjs";

function fixture(t) {
  let time = Date.now();
  const bot = { id: "pip" }, chat = { id: "one", botId: bot.id, messages: [] };
  const order = { origin: "https://store.test", checkoutId: "checkout-1", merchantName: "Shop", amount: 4200, currency: "usd" };
  const state = { handle: `pay_${randomUUID()}`, order, chat, botId: bot.id, chatId: chat.id, run: { id: "run" },
    intent: "purchase", dispatched: true, tabId: 7, browserDeviceId: "native", credentialType: "wallet", test: true };
  const dir = tempDir(t);
  const ws = { state: { bots: [bot], chats: [chat] }, peopleOf: () => ({ invited: [] }), save() {}, notify() {} };
  const open = () => {
    ws.vault = new Vault(dir);
    const q = new PaymentFollowup(ws, () => time);
    t.after(() => q.close());
    q.recover();
    return q;
  };
  return { open, state, chat, bot, ws, advance: minutes => { time += minutes * 60_000; } };
}

test("legacy pending checks become quiet status records on restart without storing cart or session details", t => {
  const f = fixture(t);
  const queue = f.open();
  queue.save({version:1, handle:f.state.handle, chatId:f.chat.id, botId:f.bot.id, review:'approved',
    status:'uncertain', started:Date.now(), next:Date.now()+1000, order:f.state.order, tabId:7, acp:{store:'store.test'}});
  queue.close();
  const next = f.open();
  f.advance(31); next.expire();
  assert.equal(f.chat.messages.length, 0);
  assert.doesNotMatch(JSON.stringify(next.get(f.state.handle)), /"next"|tabId|store.test|"acp"/);
  assert.partialDeepStrictEqual(next.status(f.state.handle, f.chat, f.bot), {status:'uncertain',ordered:false,review:'approved'});
  assert.equal(next.status(f.state.handle, f.chat, { id: "other" }), undefined);
  assert.equal(next.status(f.state.handle, { id: "other" }, f.bot), undefined);
  assert.equal(next.status(f.state.handle, {...f.chat,activeFork:'other'}, f.bot), undefined);
  f.advance(31 * 1440); next.expire(); assert.equal(next.get(f.state.handle), undefined);
});

test("unknown outcome remains unknown until a matching receipt arrives, without chat notifications", t => {
  const f = fixture(t);
  const queue = f.open();
  queue.track(f.state);
  queue.finish({...f.state, status:'invalid'});
  f.advance(90); queue.expire();
  assert.equal(f.chat.messages.length, 0);
  assert.equal(queue.status(f.state.handle, f.chat, f.bot).status, 'uncertain');
  queue.finish({...f.state, status:'ordered', orderId:'ORDER-1'});
  queue.close();
  assert.partialDeepStrictEqual(f.open().status(f.state.handle, f.chat, f.bot), {ordered:true, orderId:'ORDER-1'});
});

test("fill-only actions do not create an order record", t => {
  const f = fixture(t);
  const q = f.open();
  q.track({ ...f.state, intent: "fill" }); assert.equal(q.pending.size, 0);
  assert.equal(q.get(f.state.handle), undefined);
});
