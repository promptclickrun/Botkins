import { randomUUID } from "node:crypto";
import { checkoutJournal } from "./link-checkout.mjs";
import { isOwnerOnlyChat } from "./continuity-guard.mjs";

const OWNER = "wallet-order-plans";
const DAY = 86400000;
const key = id => `plan-${id}`;
const denied = () => new Error("This order is unavailable. Review the checkout again in Wallet.");
const date = n => new Date(n).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");

// Plans are immutable instructions made by the owner in the native review, not
// a general permission to spend. Only a verified, unchanged browser cart works.
export class PurchasePlans {
  constructor(ws, execute, now = Date.now) {
    this.ws = ws;
    this.execute = execute;
    this.now = now;
    this.jobs = new Map();
    this.active = new Map();
  }

  describe(input, state) {
    if (!input || typeof input !== "object" || Array.isArray(input) || !state.localCard || !state.order.checkoutId ||
        (input.principalId !== undefined && (typeof input.principalId !== "string" || !input.principalId)) ||
        state.chat.botIds || state.chat.projectId || state.chat.job || !isOwnerOnlyChat(this.ws, state.chat) ||
        Object.keys(input).some(k => !["executeAt", "expiresAt", "principalId", "maxAmount"].includes(k))) throw denied();
    const now = this.now(), principalId = input.principalId;
    const start = input.executeAt == null ? now : Date.parse(input.executeAt);
    const end = input.expiresAt == null ? (input.executeAt ? Math.min(start + 15 * 60000, now + 30 * DAY) : now + DAY / 2) : Date.parse(input.expiresAt);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || start < now || end > now + (input.executeAt ? 30 * DAY : DAY / 2) ||
        (!principalId && start <= now) || [input.executeAt, input.expiresAt].some(v => v != null && (typeof v !== "string" || !/(Z|[+-]\d\d:\d\d)$/.test(v))) ||
        input.maxAmount !== state.order.amount) throw new Error("Use the exact order total, a future time with time zone or one enrolled agent, and a valid expiry within 30 days.");
    const principal = principalId ? this.principal(principalId, state.botId) : null;
    const trigger = principal ? `${principal.profile.name} (${principalId}) can request this exact purchase once from ${date(start)}` : `Submit once at ${date(start)}`;
    return { start, end, ...(principal && { principalId, agentName: principal.profile.name }),
      notice: `${trigger}. Expires ${date(end)}. Any order change requires a new approval.` };
  }

  principal(id, botId) {
    const store = this.ws.inbox?.principals;
    const p = typeof id === "string" && store?.principal(id);
    if (!p || p.status !== "active" || !p.credentials.some(c => c.status === "active") ||
        !store.mayReceive(id, botId).ok || !this.ws.inbox.service.host.canRequest(id, botId)) throw denied();
    return p;
  }

  get(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) return;
    try {
      const p = JSON.parse(this.ws.vault.get(key(id)));
      if (p?.version === 1 && p.id === id) return p;
    } catch { /* Absent or unavailable. */ }
  }

  save(plan) {
    this.ws.vault.put(JSON.stringify(plan), { owner: OWNER, kind: "wallet-plan", label: "One approved order" }, key(plan.id));
    this.jobs.set(plan.id, plan.principalId ? plan.end : plan.start);
    this.arm();
  }

  approve(s, { entry, cvv }) {
    const window = s.plan;
    if (!s.reviewed || !window || !s.localCard || s.status !== "approved" || s.dispatched || s.store.find(entry.id) !== entry ||
        !Number.isFinite(entry.updatedAt) || window.end <= this.now() || (!window.principalId && window.start <= this.now())) throw denied();
    if (window.principalId && this.principal(window.principalId, s.botId).profile.name !== window.agentName) throw denied();
    const { handle, spendRequestId, surfaceId, tabId, order, requiredCardFields, chatId, botId } = s;
    if ([...this.jobs.keys()].some(id => this.get(id)?.checkoutKey === s.journal.checkoutKey)) throw new Error("Cancel the existing order plan before approving a replacement.");
    const plan = { ...window, id: randomUUID(), version: 1, handle, spendRequestId, surfaceId, runId: s.run.id,
      merchantName: order.merchantName, merchantUrl: order.origin,
      tabId, order, chatId, botId, forkId: s.chat.activeFork, requiredCardFields, checkoutKey: s.journal.checkoutKey,
      ...(s.walletTarget && { walletTarget: s.walletTarget }),
      termsKey: s.journal.termsKey, cardId: entry.id, updatedAt: entry.updatedAt, cvv: !!cvv };
    this.save(plan);
    return plan.id;
  }

  recover() {
    if (!this.ws.vault?.list || this.closed) return;
    if (this.ws.vault.locked) {
      this.unlock = setTimeout(() => this.recover(), 60000);
      this.unlock.unref?.();
      return;
    }
    for (const e of this.ws.vault.list()) if (e.owner === OWNER) {
      const p = this.get(e.id.slice(5));
      if (p) this.jobs.set(p.id, p.principalId ? p.end : p.start);
    }
    this.arm();
  }

  arm() {
    clearTimeout(this.timer);
    if (this.closed || !this.jobs.size) return;
    const delay = Math.max(0, Math.min(...this.jobs.values()) - this.now());
    this.timer = setTimeout(() => void this.drain(), Math.min(delay, DAY));
    this.timer.unref?.();
  }

  async drain() {
    for (const [id, due] of [...this.jobs]) {
      if (due > this.now() || this.closed) continue;
      try { await this.run(id); }
      catch { if (this.jobs.has(id)) this.jobs.set(id, this.now() + 60000); }
    }
    this.arm();
  }

  close() {
    this.closed = true;
    clearTimeout(this.unlock);
    clearTimeout(this.timer);
    for (const item of this.active.values()) item.controller.abort();
  }

  remove(id) {
    this.ws.vault.remove(key(id));
    this.jobs.delete(id);
    this.arm();
  }

  cancel(id, chatId) {
    const p = this.get(id);
    if (!p || p.chatId !== chatId || !this.jobs.has(id)) throw denied();
    this.remove(id);
    return { planId: id, status: "canceled", ordered: false };
  }

  list(api) {
    const plans = [];
    for (const id of this.jobs.keys()) {
      const p = this.get(id);
      if (p?.principalId && p.principalId === api.principalId && this.now() < p.end && api.authorize("bot.send", { botId: p.botId }).ok) {
        try { this.principal(p.principalId, p.botId); } catch { continue; }
        plans.push({ id, botId: p.botId, merchant: p.order.origin, amount: p.order.amount, currency: p.order.currency, start: p.start, end: p.end });
      }
    }
    return { plans };
  }

  async run(id, api) {
    const ws = this.ws, p = this.get(id);
    if (!p || this.closed || !this.jobs.has(id) || this.now() < p.start) throw denied();
    const expired = this.now() >= p.end;
    if (api && (!p.principalId || api.principalId !== p.principalId || !api.authorize("bot.send", { botId: p.botId }).ok)) throw denied();
    if (!api && p.principalId && !expired) throw denied();
    // Consume before the first await. A failed, interrupted or uncertain attempt
    // must be reviewed again. checkoutJournal also excludes a second process.
    this.remove(id);
    const chat = ws.state.chats.find(c => c.id === p.chatId), bot = ws.state.bots.find(b => b.id === p.botId);
    const visible = () => chat && ws.state.chats.includes(chat) && isOwnerOnlyChat(ws, chat) && !chat.botIds && !chat.projectId &&
      chat.botId === p.botId && chat.activeFork === p.forkId && !chat.archived && !ws.closing;
    const controller = new AbortController();
    const check = () => {
      if (!visible() || !bot || !ws.state.bots.includes(bot) || controller.signal.aborted || this.now() >= p.end || this.now() < p.start ||
          ws.active?.has(chat.id) || !["always", "deferred"].includes(ws.policyFor(bot, chat, {}, {}, "payment_request", { family: "payments" }))) throw denied();
      if (p.principalId && (!api.authorize("bot.send", { botId: bot.id }).ok || this.principal(p.principalId, bot.id).profile.name !== p.agentName)) throw denied();
    };
    let status = expired ? "expired" : "needs_review";
    const state = { ...p, chat, bot, controller, run: { id: p.runId }, task: {}, plannedCheck: check,
      localCard: true, credentialType: "card", reviewed: true, status: "approved", browserDeviceId: "native", tabOrigin: p.order.origin,
      amount: p.order.amount, currency: p.order.currency, test: false, intent: "purchase", approvalDeadline: p.end,
      expiresAt: this.now() + 35 * 60000, posted: true };
    try {
      check();
      state.store = ws.secureInputs.getCredentials();
      const entry = state.store.find(p.cardId);
      if (!entry || entry.updatedAt !== p.updatedAt || state.store.locked) throw denied();
      state.journal = checkoutJournal(ws.dir, p.order, state);
      if (state.journal.dispatched() || state.journal.termsKey !== p.termsKey) throw denied();
      this.active.set(id, state);
      const result = await this.execute(state, { entry, cvv: p.cvv });
      if (result.ordered) status = 'ordered';
      else if (result.status === 'submitted') status = 'submitted';
      else if (state.dispatched && result.status !== 'invalid') status = 'uncertain';
    } catch { if (state.dispatched) status = "uncertain"; }
    finally { this.active.delete(id); }
    if (visible()) {
      try { this.onEnd?.(state, status); } catch { /* A pruned review must not hide the outcome. */ }
      const text = status === "ordered" ? `Merchant confirmed order ${state.orderId}.` :
        status === 'submitted' ? 'The browser submitted the planned order.' :
        status === "uncertain" ? "The planned payment result is unknown." :
        status === "expired" ? "The order plan expired without a purchase." : "The planned checkout stopped before submission.";
      chat.time = this.now();
      chat.messages.push({ role: "assistant", botId: p.botId, time: chat.time, text });
      chat.unread = true;
      ws.save(); ws.notify();
    }
    return { id, status, ordered: status === "ordered" };
  }
}
