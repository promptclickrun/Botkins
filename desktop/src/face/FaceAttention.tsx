// What waits on the person, at the top of a bot's Main chat and profile (Face spec pages 7, 28 and 40).
//
// Every row stands for the original: its actions are the request's, the flow's, the task's or the feed
// entry's own, sent with its own id. So an answer here, in its thread, in the profile or from a
// notification is the same answer, and the row goes when the original does. Nothing is marked read by
// being listed: only opening the thread, or saying so, does that.
import { ArrowUpRight, ChevronDown, CircleAlert, CircleHelp, KeyRound, MessageCircle, Newspaper, Plug, ShieldCheck, SquareCheck, Workflow, type LucideIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { BotAvatar } from "../Avatar";
import { isSecretField, looksSecret } from "../CredentialPicker";
import { decisionText } from "../pluginStarts";
import RequestPanel from "../RequestPanel";
import { Review, canReview } from "../TaskReview";
import { safeStreamingText } from "../transcriptViewport";
import { WorkflowDecision } from "../WorkflowDecision";
import { attentionName, type AttentionKind } from "../shared/faceAttention";
import { gateActions } from "../shared/taskPipelines";
import type { FaceColors } from "../shared/face";
import type { Bot, State } from "../types";
import type { Dismissals } from "../useDismissals";
import type { DesktopAttention } from "./attention";
import { Dismissed, DismissButton } from "./Dismissed";
import { faceVars } from "./FaceChat";
import "../decision.css";
import "./faceAttention.css";

const ICONS: Record<AttentionKind, LucideIcon> = {
  approval: ShieldCheck, question: CircleHelp, form: CircleHelp, secure: KeyRound, card: CircleHelp, connection: Plug, review: SquareCheck,
  workflow: Workflow, failure: CircleAlert, answer: MessageCircle, update: Newspaper,
};
/** Rows shown before "Show more": this bot's own first, then the other bots. */
const FIRST = 3;

export type FaceAttentionProps = {
  state: State;
  bot: Bot;
  items: readonly DesktopAttention[];
  /** What was put aside on this device, and the controls for it. */
  dismissed?: readonly DesktopAttention[];
  dismissals: Dismissals;
  /** The bot's own colors. */
  colors: FaceColors;
  /** Other bots that need the person, for the primary's Main. A row opens that bot. */
  others?: readonly { bot: Bot; count: number }[];
  openBot?: (bot: Bot) => void;
  /** Opens the thread at the exact request or message. */
  openThread: (chatId: string, at?: number, requestId?: string) => void;
  openTask: (id: string) => void;
  /** Opens a flow at its waiting run. */
  openFlow?: () => void;
  fail: (error: unknown) => void;
  /** The item a notification asked for. `n` changes on every ask. */
  target?: { key: string; n: number };
};

/** What an item is called here. A request that asks for a secret never shows its words outside its own field. */
function attentionTitle({ request, title }: Pick<DesktopAttention, "request" | "title">): string {
  if (!request) return title;
  if (request.kind === "secure" || (request.kind === "question" && looksSecret(request.title, request.label))
    || (request.kind === "form" && Object.entries(request.schema?.properties ?? {}).some(([name, field]) => isSecretField(name, field)))) return "Secure input";
  return request.kind === "permission" ? decisionText(request.title) : request.title;
}

/** Whether the item is answered in place. The rest is answered where it lives, one press away. */
const answersHere = (item: DesktopAttention) => !!item.request || !!item.workflow;

export function FaceAttention({ state, bot, items, dismissed = [], dismissals, colors, others = [], openBot, openThread, openTask, openFlow, fail, target }: FaceAttentionProps) {
  // The first decision is open on arrival. After an answer the next one stays closed, so a second press
  // can't answer a request nobody has read.
  const [open, setOpen] = useState(() => items.find((item) => item.group === "decision" && (answersHere(item) || !!item.task))?.key);
  const [all, setAll] = useState(false);
  const list = useRef<HTMLElement>(null);
  const held = useRef(false);
  const keys = items.map((item) => item.key).join("\n");
  // The row being answered or put aside had the focus. When it goes, focus moves to what is next, not to the page.
  useEffect(() => {
    if (!held.current || document.activeElement !== document.body) return;
    held.current = false;
    list.current?.querySelector<HTMLElement>(".face-wait-head, .face-dismissed button")?.focus({ preventScroll: true });
  }, [keys]);
  useEffect(() => {
    const item = target && items.find((entry) => entry.key === target.key);
    if (!item) return;
    setAll(true);
    setOpen(item.key);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-wait="${CSS.escape(item.key)}"] .face-wait-head`)?.focus());
  }, [target?.n]);
  if (!items.length && !others.length && !dismissed.length) return null;
  const total = items.length + others.length;
  const shown = all ? items : items.slice(0, FIRST);
  const shownOthers = all ? others : others.slice(0, FIRST - shown.length);
  const more = total - shown.length - shownOthers.length;
  return (
    <section ref={list} className="face-attention face-roles" aria-label="Waiting for you" style={faceVars(colors)} onFocus={() => { held.current = true; }}
      onBlur={(event) => { if (event.relatedTarget) held.current = false; }}>
      {total > 0 && <ul>
        {shown.map((item) => (
          <Row key={item.key} item={item} state={state} bot={state.bots.find((b) => b.id === item.botId) ?? bot} open={open === item.key}
            toggle={() => setOpen(open === item.key ? undefined : item.key)} openThread={openThread} openTask={openTask} openFlow={openFlow} fail={fail} dismissals={dismissals} />
        ))}
        {shownOthers.map(({ bot: other, count }) => (
          <li key={other.id} className="face-wait">
            <div className="face-wait-top">
              <button type="button" className="face-wait-head" onClick={() => openBot?.(other)}>
                <BotAvatar bot={other} size={28} state="waiting" />
                <span><strong>{other.name} needs you</strong>{count > 1 && <small>{count} waiting</small>}</span>
                <ArrowUpRight size={17} aria-hidden="true" />
              </button>
            </div>
          </li>
        ))}
      </ul>}
      {(more > 0 || all && total > FIRST) && (
        <button type="button" className="face-wait-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${more} more`}</button>
      )}
      <Dismissed items={dismissed} by={dismissals} />
    </section>
  );
}

