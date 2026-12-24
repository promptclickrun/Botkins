// Pure graph helpers for Desktop Workflows: linear/branching flow projection for the
// vertical Steps/List builder, safe step insertion/removal, orphan detection, and
// overlap-free topological auto-layout for the visual Canvas.

import type {
  Bot,
  Workflow,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeKind,
  WorkflowTriggerKind,
} from "./types";

export const WORKFLOW_NODE_W = 256;
export const WORKFLOW_COL_STEP = 356;
export const WORKFLOW_ROW_GAP = 44;

export interface BranchSpec {
  key: string;
  label: string;
  tone: "default" | "ok" | "muted" | "danger";
}

export type FlowItem =
  | { type: "step"; node: WorkflowNode }
  | {
      type: "branch";
      node: WorkflowNode;
      arms: Array<{
        key: string;
        label: string;
        tone: BranchSpec["tone"];
        items: FlowItem[];
      }>;
    }
  | { type: "jump"; target: WorkflowNode };

export function makeWorkflowId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
}

export function branchesOf(node: WorkflowNode): BranchSpec[] {
  if (node.kind === "condition") {
    return [
      { key: "yes", label: "Yes", tone: "ok" },
      { key: "no", label: "No", tone: "muted" },
    ];
  }
  if (node.kind === "approval") {
    return [
      { key: "approved", label: "Approved", tone: "ok" },
      { key: "rejected", label: "Rejected", tone: "danger" },
    ];
  }
  if (node.kind === "output") return [];
  return [{ key: "default", label: "", tone: "default" }];
}

/** Realistic fallback height for a rendered canvas card when DOM measurement isn't available. */
export function estimateNodeHeight(node: WorkflowNode): number {
  const cfg = node.config ?? {};
  if (node.kind === "condition") {
    const rules = Array.isArray(cfg.rules) ? cfg.rules.length : 0;
    return Math.max(156, 128 + Math.min(rules, 3) * 20);
  }
  if (node.kind === "agent" || node.kind === "model") {
    const promptLen = typeof cfg.prompt === "string" ? cfg.prompt.length : 0;
    const hasCreds = node.kind === "agent" && Array.isArray(cfg.credentials) && cfg.credentials.length > 0;
    return (promptLen > 50 ? 186 : 162) + (hasCreds ? 28 : 0);
  }
  if (node.kind === "approval") {
    const msgLen = typeof cfg.message === "string" ? cfg.message.length : 0;
    return msgLen > 50 ? 176 : 156;
  }
  if (node.kind === "output") {
    const tplLen = typeof cfg.template === "string" ? cfg.template.length : typeof cfg.body === "string" ? cfg.body.length : 0;
    return tplLen > 45 ? 176 : 154;
  }
  return 146;
}

/**
 * Walk a workflow graph from a starting node in human reading order for the vertical
 * Steps/List view. Shared join points render as jump rows on subsequent encounters so
 * diamond graphs never duplicate or infinitely recurse.
 */
export function flowFrom(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  startId: string,
  seen = new Set<string>(),
): FlowItem[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const items: FlowItem[] = [];
  let current: string | undefined = startId;

  while (current) {
    const node = byId.get(current);
    if (!node) break;
    if (seen.has(current)) {
      items.push({ type: "jump", target: node });
      break;
    }
    seen.add(current);

    const out = edges.filter((e) => e.from === current);
    const branches = branchesOf(node);
    const isDecision = node.kind === "condition" || node.kind === "approval";

    if (isDecision) {
      items.push({
        type: "branch",
        node,
        arms: branches.map((b) => {
          const armEdges = out.filter((e) => (e.branch || "default") === b.key);
          const armItems: FlowItem[] = [];
          for (const e of armEdges) {
            armItems.push(...flowFrom(nodes, edges, e.to, seen));
          }
          return { key: b.key, label: b.label, tone: b.tone, items: armItems };
        }),
      });
      break;
    }

    items.push({ type: "step", node });

    if (out.length === 0) break;
    if (out.length === 1) {
      current = out[0].to;
      continue;
    }

    // Multiple outgoing edges on a non-branching node (e.g. parallel fan-out from trigger/agent).
    // Render each fan-out path cleanly under numbered arms so nothing disappears in Steps view.
    items.pop();
    items.push({
      type: "branch",
      node,
      arms: out.map((e, idx) => ({
        key: e.branch && e.branch !== "default" ? e.branch : `path-${idx + 1}`,
        label: e.branch && e.branch !== "default" ? e.branch : `Path ${idx + 1}`,
        tone: "default" as const,
        items: flowFrom(nodes, edges, e.to, seen),
      })),
    });
    break;
  }

  return items;
}

