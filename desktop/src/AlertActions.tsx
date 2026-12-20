import { useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronUp, Clock, Info, MessageCircle } from "lucide-react";
import A2uiSurface from "./A2uiSurface";
import { parseScopedBotId } from "./botRowOrder";
import { proactiveSurface, type ProactiveAction } from "./shared/proactiveCard";
import { allowed } from "./shared/teamRoles";
import { memberTeam } from "./teamAccess";
import { ALERT, PROACTIVE_TRACES, TRACE_FILTER_REASON, TRACE_OUTCOME, TRACE_REASON } from "../desktop/link/proactive-words.mjs";
import { errorText } from "./SettingsRows";
import type { ProactiveAlert, ProactiveTrace, State } from "./types";
import "./records.css";

/** Whether the computer this window uses has several people for a bot, the setup steps and an alert's actions. */
export const hasProactiveTeam = (state: State) => !state.remote?.using || !!state.remote.using.capabilities?.includes("proactive-team-v1");

const traceTime = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};

const safeUrl = (url?: string) => (url && /^https?:\/\//i.test(url) ? url : "");

export default function AlertActions({
  state, botId, alert, title, body, deadlineAt, discuss, showActions = true, provenance, children,
}: {
  state: State;
  botId: string;
  alert: ProactiveAlert;
  title: string;
  body: string;
  deadlineAt?: number;
  discuss: () => Promise<void>;
  showActions?: boolean;
  provenance?: ReactNode;
  children?: ReactNode;
}) {
  const other = state.remote?.unified && parseScopedBotId(botId)?.hostId;
  const host = other ? state.remote?.unifiedHosts?.find(row => row.id === other) : state.remote?.using;
  const perms = other ? state.inboxMembers?.[other]?.perms : memberTeam(state)?.me.role.perms;
  const member = !!(host?.member || perms);
  const canChat = (!other || !!host) && (!member || allowed(perms, "agents", "chat"));
  const canDiscuss = canChat && (!member || (allowed(perms, "chats", "create") && allowed(perms, "chats", "view")));
  const supported = (cap: string) => host ? !!host.capabilities?.includes(cap) : !other;
  const canTrace = !member && supported(PROACTIVE_TRACES);
  const active = showActions && supported("proactive-team-v1");
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<ProactiveAction>();
  const [whyOpen, setWhyOpen] = useState(false);
  const [traceState, setTraceState] = useState<"idle" | "loading" | "loaded" | "error">("idle");
  const [trace, setTrace] = useState<ProactiveTrace | null>(null);
  const [traceError, setTraceError] = useState("");
  const act = async (action: ProactiveAction | "discuss") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      if (action === "discuss") return await discuss();
      const answer = await window.botkins.proactiveAct(botId, alert.runId, action);
      if (action === "later" ? !answer?.until : !answer?.chatId) throw new Error("The computer didn’t confirm your choice.");
      // The work starts on the computer; the person stays where they are (no chat opens, even a different one).
      setSent(action);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const card = proactiveSurface({ alert, title, body, deadlineAt, canReply: active && canChat, sent, act });
  const control = (action: "later" | "discuss", setError: (message: string) => void) => {
    if (inFlight.current) return;
    setError("");
    void act(action).catch(e => setError(errorText(e)));
  };

  const toggleWhy = async () => {
    const next = !whyOpen;
    setWhyOpen(next);
    if (!canTrace || !next || traceState === "loaded" || traceState === "loading") return;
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

  const details = (canTrace || provenance) && (
        <div className="alert-why">
          <button type="button" className="alert-why-toggle" aria-expanded={whyOpen} onClick={() => void toggleWhy()}>
            <Info size={15} />
            {whyOpen ? ALERT.whyHide : ALERT.why}
            {whyOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>
          {whyOpen && provenance}
          {whyOpen && canTrace && !(provenance && traceState === "loaded" && !trace) && (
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
  );
  return <A2uiSurface chatId="" panel="markdown" readOnly={busy} surface={card.surface} onAction={card.onAction}
    localActionPending={() => inFlight.current}
    localCard={(node, error, setError) => (
      <section className="a2ui-surface proactive-card" aria-label={title} data-card-capture="true" data-card-title={title}>
        <div className="proactive-scroll" tabIndex={0}>
          <div className="proactive-heading">
            {card.stamp && <time className="proactive-date" aria-label={card.stamp.label}>
              {card.stamp.month}<strong>{card.stamp.day}</strong>
            </time>}
            {node("heading")}
          </div>
          {body && node("body")}
          {children}
          {details}
        </div>
        {(active || (showActions && canDiscuss)) && <div className="proactive-footer" role="group" aria-label="Recommendation actions">
          {error && <p role="alert" className="field-error">{error}</p>}
          {!!card.replies.length && <div className="proactive-replies">{card.replies.map(({ id }) => <div key={id}>{node(id)}</div>)}</div>}
          <div className="proactive-tools">
            {card.chosen ? <div className="proactive-receipt" role="status"><Check size={16} />{card.chosen === "later" ? ALERT.held : card.selected || ALERT.taken}</div>
              : active && <button type="button" disabled={busy} onClick={() => control("later", setError)}><Clock size={16} />{ALERT.later}</button>}
            {canDiscuss && <button type="button" title="Discuss" aria-label="Discuss" disabled={busy} className="proactive-discuss" onClick={() => control("discuss", setError)}><MessageCircle size={18} /></button>}
          </div>
        </div>}
      </section>
    )} />;
}