function Row({ item, state, bot, open, toggle, openThread, openTask, openFlow, fail, dismissals }: Pick<FaceAttentionProps, "state" | "openThread" | "openTask" | "openFlow" | "fail" | "dismissals"> & {
  item: DesktopAttention; bot: Bot; open: boolean; toggle: () => void;
}) {
  const id = useId();
  const Icon = ICONS[item.kind];
  const { chatId, chat, task } = item;
  const title = attentionTitle(item);
  // What it affects: its thread, task or flow, and the computer when that isn't this one.
  const where = [attentionName(item), item.workflow?.workflowName ?? (chat && chat.title !== title ? chat.title : undefined), item.hostName, item.offline && "Offline"].filter(Boolean).join(" · ");
  // A card is answered in the message that holds it, so its row goes straight there.
  const direct = !answersHere(item) && !task && (item.kind === "card" || !!item.chat?.inboxActions?.some((action) => action.key === item.itemId));
  // A row that is reviewed in place has no other way to where it came from. The rest say "Open chat" or "Open task" inside,
  // which nobody can press while its computer is offline.
  const inPlace = item.offline || !!item.request || !!item.workflow || !!item.entry || !!task && canReview(state, task);
  const go = chatId && chat ? () => openThread(chatId, item.at, item.requestId) : task ? () => openTask(task.id) : item.workflow ? openFlow : undefined;
  // A question's draft outlives closing its row. A secret's doesn't.
  const [seen, setSeen] = useState(false);
  useEffect(() => { if (open) setSeen(true); }, [open]);
  const mounted = open || seen && title !== "Secure input";
  return (
    <li className="face-wait" data-wait={item.key} data-group={item.group}>
      <div className="face-wait-top">
        <button type="button" className="face-wait-head" aria-expanded={direct ? undefined : open} aria-controls={direct || !mounted ? undefined : id} onClick={direct ? go : toggle}>
          <Icon size={19} aria-hidden="true" />
          <span><strong>{title}</strong><small>{where}</small></span>
          {direct ? <ArrowUpRight size={17} aria-hidden="true" /> : <ChevronDown className="face-wait-turn" size={17} aria-hidden="true" />}
        </button>
        {!direct && inPlace && go && (
          <button type="button" className="face-wait-go" onClick={go} aria-label={(chat ? "Open in " + chat.title : task ? "Open task " + task.title : "Open flow")} title={chat ? "Open in " + chat.title : task ? "Open task" : "Open flow"}>
            <ArrowUpRight size={17} aria-hidden="true" />
          </button>
        )}
        <DismissButton item={item} title={title} by={dismissals} />
      </div>
      {!direct && mounted && (
        <div id={id} className="face-wait-body" data-told={item.request?.title === title || undefined} hidden={!open}>
          {item.offline && <p role="status">{(item.hostName || "Its computer") + " is offline. You can answer once it’s back."}</p>}
          <div inert={item.offline}><Body item={item} state={state} bot={bot} go={go} fail={fail} /></div>
        </div>
      )}
    </li>
  );
}

function Body({ item, state, bot, go, fail }: { item: DesktopAttention; state: State; bot: Bot; go?: () => void; fail: (error: unknown) => void }): ReactNode {
  const { request, workflow, task, chat, entry } = item;
  if (request) return <RequestPanel embedded req={request} count={1} bot={request.sourceBotName ?? bot.name} botInfo={bot} />;
  if (workflow) return <WorkflowDecision key={workflow.id + workflow.pendingApproval?.nodeId} run={workflow} fail={fail} told />;
  if (task) {
    const gate = gateActions(task);
    const text = gate?.prompt || (task.status === "blocked" ? task.problem || task.body : task.result || task.body);
    return <>
      {text && <p className="face-wait-text">{safeStreamingText(text, true)}</p>}
      {canReview(state, task) ? <Review task={task} fail={fail} /> : <div className="inbox-actions"><button type="button" className="btn primary" onClick={go}>{gate ? "Respond" : "Open task"}</button></div>}
    </>;
  }
  if (entry) return <>
    {entry.body && <p className="face-wait-text">{safeStreamingText(entry.body, true)}</p>}
    {entry.links?.map((link) => <a key={link.url} href={link.url} target="_blank" rel="noreferrer">{link.title || link.url}</a>)}
    <div className="inbox-actions">
      <button type="button" className="btn soft" onClick={() => void window.botkins.boardAct(entry.id, "clear").catch(fail)}>Dismiss</button>
      <button type="button" className="btn primary" onClick={() => void window.botkins.boardAct(entry.id, "read").catch(fail)}>Mark as read</button>
    </div>
  </>;
  // The transcript of a thread that isn't open may not be loaded: then there is only the way to it.
  const text = item.detail || chat?.messages.filter((message) => message.role === "assistant" && !message.interim && message.text.trim()).at(-1)?.text;
  return <>
    {text && <p className="face-wait-text">{safeStreamingText(text, true)}</p>}
    <div className="inbox-actions">
      {chat && <button type="button" className="btn soft" onClick={() => void window.botkins.setChatFlags(chat.id, { unread: false }).catch(fail)}>Mark as read</button>}
      <button type="button" className="btn primary" onClick={go}>Open chat</button>
    </div>
  </>;
}
