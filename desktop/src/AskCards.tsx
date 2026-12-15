// Chat and Inbox share these sheet bodies and the phone's answer format in shared/askCard.ts.
import { useEffect, useId, useState } from "react";
import { Check, ChevronRight, ExternalLink, Pencil } from "lucide-react";
import { DecisionCode, DecisionPages, focusDecisionField, RequestDetails } from "./DecisionPages";
import { BotAvatar } from "./Avatar";
import { decisionText } from "./pluginStarts";
import { DETACHED_LINE } from "./keep";
import { HostChip } from "./RemoteHosts";
import type { AgentRequest, Bot, RequestAnswer } from "./types";
import {
  approvalBadges,
  approvalHeading,
  approvalRows,
  cardAnswer,
  expiryCaption,
  hasContext,
  questionCaption,
  questionHeading,
  questionSteps,
  rememberCheckLabel,
  sendLabel,
  stepAnswer,
  togglePick,
} from "./shared/askCard";
import "./askCards.css";
import A2uiSurface from "./A2uiSurface";
import { draftChange, groupField, groupProgress, groupSteps, groupSurface, sharedDraft, type Draft, type Group } from "./shared/interactionGroup";

export function GroupCard({ req, group, bot, botName }: { req: AgentRequest; group: Group; bot?: Bot; botName: string }) {
  const [local, setDraft] = useState<Draft>({});
  const [syncing, setSyncing] = useState<number>();
  const [syncError, setSyncError] = useState("");
  const draft = sharedDraft(group, local);
  const [submissionId, setId] = useState(() => crypto.randomUUID());
  const { busy: sending, error, reply } = useReply(req);
  const busy = sending || syncing === group.revision;
  const progress = groupProgress(group, draft);
  const edit = (next: Draft) => { setDraft(next); setId(crypto.randomUUID()); };
  const sync = async (change: ReturnType<typeof draftChange>, next: Draft) => {
    setSyncing(group.revision);
    setSyncError("");
    edit(next);
    try { await window.botkins.respond(req.id, change); }
    catch (e) { setSyncError(e instanceof Error ? e.message : String(e)); setSyncing(undefined); }
  };
  return <section className="request-panel decision-sheet" aria-label={req.title}>
    <RequestHeader bot={bot} title={`${botName} asks for ${group.items.length} responses`} count={1} expiresAt={req.expiresAt} />
    <div className="group-scroll">
      <A2uiSurface chatId={req.chatId} surface={groupSurface(group)} stagedDecision={id => {
        const item = group.items.find(child => child.id === id);
        if (!item) return null;
        return <section className="a2ui-botkins-card ask-question" key={id}>
          <strong className="a2ui-botkins-card-title">{decisionText(item.title)}</strong>
          {item.summary && <p>{item.summary}</p>}
          {item.risk && <small>{item.risk} risk</small>}
          {approvalRows(item).map(([label, value]) => <p key={label}>{label}: {decisionText(value)}</p>)}
          {item.preview && <DecisionCode text={decisionText(item.preview)} />}
          {item.detail && <DecisionCode text={decisionText(item.detail)} />}
          <Context req={{ ...item, chatId: req.chatId, botId: req.botId }} />
          {groupSteps(item).map(step => {
            const field = groupField(item, step, draft);
            const select = (next: Draft) => void sync(draftChange(group, item, step, next), next);
            return <div className="ask-options" key={step.id} role="group" aria-label={step.prompt}>
              {step.id && <strong>{step.prompt}</strong>}
              {step.description && <p>{step.description}</p>}
              {step.options.map(option => <button type="button" key={option.label} disabled={!!busy}
                className={"ask-option" + (field.picked.includes(option.label) ? " on" : "")} aria-pressed={field.picked.includes(option.label)}
                onClick={() => select(field.choose(option.label))}>
                <span aria-hidden="true" className={"ask-mark" + (step.multiSelect ? " square" : "")}>{field.picked.includes(option.label) && <Check size={14} />}</span>
                <span className="ask-option-words">{decisionText(option.label)}{option.recommended && " (Recommended)"}{option.badge && ` (${option.badge})`}
                  {option.description && <small>{option.description}</small>}</span>
              </button>)}
              {step.allowCustom && <label className="ask-custom">Your answer<textarea disabled={!!busy} maxLength={32000} value={field.typed} onFocus={e => e.currentTarget.scrollIntoView({ block: "nearest" })} onChange={e => (field.picked.length || field.skipped ? select : edit)(field.type(e.target.value))} /></label>}
              {step.skippable && <button type="button" disabled={!!busy} onClick={() => select(field.skip())}>{field.skipped ? "Undo skip" : "Skip"}</button>}
              {!field.value && !field.skipped && <small>{step.skippable ? "Answer or skip" : "Answer required"}</small>}
            </div>;
          })}
        </section>;
      }} />
    </div>
    {(syncError || error) && <small role="alert">{syncError || error}</small>}
    <div className="request-controls"><span role="status">{progress.label}</span>
      <button className="primary" type="button" disabled={!!busy || !progress.complete} onClick={() => void reply(progress.submission(submissionId), "send")}>Send</button>
    </div>
  </section>;
}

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
  const [validate, setValidate] = useState(false);
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});
  const [sent, setSent] = useState(false);
  const { busy, error, reply } = useReply(req);
  const id = useId();
  const values = Object.fromEntries(steps.map((s) => [s.id, skipped[s.id] ? null : stepAnswer(s, picked[s.id] ?? [], typed[s.id] ?? "")]));
  const missing = steps.findIndex((s) => !s.skippable && !values[s.id]);

  const send = async () => {
    if (busy) return;
    if (missing >= 0) {
      setValidate(true);
      focusDecisionField(document.getElementById(`${id}-question-${missing}`)?.querySelector<HTMLElement>("button, textarea"));
      return;
    }
    // The card says Sent the moment it is pressed; an error brings the card back.
    setSent(true);
    if (!(await reply(cardAnswer(req, values), "send"))) setSent(false);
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

  return (
    <section className="request-panel decision-sheet" role="region" aria-label="Clarifying question">
      <RequestHeader
        bot={bot}
        title={`${botName} · Question`}
        caption={questionCaption(req)}
        count={count}
        hostName={req.hostName}
        hostId={req.hostId}
      />
      {req.askedBy && <small className="request-member">Asked by {req.askedBy.name}'s turn</small>}
      {req.detached && <small className="request-member">{DETACHED_LINE}</small>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      >
        <DecisionPages className="request-scroll" label={req.title}>
          {req.title && <p className={many ? "ask-topic" : "request-title"}>{req.title}</p>}
          {req.summary && <p className="ask-summary">{req.summary}</p>}
          {req.preview && <DecisionCode text={req.preview} />}
          <Context req={req} />
          {steps.map((step, index) => (
            <div key={step.id} id={`${id}-question-${index}`} className="ask-question" role="group" aria-label={step.prompt}>
              {many && <p className="request-title">{step.prompt}</p>}
              {step.description && <p className="ask-summary">{step.description}</p>}
              {validate && missing === index && <small role="alert">Answer this question before sending.</small>}
              {step.skippable && (
                <div className="ask-optional">
                  <small>{req.defaultIfSkipped ? `If you skip it: ${req.defaultIfSkipped}` : "Optional"}</small>
                  <button
                    type="button"
                    aria-pressed={!!skipped[step.id]}
                    disabled={!!busy}
                    onClick={() => setSkipped({ ...skipped, [step.id]: !skipped[step.id] })}
                  >
                    {skipped[step.id] ? "Skipped" : "Skip"}
                  </button>
                </div>
              )}
              {!!step.options.length && (
                <div data-page-group="" className="ask-options" role={step.multiSelect ? "group" : "radiogroup"} aria-label={step.prompt}>
                  {step.options.map((option, optionIndex) => {
                    const on = !skipped[step.id] && (picked[step.id] ?? []).includes(option.label) && !(typed[step.id] ?? "").trim();
                    return (
                      <button
                        key={option.label}
                        type="button"
                        role={step.multiSelect ? "checkbox" : "radio"}
                        aria-checked={on}
                        tabIndex={step.multiSelect || on || (optionIndex === 0 && (!values[step.id] || typed[step.id]?.trim())) ? 0 : -1}
                        className={"ask-option" + (on ? " on" : "")}
                        disabled={!!busy}
                        onKeyDown={(e) => {
                          if (step.multiSelect || !["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"].includes(e.key)) return;
                          e.preventDefault();
                          const delta = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1;
                          const radios = e.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                          const next = radios[(optionIndex + delta + radios.length) % radios.length];
                          next.click();
                          focusDecisionField(next);
                        }}
                        onClick={() => {
                          setPicked({ ...picked, [step.id]: togglePick(step, skipped[step.id] ? [] : (picked[step.id] ?? []), option.label) });
                          setTyped({ ...typed, [step.id]: "" });
                          setSkipped({ ...skipped, [step.id]: false });
                        }}
                      >
                        <span className={"ask-mark" + (step.multiSelect ? " square" : "")} aria-hidden="true">
                          {on && <Check size={14} />}
                        </span>
                        <span className="ask-option-words">
                          <span className="ask-option-label">
                            {option.label}
                            {option.recommended && <span className="ask-badge tone-accent">Recommended</span>}
                            {option.badge && <span className="ask-badge tone-accent">{option.badge}</span>}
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
                    value={skipped[step.id] ? "" : (typed[step.id] ?? "")}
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
            </div>
          ))}
        </DecisionPages>
        <div className="request-controls">
          <button type="button" disabled={!!busy} onClick={() => void reply({ action: "cancel" }, "cancel")}>
            Dismiss
          </button>
          <button className="primary" disabled={!!busy || (!many && missing >= 0)}>
            {sendLabel(botName)}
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
