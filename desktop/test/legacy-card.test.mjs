import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hasUnsupportedA2uiComponent, validateA2uiComponent, validateSurfaceTree } from "../desktop/link/a2ui.mjs";
import { legacyCard, panelSurface, quickReplies } from "../src/shared/legacyCard.ts";

test("informational panel blocks render without a nested card, chat event or old chart renderer", () => {
  const surface = panelSurface({ type: "bars", label: "Calls", items: [{ label: "Today", value: 2 }] });
  assert.deepEqual(surface.components.map(c => c.component), ["Column", "Chart"]);
  assert.deepEqual(surface.components[0].children, [surface.components[1].id]);
  for (const file of ["../src/Today.tsx", "../../mobile/src/ui/Blocks.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /surface=\{panelSurface\(block\)\}/);
    assert.doesNotMatch(source, /case "(?:metric|list|table|bars|line|badges|progress)":/);
  }
});

test("render_card history becomes catalog components without rewriting saved blocks or mounting HTML", async () => {
  const frame = { type: "html", frame: "saved-frame", height: 210 };
  const card = {
    id: "history", title: "Report", replies: ["Continue"], blocks: [
      { type: "markdown", text: "See [details](https://example.org/report)" },
      { type: "metric", label: "Total", value: "12", note: "Today" },
      { type: "list", items: ["One", "Two"] },
      { type: "badges", items: [{ label: "Blocked", tone: "warning" }] },
      { type: "progress", label: "Complete", value: 3, max: 4, note: "One left" },
      { type: "bars", label: "Hours", items: [{ label: "First", value: 7 }] },
      { type: "line", label: "Trend", labels: ["A", "B"], series: [{ name: "Work", values: [4, 5] }] },
      { type: "table", columns: ["Owner"], rows: [["Alex"]] },
      frame, { type: "future", detail: "Read this" },
    ],
  };
  const saved = structuredClone(card);
  const events = [];
  const { surface, onAction } = legacyCard(card, text => events.push(text), view => events.push(view));
  assert.deepEqual(card, saved);
  assert.deepEqual(events, []);
  assert.equal(hasUnsupportedA2uiComponent(surface), false);
  const { components, surfaceId } = surface;
  components.forEach((component, i) => validateA2uiComponent(component, i, { surfaceCatalogId: surface.catalogId }));
  const byId = new Map(components.map(c => [c.id, c]));
  const content = byId.get(byId.get("root").child).children.map(id => byId.get(id));
  assert.deepEqual(content.map(c => c.component), ["Text", "Text", "Button", "Metric", "Text", "Text", "Badge", "Progress", "Chart", "Chart", "Table", "Button", "Text", "Button"]);
  assert.equal(content[2].action.functionCall.args.url, "https://example.org/report");
  assert.equal(content[6].tone, "warning");
  assert.equal(content[7].valueLabel, "75%");
  assert.deepEqual(content[9].series, card.blocks[6].series);
  assert.deepEqual(content[10].rows, [["Alex"]]);
  assert.equal(byId.get(content[11].child).text, "Open preview");
  assert.equal(content[11].variant, "primary");
  assert.match(content[12].text, /Read this/);
  await onAction("chat", { surfaceId, sourceComponentId: content[11].id });
  await onAction("chat", { surfaceId, sourceComponentId: content[13].id });
  assert.deepEqual(events, [frame, "Continue"]);
});

test("duplicate quick reply labels still route to the correct local prompt", async () => {
  const sent = [];
  const { surface, onAction } = quickReplies("run", [{ label: "Yes", prompt: "A" }, { label: "Yes", prompt: "B" }], text => sent.push(text));
  const sourceComponentId = surface.components.filter(c => c.component === "Button")[1].id;
  await assert.rejects(onAction("chat", { surfaceId: "stale", sourceComponentId }), /no longer available/);
  await onAction("chat", { surfaceId: surface.surfaceId, sourceComponentId });
  assert.deepEqual(sent, ["B"]);
});

test("Studio, boards and persistent panels cannot bypass the catalog for tables or prose", () => {
  for (const file of ["../src/Board.tsx", "../src/SidePane.tsx", "../src/Today.tsx", "../src/GoalWorkspace.tsx", "../../mobile/src/features/today/GoalWorkspace.tsx", "../../mobile/src/features/today/Today.tsx", "../../mobile/src/ui/Blocks.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /surface=\{panel(?:Surface|Text)\(/, file);
    assert.doesNotMatch(source, /<table\b|<(?:Markdown|RichText) text=\{(?:item\.body|goal\.body|block\.text)\}/, file);
  }
});

test("non-chat decision routes keep the exact request panel and do not reintroduce Review counters", () => {
  for (const file of ["Tasks", "WorkBar", "face/FaceAttention"]) {
    const source = readFileSync(new URL(`../src/${file}.tsx`, import.meta.url), "utf8");
    assert.match(source, /<RequestPanel\b/, file);
    assert.doesNotMatch(source, /`Review \$\{(?:needs|decisions|requests|rows)\.length\}/, file);
  }
  for (const file of ["../src/desk/StudioReview", "../src/TaskDrawer", "../src/WorkflowInspector",
    ...["work/TasksPage", "work/TaskEditor", "work/TeamWork", "home/NeedsYou", "home/InboxUpdates"].map(name => `../../mobile/src/features/${name}`)]) {
    const source = readFileSync(new URL(`${file}.tsx`, import.meta.url), "utf8");
    assert.match(source, /<A2uiSurface\b/, file);
    assert.doesNotMatch(source, /<dialog\b[^>]*studio-review|`Review \$\{needs\.length\}/, file);
  }
});

test("both chat clients route history and suggestions through A2UI without a legacy Review row", () => {
  for (const file of ["../src/TaskPipeline.tsx", "../../mobile/src/features/work/TaskPipeline.tsx", "../src/ChatActivity.tsx", "../../mobile/src/features/chat/Messages.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /statusSurface\(/, file);
    assert.doesNotMatch(source, /!rich\s*\?\s*<T\b|rich\s*&&\s*latest\s*&&/, file);
  }
  for (const file of ["../src/A2uiSurface.tsx", "../../mobile/src/features/chat/A2uiSurface.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /stagedDecision\s*\(|if\s*\(\s*!rich\b/, file);
  }
  for (const file of ["ConnectCard", "McpAppCard", "WidgetPreview", "ProjectResultCard", "TaskMessageCard", "WorkflowActionCard"]) {
    const folder = file === "ProjectResultCard" ? "projects" : "chat";
    for (const path of [`../src/${file}.tsx`, `../../mobile/src/features/${folder}/${file}.tsx`]) {
      const source = readFileSync(new URL(path, import.meta.url), "utf8");
      assert.match(source, /<A2uiSurface\b/, path);
      assert.doesNotMatch(source, /<Blocks?\b|<InlineCard\b|from ["']\.\/Today["']/, path);
    }
  }
  for (const file of ["../src/FrostSheet.tsx", "../../mobile/src/ui/Decision.tsx", "../../mobile/src/features/chat/ChatScreen.tsx", "../../mobile/src/features/home/Home.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /(?:action|label)\s*=\s*"Review"|>Review<|`Review \(\$\{requests/);
  }
  for (const file of ["../src/ChatActivity.tsx", "../../mobile/src/features/chat/Messages.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /<A2uiSurface [^>]*legacyCard\(/);
    assert.match(source, /<A2uiSurface [^>]*quickReplies\(/);
    const route = source.slice(source.indexOf("{run.cards?.map"), source.indexOf("run.options?.length"));
    assert.match(route, /<HistoryCard /);
    assert.doesNotMatch(route, /<Blocks?\b|ReviewSheet|"Review"/);
    assert.doesNotMatch(source, /import \{ Block \} from "\.\/Today"|import \{ [^}]*\bBlocks\b[^}]*\} from "@\/ui"/);
  }
});

test("local history projections pass v1.0 ComponentId and tree validation with odd card IDs", () => {
  const odd = "a b-c:d/é";
  const surfaces = [
    legacyCard({ id: odd, title: "T", replies: ["Go"], blocks: [{ type: "markdown", text: "[x](https://example.org)" }, { type: "html", frame: "f", height: 1 }] }, () => {}, () => {}).surface,
    quickReplies(odd, [{ label: "Yes", prompt: "A", description: "first" }], () => {}).surface,
    panelSurface({ type: "list", items: ["a", "b"] }),
  ];
  assert.deepEqual(surfaces.map(s => s.surfaceId.slice(0, 8)), ["card-a b", "options-", "card-pan"]);
  for (const surface of surfaces) {
    surface.components.forEach((component, i) => validateA2uiComponent(component, i, { surfaceCatalogId: surface.catalogId }));
    assert.deepEqual(validateSurfaceTree(surface).errors, [], surface.surfaceId);
  }
});
