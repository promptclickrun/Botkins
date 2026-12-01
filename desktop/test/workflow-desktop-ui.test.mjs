// Tests for Desktop Workflows graph/flow/layout helpers (vertical Steps builder &
// Canvas auto-layout) and Desktop Spaces side-column label visibility regression.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const graph = await import("../src/workflowGraph.ts");

function makeNode(id, kind, extra = {}) {
  return {
    id,
    kind,
    label: extra.label ?? id,
    position: extra.position ?? { x: 0, y: 0 },
    config: extra.config ?? {},
    ...(extra.triggerKind ? { triggerKind: extra.triggerKind } : {}),
  };
}

test("flowFrom walks linear chains, condition/approval branches, and emits jump on diamond joins", () => {
  const nodes = [
    makeNode("t1", "trigger", { triggerKind: "manual" }),
    makeNode("c1", "condition"),
    makeNode("a_yes", "agent"),
    makeNode("a_no", "model"),
    makeNode("o_join", "output"),
    makeNode("orphan1", "agent"),
  ];
  const edges = [
    { id: "e1", from: "t1", to: "c1", branch: "default" },
    { id: "e2", from: "c1", to: "a_yes", branch: "yes" },
    { id: "e3", from: "c1", to: "a_no", branch: "no" },
    { id: "e4", from: "a_yes", to: "o_join", branch: "default" },
    { id: "e5", from: "a_no", to: "o_join", branch: "default" },
  ];

  const items = graph.flowFrom(nodes, edges, "t1");
  assert.equal(items.length, 2);
  assert.equal(items[0].type, "step");
  assert.equal(items[0].node.id, "t1");
  assert.equal(items[1].type, "branch");
  assert.equal(items[1].node.id, "c1");
  assert.equal(items[1].arms.length, 2);

  const [yesLane, noLane] = items[1].arms;
  assert.equal(yesLane.key, "yes");
  assert.deepEqual(
    yesLane.items.map((x) => (x.type === "step" ? x.node.id : `jump:${x.target.id}`)),
    ["a_yes", "o_join"],
  );
  assert.equal(noLane.key, "no");
  assert.deepEqual(
    noLane.items.map((x) => (x.type === "step" ? x.node.id : `jump:${x.target.id}`)),
    ["a_no", "jump:o_join"],
  );

  // orphanNodes should catch unconnected non-trigger steps only.
  assert.deepEqual(
    graph.orphanNodes(nodes, edges).map((n) => n.id),
    ["orphan1"],
  );
});

test("insertStepAfter splices a new step between connected nodes and into an empty branch lane", () => {
  const wf = {
    id: "wf1",
    name: "Test",
    enabled: true,
    nodes: [
      makeNode("t1", "trigger", { triggerKind: "manual", position: { x: 40, y: 120 } }),
      makeNode("c1", "condition", { position: { x: 400, y: 120 } }),
      makeNode("o1", "output", { position: { x: 760, y: 120 } }),
    ],
    edges: [
      { id: "e1", from: "t1", to: "c1", branch: "default" },
      { id: "e2", from: "c1", to: "o1", branch: "yes" },
    ],
  };

  // Splice an agent step between t1 and c1
  const fakeBots = [{ id: "bot_1", name: "Glory" }];
  const newAgent = graph.defaultWorkflowNode("agent", undefined, wf.nodes, fakeBots);
  const spliced = graph.insertStepAfter(wf, { afterId: "t1", branch: "default", node: newAgent });
  assert.equal(spliced.nodes.length, 4);
  assert.equal(newAgent.kind, "agent");
  assert.equal(newAgent.config.botId, "bot_1");
  assert.ok(spliced.edges.some((e) => e.from === "t1" && e.to === newAgent.id && e.branch === "default"));
  assert.ok(spliced.edges.some((e) => e.from === newAgent.id && e.to === "c1" && e.branch === "default"));
  assert.ok(!spliced.edges.some((e) => e.from === "t1" && e.to === "c1"));

  // Add a step onto c1's empty "no" branch
  const newOutput = graph.defaultWorkflowNode("output", undefined, spliced.nodes, fakeBots);
  const branched = graph.insertStepAfter(
    { ...wf, nodes: spliced.nodes, edges: spliced.edges },
    { afterId: "c1", branch: "no", node: newOutput },
  );
  assert.ok(
    branched.edges.some((e) => e.from === "c1" && e.to === newOutput.id && e.branch === "no"),
  );
});

