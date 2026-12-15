export type LegacyFrame = { type: "html"; frame: string; height: number };
type Block =
  | LegacyFrame
  | { type: "markdown"; text: string }
  | { type: "list"; items: string[] }
  | { type: "metric"; label: string; value: string; note?: string }
  | { type: "progress"; label: string; value: number; max: number; note?: string }
  | { type: "table"; columns: string[]; rows: string[][] }
  | { type: "bars"; label: string; items: { label: string; value: number }[] }
  | { type: "line"; label: string; labels: string[]; series: { name: string; values: number[] }[] }
  | { type: "badges"; items: { label: string; tone: string }[] };
type Choice = { label: string; prompt: string; description?: string };
type Card = { id: string; title: string; blocks: Block[]; replies: string[] };
type Component = { id: string; component: string; [key: string]: unknown };

export function legacyCard(card: Card, reply: (prompt: string) => void, openFrame: (frame: LegacyFrame) => void) {
  return localSurface(`card-${card.id}`, card.replies.map(label => ({ label, prompt: label })), reply, { ...card, openFrame });
}

export function quickReplies(id: string, choices: Choice[], reply: (prompt: string) => void) {
  return localSurface(`options-${id}`, choices, reply);
}

/** A panel supplies its own frame and title. It cannot submit chat actions. */
export function panelText(text: string, variant: "h3" | "body" | "caption") {
  return { surfaceId: `panel-${variant}`, version: "1.0" as const, catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {},
    components: [{ id: "root", component: "Text", text, variant }] };
}

export function panelSurface(block: Exclude<Block, LegacyFrame>) {
  if (block.type === "markdown") return panelText(block.text, "body");
  const unsupported = () => { throw new Error("A panel block cannot respond in a chat."); };
  const { surface } = legacyCard({ id: "panel", title: "", blocks: [block], replies: [] }, unsupported, unsupported);
  const [, column, ...children] = surface.components;
  return { ...surface, components: [{ ...column, id: "root" }, ...children] };
}

/** History has no host-side surface. Keep its actions local and resolve by source, never by label. */
function localSurface(surfaceId: string, choices: Choice[], reply: (prompt: string) => void, card?: Card & { openFrame: (frame: LegacyFrame) => void }) {
  const children: string[] = [];
  const components: Component[] = [
    { id: "root", component: "Card", child: "body" },
    { id: "body", component: "Column", children },
  ];
  const actions = new Map<string, () => void>();
  function add(component: string, fields: Record<string, unknown>) {
    const id = `item-${children.length}`;
    components.push({ id, component, ...fields });
    children.push(id);
    return id;
  }
  function button(label: string, action: object, variant: "borderless" | "primary" | "default") {
    const child = `label-${children.length}`;
    components.push({ id: child, component: "Text", text: label });
    return add("Button", { child, variant, action });
  }
  if (card?.title) add("Text", { text: card.title, variant: "h3" });
  if (card) for (const block of card.blocks) {
    switch (block?.type) {
      case "markdown": {
        const links: { label: string; url: string }[] = [];
        const text = block.text.replace(/\[([^\]\n[]+)\]\((https?:\/\/[^\s()]+)\)/g, (_, label: string, url: string) => {
          links.push({ label, url });
          return label;
        });
        add("Text", { text });
        for (const { label, url } of links) button(label, { functionCall: { "@call": "openUrl", args: { url } } }, "borderless");
        break;
      }
      case "list":
        for (const item of block.items) add("Text", { text: `• ${item}` });
        break;
      case "metric":
        add("Metric", { label: block.label, value: block.value, note: block.note });
        break;
      case "progress": {
        const percent = block.max > 0 ? Math.round(100 * Math.max(0, Math.min(1, block.value / block.max))) : 0;
        add("Progress", { label: block.label, value: block.value, max: block.max, note: block.note, valueLabel: `${percent}%` });
        break;
      }
      case "badges":
        for (const { label, tone } of block.items) add("Badge", { label, tone });
        break;
      case "table":
        add("Table", { columns: block.columns, rows: block.rows });
        break;
      case "bars":
        add("Chart", { kind: "bar", title: block.label, items: block.items });
        break;
      case "line":
        add("Chart", { kind: "line", title: block.label, labels: block.labels, series: block.series });
        break;
      case "html": {
        if (!children.length) add("Text", { text: "Chat card", variant: "h3" });
        const id = button("Open preview", { event: { name: "open_frame" } }, "primary");
        actions.set(id, () => card.openFrame(block));
        break;
      }
      default:
        add("Text", { text: `Unsupported block: ${JSON.stringify(block)}` });
    }
  }
  for (const { label, description, prompt } of choices) {
    if (description) add("Text", { text: description, variant: "caption" });
    const id = button(label, { event: { name: "quick_reply" } }, "default");
    actions.set(id, () => reply(prompt));
  }
  if (!children.length) add("Text", { text: "Empty card" });
  const surface = {
    surfaceId, version: "1.0" as const,
    catalogId: "https://botkins.app/a2ui/catalog/v1.json", components, dataModel: {},
  };
  return {
    surface,
    async onAction(_chatId: string, payload: { sourceComponentId: string; surfaceId: string }) {
      const action = actions.get(payload.sourceComponentId);
      if (!action || payload.surfaceId !== surface.surfaceId) throw new Error("This card action is no longer available.");
      action();
    },
  };
}
