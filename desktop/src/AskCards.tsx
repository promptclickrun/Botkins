// The question card and the approval card, docked above the composer. A plain request (a question
// and its choices, an approval with a command) shows as it always did, in these cards' frame; the
// rich fields (desktop/desktop/ask.mjs, approval-fields.mjs) add to it when they are there. The
// plain logic is shared with the phone in src/shared/askCard.ts.
import { useEffect, useId, useState } from "react";
import { Check, ChevronRight, ExternalLink, Pencil } from "lucide-react";
import { DecisionCode, DecisionPages, RequestDetails } from "./DecisionPages";
import { BotAvatar } from "./Avatar";
import { decisionText } from "./pluginStarts";
import { DETACHED_LINE } from "./keep";
import { HostChip } from "./RemoteHosts";
import type { AgentRequest, Bot, RequestAnswer } from "./types";
import {
  approvalBadges,
  approvalHeading,
  approvalRows,
  expiryCaption,
  hasContext,
  questionCaption,
  questionHeading,
  questionSteps,
  rememberCheckLabel,
  sendLabel,
  stepAnswer,
  stepLabel,
  togglePick,
} from "./shared/askCard";
import "./askCards.css";

function useReply(req: AgentRequest) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const reply = async (answer: RequestAnswer, which: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(which);
    setError("");
    try {
      await window.botkins.respond(req.id, answer);
      return true;
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
      setBusy(null);
      return false;
    }
  };
  return { busy, error, reply };
}

