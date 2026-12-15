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
  const open = read => {
    ws.vault = new Vault(dir);
    const q = new PaymentFollowup(ws, read, () => time);
    t.after(() => q.close());
    q.recover();
    return q;
  };
  const receipt = { ...order, orderId: "ORDER-1", status: "confirmed", verified: true };
  return { open, state, chat, bot, ws, receipt, advance: minutes => { time += minutes * 60_000; } };
}

test("receipt checks survive a restart and report a matching merchant order once", async t => {
  const f = fixture(t);
  const queue = f.open(() => assert.fail());
  assert.equal(queue.track(f.state), true);
  queue.finish({ ...f.state, status: "invalid" }); // A transport failure after dispatch is still uncertain.
  queue.close();
  let reads = 0;
  const next = f.open(async row => { reads++; assert.equal(row.tabId, 7); return reads === 1 ? { ...f.receipt, checkoutId: "other" } : f.receipt; });
  f.advance(9); await next.drain(); assert.equal(reads, 0);
  f.advance(1); await next.drain(); assert.equal(reads, 1); assert.equal(f.chat.messages.length, 0);
  f.advance(20); await Promise.all([next.drain(), next.drain()]);
  assert.equal(reads, 2); assert.equal(f.chat.messages.length, 1);
  assert.match(f.chat.messages[0].text, /ORDER-1/);
  assert.equal(next.status(f.state.handle, f.chat, f.bot).ordered, true);
  assert.equal(next.status(f.state.handle, f.chat, { id: "other" }), undefined);
  assert.equal(next.status(f.state.handle, { id: "other" }, f.bot), undefined);
  assert.equal(next.get(f.state.handle).order, undefined);
  next.close(); const last = f.open(() => assert.fail());
  f.advance(31 * 1440); await last.drain(); assert.equal(last.get(f.state.handle), undefined);
});

test("unknown outcome remains unknown, no duplicate notification and no background model turn", async t => {
  const f = fixture(t); let reads = 0;
  const queue = f.open(() => { reads++; throw new Error("offline"); });
  queue.track(f.state);
  f.advance(10); await queue.drain(); f.advance(20); await queue.drain(); f.advance(60); await queue.drain();
  assert.equal(reads, 2); assert.equal(f.chat.messages.length, 1);
  assert.match(f.chat.messages[0].text, /no matching receipt/);
  assert.equal(queue.status(f.state.handle, f.chat, f.bot).ordered, false);
});

test("immediate completion, stopped access and fill-only actions cannot schedule additional activity", async t => {
  const f = fixture(t); let reads = 0;
  const q = f.open(() => { reads++; });
  q.track({ ...f.state, intent: "fill" }); assert.equal(q.pending.size, 0);
  q.track(f.state); q.finish({ ...f.state, orderId: "ORDER-1" });
  const other = { ...f.state, handle: `pay_${randomUUID()}` }; q.track(other);
  f.ws.peopleOf = () => ({ invited: ["member"] }); f.advance(40); await q.drain();
  assert.equal(reads, 0); assert.equal(f.chat.messages.length, 0); assert.equal(q.get(other.handle), undefined);
});
