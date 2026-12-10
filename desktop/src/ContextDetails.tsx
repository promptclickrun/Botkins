import { findModel, useModelCatalog } from "./providers";
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { Chat, ModelChoice, Run } from "./types";
import { BILLING_LABELS, BILLING_TONES, billingNote, chatCost, deltaText, kindRow, percentText, pointText, tokensShort, usd } from "./shared/costMeter";

const n = (v?: number) => (v ?? 0).toLocaleString();
const ago = (t?: number) => {
  if (!t) return "";
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? m + " min ago" : new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
};
const SPLIT = [
  { key: "input", label: "Input", tone: "in" },
  { key: "cacheRead", label: "Cached", tone: "cr" },
  { key: "cacheWrite", label: "Cache write", tone: "cw" },
  { key: "output", label: "Output", tone: "out" },
] as const;

/**
 * The chat's cost at API prices (layout B, src/shared/costMeter.ts): the billing badge, this turn
 * against the chat's average and this chat, a sparkline of its turns, where the cost went, the
 * cache, and a footnote by billing kind. A chat with more than one billing kind has a row for each.
 */
function CostSection({ runs }: { runs: Run[] }) {
  const cost = chatCost(runs, { includeWorking: true });
  const [hover, setHover] = useState<number | null>(null);
  if (!cost.turns) return null;
  const kind = cost.billing ?? "unknown";
  const shown = hover !== null ? cost.points[hover] : null;
  const live = cost.latest?.status === "Working";
  return (
    <section className="cd-cost" aria-label="Cost at API prices">
      <div className="cd-sec">
        <span>Cost at API prices</span>
        {kind !== "mixed" ? <span className={"cd-badge " + BILLING_TONES[kind]}>{BILLING_LABELS[kind]}</span> : <span className="cd-badge neutral">Mixed billing</span>}
      </div>
      <div className="cd-tiles">
        <div className="cd-tile">
          <small>{live ? "This turn (so far)" : "This turn"}</small>
          <strong>{usd(cost.latestApi)}</strong>
          {cost.delta !== null && <em>{deltaText(cost.delta)}</em>}
        </div>
        <div className="cd-tile">
          <small>This chat</small>
          <strong>{cost.apiPriced ? usd(cost.apiCost) : "–"}</strong>
          <em>{cost.turns + (cost.turns === 1 ? " turn" : " turns")}</em>
        </div>
      </div>
      {cost.billing === "mixed" && (
        <dl className="cd-parts">
          {cost.byBilling.map((k) => {
            const row = kindRow(k);
            return (
              <div key={k.billing}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            );
          })}
        </dl>
      )}
      {cost.points.length > 1 && (
        <>
          <div className="cd-spark" role="group" aria-label={"API price per turn, last " + cost.points.length + " turns"} onMouseLeave={() => setHover(null)}>
            {cost.points.map((point, i) => (
              <button
                type="button"
                key={point.id}
                className={(point.current ? "cur" : "") + (point.apiCost === null ? " none" : "")}
                style={{ height: Math.max(6, point.share * 100) + "%" }}
                aria-label={pointText(point, i)}
                title={pointText(point, i)}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
              />
            ))}
          </div>
          <small className="cd-legend" aria-live="polite">{shown ? pointText(shown, hover!) : "Per turn, this chat"}</small>
        </>
      )}
      {cost.split && (
        <>
          <div className="cd-sec">
            <span>Where this chat's cost went</span>
          </div>
          <div className="cd-stack" role="img" aria-label={SPLIT.map((p) => p.label + " " + Math.round(cost.split![p.key] * 100) + "%").join(", ")}>
            {SPLIT.map((p) => (cost.split![p.key] > 0 ? <i key={p.key} className={"k-" + p.tone} style={{ width: cost.split![p.key] * 100 + "%" }} /> : null))}
          </div>
          <div className="cd-keys">
            {SPLIT.map((p) => (
              <span key={p.key}>
                <i className={"k-" + p.tone} />
                {p.label} {Math.round(cost.split![p.key] * 100)}%
              </span>
            ))}
          </div>
        </>
      )}
      <dl className="cd-parts">
        <div>
          <dt>Tokens</dt>
          <dd>{tokensShort(cost.input + cost.cacheRead + cost.cacheWrite)} in · {tokensShort(cost.output)} out</dd>
        </div>
        {cost.cacheHitRate !== null && (
          <div>
            <dt>Cache hit rate</dt>
            <dd>{percentText(cost.cacheHitRate)}</dd>
          </div>
        )}
        {cost.savedKnown && (
          <div>
            <dt>Saved by the cache</dt>
            <dd>{usd(cost.saved)}</dd>
          </div>
        )}
      </dl>
      <small className="cd-foot">{billingNote(cost.billing)}</small>
    </section>
  );
}