export function RequestHeader({ bot, title, caption, count, hostName, hostId, expiresAt }: { bot?: Bot; title: string; caption?: string; count: number; hostName?: string; hostId?: string; expiresAt?: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  return (
    <header className="ask-head">
      {bot ? <BotAvatar bot={bot} size={28} state="waiting" animated={false} /> : <span className="ask-head-dot" aria-hidden="true" />}
      <div className="ask-head-words">
        <strong>
          {title}
          {hostName && (
            <>
              {" "}
              <HostChip name={hostName} local={hostId === "local"} />
            </>
          )}
        </strong>
        {caption && <small>{caption}</small>}
        {expiresAt && <small>{expiryCaption(expiresAt, now)}</small>}
      </div>
      {count > 1 && <small className="ask-count">1 of {count}</small>}
    </header>
  );
}

function Context({ req }: { req: AgentRequest }) {
  const [open, setOpen] = useState(false);
  if (!hasContext(req)) return null;
  return (
    <>
      <button type="button" className="ask-context-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} className={open ? "open" : undefined} aria-hidden="true" />
        {open ? "Hide context" : "Show context"}
      </button>
      {open && (
        <div data-page-group="" className="ask-context-body">
          {req.context?.map((section, i) => (
            <section key={i}>
              <h4>{section.heading}</h4>
              {section.text && <p>{section.text}</p>}
              {section.table && (
                <div className="ask-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        {section.table.columns.map((column, c) => (
                          <th key={c}>{column}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {section.table.rows.map((row, r) => (
                        <tr key={r}>
                          {row.map((cell, c) => (
                            <td key={c}>{cell}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ))}
          {!!req.links?.length && (
            <div className="ask-links">
              {req.links.map((link) => (
                <button key={link.url} type="button" className="secondary" onClick={() => void window.botkins.openLink(link.url)} title={link.url}>
                  {link.label}
                  <ExternalLink size={12} aria-hidden="true" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
}

// --- The question card ---------------------------------------------------------------------------

export function QuestionCard({ req, bot, botName, count }: { req: AgentRequest; bot?: Bot; botName: string; count: number }) {
  const steps = questionSteps(req);
  const many = steps.length > 1;
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});
  const [sent, setSent] = useState(false);
  const { busy, error, reply } = useReply(req);
  const id = useId();
  const step = steps[index];
  const value = (s = step) => (skipped[s.id] ? null : stepAnswer(s, picked[s.id] ?? [], typed[s.id] ?? ""));
  const current = value();
  const last = index === steps.length - 1;

  const send = async () => {
    const values = Object.fromEntries(steps.map((s) => [s.id, value(s)]));
    const answer: RequestAnswer = many
      ? { action: "answer", answers: Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => !!entry[1])) }
      : { action: "answer", value: values[step.id] ?? "" };
    // The card says Sent the moment it is pressed; an error brings the card back.
    setSent(true);
    if (!(await reply(answer, "send"))) setSent(false);
  };
  const next = () => {
    if (last) void send();
    else setIndex(index + 1);
  };
  const skip = () => {
    setSkipped({ ...skipped, [step.id]: true });
    if (last) {
      // State updates are async: send with this step marked skipped.
      const values = Object.fromEntries(steps.map((s) => [s.id, s.id === step.id ? null : value(s)]));
      setSent(true);
      void reply({ action: "answer", answers: Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => !!entry[1])) }, "send").then((ok) => !ok && setSent(false));
    } else setIndex(index + 1);
  };

  if (sent && !error)
    return (
      <section className="request-panel decision-sheet" role="region" aria-label="Clarifying question">
        <RequestHeader bot={bot} title={questionHeading(botName)} caption={questionCaption(req)} count={count} />
        <p className="ask-sent" role="status">
          Sent
        </p>
      </section>
    );

  const title = many ? step.prompt : req.title;
  return (
    <section className="request-panel decision-sheet" role="region" aria-label="Clarifying question">
      <RequestHeader bot={bot} title={`${botName} · Question`} caption={questionCaption(req)} count={count} hostName={req.hostName} hostId={req.hostId} />
      {req.askedBy && <small className="request-member">Asked by {req.askedBy.name}'s turn</small>}
      {req.detached && <small className="request-member">{DETACHED_LINE}</small>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (current) next();
        }}
      >
        <DecisionPages key={step.id} className="request-scroll" label={title}>
          {many && (
            <div className="ask-steps" aria-label={stepLabel(index, steps.length)}>
              <small>{stepLabel(index, steps.length)}</small>
              <div className="ask-step-dots" aria-hidden="true">
                {steps.map((s, i) => (
                  <span key={s.id} className={i === index ? "on" : i < index ? "done" : undefined} />
                ))}
              </div>
            </div>
          )}
          {many && req.title && index === 0 && <small className="ask-topic">{req.title}</small>}
          <p className="request-title">{title}</p>
          {req.summary && index === 0 && <p className="ask-summary">{req.summary}</p>}
          {many && step.description && <p className="ask-summary">{step.description}</p>}
          {req.preview && <DecisionCode text={req.preview} />}
          {index === 0 && <Context req={req} />}
          {!!step.options.length && (
            <div data-page-group="" className="ask-options" role={step.multiSelect ? "group" : "radiogroup"} aria-label={title}>
              {step.options.map((option) => {
                const on = (picked[step.id] ?? []).includes(option.label) && !(typed[step.id] ?? "").trim();
                return (
                  <button
                    key={option.label}
                    type="button"
                    role={step.multiSelect ? "checkbox" : "radio"}
                    aria-checked={on}
                    className={"ask-option" + (on ? " on" : "")}
                    disabled={!!busy}
                    onClick={() => {
                      setPicked({ ...picked, [step.id]: togglePick(step, picked[step.id] ?? [], option.label) });
                      setTyped({ ...typed, [step.id]: "" });
                      setSkipped({ ...skipped, [step.id]: false });
                    }}
                  >
                    <span className={"ask-mark" + (step.multiSelect ? " square" : "")} aria-hidden="true">{on && <Check size={14} />}</span>
                    <span className="ask-option-words">
                      <span className="ask-option-label">
                        {option.label}
                        {option.recommended && <span className="ask-badge tone-accent">Recommended</span>}
                        {option.badge && <span className="ask-badge tone-neutral">{option.badge}</span>}
                      </span>
                      {option.description && <small>{option.description}</small>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {step.allowCustom && (
            <label htmlFor={id + index} className="ask-custom">
              {step.options.length ? <Pencil size={16} aria-hidden="true" /> : "Your answer"}
              <textarea
                id={id + index}
                aria-label={step.options.length ? "Write another answer" : "Your answer"}
                placeholder={step.options.length ? "Write another answer" : undefined}
                value={typed[step.id] ?? ""}
                maxLength={32000}
                rows={step.options.length ? 1 : 2}
                disabled={!!busy}
                onChange={(e) => {
                  setTyped({ ...typed, [step.id]: e.target.value });
                  setSkipped({ ...skipped, [step.id]: false });
                }}
              />
            </label>
          )}
          {many && step.skippable && req.defaultIfSkipped && <small className="ask-default">If you skip it: {req.defaultIfSkipped}</small>}
        </DecisionPages>
        <div className="request-controls">
          {index > 0 ? (
            <button type="button" disabled={!!busy} onClick={() => setIndex(index - 1)}>
              Back
            </button>
          ) : (
            <button type="button" disabled={!!busy} onClick={() => void reply({ action: "cancel" }, "cancel")}>
              Dismiss
            </button>
          )}
          {many && step.skippable && (
            <button type="button" disabled={!!busy} onClick={skip}>
              Skip
            </button>
          )}
          <button className="primary" disabled={!!busy || !current}>
            {many && !last ? "Next" : sendLabel(botName)}
          </button>
        </div>
        {error && <small role="alert">{error}</small>}
      </form>
    </section>
  );
}

// --- The approval card ---------------------------------------------------------------------------

export function ApprovalCard({ req, bot, botName, count }: { req: AgentRequest; bot?: Bot; botName: string; count: number }) {
  const [always, setAlways] = useState(false);
  const [lastPage, setLastPage] = useState(false);
  const { busy, error, reply } = useReply(req);
  const badges = approvalBadges(req);
  const rows = approvalRows(req);
  const shown = decisionText;
  return (
    <section className="request-panel decision-sheet" role="region" aria-label="Approval request">
      <RequestHeader bot={bot} title={shown(approvalHeading(req, botName))} expiresAt={req.expiresAt} count={count} hostName={req.hostName} hostId={req.hostId} />
      {req.askedBy && <small className="request-member">Asked by {req.askedBy.name}'s turn</small>}
      <DecisionPages className="request-scroll" onLastPage={setLastPage}>
        {!!badges.length && (
          <div className="ask-badges">
            {badges.map((badge) => (
              <span key={badge.label} className={"ask-badge tone-" + badge.tone}>
                {shown(badge.label)}
              </span>
            ))}
          </div>
        )}
        {/* An approval is a decision: its words go through the rule for such text (src/pluginStarts.ts). */}
        <p className="request-title">{shown(req.title)}</p>
        {req.label && <small className="request-label">{shown(req.label)}</small>}
        {req.preview && <DecisionCode text={shown(req.preview)} />}
        {!!rows.length && (
          <dl data-page-group="" className="ask-details">
            {rows.map(([name, value]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd className={name === "Directory" ? "mono" : undefined}>{shown(value)}</dd>
              </div>
            ))}
          </dl>
        )}
        {req.detail && (
          <RequestDetails text={shown(req.detail)} expanded={!req.preview} />
        )}
        {req.remember && (
          <label className="ask-always">
            <input type="checkbox" checked={always} disabled={!!busy} onChange={(e) => setAlways(e.target.checked)} />
            {rememberCheckLabel(req.remember)}
          </label>
        )}
      </DecisionPages>
      <div className="request-controls">
        <button type="button" disabled={!!busy} onClick={() => void reply({ action: "deny" }, "deny")}>
          Deny
        </button>
        <button className="primary" type="button" disabled={!!busy || !lastPage} onClick={() => void reply({ action: always && req.remember ? "remember" : "approve" }, "approve")}>
          {always && req.remember ? "Always allow" : "Approve"}
        </button>
      </div>
      {error && <small role="alert">{error}</small>}
    </section>
  );
}