test("removeStepBridge reconnects predecessor to successor when deleting a linear step", () => {
  const wf = {
    id: "wf2",
    name: "Bridge",
    enabled: true,
    nodes: [
      makeNode("t1", "trigger", { triggerKind: "manual" }),
      makeNode("a1", "agent"),
      makeNode("o1", "output"),
    ],
    edges: [
      { id: "e1", from: "t1", to: "a1", branch: "default" },
      { id: "e2", from: "a1", to: "o1", branch: "default" },
    ],
  };

  const after = graph.removeStepBridge(wf, "a1");
  assert.deepEqual(
    after.nodes.map((n) => n.id),
    ["t1", "o1"],
  );
  assert.equal(after.edges.length, 1);
  assert.equal(after.edges[0].from, "t1");
  assert.equal(after.edges[0].to, "o1");
  assert.equal(after.edges[0].branch, "default");
});

test("autoLayoutGraph separates nodes with tall measured heights so cards never overlap", () => {
  const nodes = [
    makeNode("t1", "trigger", { triggerKind: "github", label: "GitHub PR opened" }),
    makeNode("c1", "condition", { label: "Is external contributor?" }),
    makeNode("a1", "agent", { label: "Triage issue and suggest labels" }),
    makeNode("a2", "agent", { label: "Auto-approve internal chore PR" }),
    makeNode("o1", "output", { label: "Post review summary to GitHub" }),
  ];
  const edges = [
    { id: "e1", from: "t1", to: "c1", branch: "default" },
    { id: "e2", from: "c1", to: "a1", branch: "yes" },
    { id: "e3", from: "c1", to: "a2", branch: "no" },
    { id: "e4", from: "a1", to: "o1", branch: "default" },
    { id: "e5", from: "a2", to: "o1", branch: "default" },
  ];

  const measuredHeights = {
    t1: 150,
    c1: 165,
    a1: 210,
    a2: 190,
    o1: 140,
  };
  const laid = graph.autoLayoutGraph(nodes, edges, measuredHeights);
  const byId = new Map(laid.map((n) => [n.id, n]));

  // Horizontal columns must be strictly spaced by more than node width (256px)
  assert.ok(byId.get("c1").position.x - byId.get("t1").position.x >= graph.WORKFLOW_NODE_W + 60);
  assert.ok(byId.get("a1").position.x - byId.get("c1").position.x >= graph.WORKFLOW_NODE_W + 60);
  assert.ok(byId.get("o1").position.x - byId.get("a1").position.x >= graph.WORKFLOW_NODE_W + 60);

  // Two stacked nodes in the same column must never overlap vertically given their real heights
  const topNode = byId.get("a1").position.y <= byId.get("a2").position.y ? byId.get("a1") : byId.get("a2");
  const bottomNode = topNode.id === "a1" ? byId.get("a2") : byId.get("a1");
  assert.ok(
    bottomNode.position.y >= topNode.position.y + measuredHeights[topNode.id] + 24,
    `Expected vertical separation, got top=${topNode.position.y} (h=${measuredHeights[topNode.id]}), bottom=${bottomNode.position.y}`,
  );
});

test("Spaces side-column labels stay visible even when .shell has .collapsed (icon rail)", () => {
  const styleCss = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
  const redoCss = readFileSync(new URL("../src/redo.css", import.meta.url), "utf8");

  // style.css must scope the collapsed icon-rail sr-only hiding to `> aside`,
  // never globally matching `.shell.collapsed .nav-label` inside `.sidecol`.
  assert.doesNotMatch(
    styleCss,
    /\.shell\.collapsed\s+\.nav-label\b/,
    "style.css must not globally hide .nav-label under .shell.collapsed",
  );
  assert.match(styleCss, /\.shell\.collapsed\s*>\s*aside\s+\.nav-label\b/);

  // redo.css must explicitly render .sidecol .spacenav .nav-label as visible text.
  assert.match(redoCss, /\.sidecol\s+\.spacenav\s+\.nav-label\s*\{[\s\S]*?position:\s*static/);
  assert.match(redoCss, /\.sidecol\s+\.spacenav\s+\.nav-label\s*\{[\s\S]*?clip-path:\s*none/);
});

test("Workflows desktop UI exposes Steps/Canvas toggle, searchable switcher, and delete confirmation", () => {
  const workflowsTsx = readFileSync(new URL("../src/Workflows.tsx", import.meta.url), "utf8");
  const workflowsCss = readFileSync(new URL("../src/workflows.css", import.meta.url), "utf8");

  assert.match(workflowsTsx, /<WorkflowSwitcher\b/);
  assert.match(workflowsTsx, /<WorkflowStepsList\b/);
  assert.match(workflowsTsx, /ask\.ask\(/);
  assert.match(workflowsTsx, /\{ask\.node\}/);
  assert.match(workflowsCss, /\.content\s*>\s*\.page\.wf-page\s*\{[\s\S]*?max-width:\s*none/);
});