/** Non-trigger nodes that aren't reachable from any trigger. */
export function orphanNodes(nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowNode[] {
  const reachable = new Set<string>();
  const queue = nodes.filter((n) => n.kind === "trigger").map((n) => n.id);
  for (const id of queue) reachable.add(id);

  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const e of edges) {
      if (e.from === id && !reachable.has(e.to)) {
        reachable.add(e.to);
        queue.push(e.to);
      }
    }
  }

  return nodes.filter((n) => n.kind !== "trigger" && !reachable.has(n.id));
}

export function workflowHasExternalTrigger(workflow: Pick<Workflow, "nodes">): boolean {
  return (workflow.nodes ?? []).some(
    (n) => n.kind === "trigger" && (n.triggerKind === "github" || n.triggerKind === "webhook" || n.triggerKind === "channel" || n.triggerKind === "geofence"),
  );
}

export function workflowCredentialBadgeText(node: WorkflowNode): string | null {
  if (node.kind !== "agent") return null;
  const creds = Array.isArray(node.config?.credentials) ? node.config.credentials : [];
  if (!creds.length) return null;
  const first = String(creds[0]?.name || creds[0]?.id || "Credential").trim();
  return creds.length === 1 ? first : `${first} +${creds.length - 1}`;
}

export function defaultWorkflowNode(
  kind: WorkflowNodeKind,
  triggerKind: WorkflowTriggerKind | undefined,
  existing: WorkflowNode[],
  bots: Bot[],
  opts?: { preset?: "credentials" },
): WorkflowNode {
  const primary = bots[0];
  const maxX = existing.reduce((m, n) => Math.max(m, n.position.x), 40);
  const pos = existing.length === 0 ? { x: 48, y: 80 } : { x: maxX + WORKFLOW_COL_STEP, y: 80 + (existing.length % 3) * 190 };

  if (kind === "trigger") {
    const tk = triggerKind ?? "task";
    const labels: Record<WorkflowTriggerKind, string> = {
      task: "Task event",
      schedule: "Schedule",
      manual: "Manual run",
      routine: "After routine",
      chat: "Chat message",
      webhook: "Webhook",
      github: "GitHub event",
      channel: "A message in another app",
      geofence: "Place transition",
    };
    const configs: Record<WorkflowTriggerKind, Record<string, any>> = {
      task: { event: "status_changed", toStatus: "review" },
      schedule: { cadence: "daily", time: "09:00" },
      manual: { inputs: [] },
      routine: { status: "completed" },
      chat: { mentionOnly: false },
      webhook: { authMode: "standard", fields: [] },
      github: { repos: [], events: ["issue.opened"], notBot: true, pollMinutes: 5 },
      channel: { channel: "telegram" },
      geofence: { label: "Home", event: "enter" },
    };
    return {
      id: makeWorkflowId("trig"),
      kind: "trigger",
      triggerKind: tk,
      label: labels[tk],
      position: { x: 48, y: 80 + existing.filter((n) => n.kind === "trigger").length * 200 },
      config: configs[tk],
    };
  }
  if (kind === "agent") {
    if (opts?.preset === "credentials") {
      return {
        id: makeWorkflowId("agent"),
        kind: "agent",
        label: "Use Credentials",
        position: pos,
        config: { botId: primary?.id ?? "", prompt: "", outputKey: "agent_reply", credentials: [] },
      };
    }
    return {
      id: makeWorkflowId("agent"),
      kind: "agent",
      label: primary ? `Ask ${primary.name}` : "Ask bot",
      position: pos,
      config: { botId: primary?.id ?? "", prompt: "", outputKey: "agent_reply" },
    };
  }
  if (kind === "model") {
    return {
      id: makeWorkflowId("model"),
      kind: "model",
      label: "Extract with model",
      position: pos,
      config: { prompt: "", outputFields: [{ name: "summary", type: "string" }] },
    };
  }
  if (kind === "condition") {
    return {
      id: makeWorkflowId("cond"),
      kind: "condition",
      label: "Check condition",
      position: pos,
      config: { match: "all", rules: [{ field: "", op: "exists", value: "" }] },
    };
  }
  if (kind === "approval") {
    return {
      id: makeWorkflowId("approve"),
      kind: "approval",
      label: "Ask for approval",
      position: pos,
      config: { message: "Approve continuing this workflow?", noteField: "note" },
    };
  }
  return {
    id: makeWorkflowId("out"),
    kind: "output",
    label: "Post to chat",
    position: pos,
    config: { destination: "chat", botId: primary?.id ?? "", template: "" },
  };
}

