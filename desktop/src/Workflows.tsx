// The step editor of a flow with several steps (src/Flows.tsx lists and opens them): the canvas or
// the steps list beside the inspector, its run history, and the example flows New flow offers.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Pause, Play } from "lucide-react";
import { GlassSegmented } from "./GlisseUI";
import { storageKey } from "./storage";
import { WorkflowCanvas } from "./WorkflowCanvas";
import { WorkflowInspector } from "./WorkflowInspector";
import { WorkflowStepsList } from "./WorkflowStepsList";
import { analyzeWorkflowFields } from "./workflowAnalysis";
import { autoLayoutGraph, defaultWorkflowNode, insertStepAfter, makeWorkflowId, removeStepBridge } from "./workflowGraph";
import { checkStarter, scriptSources } from "./shared/checkStarter";
import { memberTeam, teamCan } from "./teamAccess";
import { listHost, useModelCatalog } from "./providers";
import type { Bot, State, Workflow, WorkflowEdge, WorkflowNode, WorkflowNodeKind, WorkflowTriggerKind } from "./types";

const api = window.botkins;
const VIEW_MODE_KEY = storageKey("workflows.view");
type WorkflowViewMode = "canvas" | "steps";

function readViewMode(): WorkflowViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === "steps" ? "steps" : "canvas";
  } catch {
    return "canvas";
  }
}

const makeId = makeWorkflowId;

/**
 * The example flows New flow offers, in plain words: what it is called,
 * one sentence of what it does, and its steps as a short strip (`flow`), in the order they run.
 * `setUp` names what the person still has to choose before it can run; such a template is added
 * paused, so it never starts against a placeholder.
 */
