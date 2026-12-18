import { formatDeadlineLabel } from "./feedRanking";

/** Only labels cross the Link. The computer resolves each choice against the recipient's original run. */
export type ProactiveAlert = {
  runId: string;
  deadlineAt?: number;
  offer?: string;
  alternative?: string;
  chosen?: "take" | "later";
  selected?: "alternative";
};
export type ProactiveAction = "take" | "alternative" | "later";

export function alertText(text: string) {
  const [title, ...body] = text.trim().split("\n");
  return { title: title.replace(/^[#>\s]+/, "").replace(/\*\*|__/g, "").trim() || title.trim(), body: body.join("\n").trim() };
}

type Recommendation = {
  alert: ProactiveAlert;
  title: string;
  body: string;
  deadlineAt?: number;
  canReply: boolean;
  sent?: ProactiveAction;
  act: (choice: ProactiveAction) => Promise<void>;
};

/** A local A2UI projection like workflowSurface. The native frame keeps the reply row beside the fixed controls. */
export function proactiveSurface({ alert, title, body, deadlineAt = alert.deadlineAt, canReply, sent, act }: Recommendation) {
  const surfaceId = `proactive-${alert.runId}`;
  const date = deadlineAt && Number.isFinite(deadlineAt) && deadlineAt > 0 && deadlineAt <= 8.64e15 ? new Date(deadlineAt) : null;
  const deadline = date && formatDeadlineLabel(date.getTime());
  const stamp = date && {
    month: date.toLocaleDateString(undefined, { month: "short" }).toLocaleUpperCase(),
    day: date.toLocaleDateString(undefined, { day: "numeric" }),
    label: date.toLocaleDateString(undefined, { dateStyle: "long" }),
  };
  const chosen = alert.chosen === "take" ? alert.selected ?? "take" : alert.chosen ?? sent;
  const replies: { id: "take" | "alternative"; label: string }[] = [];
  if (canReply && !chosen && alert.offer) {
    replies.push({ id: "take", label: alert.offer });
    if (alert.alternative) replies.push({ id: "alternative", label: alert.alternative });
  }
  const surface = {
    surfaceId, version: "1.0" as const, catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {},
    components: [
      { id: "root", component: "Card", child: "content" },
      { id: "content", component: "Column", children: ["heading", ...(body ? ["body"] : []), ...(replies.length ? ["replies"] : [])] },
      { id: "heading", component: "Column", children: deadline ? ["title", "deadline"] : ["title"] },
      { id: "title", component: "Text", variant: "h3", text: title },
      ...(deadline ? [{ id: "deadline", component: "Text", variant: "caption", text: deadline.label }] : []),
      ...(body ? [{ id: "body", component: "Text", text: body }] : []),
      ...(replies.length ? [{ id: "replies", component: "Row", children: replies.map(reply => reply.id) }] : []),
      ...replies.flatMap(({ id, label }) => [
        { id, component: "Button", child: `${id}_label`, variant: id === "take" ? "primary" : "default", action: { event: { name: id } } },
        { id: `${id}_label`, component: "Text", text: label },
      ]),
    ],
  };
  return {
    surface, stamp, replies, chosen,
    selected: chosen === "alternative" ? alert.alternative : alert.offer,
    async onAction(_chatId: string, event: { surfaceId: string; sourceComponentId: string; name: string }) {
      const reply = replies.find(({ id }) => event.sourceComponentId === id && event.name === id);
      if (event.surfaceId !== surfaceId || !reply) throw new Error("This recommendation is no longer available.");
      await act(reply.id);
    },
  };
}