/**
 * Insert a new step right after `afterId` on `branch`. If an edge already leaves
 * `(afterId, branch)`, splice the new step in front of it (connecting the new step's
 * primary outgoing branch to the previous downstream target, unless the new step is an output).
 */
export function insertStepAfter(
  workflow: Workflow,
  opts: { afterId: string; branch?: string; node: WorkflowNode },
): { nodes: WorkflowNode[]; edges: WorkflowEdge[] } {
  const { afterId, node } = opts;
  const branch = opts.branch || "default";
  const existing = workflow.edges.find((e) => e.from === afterId && (e.branch || "default") === branch);

  let nextEdges: WorkflowEdge[];
  if (existing) {
    nextEdges = workflow.edges.filter((e) => e.id !== existing.id);
    nextEdges.push({ id: makeWorkflowId("e"), from: afterId, to: node.id, branch });
    if (node.kind !== "output") {
      const outBranch = node.kind === "condition" ? "yes" : node.kind === "approval" ? "approved" : "default";
      nextEdges.push({ id: makeWorkflowId("e"), from: node.id, to: existing.to, branch: outBranch });
    }
  } else {
    nextEdges = [...workflow.edges, { id: makeWorkflowId("e"), from: afterId, to: node.id, branch }];
  }

  const nextNodes = autoLayoutGraph([...workflow.nodes, node], nextEdges);
  return { nodes: nextNodes, edges: nextEdges };
}

/**
 * Remove a step cleanly. When the removed step had a single incoming edge and a single
 * primary outgoing edge (and isn't creating a duplicate or self-loop), bridge them so
 * the rest of the workflow stays connected.
 */
export function removeStepBridge(
  workflow: Workflow,
  nodeId: string,
): { nodes: WorkflowNode[]; edges: WorkflowEdge[] } {
  const incoming = workflow.edges.filter((e) => e.to === nodeId);
  const outgoing = workflow.edges.filter((e) => e.from === nodeId);
  let nextEdges = workflow.edges.filter((e) => e.from !== nodeId && e.to !== nodeId);

  if (incoming.length === 1 && outgoing.length === 1) {
    const src = incoming[0];
    const dst = outgoing[0];
    if (
      src.from !== dst.to &&
      !nextEdges.some((e) => e.from === src.from && e.to === dst.to && (e.branch || "default") === (src.branch || "default"))
    ) {
      nextEdges = [
        ...nextEdges,
        { id: makeWorkflowId("e"), from: src.from, to: dst.to, branch: src.branch || "default" },
      ];
    }
  }

  const nextNodes = workflow.nodes.filter((n) => n.id !== nodeId);
  return { nodes: nextNodes, edges: nextEdges };
}