/**
 * The context window's makeup and this chat's token use, opened from the header's context ring.
 * The ring is the header's only context control, so what to do about the context is here too:
 * Compact, and for the person's own main chat, its threads and Reset context.
 */
export default function ContextDetails({
  chat,
  runs,
  fallbackModel,
  busy,
  close,
  compact,
  reset,
  hostId,
}: {
  chat: Chat;
  /** The chat's computer in the unified view (listHost): its models' facts are shown. */
  hostId?: string;
  runs: Run[];
  /** Effective chat/bot model when no run has recorded one yet. */
  fallbackModel?: ModelChoice;
  busy: boolean;
  close: () => void;
  compact: () => void;
  /** Clears the Main chat's context in place: the messages stay on screen, the next reply starts fresh. */
  reset?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.focus();
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node) && !(e.target as HTMLElement).closest(".context-open")) close();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [close]);
  const c = chat.context!;
  const percent = Math.min(100, Math.round((c.current / c.limit) * 100));
  const parts = [
    { label: "Instructions and system", value: c.system, tone: "system" },
    { label: "Tool definitions", value: c.tools, tone: "tools" },
    { label: "Conversation", value: c.conversation, tone: "conversation" },
  ].filter((p) => p.value !== undefined);
  const known = parts.reduce((s, p) => s + (p.value ?? 0), 0);
  // What the model's own provider states about it, for the model the chat last ran on (or its effective model).
  const catalog = useModelCatalog(hostId);
  const ran = [...runs].sort((a, b) => b.time - a.time).find((r) => r.model)?.model ?? fallbackModel;
  const model = findModel(catalog.models, ran);
  const facts = model
    ? [
        { label: "Context window", value: model.contextWindow && n(model.contextWindow) + " tokens" },
        { label: "Most in one request", value: model.maxPrompt && model.maxPrompt !== model.contextWindow ? n(model.maxPrompt) + " tokens" : undefined },
        { label: "Longest reply", value: model.maxOutput && n(model.maxOutput) + " tokens" },
        { label: "Pictures", value: model.vision === undefined ? undefined : model.vision ? "Yes" : "No" },
        { label: "Knowledge to", value: model.knowledge },
      ].filter((fact) => fact.value)
    : [];
  return (
    <div className="context-details" role="dialog" aria-label="Context window details" tabIndex={-1} ref={box}>
      <div className="cd-head">
        <strong>Context window</strong>
        <button aria-label="Close context details" onClick={close}>
          <X size={15} />
        </button>
      </div>
      <div className="cd-total">
        <b>{percent}%</b>
        <span>
          {n(c.current)} of {n(c.limit)} tokens
          {c.updatedAt ? <small> · updated {ago(c.updatedAt)}</small> : null}
        </span>
      </div>
      <div className="cd-bar" aria-hidden="true">
        {parts.length ? (
          parts.map((p) => <i key={p.tone} className={"cd-" + p.tone} style={{ width: ((p.value ?? 0) / c.limit) * 100 + "%" }} />)
        ) : (
          <i className="cd-conversation" style={{ width: percent + "%" }} />
        )}
        {parts.length > 0 && c.current > known && <i className="cd-other" style={{ width: ((c.current - known) / c.limit) * 100 + "%" }} />}
      </div>
      <dl className="cd-parts">
        {parts.length > 0 ? (
          <>
            {parts.map((p) => (
              <div key={p.tone}>
                <dt>
                  <i className={"cd-" + p.tone} />
                  {p.label}
                </dt>
                <dd>{n(p.value)}</dd>
              </div>
            ))}
            {c.current > known && (
              <div>
                <dt>
                  <i className="cd-other" />
                  Other
                </dt>
                <dd>{n(c.current - known)}</dd>
              </div>
            )}
          </>
        ) : (
          <div>
            <dt>
              <i className="cd-conversation" />
              In use
            </dt>
            <dd>{n(c.current)}</dd>
          </div>
        )}
        <div>
          <dt>Free</dt>
          <dd>{n(Math.max(0, c.limit - c.current))}</dd>
        </div>
        {c.messages !== undefined && (
          <div>
            <dt>Messages in context</dt>
            <dd>{n(c.messages)}</dd>
          </div>
        )}
      </dl>
      {model && facts.length > 0 && (
        <dl className="cd-parts">
          <div className="cd-section">
            {model.name}
            {model.providerName ? " · as " + model.providerName + " states it" : ""}
          </div>
          {facts.map((fact) => (
            <div key={fact.label}>
              <dt>{fact.label}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <CostSection runs={runs} />
      <div className="cd-actions">
        <small>Compact summarizes earlier turns to free space. The chat itself stays.</small>
        <span className="cd-buttons">
          {reset && (
            <button className="btn small quiet danger" disabled={busy} onClick={reset}>
              Reset context
            </button>
          )}
          <button className="btn small" disabled={busy} onClick={compact}>
            Compact
          </button>
        </span>
      </div>
    </div>
  );
}
