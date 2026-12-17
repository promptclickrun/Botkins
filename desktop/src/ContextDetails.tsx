import { findModel, useModelCatalog } from "./providers";
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { Chat, ModelChoice, Run } from "./types";
import { BILLING_LABELS, BILLING_TONES, billingNote, chatCost, deltaText, kindRow, percentText, pointText, tokensShort, usd } from "./shared/costMeter";
import { chatTtft, contextBudget, formatContextTokens, formatTtft, ttftPointText, type ChatTtft } from "./shared/contextBudget";
import {
  cacheBreakLabel,
  cacheNeedsTick,
  cacheTone,
  formatCacheStatus,
  formatCacheTtl,
  resolveCacheState,
  type ChatCacheState,
} from "./shared/cacheWindow";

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
        <details className="cd-breakdown">
          <summary>Where this chat's cost went</summary>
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
        </details>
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
 * Per-turn Time to first token (TTFT) summary and sparkline (Option B, src/shared/contextBudget.ts).
 */
function TtftSection({ ttft }: { ttft: ChatTtft }) {
  const [hover, setHover] = useState<number | null>(null);
  if (!ttft.count) return null;
  const shown = hover !== null ? ttft.points[hover] : null;
  if (ttft.count === 1) {
    return (
      <section className="cd-ttft" aria-label="Time to first token">
        <div className="cd-sec"><span>Time to first token</span><span>1 turn</span></div>
        <strong>{formatTtft(ttft.latestMs)}</strong>
      </section>
    );
  }
  return (
    <section className="cd-ttft" aria-label="Time to first token">
      <div className="cd-sec">
        <span>Time to first token</span>
        <span>{ttft.count} turns</span>
      </div>
      <div className="cd-ttft-card">
        <div className="cd-ttft-head">
          <span className="cd-ttft-avg">
            <strong>{formatTtft(ttft.avgMs)}</strong>
            <small>avg</small>
          </span>
          <span className="cd-ttft-meta">
            {"p50 " + formatTtft(ttft.p50Ms) + " · latest " + formatTtft(ttft.latestMs)}
          </span>
        </div>
        <div className="cd-ttft-spark-wrap">
          <div
            className="cd-ttft-avg-line"
            aria-hidden="true"
            style={{ bottom: Math.min(41, Math.max(0, Math.round(ttft.avgShare * 42))) + "px" }}
          />
          <div
            className="cd-spark cd-ttft-spark"
            role="group"
            aria-label={"Time to first token per turn, last " + ttft.points.length + " turns"}
            onMouseLeave={() => setHover(null)}
          >
            {ttft.points.map((point, i) => (
              <button
                type="button"
                key={point.id}
                className={point.latest ? "latest" : ""}
                style={{ height: Math.max(10, point.share * 100) + "%" }}
                aria-label={ttftPointText(point)}
                title={ttftPointText(point)}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
              />
            ))}
          </div>
        </div>
        <small className="cd-legend" aria-live="polite">
          {shown
            ? ttftPointText(shown)
            : "Hover a bar for that turn's TTFT · dashed line is chat avg"}
        </small>
      </div>
    </section>
  );
}

