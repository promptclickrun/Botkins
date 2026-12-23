// Vertical "Steps / List" workflow builder for Desktop Workflows (parity with Mobile's
// Flow mode, elevated for desktop beside WorkflowInspector).
// Displays triggers, linear steps, color-coded branching lanes (Yes/No, Approved/Rejected),
// inline + step/trigger pickers, live run statuses, field chips, and unconnected steps.

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot as BotIcon,
  CalendarClock,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  CornerDownRight,
  GitBranch,
  GitPullRequest,
  Globe,
  Hand,
  KeyRound,
  Link2,
  LoaderCircle,
  MapPin,
  MessageSquare,
  PauseCircle,
  Play,
  Plus,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  XCircle,
  Zap,
} from "lucide-react";
import { BotAvatar } from "./Avatar";
import type {
  Bot,
  Workflow,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowRun,
  WorkflowStepRun,
  WorkflowTriggerKind,
} from "./types";
import type { NodeFieldAnalysis } from "./workflowAnalysis";
import { parseTemplateTokens } from "./workflowAnalysis";
import { flowFrom, orphanNodes, workflowCredentialBadgeText, type FlowItem } from "./workflowGraph";
import {
  extractConfiguredRepos,
  isGithubUncertainStep,
  WORKFLOW_GITHUB_ACTION_OPTIONS,
  workflowStepStatusLabel,
} from "./shared/workflowGithub";

interface Props {
  workflow: Workflow;
  bots: Bot[];
  analysis: Record<string, NodeFieldAnalysis>;
  activeRun: WorkflowRun | null;
  selectedNodeId: string | null;
  isOwner?: boolean;
  onSelectNode: (id: string) => void;
  onInsertStep: (afterId: string, branch: string, kind: WorkflowNodeKind, opts?: { preset?: "credentials" }) => void;
  onAddTrigger: (triggerKind: WorkflowTriggerKind) => void;
  onConnectOrphan: (fromId: string, toId: string, branch: string) => void;
  onDeleteNode: (nodeId: string) => void;
  /** Left out for someone who may not turn it on. */
  onResume?: () => void;
}

const STEP_CHOICES: Array<{
  key: string;
  kind: WorkflowNodeKind;
  preset?: "credentials";
  ownerOnly?: boolean;
  label: string;
  desc: string;
  icon: typeof BotIcon;
}> = [
  { key: "agent", kind: "agent", label: "Ask a bot", desc: "Hand off work to a Botkins bot", icon: BotIcon },
  { key: "output", kind: "output", label: "Send a result", desc: "Post to chat, Feed, Ideas, Goals, or GitHub", icon: Send },
  { key: "condition", kind: "condition", label: "Check a condition", desc: "Branch Yes / No without a model", icon: GitBranch },
  { key: "approval", kind: "approval", label: "Wait for approval", desc: "Pause until you approve or reject", icon: ShieldCheck },
  { key: "model", kind: "model", label: "Ask a model", desc: "Extract structured fields in one shot", icon: Sparkles },
  {
    key: "credentials",
    kind: "agent",
    preset: "credentials",
    ownerOnly: true,
    label: "Use Credentials",
    desc: "Attach saved logins, keys, or cards for a bot to use",
    icon: KeyRound,
  },
];

const TRIGGER_CHOICES: Array<{ kind: WorkflowTriggerKind; label: string; icon: typeof Zap }> = [
  { kind: "schedule", label: "On a schedule", icon: CalendarClock },
  { kind: "task", label: "A task changes", icon: ClipboardCheck },
  { kind: "chat", label: "A chat message", icon: MessageSquare },
  { kind: "channel", label: "A message in another app", icon: MessageSquare },
  { kind: "github", label: "GitHub activity", icon: GitPullRequest },
  { kind: "routine", label: "Another flow finishes", icon: Clock },
  { kind: "webhook", label: "A webhook call", icon: Globe },
  { kind: "manual", label: "Run by hand", icon: Hand },
];

export function triggerMeta(kind?: WorkflowTriggerKind) {
  // Picked in the step's own settings, by the owner of a computer whose phone reports places.
  if (kind === "geofence") return { kind, label: "Place arrival or exit", icon: MapPin };
  return TRIGGER_CHOICES.find((t) => t.kind === kind) ?? { kind: "task" as const, label: "Trigger", icon: Zap };
}

