import { findModel, useModelCatalog } from "./providers";
import { useEffect, useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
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

type ChatCost = ReturnType<typeof chatCost>;

/**
 * The chat's cost at API prices (layout B, src/shared/costMeter.ts): the billing badge, this turn
 * against the chat's average and this chat, a sparkline of its turns, and a footnote by billing
 * kind. A chat with more than one billing kind has a row for each. What it was made of is under
 * More details (CostParts).
 */
function CostSection({ cost }: { cost: ChatCost }) {
  const [hover, setHover] = useState<number | null>(null);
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
      <small className="cd-foot">{billingNote(cost.billing)}</small>
    </section>
  );
}

/** Where the chat's cost went, its tokens and what the cache saved. */
function CostParts({ cost }: { cost: ChatCost }) {
  if (!cost.turns) return null;
  return (
    <section className="cd-cost" aria-label="Where this chat's cost went">
      <div className="cd-sec"><span>{cost.split ? "Where this chat's cost went" : "Tokens"}</span></div>
      {cost.split && (
        <>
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
            {"typical " + formatTtft(ttft.p50Ms) + " · latest " + formatTtft(ttft.latestMs)}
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
            : "Dashed line is the average"}
        </small>
      </div>
    </section>
  );
}

/** A 1h cache was asked for but only 5m writes came back: said in sight, not under More details. */
function CacheWarning({ cache }: { cache?: ChatCacheState | null }) {
  if (!cache || !resolveCacheState(cache, Date.now()).ttlMismatch) return null;
  return (
    <p className="cd-cache-warn" role="status">
      1h cache was requested, but only 5m writes were observed in this session.
    </p>
  );
}

/** Live prompt cache window status, requested vs observed TTL and break reason. */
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
  const badgeClass = tone === "success" || tone === "warning" ? tone : "neutral";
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
    detailParts.push(resolved.coldMisses + (resolved.coldMisses === 1 ? " full-price read" : " full-price reads"));
  }
  return (
    <section className="cd-cache" aria-label="Prompt cache window">
      <div className="cd-sec">
        <span>Prompt cache</span>
        <span className={"cd-badge " + badgeClass}>{label}</span>
      </div>
      <small className="cd-sub">{detailParts.join(" · ")}</small>
    </section>
  );
}

/**
 * The Context window popup: how full it is and what fills it, then what the chat cost, with the
 * numbers few people need under More details. Opened from the header's ring, Chat options and the
 * Details pane. What to do about the context is here too: Compact, and Reset context for the
 * person's own main chat.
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
      if (box.current && !box.current.contains(e.target as Node) && !(e.target as HTMLElement).closest(".context-open, .chat-side-context")) close();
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
  const cost = chatCost(runs, { includeWorking: true });
  const pressure = budget.percent >= 90 ? "danger" : budget.percent >= 70 ? "warning" : undefined;
  const ofWindow = (tokens: number) => {
    const percent = budget.limit > 0 ? (tokens / budget.limit) * 100 : 0;
    return percent > 0 && percent < 1 ? "<1%" : Math.round(percent) + "%";
  };
  const subParts = [
    formatContextTokens(budget.free) + " free",
    // The Conversation row counts them where there is one.
    ...(budget.messages !== undefined && !budget.hasBreakdown ? [budget.messages.toLocaleString() + (budget.messages === 1 ? " msg" : " msgs")] : []),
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
  const usage = budget.hasBreakdown && (
    <div className="cd-budget-card">
      {budget.rows.map((row) => (
        <div key={row.key} className="cd-budget-head">
          <span className="cd-budget-label">
            <i className={"cd-swatch cd-tone-" + row.tone} />
            <span>{row.label}</span>
            {row.subcount && <small>{row.subcount}</small>}
          </span>
          <span className="cd-budget-val">
            <strong>{formatContextTokens(row.tokens)}</strong>
            <span>{ofWindow(row.tokens)}</span>
          </span>
        </div>
      ))}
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
          <div className="cd-total">
            <b className={pressure}>{budget.percent}%</b>
            <span>{formatContextTokens(budget.current)} / {formatContextTokens(budget.limit)}</span>
          </div>
          <small className="cd-sub">{subParts.join(" · ")}</small>
        </div>
        <div
          className="cd-bar"
          role="img"
          aria-label={"Context fill " + budget.percent + "% (" + formatContextTokens(budget.current) + " of " + formatContextTokens(budget.limit) + ")"
            + (budget.hasBreakdown ? ": " + budget.segments.map((seg) => seg.label + " " + ofWindow(seg.tokens)).join(", ") : "")}
        >
          {budget.hasBreakdown
            ? budget.segments.filter((seg) => seg.tokens > 0).map((seg) => <i key={seg.key} className={"cd-tone-" + seg.tone} style={{ width: (seg.tokens / budget.limit) * 100 + "%" }} />)
            : <i className={pressure ? "cd-fill-" + pressure : "cd-tone-accent"} style={{ width: budget.percent + "%" }} />}
        </div>
        <CacheWarning cache={c.cache} />
        <div className="cd-columns">
          <div className="cd-column">{usage}</div>
          <div className="cd-column">{cost.turns > 0 && <CostSection cost={cost} />}</div>
        </div>
        {(cost.turns > 0 || c.cache || ttft.count > 0 || facts.length > 0) && (
          <details className="cd-more">
            <summary>More details<ChevronRight size={14} aria-hidden="true" /></summary>
            <div className="cd-columns">
              <div className="cd-column">
                <CostParts cost={cost} />
                <CacheSection cache={c.cache} />
              </div>
              <div className="cd-column">
                <TtftSection ttft={ttft} />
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
            </div>
          </details>
        )}
      </div>
      <div className="cd-actions">
        <small>Compact summarizes earlier turns to free room. The chat stays.</small>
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
