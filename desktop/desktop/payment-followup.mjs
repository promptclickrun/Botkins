// A durable read-only queue. Neither a spend credential nor a submit operation
// is available here. The exclusive checkout journal still owns dispatch.
import { confirmedOrderId } from "./link-checkout.mjs";

const OWNER = "checkout-receipts";
const OFFSETS = [600, 1800];
const KEEP = 30 * 86400_000;
const key = handle => `receipt-${handle}`;
const valid = handle => /^pay_[a-f0-9-]{36}$/.test(handle);

export class PaymentFollowup {
  constructor(ws, read, now = Date.now) {
    this.ws = ws;
    this.read = read;
    this.now = now;
    this.pending = new Map();
  }

  get(handle) {
    if (!valid(handle)) return;
    try {
      const row = JSON.parse(this.ws.vault.get(key(handle)));
      if (row?.handle === handle && row.version === 1) return row;
    } catch { /* A missing or locked vault is not a new checkout. */ }
  }

  save(row) {
    this.ws.vault.put(JSON.stringify(row), { owner: OWNER, kind: "payment-receipt", label: "Checkout status" }, key(row.handle));
    if (row.next) this.pending.set(row.handle, row.next);
    else this.pending.set(row.handle, row.started + KEEP);
    this.schedule();
  }

  recover() {
    const vault = this.ws.vault;
    if (!vault?.list || this.closed) return;
    if (vault.locked) {
      clearTimeout(this.unlockTimer);
      this.unlockTimer = setTimeout(() => this.recover(), 60_000);
      this.unlockTimer.unref?.();
      return;
    }
    for (const entry of vault.list()) {
      if (entry.owner !== OWNER || !entry.id.startsWith("receipt-")) continue;
      const row = this.get(entry.id.slice(8));
      if (!row) continue;
      if (this.now() - row.started >= KEEP) vault.remove(entry.id);
      else this.pending.set(row.handle, row.next || row.started + KEEP);
    }
    this.schedule();
  }

  track(state) {
    if (state.intent !== "purchase" || !state.dispatched || !this.ws.vault?.put || !valid(state.handle)) return;
    const { botId, chatId, handle, order, tabId, browserDeviceId, credentialType, test, surfaceId } = state;
    const started = this.now();
    const row = { version: 1, handle, chatId, botId, order, tabId, browserDeviceId, credentialType, test,
      ...(state.localCard && state.reviewed && { review: 'approved' }),
      surfaceId, runId: state.run.id, forkId: state.chat.activeFork, started, attempts: 0, status: "uncertain",
      next: started + OFFSETS[0] * 1000, acp: state.acp?.receiptBinding };
    try { this.save(row); } catch { return false; }
    return true;
  }

  finish(state) {
    const row = this.get(state.handle);
    if (!row) return;
    if (state.orderId) this.settle(row, state.orderId);
    else if (!state.dispatched) this.remove(row);
    else if (state.tabId && state.tabId !== row.tabId && row.next) this.save({ ...row, tabId: state.tabId });
  }

  remove(row) {
    this.ws.vault.remove(key(row.handle));
    this.pending.delete(row.handle);
  }

  settle(row, orderId) {
    // Drop full order and checkout binding after the final check.
    const { order, acp, tabId, browserDeviceId, next, ...rest } = row;
    this.save({ ...rest, status: orderId ? "ordered" : "uncertain", ...(orderId && { orderId }), checkedAt: this.now() });
  }

  status(handle, chat, bot) {
    const row = this.get(handle);
    if (!row || row.chatId !== chat.id || row.botId !== bot.id || row.forkId !== chat.activeFork || this.now() - row.started >= KEEP) return;
    return { handle, status: row.status, ordered: !!row.orderId, ...(row.orderId && { orderId: row.orderId }),
      ...(row.review === 'approved' && { review: row.review, dispatched: true }),
      ...(row.next && { nextReceiptCheck: row.next }), test: row.test, retry: false };
  }

  schedule() {
    clearTimeout(this.timer);
    if (this.closed || this.running || !this.pending.size) return;
    const due = Math.min(...this.pending.values());
    this.timer = setTimeout(() => void this.drain(), Math.min(86400_000, Math.max(0, due - this.now())));
    this.timer.unref?.();
  }

  close() {
    this.closed = true;
    clearTimeout(this.unlockTimer);
    this.controller?.abort();
    clearTimeout(this.timer);
  }

  async drain() {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      for (const [handle, due] of [...this.pending]) {
        if (this.closed || due > this.now()) continue;
        try { await this.check(handle); }
        catch { this.pending.set(handle, this.now() + 300_000); }
      }
    } finally { this.running = false; this.schedule(); }
  }

  async check(handle) {
    const ws = this.ws, row = this.get(handle);
    if (!row) {
      if (ws.vault.locked) this.pending.set(handle, this.now() + 300_000);
      else this.pending.delete(handle);
      return;
    }
    if (this.now() - row.started >= KEEP) return this.remove(row);
    if (!row.next) return this.pending.set(handle, row.started + KEEP);
    const chat = ws.state.chats.find(c => c.id === row.chatId);
    const bot = ws.state.bots.find(b => b.id === row.botId);
    const allowed = () => !this.closed && !ws.closing && chat && bot && ws.state.chats.includes(chat) && ws.state.bots.includes(bot) &&
      (chat.createdBy ?? "owner") === "owner" && !chat.archived && !chat.externalAgentIds?.length && !chat.channel &&
      (chat.botIds ?? [chat.botId]).includes(bot.id) && ws.peopleOf?.(chat.id)?.invited?.length === 0 &&
      (!row.acp || !ws.policyFor || ["always", "deferred"].includes(ws.policyFor(bot, chat, {}, {}, "merchant_quote", {family: "merchant"}))) &&
      (!ws.policyFor || ["always", "deferred"].includes(ws.policyFor(bot, chat, {}, {}, "payment_status",
        { family: "payments", tool: { name: "payment_status", family: "payments" } })));
    if (!allowed()) return this.remove(row);
    this.controller = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(8000)]);
    let receipt;
    try { receipt = await this.read(row, signal, allowed); } catch { /* No confirmation. */ }
    if (this.closed || ws.closing) return;
    if (!this.get(handle)?.next) return this.pending.set(handle, row.started + KEEP);
    if (!allowed()) return this.remove(row);
    const orderId = confirmedOrderId(row.order, receipt);
    const age = this.now() - row.started;
    const next = OFFSETS.find(seconds => seconds * 1000 > age);
    row.attempts++;
    if (!orderId && next && row.attempts < OFFSETS.length) {
      return this.save({ ...row, next: row.started + next * 1000 });
    }
    this.settle(row, orderId);
    if (chat.activeFork !== row.forkId) return;
    const prefix = row.test ? "Test purchase" : "Purchase";
    const text = orderId ? `${prefix}: ${row.order.merchantName} confirmed order ${orderId}.`
      : `${prefix}: no matching receipt from ${row.order.merchantName}. Check your orders there before buying again.`;
    chat.time = this.now();
    chat.messages.push({ role: "assistant", botId: bot.id, text, time: chat.time });
    chat.unread = true;
    ws.save();
    ws.notify();
    try { this.onResult?.(row, orderId); } catch { /* A pruned review must not restart a completed check. */ }
  }
}
