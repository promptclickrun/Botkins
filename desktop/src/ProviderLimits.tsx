// Each connected provider's plan and what is left of its limits (docs/PROVIDER_USAGE.md): the
// cards on the Usage page, and the one line under a provider's name in the model picker. Every
// number is the provider's own. A limit without a percent has no bar.
import { useEffect, useState } from "react";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { useAsk } from "./Pages";
import ProviderIcon from "./ProviderIcon";
import { redeemBankedReset, useProviderUsage } from "./providers";
import {
  bankedResetsLabel,
  makeResetCreditIdempotencyKey,
  nextResetCreditExpiry,
  resetCreditConfirmCopy,
  resetCreditExpiryText,
  resetCreditFeedback,
  type ResetCreditFeedback,
} from "./shared/resetCredits";
import type { ProviderLimit, ProviderUsage } from "./types";
import "./limits.css";

const MINUTE = 60_000;
/** Numbers this old are said to be old in the picker, where there is no "Updated" line. */
const OLD = 10 * MINUTE;

export const percentText = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1)) + "%";

/** How long ago something was read: "just now", "5 min ago", "3 hr ago", "2 days ago". */
export function ago(then: number, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - then) / MINUTE);
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + " min ago";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " hr ago";
  const days = Math.floor(hours / 24);
  return days + (days === 1 ? " day ago" : " days ago");
}

/**
 * When a limit starts again. Short, for one line: "2:10 PM" today, "Mon" within a week, else
 * "Dec 1". Long: "today at 2:10 PM", "Mon, Nov 25 at 3:00 AM", "Dec 1".
 */
export function resetText(at: number, now = Date.now(), short = false) {
  const when = new Date(at);
  const time = when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (when.toDateString() === new Date(now).toDateString()) return short ? time : "today at " + time;
  const date = when.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  if (at - now < 7 * 24 * 60 * MINUTE) {
    const day = when.toLocaleDateString(undefined, { weekday: "short" });
    return short ? day : day + ", " + date + " at " + time;
  }
  return date;
}

const noun = (limit: ProviderLimit) => (limit.window === "week" && !limit.model ? "weekly" : limit.label.charAt(0).toLowerCase() + limit.label.slice(1));

/**
 * The one line under a provider in the model picker: "62% of weekly left · resets Mon". Old
 * numbers, and numbers kept from before a failed read, say their age instead of the reset.
 * Nothing when the provider gave no limit to show.
 */
export function pickerLine(usage: ProviderUsage | undefined, now = Date.now()) {
  if (!usage) return undefined;
  const limit = usage.limits.find((l) => l.primary) ?? usage.limits.find((l) => l.percentRemaining !== undefined && !l.model);
  if (!limit || limit.percentRemaining === undefined) return usage.account === "api-key" ? { text: "API key · billed by use", low: false } : undefined;
  const old = usage.updatedAt !== undefined && (!!usage.error || now - usage.updatedAt > OLD);
  const tail = old ? "updated " + ago(usage.updatedAt!, now) : limit.resetAt ? "resets " + resetText(limit.resetAt, now, true) : "";
  return { text: percentText(limit.percentRemaining) + " of " + noun(limit) + " left" + (tail ? " · " + tail : ""), low: limit.percentRemaining <= 10 };
}

/** The time, told again every half minute, so "Updated 5 min ago" stays true while a screen is open. */
export function useNow(every = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return now;
}

function Limit({ limit, now }: { limit: ProviderLimit; now: number }) {
  const left = limit.unlimited ? undefined : limit.percentRemaining;
  const counts = limit.used !== undefined && limit.limit !== undefined ? limit.used.toLocaleString() + " of " + limit.limit.toLocaleString() + (limit.unit ? " " + limit.unit : "") + " used" : "";
  const reset = limit.resetAt ? "Resets " + resetText(limit.resetAt, now) : "";
  return (
    <div className="limit-row">
      <div className="limit-head">
        <span>{limit.label}</span>
        <strong>{limit.unlimited ? "Unlimited" : left !== undefined ? percentText(left) + " left" : "Not available"}</strong>
      </div>
      {left !== undefined && (
        <div
          className="limit-bar"
          role="meter"
          aria-label={limit.label + ", remaining"}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={left}
          aria-valuetext={percentText(left) + " left"}
          data-level={left <= 10 ? "low" : left <= 25 ? "some" : "plenty"}
        >
          <i style={{ width: left + "%" }} />
        </div>
      )}
      {(counts || reset) && <small>{[counts, reset].filter(Boolean).join(" · ")}</small>}
    </div>
  );
}

