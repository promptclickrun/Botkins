// Local, monotonic measurements in an instrumented client. No raw text,
// member identifiers, arguments or artifact data enter a measurement.
// Render is separate from host commit and from factual verification.
import { answerUpdate } from "./answerParts.ts";

type Message = {
  role: string;
  runId?: string;
  botId?: string;
  clientMessageId?: string;
  answerId?: string;
  segmentId?: string;
  interim?: boolean;
  answerPartCount?: number;
  text?: string;
  attachments?: readonly unknown[];
  a2uiSurfaces?: readonly unknown[];
  actionCard?: unknown;
  projectCard?: unknown;
  voiceId?: string;
};
type Ticket = { run: string; client: string; start: number; received: number; rows: number[]; cards?: number };
type Sample = { run: string; parts: number; receiptUs: number; renderUs: number; cards?: number };
type Pending = { start: number; received?: number; run?: string };
const opaque = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const name = "botkins.answer.render";
const lifetimeMs = 24 * 60 * 60 * 1000;

export class AnswerClock {
  private pending = new Map<string, Pending>();
  private readonly allowed: () => boolean;
  private readonly now: () => number;
  private readonly record: (sample: Sample) => void;
  constructor(allowed: () => boolean, now: () => number, record: (sample: Sample) => void) {
    this.allowed = allowed;
    this.now = now;
    this.record = record;
  }

  get waiting() {
    return this.pending.size > 0;
  }

  clear() {
    this.pending.clear();
  }

  private current() {
    if (!this.allowed()) {
      this.clear();
      return false;
    }
    const now = this.now();
    for (const [id, p] of this.pending) if (now < p.start || now - p.start > lifetimeMs) this.pending.delete(id);
    return true;
  }

  start(id: string, start = this.now()) {
    if (!this.current() || !opaque.test(id) || !Number.isFinite(start) || this.pending.has(id)) return;
    while (this.pending.size >= 32) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(id, { start });
  }

  // A successful run, the user's own submitted ID and an entire committed
  // answer must agree. Neither a stream nor a single visible suffix suffices.
  receipt(messages: readonly Message[], completed: (run: string) => boolean, localCard?: (index: number) => boolean): Ticket | undefined {
    if (!this.waiting || !this.current()) return;
    // The earliest submission owns a run, even if a different device
    // steered it later. Skip older runs before inspecting replies or cards.
    const submissions = new Map<string, string>();
    for (let i = messages.length - 1; i >= 0; i--) {
      const { role, runId, clientMessageId } = messages[i];
      if (role !== "user" || !runId) continue;
      if (clientMessageId && this.pending.has(clientMessageId)) submissions.set(runId, clientMessageId);
      else submissions.delete(runId);
    }
    if (!submissions.size) return;
    // Only the terminal answer of each run can be measured. A known older
    // reply must not fill in for an incomplete or missing correction.
    for (let end = messages.length - 1; end >= 0; end--) {
      const m = messages[end],
        n = m.answerPartCount,
        run = m.runId;
      if (!run) continue;
      const client = submissions.get(run);
      if (!client) continue;
      if (m.role === "user") submissions.delete(run);
      if (m.role !== "assistant" || m.interim) continue;
      submissions.delete(run);
      if (!opaque.test(run)) continue;
      if (!n || !Number.isSafeInteger(n) || n < 1 || n > end || !completed(run)) continue;
      const rows: number[] = [];
      const segments = new Set<string>();
      let cards = 0;
      for (let i = end; i >= 0 && rows.length < n; --i) {
        const part = messages[i];
        if (n > 1 && answerUpdate(part, m) && !part.attachments?.length && !part.a2uiSurfaces?.length && !part.actionCard && !part.projectCard && !part.voiceId) {
          if (segments.has(part.segmentId!)) break;
          segments.add(part.segmentId!);
          continue;
        }
        if (
          part.role !== "assistant" ||
          part.interim ||
          part.runId !== run ||
          part.botId !== m.botId ||
          !part.text?.trim() ||
          part.attachments?.length ||
          (part.a2uiSurfaces?.length && !localCard?.(i)) ||
          part.actionCard ||
          part.projectCard ||
          part.voiceId
        )
          break;
        if (n > 1 && (!m.answerId || part.answerId !== m.answerId || !part.segmentId || segments.has(part.segmentId))) break;
        if (part.segmentId) segments.add(part.segmentId);
        cards += part.a2uiSurfaces?.length ?? 0;
        rows.push(i);
      }
      if (rows.length !== n) continue;
      rows.reverse();
      const p = this.pending.get(client);
      if (!p || (p.run && p.run !== run)) continue;
      p.run = run;
      p.received ??= this.now();
      return { run, client, start: p.start, received: p.received, rows, ...(cards ? { cards } : {}) };
    }
  }

  painted(ticket: Ticket, visible: boolean, end = this.now()) {
    if (!visible || !this.current()) return;
    const p = this.pending.get(ticket.client);
    if (!p || p.run !== ticket.run || p.start !== ticket.start || p.received !== ticket.received) return;
    if (!Number.isFinite(end) || p.received < p.start || end < p.received) return;
    this.pending.delete(ticket.client);
    this.record({
      run: ticket.run,
      parts: ticket.rows.length,
      ...(ticket.cards ? { cards: ticket.cards } : {}),
      receiptUs: Math.round(1000 * (p.received - p.start)),
      renderUs: Math.round(1000 * (end - p.start)),
    });
  }
}

// A bounded local performance entry for internal collectors. No transmitter,
// persistence, periodic flush or listener. Missing Performance API stays unknown.
type Timing = {
  now(): number;
  getEntriesByName(key: string): { length: number };
  clearMeasures(key: string): void;
  measure(key: string, options: { end: number; duration: number; detail: Sample }): unknown;
};
export function localAnswerClock(allowed: () => boolean, performance: Timing) {
  return new AnswerClock(
    allowed,
    () => performance.now(),
    (sample) => {
      try {
        if (performance.getEntriesByName(name).length >= 100) performance.clearMeasures(name);
        performance.measure(name, { end: performance.now(), duration: sample.renderUs / 1000, detail: sample });
      } catch {
        /* A measurement must never interfere with sending or rendering. */
      }
    },
  );
}

export function completedText(run?: { status?: string; cards?: readonly unknown[]; apps?: readonly unknown[]; mcpApps?: readonly unknown[] }) {
  return run?.status === "Completed" && !run.cards?.length && !run.apps?.length && !run.mcpApps?.length;
}