/**
 * Overlap-free left-to-right topological layout.
 * Uses measured card heights when available (else realistic estimates), spaces columns
 * generously for curved edges + branch pills, orders nodes by predecessor barycenter
 * (keeping Yes/Approved above No/Rejected), and centers columns vertically.
 */
export function autoLayoutGraph(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  heights?: Record<string, number>,
): WorkflowNode[] {
  if (nodes.length === 0) return [];

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const triggers = nodes.filter((n) => n.kind === "trigger");
  const queue: string[] = [];

  for (const t of triggers) {
    depth.set(t.id, 0);
    queue.push(t.id);
  }

  // Longest-path layering from triggers (bounded to prevent cycle loops).
  const maxSteps = Math.max(1, nodes.length * nodes.length);
  let steps = 0;
  while (queue.length > 0 && steps < maxSteps) {
    steps++;
    const cur = queue.shift()!;
    const d = depth.get(cur) ?? 0;
    for (const e of edges) {
      if (e.from !== cur || !byId.has(e.to)) continue;
      const nextDepth = d + 1;
      if ((depth.get(e.to) ?? -1) < nextDepth && nextDepth < nodes.length) {
        depth.set(e.to, nextDepth);
        queue.push(e.to);
      }
    }
  }

  // Place disconnected orphans cleanly after reachable layers (or col 0 if no triggers exist).
  const orphans = nodes.filter((n) => !depth.has(n.id));
  const maxReachable = depth.size > 0 ? Math.max(...depth.values()) : -1;
  for (const o of orphans) {
    depth.set(o.id, triggers.length === 0 ? 0 : maxReachable + 1);
  }

  // Group into sorted columns.
  const cols = new Map<number, WorkflowNode[]>();
  for (const n of nodes) {
    const c = depth.get(n.id) ?? 0;
    const list = cols.get(c) ?? [];
    list.push(n);
    cols.set(c, list);
  }

  const colKeys = [...cols.keys()].sort((a, b) => a - b);
  const branchRank = (branch?: string) => {
    if (branch === "yes" || branch === "approved") return -1;
    if (branch === "no" || branch === "rejected") return 1;
    return 0;
  };

  // First pass: assign temporary vertical coordinates per column ordered by parent barycenter.
  const tempY = new Map<string, number>();
  const colHeights = new Map<number, number>();
  const startX = 48;
  const startY = 64;

  const heightOf = (n: WorkflowNode) => Math.max(128, Math.round(heights?.[n.id] ?? estimateNodeHeight(n)));

  for (const col of colKeys) {
    const list = cols.get(col)!;
    if (col > 0) {
      list.sort((a, b) => {
        const scoreOf = (node: WorkflowNode) => {
          const parents = edges.filter((e) => e.to === node.id && tempY.has(e.from));
          if (parents.length === 0) return Number.MAX_SAFE_INTEGER;
          let sum = 0;
          for (const e of parents) {
            sum += (tempY.get(e.from) ?? 0) + branchRank(e.branch) * 60;
          }
          return sum / parents.length;
        };
        const sa = scoreOf(a);
        const sb = scoreOf(b);
        if (sa !== sb) return sa - sb;
        return a.position.y - b.position.y;
      });
    }

    let y = 0;
    for (const n of list) {
      tempY.set(n.id, y);
      y += heightOf(n) + WORKFLOW_ROW_GAP;
    }
    colHeights.set(col, Math.max(0, y - WORKFLOW_ROW_GAP));
  }

  const maxColHeight = Math.max(0, ...colHeights.values());
  const positions = new Map<string, { x: number; y: number }>();

  for (const col of colKeys) {
    const list = cols.get(col)!;
    const colH = colHeights.get(col) ?? 0;
    const offsetY = startY + Math.round((maxColHeight - colH) / 2);
    for (const n of list) {
      positions.set(n.id, {
        x: startX + col * WORKFLOW_COL_STEP,
        y: offsetY + (tempY.get(n.id) ?? 0),
      });
    }
  }

  return nodes.map((n) => ({
    ...n,
    position: positions.get(n.id) ?? n.position,
  }));
}