/** Live prompt cache window status, requested vs observed TTL, break reason, and 1h->5m mismatch warning. */
function CacheSection({ cache }: { cache?: ChatCacheState | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!cacheNeedsTick(cache, Date.now())) return;
    setNow(Date.now());
    const id = window.setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (!cacheNeedsTick(cache, t)) window.clearInterval(id);
    }, 30_000);
    return () => window.clearInterval(id);
  }, [cache]);
  if (!cache) return null;
  const resolved = resolveCacheState(cache, now);
  const label = formatCacheStatus(cache, now);
  const tone = cacheTone(cache, now);
  const badgeClass = tone === "success" ? "good" : tone === "warning" ? "warn" : "neutral";
  const detailParts: string[] = [];
  if (resolved.status === "broken") {
    detailParts.push("Broken by " + cacheBreakLabel(resolved.brokenReason).toLowerCase());
  } else if (resolved.estimated) {
    detailParts.push("Estimated (automatic server-side cache)");
  } else if (resolved.ttlObserved === "1h" || resolved.ttlObserved === "5m") {
    detailParts.push("Observed " + resolved.ttlObserved);
    if (resolved.ttlRequestedMs) detailParts.push("Requested " + formatCacheTtl(resolved.ttlRequestedMs));
  } else {
    detailParts.push("Not reported by this provider");
  }
  if (resolved.coldMisses > 0) {
    detailParts.push(resolved.coldMisses + (resolved.coldMisses === 1 ? " cold miss" : " cold misses"));
  }
  return (
    <section className="cd-cache" aria-label="Prompt cache window">
      <div className="cd-sec">
        <span>Prompt cache</span>
        <span className={"cd-badge " + badgeClass}>{label}</span>
      </div>
      <small className="cd-sub">{detailParts.join(" · ")}</small>
      {resolved.ttlMismatch && (
        <p className="cd-cache-warn" role="status">
          1h cache was requested, but only 5m writes were observed in this session.
        </p>
      )}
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
  compacting,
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
  compacting?: boolean;
  close: () => void;
  compact?: () => void;
  /** Clears the Main chat's context in place: the messages stay on screen, the next reply starts fresh. */
  reset?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    body.current?.focus({ preventScroll: true });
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
  const budget = contextBudget(c);
  const ttft = chatTtft(runs);
  const fillTone = budget.percent >= 90 ? "cd-fill-danger" : budget.percent >= 70 ? "cd-fill-warning" : "cd-tone-accent";
  const subParts = [
    formatContextTokens(budget.free) + " free",
    ...(budget.messages !== undefined ? [budget.messages.toLocaleString() + (budget.messages === 1 ? " msg" : " msgs")] : []),
    ...(c.updatedAt ? ["updated " + ago(c.updatedAt)] : []),
  ];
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
  const visibleSegments = budget.segments.filter((seg) => seg.tokens > 0);
  const usage = (
    <div className="cd-column">
      {budget.hasBreakdown ? (
        <>
          <div className="cd-sec">
            <span>{"Inside " + formatContextTokens(budget.current) + " used"}</span>
            <span>100%</span>
          </div>
          <div
            className="cd-bar cd-bar-zoom"
            role="img"
            aria-label={budget.segments.map((seg) => seg.label + " " + seg.percent + "%").join(", ")}
          >
            {visibleSegments.map((seg) => (
              <i key={seg.key} className={"cd-tone-" + seg.tone} style={{ flexGrow: seg.tokens, flexBasis: 0 }} />
            ))}
          </div>
          <div className="cd-budget-card">
            {budget.rows.map((row) => (
              <div key={row.key} className="cd-budget-row">
                <div className="cd-budget-head">
                  <span className="cd-budget-label">
                    <i className={"cd-swatch cd-tone-" + row.tone} />
                    <span>{row.label}</span>
                    {row.subcount && <small>{row.subcount}</small>}
                  </span>
                  <span className="cd-budget-val">
                    <strong>{formatContextTokens(row.tokens)}</strong>
                    <span>{row.percent}%</span>
                  </span>
                </div>
                <div className="cd-budget-track" aria-hidden="true">
                  <i className={"cd-tone-" + row.tone} style={{ width: (row.tokens > 0 ? Math.max(2, row.share * 100) : 0) + "%" }} />
                </div>
              </div>
            ))}
          </div>
        </>
      ) : (
        <dl className="cd-parts">
          <div>
            <dt>
              <i className="cd-tone-accent" />
              In use
            </dt>
            <dd>{formatContextTokens(budget.current)}</dd>
          </div>
          <div>
            <dt>Free</dt>
            <dd>{formatContextTokens(budget.free)}</dd>
          </div>
          {budget.messages !== undefined && (
            <div>
              <dt>Messages in context</dt>
              <dd>{n(budget.messages)}</dd>
            </div>
          )}
        </dl>
      )}
      <CacheSection cache={c.cache} />
      <TtftSection ttft={ttft} />
    </div>
  );
  const details = (
    <div className="cd-column">
      <CostSection runs={runs} />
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
    </div>
  );
  return (
    <div className="context-details" role="dialog" aria-label="Context window details" ref={box}>
      <div className="cd-head">
        <strong>Context window</strong>
        <button aria-label="Close context details" onClick={close}>
          <X size={15} />
        </button>
      </div>
      <div className="cd-body" ref={body} tabIndex={0} role="region" aria-label="Context usage and cost">
        <div className="cd-hero">
          <div className="cd-hero-main">
            <div className="cd-total">
              <b>{budget.percent}%</b>
              <span>{formatContextTokens(budget.current)} / {formatContextTokens(budget.limit)}</span>
            </div>
            <small className="cd-sub">{subParts.join(" · ")}</small>
          </div>
          {ttft.count > 0 && (
            <span className="cd-badge info cd-ttft-pill">Avg TTFT {formatTtft(ttft.avgMs)}</span>
          )}
        </div>
        <div className="cd-bar" role="img" aria-label={"Context fill " + budget.percent + "% (" + formatContextTokens(budget.current) + " of " + formatContextTokens(budget.limit) + ")"}>
          <i className={fillTone} style={{ width: budget.percent + "%" }} />
        </div>
        <div className="cd-columns">{usage}{details}</div>
      </div>
      <div className="cd-actions">
        <small>Compact frees conversation room. The chat itself stays.</small>
        <span className="cd-buttons">
          {reset && (
            <button className="btn small quiet danger" disabled={busy} onClick={reset}>
              Reset context
            </button>
          )}
          <button className="btn small" disabled={busy || compacting || !compact} onClick={compact}>
            {compacting ? "Compacting…" : "Compact"}
          </button>
        </span>
      </div>
    </div>
  );
}
