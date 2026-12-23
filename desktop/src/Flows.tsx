// Flows: the one page for everything a bot does on its own (Face spec pages 6 and 34). Routines,
// workflows, chat schedules and panel refreshes are one list, read by src/shared/flows.ts. Opening
// one shows when it starts, who does it, where its result goes, who hears about it and every run.
// Both engines stay as they are: each action here is the call that engine already answers.
import { Switch as GlassSwitch } from "glisse";
import {
  CalendarClock,
  ChevronRight,
  CircleAlert,
  Copy,
  MessageCircle,
  Pause,
  Pencil,
  Play,
  Plus,
  Send,
  SlidersHorizontal,
  Trash2,
  Upload,
  Workflow as WorkflowIcon,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { BotAvatar } from "./Avatar";
import { colorOf, lookOf } from "./botkins";
import FacePage, { FaceAction } from "./face/FacePage";
import { ModelBadge } from "./ModelPicker";
import { buildNotifyTargetView, routineNotifyLabel } from "./notifyTargets";
import { keepsMainChats, useAsk, type PageActions } from "./Pages";
import { listHost } from "./providers";
import { RoutineEditor, routineItems, whenLabel } from "./Routines";
import { canShowRuns, RoutineRuns } from "./RoutineRuns";
import { More } from "./SettingsRows";
import { faceColors } from "./shared/face";
import {
  changeFlowMessage,
  findFlow,
  FLOW_IDEAS,
  flowGroups,
  flowsOf,
  newFlowMessage,
  nextWords,
  runOutcome,
  triggerLine,
  workflowAlerts,
  type Flow,
} from "./shared/flows";
import { OUTCOMES } from "./shared/routineRuns";
import { detectClientTimeZone } from "./shared/timezones";
import { memberTeam, teamCan } from "./teamAccess";
import type { Bot, PhoneLink, State, Workflow } from "./types";
import { WorkflowEditor, WorkflowRuns, WorkflowTemplates } from "./Workflows";
import "./routines.css";
import "./workflows.css";
import "./flows.css";

const api = window.botkins;

/** What opens Flows from elsewhere. `id` is the ID the flow always had: a routine's chat or a workflow. */
export type FlowTarget = { id?: string; botId?: string; create?: boolean; runId?: string };
type View =
  | { mode: "list" }
  | { mode: "flow"; key: string; runId?: string }
  | { mode: "new"; botId?: string }
  | { mode: "schedule"; key?: string; botId?: string }
  | { mode: "steps"; id: string };

/** Every flow this person may see, from the window's state. */
export function stateFlows(state: State): Flow[] {
  return flowsOf({
    bots: state.bots,
    chats: state.chats,
    panels: state.panels,
    workflows: state.workflows,
    runs: state.runs,
    workflowRuns: state.workflowRuns,
    running: (chatId) => state.streams[chatId] !== undefined,
    can: { routines: teamCan(state, "routines"), workflows: teamCan(state, "workflows") },
  });
}

/** Whether this person may do something to a flow: their role, and for a routine that it is theirs. */
export function flowCan(state: State, flow: Flow, action: "use" | "manage" | "delete"): boolean {
  if (flow.kind === "workflow") return teamCan(state, "workflows", action);
  if (flow.kind === "panel") return teamCan(state, "today", action === "use" ? "use" : "manage");
  const member = memberTeam(state);
  return (!member || flow.createdBy === member.me.memberId) && teamCan(state, "routines", action);
}
const canMakeRoutine = (state: State) => teamCan(state, "routines", "create") && teamCan(state, "chats") && state.bots.length > 0;
const canMakeWorkflow = (state: State) => teamCan(state, "workflows", "create");
/** A bot makes a flow with its own tools, so asking needs only a chat with one. */
const canAskBot = (state: State) => (canMakeRoutine(state) || canMakeWorkflow(state)) && teamCan(state, "agents", "chat") && state.bots.length > 0;

/** Pauses a flow, or turns it back on, with the call its own engine answers. */
export function toggleFlow(flow: Flow): Promise<unknown> {
  const on = !flow.enabled;
  if (flow.kind === "routine") return api.setRoutineEnabled(flow.id, on);
  if (flow.kind === "workflow") return on ? api.workflowResume(flow.id) : api.workflowPause(flow.id);
  if (flow.kind === "panel") return api.routine(flow.id, { action: on ? "resume" : "pause" });
  return api.changeSchedule(flow.chatId!, flow.scheduleId!, on ? "resume" : "pause");
}
function runFlow(flow: Flow): Promise<unknown> {
  return flow.kind === "workflow" ? api.workflowRun(flow.id) : flow.kind === "panel" ? api.refreshPanel(flow.id) : api.runRoutine(flow.id);
}
function deleteFlow(flow: Flow): Promise<unknown> {
  if (flow.kind === "routine") return api.deleteRoutine(flow.id);
  if (flow.kind === "workflow") return api.workflowDelete(flow.id);
  if (flow.kind === "panel") return api.routine(flow.id, { action: "remove" });
  return api.changeSchedule(flow.chatId!, flow.scheduleId!, "delete");
}

/** Sends a message to a bot's Main chat and opens it, so the person sees the answer. */
async function askBot(state: State, actions: PageActions, botId: string, text: string) {
  const chatId = keepsMainChats(state) ? await api.mainChat(botId) : await api.createChat(botId);
  const tz = state.remote?.using?.member !== true ? detectClientTimeZone() : undefined;
  await api.send(chatId, text, tz ? { tz } : undefined);
  if (keepsMainChats(state)) actions.mainChat(botId);
  else actions.open(chatId);
}

/** This computer's phones, for the names of who gets an alert, and its webhook port. */
function usePhoneLink(state: State) {
  const [link, setLink] = useState<PhoneLink | null>(null);
  const remote = state.remote?.using?.id ?? null;
  const revision = state.phones?.revision ?? 0;
  useEffect(() => {
    if (remote) return setLink(null);
    let live = true;
    api.phoneLink().then((next) => live && setLink(next), () => live && setLink(null));
    return () => {
      live = false;
    };
  }, [remote, revision]);
  return link;
}

const accentOf = (bot?: Bot) => (bot ? faceColors(lookOf(bot), colorOf(bot)) : undefined);
const TO_FLOWS = "Flows";

export default function FlowsPage({ state, actions, initial, openToday }: { state: State; actions: PageActions; initial?: FlowTarget; openToday: () => void }) {
  const flows = useMemo(() => stateFlows(state), [state]);
  const [view, setView] = useState<View>(() =>
    initial?.create ? { mode: "new", botId: initial.botId } : initial?.id ? { mode: "flow", key: initial.id, runId: initial.runId } : { mode: "list" });
  const [bot, setBot] = useState(initial?.create ? "" : initial?.botId ?? "");
  const phoneLink = usePhoneLink(state);
  const list = () => setView({ mode: "list" });
  // A flow or New flow opened from somewhere else goes back there, which the window's frame knows. The
  // list opens a flow by its key, so an ID that came with the page is one that did not come from the list.
  const arrived = view.mode === "new" ? initial?.create : view.mode === "flow" && !!initial?.id && view.key === initial.id;
  const back = arrived ? undefined : { label: TO_FLOWS, go: list };

  if (view.mode === "new" && (canAskBot(state) || canMakeRoutine(state) || canMakeWorkflow(state)))
    return <NewFlow state={state} actions={actions} botId={view.botId} back={back}
      schedule={(botId) => setView({ mode: "schedule", botId })} steps={(id) => setView({ mode: "steps", id })} />;

  if (view.mode === "schedule") {
    const flow = view.key ? findFlow(flows, view.key) : undefined;
    const item = flow && routineItems(state).find((i) => i.chat.id === flow.id);
    if (view.key ? item && flowCan(state, flow!, "manage") : canMakeRoutine(state)) {
      const done = (id?: string) => setView(id || item ? { mode: "flow", key: id ?? item!.chat.id } : { mode: "new", botId: view.botId });
      const owner = item?.bot;
      return (
        <FacePage title={item ? "Edit " + item.entry.name : "New schedule"} accent={accentOf(owner)} back={{ label: item ? "Flow" : "New flow", go: () => done() }}>
          <div className="flows flow-form">
            <RoutineEditor state={state} item={item} phoneLink={phoneLink} botId={view.botId ?? (bot || state.bots[0].id)} fail={actions.fail} done={done} />
          </div>
        </FacePage>
      );
    }
  }

  if (view.mode === "steps") {
    const workflow = (state.workflows ?? []).find((w) => w.id === view.id);
    if (workflow && teamCan(state, "workflows", "manage"))
      return (
        <FacePage wide title="Edit steps" accent={accentOf(state.bots.find((b) => b.id === findFlow(flows, workflow.id)?.botIds[0]))} back={{ label: "Flow", go: () => setView({ mode: "flow", key: workflow.id }) }}>
          <div className="flows flow-steps">
            <WorkflowEditor key={workflow.id} state={state} workflow={workflow} fail={actions.fail} webhookPort={phoneLink?.listening ? phoneLink.port : null} />
          </div>
        </FacePage>
      );
  }

  if (view.mode !== "list") {
    const flow = view.mode === "flow" ? findFlow(flows, view.key) : undefined;
    if (!flow)
      return (
        <FacePage title="This flow isn’t here" back={back}>
          <div className="flows"><p className="flow-note">It was deleted, or your role can’t see it.</p></div>
        </FacePage>
      );
    return <FlowDetail key={flow.key} state={state} flow={flow} runId={view.mode === "flow" ? view.runId : undefined} phoneLink={phoneLink} actions={actions}
      back={back} gone={list} openToday={openToday} show={(id) => setView({ mode: "flow", key: id })}
      edit={() => setView(flow.kind === "workflow" ? { mode: "steps", id: flow.id } : { mode: "schedule", key: flow.key })} />;
  }

  return <FlowList state={state} flows={flows} bot={bot} setBot={setBot} fail={actions.fail} open={(flow) => setView({ mode: "flow", key: flow.key })}
    create={canAskBot(state) || canMakeRoutine(state) || canMakeWorkflow(state) ? () => setView({ mode: "new", botId: bot || undefined }) : undefined} />;
}

/* ------------------------------------------------------------- list */

function FlowList({ state, flows, bot, setBot, open, create, fail }: {
  state: State;
  flows: Flow[];
  bot: string;
  setBot: (botId: string) => void;
  open: (flow: Flow) => void;
  create?: () => void;
  fail: (e: unknown) => void;
}) {
  const owners = state.bots.filter((b) => b.id === bot || flows.some((f) => f.botIds.includes(b.id)));
  const groups = flowGroups(bot ? flows.filter((f) => f.botIds.includes(bot)) : flows);
  return (
    <FacePage title="Flows" actions={create && <FaceAction primary onClick={create}><Plus size={17} aria-hidden="true" />New flow</FaceAction>}>
      <div className="flows">
        {owners.length > 1 && <BotPicker bots={owners} value={bot} change={setBot} all label="Show flows of" />}
        {groups.map((group) => (
          <section key={group.title} className="flow-group" aria-label={group.title}>
            <h2>{group.title}</h2>
            <ul className="flow-list">
              {group.flows.map((flow) => <FlowRow key={flow.key} state={state} flow={flow} open={() => open(flow)} fail={fail} />)}
            </ul>
          </section>
        ))}
        {!groups.length && (
          <div className="flow-empty">
            {flows.length ? <p>No flows for {owners.find((b) => b.id === bot)?.name ?? "this bot"} yet.</p> : (
              <>
                <strong>Nothing runs on its own yet</strong>
                <p>A flow is something a bot does on a schedule, or when something happens.</p>
              </>
            )}
          </div>
        )}
      </div>
    </FacePage>
  );
}

function FlowRow({ state, flow, open, fail }: { state: State; flow: Flow; open: () => void; fail: (e: unknown) => void }) {
  const bot = state.bots.find((b) => b.id === flow.botIds[0]);
  const more = flow.botIds.length - 1;
  return (
    <li className={"flow-row" + (flow.enabled ? "" : " paused")} data-flow={flow.key}>
      <button type="button" className="flow-open" onClick={open}>
        <span className="flow-face">{bot ? <BotAvatar bot={bot} size={44} /> : <WorkflowIcon size={22} aria-hidden="true" />}</span>
        <span className="flow-what">
          <strong>{flow.name}</strong>
          <span>{triggerLine(flow)}</span>
          {bot && <small>{bot.name}{more > 0 ? " and " + more + " more" : ""}</small>}
        </span>
        <span className="flow-when">
          <span className={"flow-next " + flow.status}>{nextWords(flow, whenLabel)}</span>
          <small>{flow.status === "needs-you" && flow.last ? "Asked · " + whenLabel(flow.last.at) : flow.last ? <><i className={"flow-dot " + flow.last.tone} aria-hidden="true" />{flow.last.label} · {whenLabel(flow.last.at)}</> : "No runs yet"}</small>
        </span>
        <ChevronRight className="flow-chevron" size={18} aria-hidden="true" />
      </button>
      {flow.status !== "finished" && (
        <span className="flow-switch">
          <GlassSwitch aria-label={flow.name + (flow.enabled ? " is on" : " is paused")} checked={flow.enabled} disabled={!flowCan(state, flow, "manage")}
            onCheckedChange={() => void toggleFlow(flow).catch(fail)} />
        </span>
      )}
    </li>
  );
}

/** The bots as faces with their names, one chosen. */
function BotPicker({ bots, value, change, all, label }: { bots: Bot[]; value: string; change: (botId: string) => void; all?: boolean; label: string }) {
  return (
    <div className="flow-bots" role="group" aria-label={label}>
      {all && <button type="button" aria-pressed={!value} onClick={() => change("")}>All</button>}
      {bots.map((b) => (
        <button type="button" key={b.id} aria-pressed={value === b.id} onClick={() => change(b.id)}>
          <BotAvatar bot={b} size={24} />
          {b.name}
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------- one flow */

const Fact = ({ name, children }: { name: string; children: ReactNode }) => <div><dt>{name}</dt><dd>{children}</dd></div>;

function FlowDetail({ state, flow, runId, phoneLink, actions, back, gone, edit, show, openToday }: {
  state: State;
  flow: Flow;
  runId?: string;
  phoneLink: PhoneLink | null;
  actions: PageActions;
  back?: { label: string; go: () => void };
  /** After it is deleted. */
  gone: () => void;
  edit: () => void;
  show: (id: string) => void;
  openToday: () => void;
}) {
  const dialogs = useAsk();
  const [busy, setBusy] = useState(false);
  const [copyTo, setCopyTo] = useState<string | null>(null);
  const bot = state.bots.find((b) => b.id === flow.botIds[0]);
  const others = flow.botIds.slice(1).map((id) => state.bots.find((b) => b.id === id)?.name).filter(Boolean);
  const chat = flow.chatId ? state.chats.find((c) => c.id === flow.chatId) : undefined;
  const entry = chat?.schedules?.find((s) => s.id === flow.scheduleId);
  const workflow = flow.kind === "workflow" ? state.workflows?.find((w) => w.id === flow.id) : undefined;
  const targets = useMemo(() => buildNotifyTargetView(state, chat?.botId ?? "", phoneLink), [state, chat?.botId, phoneLink]);
  const can = (action: "use" | "manage" | "delete") => flowCan(state, flow, action);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      actions.fail(e);
    } finally {
      setBusy(false);
    }
  };
  // Its runs hold the approval, so they come first while one waits.
  const workflowRuns = workflow && (
    <section className="flow-section" aria-label="Runs">
        <h2>{flow.status === "needs-you" ? "Waiting for you" : "Runs"}</h2>
        <WorkflowRuns state={state} workflow={workflow} runId={runId ?? flow.last?.runId} fail={actions.fail} />
      </section>
  );
  const runNow = () => void act(() => runFlow(flow));
  const running = flow.status === "running";
  const locked = !!entry?.scriptInput;
  const alerts =
    flow.kind === "routine" && entry
      ? [routineNotifyLabel(entry, targets), ...(entry.notifyChannels?.length ? [entry.notifyChannels.length + (entry.notifyChannels.length === 1 ? " channel" : " channels")] : [])].join(", ")
      : flow.kind === "workflow" && workflow ? workflowAlerts(workflow)
      : flow.kind === "panel" ? "Quiet" : "When the reply arrives";
  const runs = flow.kind === "routine" ? state.runs.filter((r) => r.chatId === flow.id && r.scheduleId === flow.scheduleId) : [];
  const copies = flow.kind === "routine" && canMakeRoutine(state) && can("use") && !flow.managed && !locked ? state.bots.filter((b) => b.id !== bot?.id) : [];
  const editable = (flow.kind === "routine" && !flow.managed && !locked) || flow.kind === "workflow";

  const remove = () => act(async () => {
    const count = flow.kind === "routine" ? runs.length : 0;
    const ok = await dialogs.ask({
      title: "Delete " + flow.name + "?",
      body: flow.kind === "routine" ? "It stops, and its chat" + (count ? " and " + count + (count === 1 ? " run go" : " runs go") : " goes") + " with it. You can’t undo this."
        : flow.kind === "workflow" ? "It stops, and its steps and run history go with it. You can’t undo this."
        : flow.kind === "panel" ? "The panel stays on Today and stops refreshing on its own."
        : "It stops. The chat stays as it is.",
      confirm: "Delete flow",
      danger: true,
    });
    if (ok === null) return;
    await deleteFlow(flow);
    gone();
  });

  return (
    <FacePage title={flow.name} back={back} accent={accentOf(bot)} actions={
      <>
        {editable && can("manage") && <FaceAction disabled={busy} onClick={edit}><Pencil size={16} aria-hidden="true" />{flow.kind === "workflow" ? "Edit steps" : "Edit"}</FaceAction>}
        {flow.status !== "finished" && can("manage") && (
          <FaceAction disabled={busy} onClick={() => void act(() => toggleFlow(flow))}>
            {flow.enabled ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}{flow.enabled ? "Pause" : "Resume"}
          </FaceAction>
        )}
        {flow.kind !== "schedule" && can("use") && <FaceAction primary disabled={busy || running} onClick={runNow}><Zap size={16} aria-hidden="true" />{running ? "Running" : "Run now"}</FaceAction>}
      </>
    }>
      <div className="flows flow-detail">
        <div className="flow-who">
          {bot && <BotAvatar bot={bot} state={running ? "thinking" : "idle"} size={64} />}
          <div>
            <strong>{triggerLine(flow)}</strong>
            <span>{[bot && bot.name + (others.length ? " with " + others.join(", ") : ""), flow.statusLabel].filter(Boolean).join(" · ")}</span>
          </div>
        </div>
        {flow.status === "attention" && <p className="flow-alert" role="status"><CircleAlert size={18} aria-hidden="true" />{flow.statusLabel}. Install it again in Settings, under GitHub.</p>}
        {flow.status === "needs-you" && workflowRuns}
        <dl className="flow-facts">
          {flow.starts.length > 1 && <Fact name="Starts"><ul>{flow.starts.map((s) => <li key={s}>{s}</li>)}</ul></Fact>}
          <Fact name="Next">{nextWords(flow, whenLabel)}</Fact>
          {flow.timezone && <Fact name="Time zone">{flow.timezone.replaceAll("_", " ")}</Fact>}
          <Fact name="Result goes to">{flow.result}</Fact>
          <Fact name="Notifications">{alerts}</Fact>
          {(flow.kind === "panel" || flow.kind === "schedule") && <Fact name="Last result">{flow.last ? <><i className={"flow-dot " + flow.last.tone} aria-hidden="true" />{flow.last.label} · {whenLabel(flow.last.at)}</> : "No runs yet"}</Fact>}
          {flow.kind === "routine" && chat && (!entry?.script || entry.followUp) && <Fact name="Model"><ModelBadge choice={chat.model ?? state.settings.routineModel ?? bot?.model ?? state.settings.model} size={14} hostId={listHost(state, chat.hostId)} /></Fact>}
          {entry?.deleteAfterRun && <Fact name="After it runs">Deletes itself</Fact>}
          {entry?.lightContext && <Fact name="Context">Light, without the bot’s memory</Fact>}
        </dl>
        {flow.managed && bot && (
          <p className="flow-note">Botkins keeps this one so {bot.name} can look out for you. <button type="button" className="link-button" onClick={() => actions.botPage(bot.id)}>Change it on {bot.name}’s page</button></p>
        )}

        {workflow && <Steps workflow={workflow} bots={state.bots} />}
        {entry?.script && (
          <section className="flow-section" aria-label="Script">
            <h2>Script</h2>
            {entry.scriptInput && <p className="flow-note">Botkins sends the response to this script, not the saved API key. To change it, ask {bot?.name ?? "the bot"} in a private chat.</p>}
            <pre className="flow-code">{entry.scriptInput ? "GET " + entry.scriptInput.url + "\n" + (entry.scriptInput.header ?? "Authorization: Bearer") + "\n\n" : ""}{entry.script}</pre>
          </section>
        )}
        {flow.kind === "routine" && entry?.prompt && (!entry.script || entry.followUp) && (
          <section className="flow-section" aria-label="Instructions">
            <h2>{entry.script ? "Then" : "What it does"}</h2>
            <p className="flow-text">{entry.prompt}</p>
          </section>
        )}

        {flow.kind === "routine" && (
          <section className="flow-section" aria-label="Runs">
            <h2>Runs</h2>
            {canShowRuns(state) ? (
              <RoutineRuns state={state} chatId={flow.id} scheduleId={flow.scheduleId!} initial={runId ?? flow.last?.runId}
                openChat={() => actions.open(flow.id)} />
            ) : runs.length ? (
              <ul className="flow-list">
                {runs.slice(0, 30).map((r) => {
                  const { label, tone } = OUTCOMES[runOutcome(r)];
                  return <li className="flow-row" key={r.id}><button type="button" className="flow-open" onClick={() => actions.open(flow.id)}>
                    <i className={"flow-dot " + tone} aria-hidden="true" /><span className="flow-what"><strong>{label}</strong><span>{whenLabel(r.time)}</span></span>
                  </button></li>;
                })}
              </ul>
            ) : <p className="flow-note">No runs yet.</p>}
          </section>
        )}
        {flow.status !== "needs-you" && workflowRuns}

        {editable && bot && can("manage") && teamCan(state, "agents", "chat") && (
          <section className="flow-section" aria-label="Change it by asking">
            <h2>Change it by asking</h2>
            <AskBot bot={bot} placeholder={"Tell " + bot.name + " what to change"} send={(text) => askBot(state, actions, bot.id, changeFlowMessage(flow, text))} fail={actions.fail} />
          </section>
        )}
        <div className="flow-more">
          {flow.kind === "panel" && <button type="button" onClick={openToday}><CalendarClock size={18} aria-hidden="true" />Open the panel</button>}
          {/* A run in the list above opens the same chat. */}
          {chat && !(runs.length && canShowRuns(state)) && <button type="button" onClick={() => actions.open(chat.id)}><MessageCircle size={18} aria-hidden="true" />Open chat</button>}
          {copies.length > 0 && <button type="button" aria-expanded={copyTo !== null} onClick={() => setCopyTo(copyTo === null ? copies[0].id : null)}><Copy size={18} aria-hidden="true" />Copy to another bot</button>}
          {copyTo !== null && (
            <form onSubmit={(e) => {
              e.preventDefault();
              void act(async () => show(await api.duplicateRoutine(flow.id, copyTo)));
            }}>
              <BotPicker bots={copies} value={copyTo} change={setCopyTo} label="Copy to" />
              <FaceAction primary type="submit" disabled={busy}>Copy</FaceAction>
            </form>
          )}
          {can("delete") && <button type="button" className="danger" disabled={busy || running} onClick={() => void remove()}><Trash2 size={18} aria-hidden="true" />Delete flow</button>}
        </div>
      </div>
      {dialogs.node}
    </FacePage>
  );
}

const STEP_WORDS: Record<string, string> = { agent: "Ask a bot", model: "Ask a model", condition: "Check a condition", approval: "Wait for approval", output: "Send a result" };
/** A workflow's steps in a plain list. Editing them opens the canvas. */
function Steps({ workflow, bots }: { workflow: Workflow; bots: Bot[] }) {
  const steps = workflow.nodes.filter((n) => n.kind !== "trigger");
  return (
    <section className="flow-section" aria-label="Steps">
      <h2>What it does</h2>
      {workflow.description && <p className="flow-text">{workflow.description}</p>}
      <ol className="flow-step-list">
        {steps.map((node) => {
          const bot = bots.find((b) => b.id === node.config?.botId);
          return <li key={node.id}><strong>{node.label}</strong><span>{node.kind === "agent" && bot ? "Ask " + bot.name : STEP_WORDS[node.kind]}</span></li>;
        })}
      </ol>
    </section>
  );
}

/* ------------------------------------------------------------- new flow */

/** One box for words to a bot. Enter sends, Shift+Enter makes a line. */
function AskBot({ bot, placeholder, ideas, send, fail }: { bot: Bot; placeholder: string; ideas?: string[]; send: (text: string) => Promise<void>; fail: (e: unknown) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      await send(text);
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  return (
    <form className="flow-ask" onSubmit={(e) => { e.preventDefault(); void go(); }}>
      <div className="flow-ask-box">
        <textarea rows={2} maxLength={4000} value={text} placeholder={placeholder} aria-label={placeholder} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void go();
          }} />
        <button className="flow-send" disabled={busy || !text.trim()} aria-label={"Send to " + bot.name} title={"Send to " + bot.name}><Send size={18} aria-hidden="true" /></button>
      </div>
      {ideas && !text && <div className="flow-ideas">{ideas.map((idea) => <button type="button" key={idea} onClick={() => setText(idea)}>{idea}</button>)}</div>}
    </form>
  );
}

function NewFlow({ state, actions, botId, back, schedule, steps }: {
  state: State;
  actions: PageActions;
  botId?: string;
  back?: { label: string; go: () => void };
  schedule: (botId: string) => void;
  steps: (workflowId: string) => void;
}) {
  const bots = state.bots.filter((b) => !b.hidden || b.id === botId);
  const [picked, setPicked] = useState(botId ?? "");
  const bot = bots.find((b) => b.id === picked) ?? bots[0];
  const [busy, setBusy] = useState(false);
  const owner = !memberTeam(state) && state.remote?.using?.member !== true;
  const make = async (fn: () => Promise<{ id: string } | null | undefined>) => {
    setBusy(true);
    try {
      const made = await fn();
      if (made) return steps(made.id);
    } catch (e) {
      actions.fail(e);
    }
    setBusy(false);
  };
  return (
    <FacePage title="New flow" back={back} accent={accentOf(bot)}>
      <div className="flows flow-new">
        {bot && canAskBot(state) && (
          <section className="flow-section first" aria-label="Ask a bot">
            <h2>What should happen, and when?</h2>
            {bots.length > 1 && <BotPicker bots={bots} value={bot.id} change={setPicked} label="Ask" />}
            <AskBot bot={bot} placeholder={"Tell " + bot.name + " in your own words"} ideas={FLOW_IDEAS} send={(text) => askBot(state, actions, bot.id, newFlowMessage(text))} fail={actions.fail} />
          </section>
        )}
        <section className="flow-section" aria-label="Set it up yourself">
          <h2>Or set it up yourself</h2>
          <div className="flow-ways">
            {bot && canMakeRoutine(state) && (
              <button type="button" onClick={() => schedule(bot.id)}>
                <CalendarClock size={22} aria-hidden="true" /><strong>On a schedule</strong><span>Pick the days and time.</span>
              </button>
            )}
            {canMakeWorkflow(state) && (
              <button type="button" disabled={busy} onClick={() => void make(() => api.workflowCreate(blankWorkflow(bot)))}>
                <SlidersHorizontal size={22} aria-hidden="true" /><strong>When something happens</strong><span>Pick what starts it. Paused until you turn it on.</span>
              </button>
            )}
            {canMakeWorkflow(state) && owner && (
              <button type="button" disabled={busy} onClick={() => void make(async () => (await api.workflowImport())?.workflow)}>
                <Upload size={22} aria-hidden="true" /><strong>From a file</strong><span>Import exported steps. Starts paused.</span>
              </button>
            )}
          </div>
        </section>
        {canMakeWorkflow(state) && bot && (
          <section className="flow-section" aria-label="Start from an example">
            <More label="Start from an example">
              <WorkflowTemplates state={state} owner={owner} busy={busy} create={(spec) => void make(() => api.workflowCreate(spec))} />
            </More>
          </section>
        )}
      </div>
    </FacePage>
  );
}

/** One trigger and one bot step, paused: it must not run before the person has said what it does. */
function blankWorkflow(bot?: Bot) {
  return {
    name: "Untitled flow",
    description: "",
    enabled: false,
    nodes: [
      { id: "start", kind: "trigger" as const, triggerKind: "task" as const, label: "A task changes", position: { x: 48, y: 80 }, config: { event: "status_changed", toStatus: "done" } },
      { id: "ask", kind: "agent" as const, label: bot ? "Ask " + bot.name : "Ask a bot", position: { x: 404, y: 80 }, config: { ...(bot && { botId: bot.id }), prompt: "" } },
    ],
    edges: [{ id: "next", from: "start", to: "ask", branch: "default" }],
  };
}