function Card({
  usage,
  now,
  latest,
  canRedeem,
  ask,
  hostId,
}: {
  usage: ProviderUsage;
  now: number;
  /** When the newest card was read. The page says that once; a card says its own time only when it is older. */
  latest: number;
  canRedeem: boolean;
  ask: ReturnType<typeof useAsk>["ask"];
  hostId?: string;
}) {
  const key = usage.account === "api-key";
  // A plan's name says its provider ("Claude Max 20x"), so it is the card's title by itself.
  const named = !key && !!usage.plan && usage.plan.toLowerCase().includes(usage.name.toLowerCase());
  const aside = key ? "API key · billed by use" : named ? "" : usage.plan;
  const [redeeming, setRedeeming] = useState(false);
  const [feedback, setFeedback] = useState<ResetCreditFeedback>();
  const [redeemError, setRedeemError] = useState("");
  const resetCredits = !key ? usage.resetCredits : undefined;
  const nextExpiry = nextResetCreditExpiry(resetCredits, now);
  const expiryText = resetCreditExpiryText(nextExpiry, { now });
  const old = usage.updatedAt !== undefined && now - usage.updatedAt > OLD;
  const showRedeem = canRedeem && !usage.error && !old && usage.provider === "codex" && !!resetCredits && resetCredits.availableCount > 0;

  async function handleRedeem() {
    if (!resetCredits || redeeming) return;
    const copy = resetCreditConfirmCopy(resetCredits.availableCount);
    const confirmed = await ask({ title: copy.title, body: copy.body, confirm: copy.confirm });
    if (!confirmed) return;
    const idempotencyKey = makeResetCreditIdempotencyKey();
    setRedeeming(true);
    setRedeemError("");
    setFeedback(undefined);
    try {
      const result = await redeemBankedReset({
        provider: "codex",
        idempotencyKey,
        ...(hostId && { hostId }),
      });
      setFeedback(resetCreditFeedback(result.outcome));
    } catch {
      setRedeemError("Couldn't confirm the reset. Refresh your limits before trying again.");
    } finally {
      setRedeeming(false);
    }
  }

  return (
    <article className="limit-card" aria-label={usage.name}>
      <div className="limit-title">
        <ProviderIcon provider={usage.provider} name={usage.name} size={16} />
        <strong>{named ? usage.plan : usage.name}</strong>
        {aside && <span className="limit-plan">{aside}</span>}
      </div>
      {(usage.error || old) && (
        <small className="limit-error" role="status">
          {usage.updatedAt || usage.limits.length ? "Last known limits. Refresh for current values." : "Couldn't load limits. Try refreshing."}
        </small>
      )}
      {usage.limits.map((limit) => (
        <Limit key={limit.id} limit={limit} now={now} />
      ))}
      {!usage.limits.length && !key && !usage.error && <small>{usage.note ?? "Limits: not available."}</small>}
      {usage.credits && (
        <div className="limit-head limit-credits">
          <span>{usage.credits.label}</span>
          <strong>{usage.credits.amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>
        </div>
      )}
      {(resetCredits || feedback || redeemError) && (
        <div className="limit-reset-credits">
          {resetCredits && (
            <div className="limit-reset-row">
              <div className="limit-reset-meta">
                <span>{bankedResetsLabel(resetCredits.availableCount)}</span>
                {expiryText && <small>{expiryText}</small>}
              </div>
              {showRedeem && (
                <button type="button" className="secondary limit-reset-btn" disabled={redeeming} onClick={() => void handleRedeem()}>
                  {redeeming ? (
                    <>
                      <LoaderCircle size={13} className="spin" aria-hidden="true" />
                      Resetting…
                    </>
                  ) : (
                    "Use banked reset"
                  )}
                </button>
              )}
            </div>
          )}
          {feedback && (
            <small className={"limit-reset-status " + feedback.tone} role="status">
              {feedback.message}
            </small>
          )}
          {redeemError && (
            <small className="limit-error" role="alert">
              {redeemError}
            </small>
          )}
        </div>
      )}
      {usage.updatedAt !== undefined && !key && (usage.source || latest - usage.updatedAt >= MINUTE) && (
        <small className="limit-foot">
          {[latest - usage.updatedAt >= MINUTE && "Updated " + ago(usage.updatedAt, now), usage.source && "From " + usage.source].filter(Boolean).join(" · ")}
        </small>
      )}
    </article>
  );
}

type LimitsProps = {
  supported?: boolean;
  provider?: string;
  canRedeemResetCredits?: boolean;
  hostId?: string;
};

export default function ProviderLimits(props: LimitsProps = {}) {
  if (props.supported === false) return <p className="set-foot">Update Botkins on your computer to see plans and limits.</p>;
  return <Plans {...props} />;
}

function Plans({ canRedeemResetCredits = false, hostId, provider }: LimitsProps) {
  const { usage: all, loading, refreshing, error, refresh } = useProviderUsage(hostId);
  // Plans first: an API key has no limits to watch.
  const usage = provider ? all?.filter((item) => item.provider === provider) : all && [...all].sort((a, b) => Number(a.account === "api-key") - Number(b.account === "api-key"));
  const latest = Math.max(0, ...(usage ?? []).map((item) => item.updatedAt ?? 0));
  const now = useNow();
  const dialogs = useAsk();
  const canRedeem = !error && !refreshing && canRedeemResetCredits && typeof window.botkins?.consumeProviderResetCredit === "function";
  return (
    <section className="limits" aria-label="Plans and limits">
      <div className="limits-top">
        {provider && <h3>Plans &amp; limits</h3>}
        <small role={loading ? "status" : undefined}>{loading ? "Reading your plans from each provider…" : latest ? "Updated " + ago(latest, now) : ""}</small>
        <button type="button" className="icon-btn" aria-label="Refresh limits" title="Refresh limits" disabled={refreshing} onClick={() => void refresh()}>
          <RefreshCw size={16} className={refreshing ? "spin" : undefined} aria-hidden="true" />
        </button>
      </div>
      {error && <p role="alert">{usage?.length ? "Couldn't refresh. Showing the last known limits." : "Couldn't reach your computer. Try refreshing."}</p>}
      {!error && usage && !usage.length && <small>{provider ? "Limits not available for this provider." : "No provider is connected."}</small>}
      {usage && usage.length > 0 && (
        <div className="limits-grid">
          {usage.map((entry) => (
            <Card key={entry.provider} usage={entry} now={now} latest={latest} canRedeem={canRedeem} ask={dialogs.ask} hostId={hostId} />
          ))}
        </div>
      )}
      {dialogs.node}
    </section>
  );
}
