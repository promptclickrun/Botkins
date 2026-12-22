// A turn's route: every handoff between models in one turn, as Botkins Router and model
// failover made them (desktop/router.mjs, desktop/workspace.mjs retryHeld; `run.route`).
// - ChatDivider: one thin centred line in the chat; HandoffDivider (a handoff, live while the turn runs) and the
//   model-switch divider (src/shared/modelSwitch.ts) both use it.
// - TurnTag: the button under a turn's reply: its model, its mode and how it was routed. It opens RoutePanel.
// - RoutePanel: the side pane's Route tab: each handoff in order with its model, time and tokens, then why.
// Words come from src/shared/modelRouter.ts, which the phone uses too.
import type { ReactNode } from "react";
import { took } from "./inspector";
import { handoffLine, LEVEL_TEXT, reasonWords, routeRows, routerDetail, turnTag, type RouteStep, type RoutedRun } from "./shared/modelRouter";

type Name = (model: string) => string;

/**
 * A thin centred line in the chat between two rules: a handoff between models, a model switch
 * ("Claude Sonnet 4.5 → GPT-6.2 Sol"), an agent call. One component for every divider, so they all look alike.
 * Never sent to a model or copied: it is not a message. `spoken` is what a screen reader says when it differs.
 */
export function ChatDivider({ text, note, live = false, spoken, id }: { text: string; /** A quieter second line. */ note?: string; live?: boolean; spoken?: string; id?: string }) {
  return (
    <div id={id} className={"handoff-divider" + (live ? " live" : "")} role="note" aria-label={spoken}>
      <span>{text}{note && <small>{note}</small>}</span>
    </div>
  );
}

/** One handoff as a divider in the chat. */
export function HandoffDivider({ step, name }: { step: RouteStep; name: Name }) {
  return <ChatDivider text={handoffLine(step, name)} live={step.status === "running"} />;
}

/** The dividers of a turn's handoffs that the chat shows: a failover already has its own line there. */
export const handoffDividers = (run: RoutedRun) => (run.route ?? []).filter((step) => step.kind !== "failover");

/** The tag under a turn's reply. Nothing when the turn has no model on record. */
export function TurnTag({ run, name, open }: { run: RoutedRun; name: Name; open: () => void }) {
  const label = turnTag(run, name);
  if (!label) return null;
  const count = run.route?.length ?? 0;
  return (
    <button type="button" className="turn-tag" onClick={open} aria-label={"How this turn ran: " + label + ". Open its route."} title={run.router ? routerDetail(run.router) || undefined : undefined}>
      <span>{label}</span>
      {count > 0 && <span className="turn-tag-count">{count === 1 ? "1 handoff" : count + " handoffs"}</span>}
    </button>
  );
}

/** The side pane's Route tab: the turn's handoffs in order, then the reply, then why the router chose what it did. */
export function RoutePanel({ run, name, openAgent }: { run: RoutedRun; name: Name; openAgent?: (id: string) => void }) {
  const rows = routeRows(run, name);
  const r = run.router;
  const head = [r ? "Router " + (LEVEL_TEXT[r.level]?.label ?? r.level) : "", run.mode ? (run.mode === "plan" ? "Plan mode" : "YOLO mode") : "", run.finished !== undefined ? took(run.finished - run.time) : "Running"].filter(Boolean).join(" · ");
  const why: [string, ReactNode][] = [];
  if (r?.reason) why.push(["Why", reasonWords(r.reason)]);
  if (r?.fallback) why.push(["Fell back", reasonWords(r.fallback)]);
  if (r?.boundary && r.boundary !== "new") why.push(["Chat model picked again", r.boundary]);
  if (r?.judge) why.push(["Judge", (r.judge.error ? "couldn't say" : r.judge.accepted ? "accepted" : "not enough") + (typeof r.judge.p === "number" ? " (" + r.judge.p.toFixed(2) + ")" : "")]);
  if (typeof r?.savedUsd === "number" && r.savedUsd > 0) why.push(["Saved", "~$" + (r.savedUsd < 0.01 ? r.savedUsd.toFixed(4) : r.savedUsd.toFixed(2)) + " against the frontier model"]);
  else if (r && r.savedUsd === null) why.push(["Saved", "not known: a model has no price"]);
  return (
    <section className="route-panel" aria-label="Route of this turn">
      <h3>{turnTag(run, name) || "Route of this turn"}</h3>
      {head && <p className="route-sub">{head}</p>}
      {rows.length ? (
        <ol className="route-rows">
          {rows.map((row) => {
            const body = (
              <>
                <span className={"route-dot " + row.status} aria-hidden="true" />
                <span className="route-main">
                  <b>{row.role}</b>
                  {row.model && <span> · {name(row.model)}{row.effort ? " " + row.effort : ""}</span>}
                  <small>{row.line}</small>
                </span>
                <span className="route-meta">
                  {row.ms !== undefined ? took(row.ms) : row.status === "running" ? "Running" : ""}
                  {row.tokens ? <small>{row.tokens.toLocaleString("en-US")} tokens</small> : null}
                </span>
              </>
            );
            return (
              <li key={row.key}>
                {row.agentId && openAgent ? (
                  <button type="button" className="route-row" onClick={() => openAgent(row.agentId!)} aria-label={row.role + ": " + row.line + ". Open in Crew."}>
                    {body}
                  </button>
                ) : (
                  <div className="route-row">{body}</div>
                )}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="pane-empty">No handoffs in this turn.</p>
      )}
      {why.length > 0 && (
        <dl className="route-why">
          {why.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