function formatDuration(step: WorkflowStepRun | undefined, now: number): string | null {
  if (!step?.startedAt) return null;
  const end = step.finishedAt ?? (step.status === "running" || step.status === "waiting_approval" ? now : null);
  if (!end) return null;
  const ms = Math.max(0, end - step.startedAt);
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${rem}s`;
}

function StepPreviewChips({ text, analysis }: { text: string; analysis?: NodeFieldAnalysis }) {
  if (!text) return <span className="wf-step-empty">Not configured yet</span>;
  const clipped = text.length > 180 ? text.slice(0, 178) + "…" : text;
  const tokens = parseTemplateTokens(clipped);
  if (!tokens.length) return <span className="wf-step-preview-text">{clipped}</span>;

  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.start > cursor) parts.push(<span key={`t${i}`}>{clipped.slice(cursor, tok.start)}</span>);
    const problem = analysis?.problems.find((p) => p.field === tok.name);
    parts.push(
      <span
        key={`c${i}`}
        className={"wf-chip wf-chip-mini" + (problem ? " wf-chip-warn" : "")}
        title={problem?.message ?? tok.raw}
      >
        {tok.optional ? `${tok.name}?` : tok.name}
      </span>,
    );
    cursor = tok.end;
  }
  if (cursor < clipped.length) parts.push(<span key="tail">{clipped.slice(cursor)}</span>);
  return <span className="wf-step-preview-text">{parts}</span>;
}

function StepSummaryBody({ node, bots, analysis }: { node: WorkflowNode; bots: Bot[]; analysis?: NodeFieldAnalysis }) {
  const cfg = node.config ?? {};
  if (node.kind === "trigger") {
    switch (node.triggerKind) {
      case "task": {
        const to = cfg.toStatus ? `→ ${Array.isArray(cfg.toStatus) ? cfg.toStatus.join(", ") : cfg.toStatus}` : "any status";
        const bot = cfg.botId ? bots.find((b) => b.id === cfg.botId)?.name : cfg.botName;
        return (
          <div className="wf-node-meta-lines">
            <span className="wf-pill">{cfg.event === "created" ? "Task created" : `Status ${to}`}</span>
            {bot && <span className="wf-pill muted">{bot}</span>}
          </div>
        );
      }
      case "schedule":
        return <span className="wf-step-preview-text">{cfg.when || cfg.cron || "Daily at 9:00 AM"}</span>;
      case "manual":
        return <span className="wf-step-preview-text">Run on demand{Array.isArray(cfg.inputs) && cfg.inputs.length ? ` · ${cfg.inputs.length} input(s)` : ""}</span>;
      case "routine":
        return <span className="wf-step-preview-text">After routine{cfg.routineName ? ` “${cfg.routineName}”` : ""} finishes</span>;
      case "chat":
        return <span className="wf-step-preview-text">{cfg.mentionOnly ? "When mentioned in chat" : "On chat message"}{cfg.textContains ? ` containing “${cfg.textContains}”` : ""}</span>;
      case "webhook":
        return <span className="wf-step-preview-text">POST /webhooks/{(cfg.routeId || "…").slice(0, 14)}</span>;
      case "github": {
        const repos = extractConfiguredRepos(cfg);
        return (
          <div className="wf-node-meta-lines">
            <span className="wf-pill">{repos.length ? repos.join(", ") : "Choose repository"}</span>
            {Array.isArray(cfg.events) && cfg.events.length > 0 && (
              <span className="wf-pill muted">{cfg.events.length} event{cfg.events.length === 1 ? "" : "s"}</span>
            )}
          </div>
        );
      }
      case "channel":
        return <span className="wf-step-preview-text">{cfg.channel ? `Channel: ${cfg.channel}` : "Incoming channel message"}</span>;
      default:
        return <span className="wf-step-empty">Configure trigger</span>;
    }
  }
  if (node.kind === "agent") {
    const bot = bots.find((b) => b.id === cfg.botId);
    const credBadge = workflowCredentialBadgeText(node);
    const credTitle = Array.isArray(cfg.credentials)
      ? cfg.credentials.map((c: any) => c?.name || c?.id).filter(Boolean).join(", ")
      : undefined;
    return (
      <>
        <div className="wf-node-meta-lines">
          <span className="wf-pill">{bot ? bot.name : "Choose bot"}</span>
          {credBadge && (
            <span className="wf-pill wf-pill-cred" title={credTitle}>
              <KeyRound size={11} aria-hidden="true" /> {credBadge}
            </span>
          )}
          {cfg.outputKey && <span className="wf-pill muted">→ {cfg.outputKey}</span>}
        </div>
        <StepPreviewChips text={cfg.prompt || ""} analysis={analysis} />
      </>
    );
  }
  if (node.kind === "model") {
    const fields = Array.isArray(cfg.outputFields) ? cfg.outputFields.map((f: any) => f.name).filter(Boolean) : [];
    return (
      <>
        {fields.length > 0 && (
          <div className="wf-node-meta-lines">
            {fields.slice(0, 4).map((f: string) => (
              <span key={f} className="wf-pill muted">{f}</span>
            ))}
          </div>
        )}
        <StepPreviewChips text={cfg.prompt || ""} analysis={analysis} />
      </>
    );
  }
  if (node.kind === "condition") {
    const rules = Array.isArray(cfg.rules) ? cfg.rules : [];
    if (!rules.length) return <span className="wf-step-empty">Add a rule</span>;
    return (
      <div className="wf-node-meta-lines">
        {rules.slice(0, 3).map((r: any, idx: number) => (
          <span key={idx} className="wf-pill">
            {r.field || "?"} {r.op || "exists"} {r.value ? `“${r.value}”` : ""}
          </span>
        ))}
        {rules.length > 3 && <span className="wf-pill muted">+{rules.length - 3} more</span>}
      </div>
    );
  }
  if (node.kind === "approval") {
    return <StepPreviewChips text={cfg.message || "Ask person to approve before continuing"} analysis={analysis} />;
  }
  if (node.kind === "output") {
    if (cfg.destination === "github") {
      const actionOpt = WORKFLOW_GITHUB_ACTION_OPTIONS.find((a) => a.value === (cfg.action || "comment"));
      const targetRepo = cfg.sameRepository === false && cfg.repository ? cfg.repository : "trigger repo";
      return (
        <>
          <div className="wf-node-meta-lines">
            <span className="wf-pill">GitHub · {actionOpt?.label || cfg.action || "Post comment"}</span>
          </div>
          <StepPreviewChips text={cfg.body || cfg.template || targetRepo} analysis={analysis} />
        </>
      );
    }
    const destLabel: Record<string, string> = {
      chat: "Post to chat",
      feed: "Today Feed",
      idea: "Today Ideas",
      goal: "Today Goals",
      notification: "Notification",
      github: "GitHub",
    };
    return (
      <>
        <div className="wf-node-meta-lines">
          <span className="wf-pill">{destLabel[cfg.destination || "chat"] || "Output"}</span>
        </div>
        <StepPreviewChips text={cfg.template || ""} analysis={analysis} />
      </>
    );
  }
  return null;
}

function StepKindIcon({ node, bots }: { node: WorkflowNode; bots: Bot[] }) {
  if (node.kind === "trigger") {
    const Icon = triggerMeta(node.triggerKind).icon;
    return <Icon size={15} aria-hidden="true" />;
  }
  if (node.kind === "agent") {
    const bot = bots.find((b) => b.id === node.config?.botId);
    if (bot) return <BotAvatar bot={bot} size={22} />;
    return <BotIcon size={15} aria-hidden="true" />;
  }
  if (node.kind === "model") return <Sparkles size={15} aria-hidden="true" />;
  if (node.kind === "condition") return <GitBranch size={15} aria-hidden="true" />;
  if (node.kind === "approval") return <ShieldCheck size={15} aria-hidden="true" />;
  return <Send size={15} aria-hidden="true" />;
}

/** What a step does, in the words it was picked by. */
export function stepKindLabel(node: WorkflowNode): string {
  if (node.kind === "trigger") return triggerMeta(node.triggerKind).label;
  return STEP_CHOICES.find((choice) => choice.kind === node.kind)?.label ?? "Step";
}

function StepInsertControl({
  label,
  compact,
  isOwner = true,
  onPick,
}: {
  label: string;
  compact?: boolean;
  isOwner?: boolean;
  onPick: (kind: WorkflowNodeKind, opts?: { preset?: "credentials" }) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className={"wf-insert-wrap" + (compact ? " compact" : "")} ref={ref}>
      {compact ? (
        <div className="wf-connector">
          <span className="wf-connector-line" aria-hidden="true" />
          <button
            type="button"
            className={"wf-connector-plus" + (open ? " open" : "")}
            aria-label={label}
            title={label}
            onClick={() => setOpen((o) => !o)}
          >
            <Plus size={12} aria-hidden="true" />
          </button>
          <span className="wf-connector-line" aria-hidden="true" />
        </div>
      ) : (
        <button
          type="button"
          className={"wf-add-step-btn" + (open ? " open" : "")}
          onClick={() => setOpen((o) => !o)}
        >
          <Plus size={13} aria-hidden="true" /> {label}
        </button>
      )}

      {open && (
        <div className="wf-picker-popover" role="menu" aria-label={label}>
          {STEP_CHOICES.filter((c) => !c.ownerOnly || isOwner).map((choice) => {
            const Icon = choice.icon;
            return (
              <button
                key={choice.key}
                type="button"
                role="menuitem"
                className="wf-picker-item"
                onClick={() => {
                  setOpen(false);
                  onPick(choice.kind, choice.preset ? { preset: choice.preset } : undefined);
                }}
              >
                <span className={`wf-picker-icon wf-node-${choice.kind}${choice.preset ? " wf-picker-cred" : ""}`}>
                  <Icon size={14} aria-hidden="true" />
                </span>
                <span className="wf-picker-copy">
                  <strong>{choice.label}</strong>
                  <small>{choice.desc}</small>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function WorkflowStepsList({
  workflow,
  bots,
  analysis,
  activeRun,
  selectedNodeId,
  isOwner = true,
  onSelectNode,
  onInsertStep,
  onAddTrigger,
  onConnectOrphan,
  onDeleteNode,
  onResume,
}: Props) {
  const [triggerPickerOpen, setTriggerPickerOpen] = useState(false);
  const triggerPickerRef = useRef<HTMLDivElement | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const hasActiveStep = useMemo(
    () => !!activeRun && (activeRun.status === "running" || activeRun.status === "waiting_approval"),
    [activeRun],
  );
  useEffect(() => {
    if (!hasActiveStep) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [hasActiveStep]);

  useEffect(() => {
    if (!triggerPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!triggerPickerRef.current?.contains(e.target as Node)) setTriggerPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTriggerPickerOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [triggerPickerOpen]);

  const triggers = useMemo(() => workflow.nodes.filter((n) => n.kind === "trigger"), [workflow.nodes]);
  const orphans = useMemo(() => orphanNodes(workflow.nodes, workflow.edges), [workflow.nodes, workflow.edges]);
  const problems = useMemo(() => {
    const out: Array<{ nodeId: string; label: string; message: string }> = [];
    for (const node of workflow.nodes) {
      for (const p of analysis[node.id]?.problems ?? []) {
        out.push({ nodeId: node.id, label: node.label || node.kind, message: p.message });
      }
    }
    return out;
  }, [workflow.nodes, analysis]);

  const selectedNode = workflow.nodes.find((n) => n.id === selectedNodeId) ?? null;

  const renderStepCard = (node: WorkflowNode, opts?: { canDelete?: boolean }) => {
    const selected = selectedNodeId === node.id;
    const nodeAnalysis = analysis[node.id];
    const warnCount = nodeAnalysis?.problems.length ?? 0;
    const stepRun = activeRun?.steps[node.id];
    const duration = formatDuration(stepRun, now);
    const uncertain = stepRun ? isGithubUncertainStep(stepRun) : false;
    const canDelete = opts?.canDelete ?? true;

    return (
      <div
        key={node.id}
        data-step-node-id={node.id}
        className={
          `wf-step-card wf-step-kind-${node.kind}` +
          (selected ? " selected" : "") +
          (stepRun ? ` wf-step-${stepRun.status}` : "")
        }
        role="button"
        tabIndex={0}
        onClick={() => onSelectNode(node.id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectNode(node.id);
          }
        }}
      >
        <div className="wf-step-card-head">
          <span className={`wf-step-badge wf-step-badge-${node.kind}`}>
            <StepKindIcon node={node} bots={bots} />
            <span>{stepKindLabel(node)}</span>
          </span>
          <div className="wf-step-card-actions">
            {warnCount > 0 && (
              <span className="wf-warn-badge" title={`${warnCount} field issue(s)`}>
                <AlertTriangle size={12} aria-hidden="true" /> {warnCount}
              </span>
            )}
            {stepRun && (
              <span className={`wf-step-status-pill wf-status-${stepRun.status}${uncertain ? " uncertain" : ""}`}>
                {stepRun.status === "running" && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
                {stepRun.status === "completed" && <CheckCircle2 size={12} aria-hidden="true" />}
                {stepRun.status === "failed" && <XCircle size={12} aria-hidden="true" />}
                {stepRun.status === "waiting_approval" && <Clock size={12} aria-hidden="true" />}
                <span>{workflowStepStatusLabel(stepRun)}</span>
                {duration && <span className="wf-step-dur">{duration}</span>}
              </span>
            )}
            {canDelete && (
              <button
                type="button"
                className="wf-step-del"
                aria-label={`Remove ${node.label || stepKindLabel(node)}`}
                title={`Remove ${node.label || stepKindLabel(node)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteNode(node.id);
                }}
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        <div className="wf-step-card-title">{node.label || stepKindLabel(node)}</div>

        <div className="wf-step-card-body">
          <StepSummaryBody node={node} bots={bots} analysis={nodeAnalysis} />
        </div>
      </div>
    );
  };

  const renderItems = (items: FlowItem[], tailAfterId: string, tailBranch: string): React.ReactNode => {
    const out: React.ReactNode[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type === "jump") {
        out.push(
          <button
            key={`jump-${item.target.id}-${i}`}
            type="button"
            className="wf-step-jump"
            onClick={() => onSelectNode(item.target.id)}
          >
            <CornerDownRight size={13} aria-hidden="true" />
            <span>Continues at <strong>{item.target.label || stepKindLabel(item.target)}</strong></span>
          </button>,
        );
        return out;
      }

      if (item.type === "branch") {
        out.push(
          <div key={item.node.id} className="wf-branch-block">
            {renderStepCard(item.node)}
            <div className="wf-branch-lanes">
              {item.arms.map((arm) => (
                <div key={arm.key} className={`wf-branch-lane wf-lane-${arm.tone}`}>
                  <div className="wf-branch-lane-head">
                    <span className={`wf-lane-pill wf-lane-pill-${arm.tone}`}>{arm.label}</span>
                  </div>
                  <div className="wf-branch-lane-body">
                    {arm.items.length > 0 ? (
                      renderItems(arm.items, item.node.id, arm.key)
                    ) : (
                      <StepInsertControl
                        label={`Add step to ${arm.label}`}
                        isOwner={isOwner}
                        onPick={(kind, opts) => onInsertStep(item.node.id, arm.key, kind, opts)}
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>,
        );
        return out;
      }

      // Linear step
      const hasNext = i < items.length - 1;
      out.push(
        <div key={item.node.id} className="wf-flow-unit">
          {renderStepCard(item.node)}
          {hasNext ? (
            <StepInsertControl
              compact
              isOwner={isOwner}
              label={`Insert step after ${item.node.label || item.node.kind}`}
              onPick={(kind, opts) => onInsertStep(item.node.id, "default", kind, opts)}
            />
          ) : item.node.kind !== "output" ? (
            <>
              <div className="wf-connector-stub" aria-hidden="true" />
              <StepInsertControl
                isOwner={isOwner}
                label="Add next step"
                onPick={(kind, opts) => onInsertStep(item.node.id, "default", kind, opts)}
              />
            </>
          ) : null}
        </div>,
      );
    }

    if (items.length === 0) {
      out.push(
        <StepInsertControl
          key={`empty-${tailAfterId}-${tailBranch}`}
          isOwner={isOwner}
          label="Add first step"
          onPick={(kind, opts) => onInsertStep(tailAfterId, tailBranch, kind, opts)}
        />,
      );
    }
    return out;
  };

  return (
    <div className="wf-steps-shell">
      {!workflow.enabled && (
        <div className="wf-paused-banner" role="status">
          <PauseCircle size={15} />
          <span>
            <strong>Paused.</strong> Only Run now works.
          </span>
          {onResume && <button type="button" className="wf-banner-btn" onClick={onResume}>
            <Play size={12} /> Resume
          </button>}
        </div>
      )}

      <div className="wf-steps-scroll">
        <div className="wf-steps-column">
          {problems.length > 0 && (
            <div className="wf-steps-issues" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <div className="wf-steps-issues-list">
                <strong>{problems.length === 1 ? "1 step needs attention" : `${problems.length} steps need attention`}</strong>
                {problems.slice(0, 3).map((p, idx) => (
                  <button key={idx} type="button" className="wf-issue-link" onClick={() => onSelectNode(p.nodeId)}>
                    {p.label}: {p.message}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Triggers + their flows */}
          {triggers.length === 0 ? (
            <div className="wf-steps-empty">
              <p>Nothing starts this flow yet.</p>
              <button type="button" className="btn primary small" onClick={() => onAddTrigger("task")}>
                <Plus size={13} aria-hidden="true" /> Add trigger
              </button>
            </div>
          ) : (
            triggers.map((trig, idx) => {
              const seen = new Set<string>();
              const items = flowFrom(workflow.nodes, workflow.edges, trig.id, seen);
              // flowFrom starts with the trigger itself (either step or branch if fan-out).
              const triggerFlow =
                items[0]?.type === "step" && items[0].node.id === trig.id ? items.slice(1) : items;
              const triggerFansOut = items[0]?.type === "branch" && items[0].node.id === trig.id;

              return (
                <section key={trig.id} className="wf-trigger-flow" aria-label={trig.label || "Trigger flow"}>
                  <div className="wf-section-eyebrow">
                    {triggers.length > 1 ? `Starts when · Trigger ${idx + 1}` : "Starts when"}
                  </div>

                  {triggerFansOut ? (
                    renderItems(items, trig.id, "default")
                  ) : (
                    <>
                      {renderStepCard(trig, { canDelete: triggers.length > 1 })}
                      {triggerFlow.length > 0 ? (
                        <>
                          <StepInsertControl
                            compact
                            isOwner={isOwner}
                            label={`Insert step after ${trig.label || "trigger"}`}
                            onPick={(kind, opts) => onInsertStep(trig.id, "default", kind, opts)}
                          />
                          {renderItems(triggerFlow, trig.id, "default")}
                        </>
                      ) : (
                        <>
                          <div className="wf-connector-stub" aria-hidden="true" />
                          <StepInsertControl
                            isOwner={isOwner}
                            label="Add first step"
                            onPick={(kind, opts) => onInsertStep(trig.id, "default", kind, opts)}
                          />
                        </>
                      )}
                    </>
                  )}
                </section>
              );
            })
          )}

          {/* Add another trigger */}
          <div className="wf-add-trigger-wrap" ref={triggerPickerRef}>
            <button
              type="button"
              className="wf-add-trigger-btn"
              onClick={() => setTriggerPickerOpen((o) => !o)}
            >
              <Plus size={13} aria-hidden="true" /> Add another trigger
            </button>
            {triggerPickerOpen && (
              <div className="wf-picker-popover wf-trigger-popover" role="menu" aria-label="Add trigger">
                {TRIGGER_CHOICES.map((choice) => {
                  const Icon = choice.icon;
                  return (
                    <button
                      key={choice.kind}
                      type="button"
                      role="menuitem"
                      className="wf-picker-item"
                      onClick={() => {
                        setTriggerPickerOpen(false);
                        onAddTrigger(choice.kind);
                      }}
                    >
                      <span className="wf-picker-icon wf-node-trigger">
                        <Icon size={14} aria-hidden="true" />
                      </span>
                      <span className="wf-picker-copy">
                        <strong>{choice.label}</strong>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Unconnected steps */}
          {orphans.length > 0 && (
            <section className="wf-orphans-section" aria-label="Unconnected steps">
              <div className="wf-section-eyebrow">Unconnected steps · {orphans.length}</div>
              <div className="wf-orphans-list">
                {orphans.map((node) => {
                  const canAttach =
                    selectedNode &&
                    selectedNode.id !== node.id &&
                    selectedNode.kind !== "output" &&
                    !orphans.some((o) => o.id === selectedNode.id);
                  return (
                    <div key={node.id} className="wf-orphan-row">
                      {renderStepCard(node)}
                      {canAttach && (
                        <button
                          type="button"
                          className="btn small wf-orphan-connect"
                          onClick={() => {
                            const branch =
                              selectedNode.kind === "condition"
                                ? "yes"
                                : selectedNode.kind === "approval"
                                  ? "approved"
                                  : "default";
                            onConnectOrphan(selectedNode.id, node.id, branch);
                          }}
                        >
                          <Link2 size={12} aria-hidden="true" /> Connect after “{selectedNode.label || selectedNode.kind}”
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
