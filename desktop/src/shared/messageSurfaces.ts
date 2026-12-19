import { legacyCard, type LegacyFrame } from "./legacyCard";
import type { TaskChatCard } from "./taskChatCard";
import { handoffContent } from "./handoff";
export { handoffPreview } from "./handoff";

// The native message row owns file links, media and scroll-anchored section folds.
export function taskSurface(id: string, card: TaskChatCard, recipient?: string, time?: string) {
  const people = recipient && recipient !== card.sender ? (card.sender ? `${card.sender} → ${recipient}` : `To ${recipient}`) : card.sender;
  const caption = [card.external && "External agent", people, card.sentAt || time].filter(Boolean).join(" · ");
  return messageSurface(`task-${card.taskId || id}`, card.title, card.label, caption, card.body ?? "", card);
}

export function incomingSurface(id: string, title: string, label: string, caption: string, text: string) {
  return messageSurface(`incoming-${id}`, title, label, caption, text);
}

function messageSurface(surfaceId: string, title: string, label: string, caption: string, text: string, card?: TaskChatCard) {
  const body = text || card?.sections.length ? handoffContent(text, card?.sections) : [];
  const children = [...(caption ? ["meta"] : []), ...(body.length ? ["handoffBody"] : [])];
  return {
    surfaceId, version: "1.0" as const,
    catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {},
    components: [
      { id: "root", component: "TaskCard", title, status: label, summary: card?.stage, child: children.length ? "content" : undefined },
      ...(children.length ? [{ id: "content", component: "Column", children }] : []),
      ...(caption ? [{ id: "meta", component: "Text", variant: "caption", text: caption }] : []),
      ...body,
    ],
  };
}

type WorkflowCard = Pick<Parameters<typeof legacyCard>[0], "id" | "title" | "blocks"> & {
  state: "open" | "dismissed" | "dispatched";
  needsYou: boolean;
  subtitle?: string;
  link?: { label: string; url: string };
  dispatch?: { label?: string; botName?: string; prompt: string };
  dispatchedChatId?: string;
  dispatchedBotName?: string;
};

type WorkflowOptions = {
  chatId: string;
  readOnly: boolean;
  openFrame: (frame: LegacyFrame) => void;
  act: (action: "dispatch" | "dismiss") => Promise<unknown>;
};

export function workflowSurface(card: WorkflowCard, options: WorkflowOptions) {
  const writable = card.state === "open" && !options.readOnly;
  const dispatch = card.dispatch?.prompt?.trim();
  const needsYou = card.needsYou && !!dispatch;
  const decision = writable && needsYou;
  const blocks: WorkflowCard["blocks"] = [];
  if (card.state === "open") {
    const label = needsYou ? "Needs your direction" : "No input needed";
    blocks.push({ type: "badges", items: [{ label, tone: needsYou ? "accent" : "positive" }] });
  }
  if (card.subtitle) blocks.push({ type: "markdown", text: card.subtitle });
  blocks.push(...card.blocks);
  const unavailable = () => { throw new Error("This card action is no longer available."); };
  const legacy = legacyCard({ id: `workflow-${card.id}`, title: decision ? "" : card.title, blocks, replies: [] }, unavailable, options.openFrame);
  const surface = {
    ...legacy.surface, state: card.state, dispatchedChatId: card.dispatchedChatId,
    dispatchedBotName: card.dispatchedBotName || card.dispatch?.botName,
  };
  const [root, column] = surface.components;
  const children = column.children;
  if (!Array.isArray(children)) throw new Error("Missing workflow card content.");
  const button = (id: string, text: string, variant = "default", action: object = { event: { name: id } }) => {
    surface.components.push({ id, component: "Button", child: `${id}_label`, variant, action }, { id: `${id}_label`, component: "Text", text });
    children.push(id);
  };
  if (card.link?.url) button("link", card.link.label || "View comment", "borderless", { functionCall: { "@call": "openUrl", args: { url: card.link.url } } });
  const dispatchLabel = card.dispatch?.label?.trim() || (card.dispatch?.botName ? `Dispatch to ${card.dispatch.botName}` : "Dispatch");
  if (decision) {
    surface.components[0] = {
      ...root, component: "ApprovalCard", title: card.title, status: "pending",
      ...(dispatch ? { approveLabel: dispatchLabel, approveAction: { event: { name: "dispatch" } } } : {}),
      rejectLabel: "Dismiss", rejectAction: { event: { name: "dismiss" } },
    };
  } else if (writable) {
    if (dispatch) button("dispatch", dispatchLabel, "primary");
    button("dismiss", "Dismiss");
  } else if (card.state === "open") {
    surface.components.push({ id: "restricted", component: "Text", variant: "caption", text: "Only the host owner can dispatch or dismiss this card." });
    children.push("restricted");
  }

  // Local projections have no chat.a2uiAction authority. Only the original card ID goes to the host.
  return {
    surface,
    async onAction(chatId: string, payload: { surfaceId: string; sourceComponentId: string; name: string }) {
      if (chatId !== options.chatId || payload.surfaceId !== surface.surfaceId) return unavailable();
      const { sourceComponentId: source, name } = payload;
      if (name === "open_frame") return legacy.onAction(chatId, payload);
      if (writable && dispatch && name === "dispatch" && source === (decision ? "root:approve" : name)) return options.act(name);
      if (writable && name === "dismiss" && source === (decision ? "root:reject" : name)) return options.act(name);
      return unavailable();
    },
  };
}
