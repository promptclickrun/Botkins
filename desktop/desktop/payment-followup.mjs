// Status lookup by payment handle. No checkout access, receipt jobs or chat
// reminders. The only timer expires stored results after the retention period.
const OWNER = 'checkout-receipts';
const KEEP = 30 * 86400_000;
const key = handle => `receipt-${handle}`;
const valid = handle => /^pay_[a-f0-9-]{36}$/.test(handle);

export class PaymentFollowup {
  constructor(ws, now = Date.now) {
    this.ws = ws;
    this.now = now;
    this.pending = new Map();
  }

  get(handle) {
    if (!valid(handle)) return;
    try {
      const row = JSON.parse(this.ws.vault.get(key(handle)));
      if (row?.handle === handle && row.version === 1) return row;
    } catch { /* Missing or locked vault. */ }
  }

  save(row) {
    this.ws.vault.put(JSON.stringify(row), { owner: OWNER, kind: 'payment-receipt', label: 'Checkout status' }, key(row.handle));
    this.pending.set(row.handle, row.started + KEEP);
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
      if (entry.owner !== OWNER || !entry.id.startsWith('receipt-')) continue;
      const row = this.get(entry.id.slice(8));
      if (!row) continue;
      this.pending.set(row.handle, row.started + KEEP);
      if (row.next || row.order || row.acp) {
        // Retire legacy receipt jobs without guessing what the store did.
        const { order, acp, next, tabId, browserDeviceId, ...status } = row;
        this.save(status);
      }
    }
    this.expire();
  }

  track(state) {
    if (state.intent !== 'purchase' || !state.dispatched || !this.ws.vault?.put || !valid(state.handle)) return;
    const { botId, chatId, handle, test, approval } = state;
    try {
      this.save({ version: 1, handle, chatId, botId, test, approval, forkId: state.forkId ?? state.chat.activeFork,
        ...(state.localCard && state.reviewed && { review: 'approved' }),
        started: this.now(), status: 'uncertain', dispatched:true, submissionUnknown: true });
    } catch { /* The live handle remains available. */ }
  }

  finish(state, outcome = {}) {
    const row = this.get(state.handle);
    if (!row && !state.dispatched && state.status === 'invalid' && state.approval === 'approved' &&
        state.intent === 'purchase' && valid(state.handle) && this.ws.vault?.put) {
      const {handle,chatId,botId,forkId,test} = state;
      this.save({ version:1, handle, chatId, botId, forkId, test, started:this.now(), ...outcome,
        status:'invalid', dispatched:false, submitted:false, applied:false, submissionUnknown:false });
      return;
    }
    if (!row || row.orderId || row.status === 'invalid') return;
    const refused = state.status === 'invalid' && state.submitted === false && !!outcome.reason;
    const status = state.orderId ? 'ordered' : refused ? 'invalid' : state.status === 'submitted' ? 'submitted' : 'uncertain';
    this.save({ ...row, failureStage: undefined, ...outcome, status, orderId: state.orderId, applied: state.applied === true,
      submitted: !!state.orderId || state.submitted === true,
      submissionUnknown: status === 'uncertain' && !state.submitted });
  }

  status(handle, chat, bot) {
    const row = this.get(handle);
    if (!row || row.chatId !== chat.id || row.botId !== bot.id || row.forkId !== chat.activeFork || this.now() - row.started >= KEEP) return;
    const { status, orderId, review, approval, applied, submitted, failureStage, reason, submissionUnknown, test } = row;
    return { handle, status, ordered: !!orderId, orderId, review, dispatched: row.dispatched ?? true,
      approval, applied, submitted, failureStage, reason, submissionUnknown, test, retry: false };
  }

  schedule() {
    clearTimeout(this.timer);
    if (this.closed || !this.pending.size) return;
    const due = Math.min(...this.pending.values());
    this.timer = setTimeout(() => this.expire(), Math.min(2_147_483_647, Math.max(0, due - this.now())));
    this.timer.unref?.();
  }

  expire() {
    if (this.closed) return;
    for (const [handle, due] of this.pending) {
      if (due > this.now()) continue;
      try {
        if (this.ws.vault.locked) throw new Error('Vault locked');
        this.ws.vault.remove(key(handle));
        this.pending.delete(handle);
      } catch { this.pending.set(handle, this.now() + 300_000); }
    }
    this.schedule();
  }

  close() {
    this.closed = true;
    clearTimeout(this.unlockTimer);
    clearTimeout(this.timer);
  }
}
