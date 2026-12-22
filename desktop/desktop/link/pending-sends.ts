/** Local composer rows stay visible until the host publishes the message or its queue entry. */
type Echo = { text: string; clientMessageId?: string };
type Queued = Echo & { id: string };
type Legacy = { from: number; queued: Set<string> };
type Entry<M> = { message: M; legacy?: Legacy; echoed: boolean; accepted: Promise<boolean>; settle: (ok: boolean) => void };

const EMPTY: never[] = [];

export class PendingSends<M extends Echo & { clientMessageId: string }> {
  private chats = new Map<string, Entry<M>[]>();
  private visible = new Map<string, M[]>();
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  rows(chatId: string) { return this.visible.get(chatId) ?? EMPTY; }
  chatIds() { return this.chats.keys(); }

  private publish(chatId: string, entries: Entry<M>[]) {
    if (entries.length) {
      this.chats.set(chatId, entries);
      this.visible.set(chatId, entries.map(entry => entry.message));
    } else {
      this.chats.delete(chatId);
      this.visible.delete(chatId);
    }
    for (const listener of this.listeners) listener();
  }

  async send(chatId: string, message: M, dispatch: () => Promise<void>, legacy?: Legacy) {
    // Workspace.reloadTools and costCommand publish only output, never a user or queue
    // echo. A local bubble would sit below every subsequent turn, even on older hosts.
    // Match the host grammar exactly: /pair echoes a user row, and extra words can be prompts.
    if (/^\/(?:reload-tools|cost(?:\s+\S+)?)$/i.test(message.text.trim())) return dispatch();
    let settle!: (ok: boolean) => void;
    const accepted = new Promise<boolean>(resolve => { settle = resolve; });
    const entry = { message, legacy, echoed: false, accepted, settle };
    this.publish(chatId, [...(this.chats.get(chatId) ?? []), entry]);
    try {
      await dispatch();
      settle(true);
    } catch (error) {
      // An echo can arrive before the RPC fails. In that case the host already accepted it.
      if (entry.echoed) return;
      settle(false);
      this.publish(chatId, (this.chats.get(chatId) ?? []).filter(item => item !== entry));
      throw error;
    }
  }

  // Stop can beat Send to the host. Retry only that ID, once the host has accepted it.
  async stop(chatId: string, id: string, cancel: (id: string) => Promise<boolean | 'unqueued' | void>) {
    const entry = this.chats.get(chatId)?.find(e => e.message.clientMessageId === id);
    if (!entry || entry.legacy) return;
    let result = await cancel(id);
    if (result === false && await entry.accepted) result = await cancel(id);
    // A queue entry removed before the next snapshot will never echo.
    if (result === 'unqueued') {
      entry.echoed = true;
      entry.settle(true);
      const entries = this.chats.get(chatId);
      if (entries?.includes(entry)) this.publish(chatId, entries.filter(e => e !== entry));
    }
  }

  observe(chatId: string, from: number, messages: (Echo & { role: string })[], queued: Queued[]) {
    const entries = this.chats.get(chatId);
    if (!entries) return;
    const used = new Set<number | string>();
    const remaining = entries.filter(entry => {
      const { message, legacy } = entry;
      if (!legacy) {
        entry.echoed = queued.some(q => q.clientMessageId === message.clientMessageId)
          || messages.some(m => m.role === "user" && m.clientMessageId === message.clientMessageId);
      } else {
        // Older hosts have no client IDs. Consume each new matching row only once.
        let key: number | string | undefined;
        for (let i = Math.max(0, legacy.from - from); i < messages.length; i++) {
          if (messages[i].role === "user" && messages[i].text === message.text && !used.has(from + i)) {
            key = from + i;
            break;
          }
        }
        key ??= queued.find(q => !legacy.queued.has(q.id) && !used.has(q.id) && q.text === message.text)?.id;
        if (key !== undefined) {
          used.add(key);
          entry.echoed = true;
        }
        legacy.from = Math.max(legacy.from, from + messages.length);
        for (const q of queued) legacy.queued.add(q.id);
      }
      if (entry.echoed) entry.settle(true);
      return !entry.echoed;
    });
    if (remaining.length !== entries.length) this.publish(chatId, remaining);
  }

  clear() {
    for (const [id, entries] of this.chats) {
      for (const entry of entries) entry.settle(false);
      this.publish(id, []);
    }
  }
}