type StarterTemplate = {
  id: string;
  name: string;
  description: string;
  flow: string[];
  setUp?: string;
  build: () => { name: string; description: string; nodes: WorkflowNode[]; edges: WorkflowEdge[] };
};
function starterTemplates(bots: Bot[]): StarterTemplate[] {
  const primary = bots[0];
  const botId = primary?.id;
  const botName = primary?.name ?? "Bot";
  const aBot = primary?.name ?? "A bot";
  return [
    {
      id: "scheduled-check",
      name: "Scheduled check",
      description: "Check the date each morning. Ask for a brief only on the first of the month. You can change the rule.",
      flow: ["Schedule", "Condition", "Yes: ask a bot"],
      setUp: "the schedule",
      build: () => checkStarter(botId),
    },
    {
      id: "task-review",
      name: "Task review handoff",
      description: `When a task moves to Review, ${botName} looks over the result and tells you in chat.`,
      flow: ["Task moves to Review", `${aBot} looks it over`, "Tells you in chat"],
      build: () => ({
        name: "Task review handoff",
        description: `When a task moves to Review, ${botName} sums it up in chat.`,
        nodes: [
          {
            id: "trig_task",
            kind: "trigger",
            triggerKind: "task",
            label: "Task moves to Review",
            position: { x: 40, y: 120 },
            config: { event: "status_changed", toStatus: "review" },
          },
          {
            id: "cond_has_result",
            kind: "condition",
            label: "Status is review",
            position: { x: 350, y: 120 },
            config: { match: "all", rules: [{ field: "to", op: "equals", value: "review" }] },
          },
          {
            id: "agent_review",
            kind: "agent",
            label: `Ask ${botName} to inspect`,
            position: { x: 660, y: 80 },
            config: {
              botId,
              outputKey: "agent_reply",
              prompt: "Task “{{title}}” (by {{bot}}) moved from {{from}} to {{to}}.\n\nResult:\n{{result}}\n\nSummarize what changed, note any blockers or PR link, and recommend whether to mark Done.",
            },
          },
          {
            id: "out_chat",
            kind: "output",
            label: "Post to chat",
            position: { x: 970, y: 80 },
            config: {
              destination: "chat",
              botId,
              template: "**Ready for review:** {{title}}\n\n{{agent_reply}}",
            },
          },
        ],
        edges: [
          { id: "e1", from: "trig_task", to: "cond_has_result", branch: "default" },
          { id: "e2", from: "cond_has_result", to: "agent_review", branch: "yes" },
          { id: "e3", from: "agent_review", to: "out_chat", branch: "default" },
        ],
      }),
    },
    {
      id: "approval-gate",
      name: "Pull request approval",
      description: "Watches a repository's pull requests, sums up the risk of each, asks you, and posts what you approved to chat.",
      flow: ["Pull request", "Sums up the risk", "Asks you", "Posts to chat"],
      setUp: "the repository to watch",
      build: () => ({
        name: "PR approval gate",
        description: "Sums up each pull request, asks you, and posts the outcome.",
        nodes: [
          {
            id: "trig_gh",
            kind: "trigger",
            triggerKind: "github",
            label: "GitHub PR activity",
            position: { x: 40, y: 120 },
            config: {
              repos: ["owner/repo"],
              repo: "owner/repo",
              events: ["pr.opened", "pr.reviewSubmitted", "pr.checksFailed"],
              notBot: true,
              pollMinutes: 5,
            },
          },
          {
            id: "model_triage",
            kind: "model",
            label: "Summarize PR risk",
            position: { x: 350, y: 120 },
            config: {
              prompt: "PR #{{number}} ({{title}}) by {{author}} in {{repository}} has state {{state}}. Assess risk briefly.",
              outputFields: [
                { name: "risk", type: "string", choices: ["low", "medium", "high"] },
                { name: "summary", type: "string" },
              ],
            },
          },
          {
            id: "approve_ship",
            kind: "approval",
            label: "Approve announcement?",
            position: { x: 660, y: 120 },
            config: { message: "PR #{{number}} ({{title}}) — risk: {{risk}}. {{summary}}\n\nPost to chat?", noteField: "note" },
          },
          {
            id: "out_approved",
            kind: "output",
            label: "Post update",
            position: { x: 970, y: 60 },
            config: { destination: "chat", botId, template: "Approved PR #{{number}}: {{title}} ({{url}})\n{{summary}}" },
          },
        ],
        edges: [
          { id: "e1", from: "trig_gh", to: "model_triage", branch: "default" },
          { id: "e2", from: "model_triage", to: "approve_ship", branch: "default" },
          { id: "e3", from: "approve_ship", to: "out_approved", branch: "approved" },
        ],
      }),
    },
    {
      id: "schedule-digest",
      name: "Morning brief",
      description: `Every weekday at 8:30, ${botName} writes a short brief for the day and posts it to Today.`,
      flow: ["Every weekday at 8:30", `${aBot} writes a brief`, "Posts to Today"],
      build: () => ({
        name: "Weekday morning brief",
        description: "Posts a morning brief to Today every weekday at 8:30.",
        nodes: [
          {
            id: "trig_sched",
            kind: "trigger",
            triggerKind: "schedule",
            label: "Weekdays at 8:30 AM",
            position: { x: 40, y: 120 },
            config: { cadence: "weekdays", time: "08:30", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
          },
          {
            id: "agent_brief",
            kind: "agent",
            label: `${botName} prepares brief`,
            position: { x: 360, y: 120 },
            config: {
              botId,
              outputKey: "brief",
              prompt: "Today is {{weekday}}, {{local_date}}. Write a sharp 4-bullet focus brief for the day.",
            },
          },
          {
            id: "out_feed",
            kind: "output",
            label: "Publish to Feed",
            position: { x: 680, y: 120 },
            config: { destination: "feed", title: "Morning brief · {{local_date}}", template: "{{brief}}" },
          },
        ],
        edges: [
          { id: "e1", from: "trig_sched", to: "agent_brief", branch: "default" },
          { id: "e2", from: "agent_brief", to: "out_feed", branch: "default" },
        ],
      }),
    },
  ];
}

/** What the run history can do, for the editor's Runs tab and the flow's own page. */
function runCalls(fail: (err: unknown) => void, show: (runId: string) => void) {
  return {
    onRetryRun: async (runId: string, nodeId?: string | null, options?: { allowUncertainRetry?: boolean }) => {
      try {
        const run = options?.allowUncertainRetry
          ? await api.workflowRetryRun(runId, nodeId ?? null, { allowUncertainRetry: true })
          : await api.workflowRetryRun(runId, nodeId);
        show(run.id);
      } catch (err) {
        fail(err);
      }
    },
    onRespondApproval: async (runId: string, nodeId: string, decision: "approved" | "rejected", note?: string) => {
      try {
        show((await api.workflowRespondApproval(runId, nodeId, decision, note)).id);
        return true;
      } catch (err) {
        fail(err);
        return false;
      }
    },
    onCancelRun: async (runId: string) => {
      try {
        await api.workflowCancelRun(runId);
      } catch (err) {
        fail(err);
      }
    },
  };
}
const ownsComputer = (state: State) => !memberTeam(state) && state.remote?.using?.member !== true;

/** Every run of one workflow, with its approvals, retries and steps, on the flow's own page. */
export function WorkflowRuns({ state, workflow, runId, fail }: { state: State; workflow: Workflow; runId?: string; fail: (err: unknown) => void }) {
  const [selected, setSelected] = useState<string | null>(runId ?? null);
  const runs = useMemo(() => (state.workflowRuns ?? []).filter((r) => r.workflowId === workflow.id), [state.workflowRuns, workflow.id]);
  const calls = useMemo(() => runCalls(fail, setSelected), [fail]);
  return (
    <WorkflowInspector
      runsOnly
      host={state.remote?.using}
      workflow={workflow}
      node={null}
      bots={state.bots}
      chats={state.chats}
      models={[]}
      runs={runs}
      selectedRunId={selected}
      isOwner={ownsComputer(state)}
      tab="runs"
      canRun={teamCan(state, "workflows", "use")}
      canManage={teamCan(state, "workflows", "manage")}
      canApprove={teamCan(state, "workflows", "approve")}
      onTab={() => {}}
      onSelectRun={setSelected}
      onChangeNode={() => {}}
      {...calls}
      onReplayLastGithubEvent={async () => {}}
      webhookPort={null}
    />
  );
}

type NewWorkflow = { name: string; description: string; enabled?: boolean; nodes: WorkflowNode[]; edges: WorkflowEdge[] };
/** The example flows. One that still needs a choice, such as a repository, is added paused. */
export function WorkflowTemplates({ state, owner, busy, create }: { state: State; owner: boolean; busy: boolean; create: (spec: NewWorkflow) => void }) {
  const host = state.remote?.unified ? state.remote.settingsHost ?? "local" : null;
  const here = (hostId?: string) => !host || (hostId ?? "local") === host;
  const templates = starterTemplates(state.bots.filter((b) => here(b.hostId)));
  const sources = owner ? scriptSources(state.chats.filter((c) => here(c.hostId))) : [];
  const [sourceId, setSourceId] = useState("");
  const source = sources.find((s) => s.id === sourceId);
  return (
    <div className="flow-examples">
      {templates.map((tpl) => (
        <button key={tpl.id} type="button" disabled={busy} onClick={() => create({ ...tpl.build(), enabled: !tpl.setUp })}>
          <strong>{tpl.name}</strong>
          <span>{tpl.description}</span>
          {tpl.setUp && <small>Starts paused. You choose {tpl.setUp} first.</small>}
        </button>
      ))}
      {sources.length > 0 && (
        <div>
          <strong>After a script</strong>
          <span>Asks a bot only when a script you already run finds something.</span>
          <select aria-label="Script" value={source?.id ?? ""} onChange={(e) => setSourceId(e.target.value)}>
            <option value="">Choose a script</option>
            {sources.map((s) => <option key={s.id} value={s.id}>{s.name} · {state.bots.find((bot) => bot.id === s.botId)?.name}</option>)}
          </select>
          <button type="button" className="face-pill" disabled={busy || !source} onClick={() => source && create({ ...checkStarter(source.botId, source), enabled: false })}>Add, paused</button>
        </div>
      )}
    </div>
  );
}

export function WorkflowEditor({
  state,
  workflow: serverWorkflow,
  fail,
  webhookPort,
}: {
  state: State;
  /** The workflow as the computer keeps it. The draft follows it whenever it has no change of its own. */
  workflow: Workflow;
  fail: (err: unknown) => void;
  webhookPort?: number | null;
}) {
  const allRuns = state.workflowRuns ?? [];
  const isOwner = ownsComputer(state);
  const activeId = serverWorkflow.id;
  const canManage = teamCan(state, "workflows", "manage");
  const canRun = teamCan(state, "workflows", "use");
  const [draft, setDraft] = useState<Workflow>(() => structuredClone(serverWorkflow));
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(serverWorkflow.nodes[0]?.id ?? null);
  const [autoOpenCredsNodeId, setAutoOpenCredsNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<"step" | "runs">("step");
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<WorkflowViewMode>(readViewMode);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<Workflow | null>(null);
  const lastServerUpdatedRef = useRef<number>(serverWorkflow.updatedAt);

  const changeViewMode = useCallback((next: WorkflowViewMode) => {
    setViewMode(next);
    try {
      localStorage.setItem(VIEW_MODE_KEY, next);
    } catch {
      /* ignore storage failure */
    }
    if (next === "canvas") setLayoutVersion((v) => v + 1);
  }, []);

  // A workflow's agent steps run on its own computer, with that computer's models (the unified view).
  const { models } = useModelCatalog(listHost(state, (serverWorkflow as (Workflow & { hostId?: string }) | null)?.hostId));

  // Follow the computer when a bot, the phone or another window changes this flow.
  useEffect(() => {
    if (dirtyRef.current || serverWorkflow.updatedAt === lastServerUpdatedRef.current) return;
    setDraft(structuredClone(serverWorkflow));
    lastServerUpdatedRef.current = serverWorkflow.updatedAt;
  }, [serverWorkflow]);

  const runs = useMemo(
    () => allRuns.filter((r) => r.workflowId === activeId),
    [allRuns, activeId],
  );
  const activeRun = useMemo(() => {
    if (selectedRunId) return runs.find((r) => r.id === selectedRunId) ?? null;
    return runs[0] ?? null;
  }, [runs, selectedRunId]);

  const analysis = useMemo(() => analyzeWorkflowFields(draft), [draft]);

  const save = useCallback(async () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    const next = pendingRef.current;
    if (!next) return;
    pendingRef.current = null;
    setSaving(true);
    try {
      const saved = await api.workflowUpdate(next.id, { name: next.name, description: next.description, nodes: next.nodes, edges: next.edges });
      lastServerUpdatedRef.current = saved.updatedAt;
      // A change made while this one was on its way is still the person's.
      if (!pendingRef.current) dirtyRef.current = false;
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  }, [fail]);
  const persistDraft = useCallback(
    (next: Workflow, immediate = false) => {
      if (!canManage) return;
      dirtyRef.current = true;
      pendingRef.current = next;
      setDraft(next);
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (immediate) void save();
      else saveTimerRef.current = setTimeout(() => void save(), 400);
    },
    [save, canManage],
  );
  // Leaving within the wait still saves the last words typed.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => () => void saveRef.current(), []);

  const calls = useMemo(() => runCalls(fail, setSelectedRunId), [fail]);

  const flash = (tone: "ok" | "err", text: string) => {
    setNotice({ tone, text });
    setTimeout(() => setNotice((cur) => (cur?.text === text ? null : cur)), 4500);
  };

  const handleExport = async () => {
    try {
      await save();
      const saved = await api.workflowExport(draft.id);
      if (saved) flash("ok", "Exported. Passwords and keys are left out.");
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handlePauseToggle = async (wf: Workflow) => {
    try {
      const updated = wf.enabled ? await api.workflowPause(wf.id) : await api.workflowResume(wf.id);
      setDraft((cur) => ({ ...cur, enabled: updated.enabled, updatedAt: updated.updatedAt }));
      lastServerUpdatedRef.current = updated.updatedAt;
    } catch (err) {
      fail(err);
    }
  };

  const handleRunNow = async () => {
    try {
      await save();
      const run = await api.workflowRun(draft.id);
      setSelectedRunId(run.id);
      setInspectorTab("runs");
    } catch (err) {
      fail(err);
    }
  };

  const handleMoveNode = useCallback(
    (nodeId: string, pos: { x: number; y: number }) => {
      const next: Workflow = {
        ...draft,
        nodes: draft.nodes.map((n) => (n.id === nodeId ? { ...n, position: pos } : n)),
      };
      persistDraft(next);
    },
    [draft, persistDraft],
  );

  const handleConnect = useCallback(
    (from: string, to: string, branch: string) => {
      if (from === to) return;
      if (draft.edges.some((e) => e.from === from && e.to === to && (e.branch || "default") === branch)) return;
      const next: Workflow = {
        ...draft,
        edges: [...draft.edges, { id: makeId("e"), from, to, branch }],
      };
      persistDraft(next, true);
    },
    [draft, persistDraft],
  );

  const handleDeleteEdge = useCallback(
    (edgeId: string) => {
      persistDraft({ ...draft, edges: draft.edges.filter((e) => e.id !== edgeId) }, true);
      setSelectedEdgeId(null);
    },
    [draft, persistDraft],
  );

  const handleAddNode = useCallback(
    (kind: WorkflowNodeKind, triggerKind?: WorkflowTriggerKind, opts?: { preset?: "credentials" }) => {
      const node = defaultWorkflowNode(kind, triggerKind, draft.nodes, state.bots, opts);
      const edges = [...draft.edges];
      // Auto-connect from currently selected node if it can output and isn't a trigger target.
      if (kind !== "trigger" && selectedNodeId) {
        const prev = draft.nodes.find((n) => n.id === selectedNodeId);
        if (prev && prev.kind !== "output") {
          const branch = prev.kind === "condition" ? "yes" : prev.kind === "approval" ? "approved" : "default";
          edges.push({ id: makeId("e"), from: prev.id, to: node.id, branch });
        }
      }
      persistDraft({ ...draft, nodes: [...draft.nodes, node], edges }, true);
      setSelectedNodeId(node.id);
      setInspectorTab("step");
      if (opts?.preset === "credentials") setAutoOpenCredsNodeId(node.id);
    },
    [draft, state.bots, selectedNodeId, persistDraft],
  );

  const handleInsertStep = useCallback(
    (afterId: string, branch: string, kind: WorkflowNodeKind, opts?: { preset?: "credentials" }) => {
      const node = defaultWorkflowNode(kind, undefined, draft.nodes, state.bots, opts);
      const { nodes, edges } = insertStepAfter(draft, { afterId, branch, node });
      persistDraft({ ...draft, nodes, edges }, true);
      setSelectedNodeId(node.id);
      setInspectorTab("step");
      if (opts?.preset === "credentials") setAutoOpenCredsNodeId(node.id);
    },
    [draft, state.bots, persistDraft],
  );

  const handleAddTrigger = useCallback(
    (triggerKind: WorkflowTriggerKind) => {
      const node = defaultWorkflowNode("trigger", triggerKind, draft.nodes, state.bots);
      const nextNodes = autoLayoutGraph([...draft.nodes, node], draft.edges);
      persistDraft({ ...draft, nodes: nextNodes }, true);
      setSelectedNodeId(node.id);
      setInspectorTab("step");
    },
    [draft, state.bots, persistDraft],
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      const { nodes: nextNodes, edges: nextEdges } = removeStepBridge(draft, nodeId);
      persistDraft({ ...draft, nodes: nextNodes, edges: nextEdges }, true);
      setSelectedNodeId((cur) => (cur === nodeId ? nextNodes[0]?.id ?? null : cur));
    },
    [draft, persistDraft],
  );

  const handleAutoLayout = useCallback(
    (measuredHeights?: Record<string, number>) => {
      const laidOut = autoLayoutGraph(draft.nodes, draft.edges, measuredHeights);
      persistDraft({ ...draft, nodes: laidOut }, true);
      setLayoutVersion((v) => v + 1);
    },
    [draft, persistDraft],
  );

  const selectedNode = draft.nodes.find((n) => n.id === selectedNodeId) ?? null;

  /* ------------------------------------------------ Editor Workspace (Canvas + Steps) */
  return (
    <div className="wf-workspace">
      {notice && <div className={`wf-toast wf-toast-${notice.tone}`}>{notice.text}</div>}

      {/* Top editor bar */}
      <div className="wf-topbar">
        <div className="wf-topbar-left">
          <input
            className="wf-name-input" readOnly={!canManage}
            aria-label="Flow name"
            title={draft.name}
            value={draft.name}
            placeholder="Untitled flow"
            onChange={(e) => persistDraft({ ...draft, name: e.target.value })}
          />
          <span className={"wf-state-pill " + (draft.enabled ? "active" : "paused")}>
            {draft.enabled ? "On" : "Paused"}
          </span>
          {saving && <span className="wf-saving">Saving…</span>}
        </div>

        <div className="wf-topbar-right">
          <GlassSegmented
            aria-label="Layout"
            value={viewMode}
            items={[
              { value: "steps", label: "Steps" },
              { value: "canvas", label: "Canvas" },
            ]}
            onValueChange={(next) => changeViewMode(next as WorkflowViewMode)}
          />
          <button type="button" className="btn soft small" disabled={!canManage} onClick={() => handlePauseToggle(draft)}>
            {draft.enabled ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
            {draft.enabled ? "Pause" : "Resume"}
          </button>
          <button type="button" className="btn primary small" disabled={!canRun} onClick={handleRunNow}>
            <Play size={13} aria-hidden="true" /> Run now
          </button>

          <button type="button" className="icon-btn" aria-label="Export to a file" title="Export to a file" onClick={() => void handleExport()}>
            <Download size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Main split: Steps or Canvas + Inspector */}
      <div className="wf-split">
        {viewMode === "steps" ? (
          <WorkflowStepsList
            workflow={draft}
            bots={state.bots}
            analysis={analysis}
            activeRun={activeRun}
            selectedNodeId={selectedNodeId}
            isOwner={isOwner}
            onSelectNode={(id) => {
              setSelectedNodeId(id);
              setInspectorTab("step");
            }}
            onInsertStep={handleInsertStep}
            onAddTrigger={handleAddTrigger}
            onConnectOrphan={handleConnect}
            onDeleteNode={handleDeleteNode}
            onResume={() => handlePauseToggle(draft)}
          />
        ) : (
          <WorkflowCanvas
            workflow={draft}
            bots={state.bots}
            analysis={analysis}
            activeRun={activeRun}
            selectedNodeId={selectedNodeId}
            selectedEdgeId={selectedEdgeId}
            isOwner={isOwner}
            layoutVersion={layoutVersion}
            onSelectNode={(id) => {
              setSelectedNodeId(id);
              if (id) setInspectorTab("step");
            }}
            onSelectEdge={setSelectedEdgeId}
            onMoveNode={handleMoveNode}
            onConnect={handleConnect}
            onDeleteEdge={handleDeleteEdge}
            onAddNode={handleAddNode}
            onDeleteNode={handleDeleteNode}
            onAutoLayout={handleAutoLayout}
            onResume={() => handlePauseToggle(draft)}
          />
        )}

        <WorkflowInspector
          host={state.remote?.using}
          workflow={draft}
          node={selectedNode}
          analysis={selectedNode ? analysis[selectedNode.id] : undefined}
          bots={state.bots}
          chats={state.chats}
          models={models}
          runs={runs}
          selectedRunId={activeRun?.id ?? null}
          isOwner={!memberTeam(state) && state.remote?.using?.member !== true}
          allowGeofence={!memberTeam(state) && state.remote?.using?.member !== true && (!state.remote?.using || !!state.remote.using.capabilities?.includes("geofences-v1"))}
          autoOpenCredentialsNodeId={autoOpenCredsNodeId}
          onAutoOpenCredentialsHandled={() => setAutoOpenCredsNodeId(null)}
          tab={inspectorTab}
          canRun={canRun}
          canManage={canManage}
          canApprove={teamCan(state, "workflows", "approve")}
          onTab={setInspectorTab}
          onSelectRun={setSelectedRunId}
          onChangeNode={(nodeId, updater) => {
            persistDraft({
              ...draft,
              nodes: draft.nodes.map((n) => (n.id === nodeId ? updater(n) : n)),
            });
          }}
          {...calls}
          onReplayLastGithubEvent={async (nodeId) => {
            try {
              const r = await api.workflowGithubReplayLast(draft.id, nodeId);
              setSelectedRunId(r.id);
              setInspectorTab("runs");
              flash("ok", "Replayed latest GitHub event");
            } catch (err) {
              fail(err);
            }
          }}
          webhookPort={webhookPort}
        />
      </div>
    </div>
  );
}
