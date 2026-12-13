// Quiet hairline cards for bot-to-bot messages (incoming, grouped outgoing asks,
// grouped task handoffs, and folded node calls). Matches the phone's AgentMessageRail.
import { useId, useMemo, useState } from "react";
import {
  ArrowUpRight,
  Bot as BotIcon,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Globe,
  X as XIcon,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import { StepList, useNow } from "./ChatActivity";
import { RichText } from "./RichText";
import type { ChatFiles } from "./ChatFileLink";
import {
  askRowSummary,
  buildIncomingRail,
  buildOutgoingRail,
  buildTurnDispatches,
  formatCompactElapsed,
  type TaskHandoffRailModel,
  type TurnDispatchSection,
} from "./agentRailModel";
import type { Bot, BotTask, Message, Run, TeamAsk } from "./types";
import "./agent-rail.css";

function clock(time?: number): string {
  if (!time) return "";
  try {
    return new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch {
    return "";
  }
}

function RailFace({ bot, size = 18, remote }: { bot?: Bot; size?: number; remote?: boolean }) {
  if (bot) {
    return (
      <span className="agent-rail-face" aria-hidden="true">
        <BotAvatar bot={bot} size={size} animated={false} />
      </span>
    );
  }
  return (
    <span className="agent-rail-face neutral" aria-hidden="true" style={{ width: size, height: size }}>
      {remote ? <Globe size={Math.round(size * 0.62)} /> : <BotIcon size={Math.round(size * 0.62)} />}
    </span>
  );
}

/**
 * Recipient-side card: quiet hairline card for an incoming bot-to-bot message
 * (task handoff, remote dispatch, or teamwork). No colored left rail and no channel pills.
 */
export function IncomingAgentRail({
  message,
  bots,
  accessibleChatIds,
  openChat,
  files,
  id,
}: {
  message: Message;
  bots: Bot[];
  accessibleChatIds?: ReadonlySet<string>;
  openChat?: (chatId: string) => void;
  files?: ChatFiles;
  id?: string;
}) {
  const model = buildIncomingRail(message, { bots, accessibleChatIds });
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  if (!model) return null;

  const senderBot = bots.find((b) => b.id === model.senderBotId);
  const stamp = clock(model.time);
  const canOpenSource = !!(model.sourceChatId && openChat);
  const metaParts = [model.viaLabel, stamp].filter(Boolean).join(" · ");

  return (
    <article
      id={id}
      className={`agent-rail agent-rail-incoming via-${model.via}${expanded ? " expanded" : ""}`}
      aria-label={model.ariaLabel}
    >
      <div className="agent-rail-head">
        <RailFace bot={senderBot} size={18} remote={model.via === "remote"} />
        <div className="agent-rail-identity">
          <span className="agent-rail-who">
            <span className="agent-rail-dir">from</span>{" "}
            <strong className="agent-rail-name">{model.senderName}</strong>
          </span>
          {metaParts && <span className="agent-rail-meta">· {metaParts}</span>}
        </div>
        {canOpenSource && (
          <button
            type="button"
            className="agent-rail-link"
            onClick={() => openChat!(model.sourceChatId!)}
            aria-label={`Open chat with ${model.senderName}`}
          >
            <span>Source chat</span>
            <ArrowUpRight size={12} aria-hidden="true" />
          </button>
        )}
      </div>

      {model.taskTitle && <div className="agent-rail-title">{model.taskTitle}</div>}

      <div id={bodyId} className="agent-rail-body">
        {model.collapsible && !expanded ? (
          <p className="agent-rail-preview">{model.preview}</p>
        ) : (
          <RichText text={model.body} files={files} />
        )}
      </div>

      {model.collapsible && (
        <div className="agent-rail-foot">
          <button
            type="button"
            className="agent-rail-toggle"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
            <span>{expanded ? "Show less" : "Show full message"}</span>
          </button>
        </div>
      )}
    </article>
  );
}

/** One compact expandable ask row inside a grouped card. */
function AskRow({ ask, bots, run }: { ask: TeamAsk; bots: Bot[]; run: Run }) {
  const model = useMemo(() => buildOutgoingRail(ask, bots), [ask, bots]);
  const [expanded, setExpanded] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(true);
  const detailId = useId();
  const now = useNow(model.live);
  const targetBot = ask.remote ? undefined : bots.find((b) => b.id === ask.botId);
  const took = model.durationMs ?? (model.live ? Math.max(0, now - ask.started) : undefined);
  const summary = askRowSummary(model);
  const steps = ask.steps ?? [];

  return (
    <div className={`agent-rail-row status-${model.status}${expanded ? " expanded" : ""}`}>
      <button
        type="button"
        className="agent-rail-row-btn"
        aria-expanded={expanded}
        aria-controls={detailId}
        aria-label={model.ariaLabel}
        onClick={() => setExpanded((v) => !v)}
      >
        <RailFace bot={targetBot} size={18} remote={model.via === "remote"} />
        <strong className="agent-rail-name">{model.targetName}</strong>
        <span className="agent-rail-row-summary">{summary}</span>
        <span className="agent-rail-row-trail">
          {model.status === "answered" ? (
            <Check size={14} className="agent-rail-check" aria-hidden="true" />
          ) : model.status === "failed" ? (
            <XIcon size={14} className="agent-rail-fail" aria-hidden="true" />
          ) : model.status === "stopped" ? (
            <span className="agent-rail-muted-tag">stopped</span>
          ) : (
            <span className="agent-rail-live-time">{formatCompactElapsed(took ?? 0)}</span>
          )}
        </span>
      </button>

      {expanded && (
        <div id={detailId} className="agent-rail-row-body">
          <p className="agent-rail-text">{model.message}</p>
          {model.expecting && (
            <p className="agent-rail-expect">
              <strong>Needs:</strong> {model.expecting}
            </p>
          )}
          {model.reply && (
            <div className="agent-rail-reply-body">
              <RichText text={model.reply} />
            </div>
          )}
          {model.error && (
            <p className="agent-rail-error" role="status">
              <CircleAlert size={14} aria-hidden="true" />
              <span>{model.error}</span>
            </p>
          )}
          {model.intent && <p className="agent-rail-text">{model.intent}</p>}
          {ask.reasoning?.map(thought => thought.text.trim() && (
            <div className="insp-thought" key={thought.id} aria-label="Thinking"><RichText text={thought.text} /></div>
          ))}
          {steps.length > 0 && (
            <div className="agent-rail-steps">
              <button
                type="button"
                className="agent-rail-toggle inline"
                aria-expanded={stepsOpen}
                onClick={() => setStepsOpen((v) => !v)}
              >
                {stepsOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                <span>
                  {steps.length} {steps.length === 1 ? "tool step" : "tool steps"}
                </span>
              </button>
              {stepsOpen && (
                <div className="tool-trail work-done team-steps">
                  <StepList steps={steps} chatId={run.chatId} runId={run.id} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** One compact expandable task handoff row inside a grouped handoff card. */
function TaskHandoffRow({
  model,
  bots,
  openChat,
}: {
  model: TaskHandoffRailModel;
  bots: Bot[];
  openChat?: (chatId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const targetBot = bots.find((b) => b.id === model.targetBotId);
  const done = model.status === "done" || model.status === "review";

  return (
    <div className={`agent-rail-row status-${model.status}${expanded ? " expanded" : ""}`}>
      <button
        type="button"
        className="agent-rail-row-btn"
        aria-expanded={expanded}
        aria-controls={detailId}
        aria-label={model.ariaLabel}
        onClick={() => setExpanded((v) => !v)}
      >
        <RailFace bot={targetBot} size={18} />
        <strong className="agent-rail-name">{model.targetName}</strong>
        <span className="agent-rail-row-summary">{model.title}</span>
        <span className="agent-rail-row-trail">
          {done ? (
            <Check size={14} className="agent-rail-check" aria-hidden="true" />
          ) : model.status === "blocked" ? (
            <XIcon size={14} className="agent-rail-fail" aria-hidden="true" />
          ) : (
            <span className={model.live ? "agent-rail-live-time" : "agent-rail-muted-tag"}>
              {model.statusLabel.toLowerCase()}
            </span>
          )}
        </span>
      </button>

      {expanded && (
        <div id={detailId} className="agent-rail-row-body">
          <div className="agent-rail-head">
            <span className="agent-rail-title">{model.title}</span>
            {model.taskChatId && openChat && (
              <button
                type="button"
                className="agent-rail-link"
                onClick={() => openChat(model.taskChatId!)}
                aria-label={`Open task chat: ${model.title}`}
              >
                <span>Open task</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            )}
          </div>
          {model.details && (
            <div className="agent-rail-subblock">
              <small className="agent-rail-sublabel">Task brief</small>
              <RichText text={model.details} />
            </div>
          )}
          {model.result && (
            <div className="agent-rail-reply-body">
              <RichText text={model.result} />
            </div>
          )}
          {model.problem && (
            <p className="agent-rail-error" role="status">
              <CircleAlert size={14} aria-hidden="true" />
              <span>{model.problem}</span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** One collapsible category sub-section inside a multi-category turn dispatch card. */
function DispatchSubSection({
  section,
  bots,
  run,
  openChat,
}: {
  section: TurnDispatchSection;
  bots: Bot[];
  run: Run;
  openChat?: (chatId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const isNode = section.kind === "node-group";
  const isAsk = section.kind === "ask-group";
  const label = isNode ? section.title : section.header;
  const summary = isNode ? section.summary.replace(/\s+/g, " ").trim() : "";
  const live = section.live;
  const liveCount = isNode ? section.running : section.working;
  const failed = isNode ? section.failed : isAsk ? section.failed : 0;
  const blocked = !isNode && !isAsk ? section.blocked : 0;

  return (
    <div className={`agent-rail-row agent-rail-subsection${open ? " open" : ""}`}>
      <button
        type="button"
        className="agent-rail-row-btn agent-rail-subhead"
        aria-expanded={open}
        aria-controls={bodyId}
        aria-label={section.ariaLabel}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? (
          <ChevronDown size={13} className="agent-rail-chev" aria-hidden="true" />
        ) : (
          <ChevronRight size={13} className="agent-rail-chev" aria-hidden="true" />
        )}
        {live && <span className="agent-rail-dot" aria-hidden="true" />}
        <span className="agent-rail-sub-title">{label}</span>
        {!open && summary && <span className="agent-rail-row-summary">{summary}</span>}
        <span className="agent-rail-row-trail">
          {live ? (
            <span className="agent-rail-live-time">{liveCount} running</span>
          ) : failed ? (
            <span className="agent-rail-fail-text">{failed} failed</span>
          ) : blocked ? (
            <span className="agent-rail-warn-text">{blocked} blocked</span>
          ) : (
            <Check size={14} className="agent-rail-check" aria-hidden="true" />
          )}
        </span>
      </button>

      {open && (
        <div id={bodyId} className="agent-rail-rows agent-rail-subrows">
          {section.kind === "task-handoff-group"
            ? section.items.map((model) => (
                <TaskHandoffRow key={model.id} model={model} bots={bots} openChat={openChat} />
              ))
            : section.asks.map((ask) => <AskRow key={ask.id} ask={ask} bots={bots} run={run} />)}
        </div>
      )}
    </div>
  );
}

/**
 * Renders one unified collapsible hairline card for all sender-side dispatches in a turn
 * (teammate/remote asks, node calls, and Task Board handoffs). Starts collapsed by default.
 */
export function AgentMessageRail({
  run,
  bots,
  tasks,
  openChat,
  defaultOpen = false,
  embedded = false,
}: {
  run: Run;
  bots: Bot[];
  tasks?: BotTask[];
  openChat?: (chatId: string) => void;
  defaultOpen?: boolean;
  embedded?: boolean;
}) {
  const model = useMemo(() => buildTurnDispatches(run, { bots, tasks }), [run, bots, tasks]);
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const singleSection = model && model.sections.length === 1 ? model.sections[0] : null;
  const singleBot = useMemo(() => {
    if (!singleSection || singleSection.kind === "node-group") return undefined;
    const ids = singleSection.kind === "ask-group"
      ? [...new Set(singleSection.asks.filter((a) => !a.remote).map((a) => a.botId))]
      : [...new Set(singleSection.items.map((i) => i.targetBotId))];
    if (ids.length !== 1) return undefined;
    return bots.find((b) => b.id === ids[0]);
  }, [singleSection, bots]);
  if (!model) return null;
  const isRemoteOnly =
    singleSection?.kind === "node-group" ||
    (singleSection?.kind === "ask-group" && singleSection.asks.every((a) => !!a.remote));

  return (
    <section
      className={embedded ? "agent-rail-stack embedded" : "agent-rail-stack"}
      aria-label="Agent messages"
    >
      <article
        className={`agent-rail-group agent-rail-turn${open ? " open" : ""}`}
        aria-label={model.ariaLabel}
      >
        <button
          type="button"
          className="agent-rail-row-btn"
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={model.ariaLabel}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? (
            <ChevronDown size={13} className="agent-rail-chev" aria-hidden="true" />
          ) : (
            <ChevronRight size={13} className="agent-rail-chev" aria-hidden="true" />
          )}
          {model.live && <span className="agent-rail-dot" aria-hidden="true" />}
          <RailFace bot={singleBot} size={18} remote={isRemoteOnly} />
          <strong className="agent-rail-name">{model.title}</strong>
          {!open && model.subtitle && (
            <span className="agent-rail-row-summary">{model.subtitle.replace(/\s+/g, " ").trim()}</span>
          )}
          <span className="agent-rail-row-trail">
            {model.live ? (
              <span className="agent-rail-live-time">{model.statusLabel}</span>
            ) : model.failedCount > 0 ? (
              <span className="agent-rail-fail-text">{model.statusLabel}</span>
            ) : model.blockedCount > 0 ? (
              <span className="agent-rail-warn-text">{model.statusLabel}</span>
            ) : (
              <Check size={14} className="agent-rail-check" aria-hidden="true" />
            )}
          </span>
        </button>

        {open && (
          <div id={bodyId} className="agent-rail-rows">
            {singleSection ? (
              singleSection.kind === "task-handoff-group" ? (
                singleSection.items.map((item) => (
                  <TaskHandoffRow key={item.id} model={item} bots={bots} openChat={openChat} />
                ))
              ) : (
                singleSection.asks.map((ask) => <AskRow key={ask.id} ask={ask} bots={bots} run={run} />)
              )
            ) : (
              model.sections.map((section) => (
                <DispatchSubSection key={section.id} section={section} bots={bots} openChat={openChat} run={run} />
              ))
            )}
          </div>
        )}
      </article>
    </section>
  );
}
