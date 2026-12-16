// What a person can do with a proactive alert ("proactive-team-v1"), under the alert in a chat and on its Feed
// card, plus the owner-only "Why this appeared" trace view ("proactive-traces-v1"). The phone has the same
// (mobile/src/features/bots/AlertActions.tsx), in the same words (desktop/link/proactive-words.mjs).
import { useEffect, useState } from "react";
import { ALERT, PROACTIVE_TRACES, TRACE_FILTER_REASON, TRACE_OUTCOME, TRACE_REASON } from "../desktop/link/proactive-words.mjs";
import { errorText } from "./SettingsRows";
import type { ProactiveAlert, ProactiveTrace, State } from "./types";
import "./records.css";

/** Whether the computer this window uses has several people for a bot, the setup steps and an alert's actions. */
export const hasProactiveTeam = (state: State) => !state.remote?.using || !!state.remote.using.capabilities?.includes("proactive-team-v1");

/** Whether the owner can inspect proactive run traces on the active host. */
export const hasProactiveTraces = (state: State) =>
  !(state.team && "me" in state.team) &&
  (!state.remote?.using || (!state.remote.using.member && !!state.remote.using.capabilities?.includes(PROACTIVE_TRACES)));

const traceTime = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

const safeUrl = (url?: string) => (url && /^https?:\/\//i.test(url) ? url : "");

export default function AlertActions({
  botId,
  alert,
  open,
  showActions = true,
  showWhy = false,
}: {
  botId: string;
  alert?: ProactiveAlert;
  /** Shows the chat the bot starts its work in. */
  open?: (chatId: string) => void;
  showActions?: boolean;
  showWhy?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [whyOpen, setWhyOpen] = useState(false);
  const [traceState, setTraceState] = useState<"idle" | "loading" | "loaded" | "error">("idle");
  const [trace, setTrace] = useState<ProactiveTrace | null>(null);
  const [traceError, setTraceError] = useState("");
  const runId = alert?.runId;

  useEffect(() => {
    setWhyOpen(false);
    setTraceState("idle");
    setTrace(null);
    setTraceError("");
  }, [botId, runId]);

  if (!alert?.runId || (!showActions && !showWhy)) return null;

  const act = async (action: "take" | "later") => {
    setBusy(true);
    setError("");
    try {
      const answer = await window.botkins.proactiveAct(botId, alert.runId, action);
      if (action === "take" && answer?.chatId) open?.(answer.chatId);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleWhy = async () => {
    const next = !whyOpen;
    setWhyOpen(next);
    if (!next || traceState === "loaded" || traceState === "loading") return;
    setTraceState("loading");
    setTraceError("");
    try {
      const found = await window.botkins.proactiveTrace(botId, alert.runId);
      setTrace(found ?? null);
      setTraceState("loaded");
    } catch (e) {
      setTraceError(errorText(e));
      setTraceState("error");
    }
  };

  return (
    <div className="alert-foot">
      {showActions &&
        (alert.chosen ? (
          <p className="muted alert-chosen">{alert.chosen === "take" ? ALERT.taken : ALERT.held}</p>
        ) : (
          <div className="alert-actions" role="group" aria-label="This alert">
            {alert.offer && <strong>{alert.offer}</strong>}
            {alert.offer && (
              <button type="button" className="primary" disabled={busy} onClick={() => void act("take")}>
                {ALERT.take}
              </button>
            )}
            <button type="button" className="secondary" disabled={busy} onClick={() => void act("later")}>
              {ALERT.later}
            </button>
            {error && (
              <p className="field-error" role="alert">
                {error}
              </p>
            )}
          </div>
        ))}
      {showWhy && (
        <div className="alert-why">
          <button type="button" className="linkbutton alert-why-toggle" aria-expanded={whyOpen} onClick={() => void toggleWhy()}>
            {whyOpen ? ALERT.whyHide : ALERT.why}
          </button>
          {whyOpen && (
            <div className="alert-trace" role="region" aria-label="Why this appeared">
              {traceState === "loading" && <small className="muted">Loading trace…</small>}
              {traceState === "error" && (
                <p className="field-error" role="alert">
                  {traceError}
                </p>
              )}
              {traceState === "loaded" && !trace && <small className="muted">{ALERT.whyEmpty}</small>}
              {traceState === "loaded" && trace && (
                <dl className="alert-trace-list">
                  <div>
                    <dt>Wake reason</dt>
                    <dd>{TRACE_REASON[trace.wakeReason as keyof typeof TRACE_REASON] ?? trace.wakeReason}</dd>
                  </div>
                  <div>
                    <dt>Outcome</dt>
                    <dd>
                      {(trace.outcome === "silent" && trace.delivery?.to === "feed" ? "Saved quietly to Feed" : TRACE_OUTCOME[trace.outcome] ?? trace.outcome) + " · " + traceTime(trace.observedAt || trace.createdAt)}
                    </dd>
                  </div>
                  <div>
                    <dt>Sources read</dt>
                    <dd>
                      {trace.sources.length === 0 ? (
                        "None"
                      ) : (
                        <ul className="alert-trace-items">
                          {trace.sources.map((src) => {
                            const href = safeUrl(src.url);
                            return (
                              <li key={src.evidenceId + ":" + src.tool}>
                                <code>{src.tool}</code> <span className="muted">({src.evidenceId})</span>
                                {href && (
                                  <>
                                    {" "}
                                    <a href={href} target="_blank" rel="noreferrer noopener">
                                      {href}
                                    </a>
                                  </>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>Candidates</dt>
                    <dd>
                      {trace.candidates.length === 0
                        ? "None"
                        : trace.candidates
                            .map((c) => {
                              const reasonText = c.reason ? (TRACE_FILTER_REASON[c.reason] ?? c.reason) : "";
                              const details = [c.status, c.verification?.status, reasonText].filter(Boolean).join(", ");
                              return c.id + (details ? " (" + details + ")" : "");
                            })
                            .join(", ")}
                    </dd>
                  </div>
                  <div>
                    <dt>Filters</dt>
                    <dd>
                      {trace.filters.length === 0
                        ? "None"
                        : trace.filters
                            .map((f) => {
                              const reasonText = f.reason ? (TRACE_FILTER_REASON[f.reason] ?? f.reason) : "";
                              return f.name + ": " + f.result + (reasonText ? " (" + reasonText + ")" : "");
                            })
                            .join(" · ")}
                    </dd>
                  </div>
                </dl>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
