import { cardBadge, cardCaption, cardTrail, trailTime, type ProjectCard } from "./projectCoordinator";

type Status = {
  id: string;
  title: string;
  caption?: string;
  badge?: ReturnType<typeof cardBadge>;
  bot?: { id: string; name: string };
  summary?: string;
  history?: string;
  error?: string;
};

export function statusSurface({ id, title, caption, badge, bot, summary, history, error }: Status) {
  const content = [
    ...(bot ? [{ id: "bot", component: "BotAvatar", botId: bot.id, name: bot.name, size: "sm", animated: false }] : []),
    { id: "title", component: "Text", variant: "h3", text: title },
    ...(caption ? [{ id: "caption", component: "Text", variant: "caption", text: caption }] : []),
    ...(badge ? [{ id: "status", component: "Badge", label: badge.label, tone: badge.tone }] : []),
    ...(summary ? [{ id: "summary", component: "Text", text: summary }] : []),
    ...(history ? [{ id: "history", component: "Text", variant: "caption", text: history }] : []),
    ...(error ? [{ id: "error", component: "Text", text: error }] : []),
  ];
  return { surfaceId: id, version: "1.0" as const, catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {}, components: [
    { id: "root", component: "Card", child: "body" },
    { id: "body", component: "Column", children: content.map(item => item.id) }, ...content,
  ] };
}

export function projectSurface(card: ProjectCard, name: (id: string) => string | undefined) {
  const bot = card.botId && name(card.botId);
  const history = cardTrail(card).map(item => `${item.label} ${trailTime(item.at)}`).join(" · ");
  return statusSurface({ id: `project-${card.key ?? card.taskId ?? card.chatId ?? card.at}`, title: card.title,
    caption: [cardCaption(card, name), card.branch].filter(Boolean).join(" · "), summary: card.summary, badge: cardBadge(card),
    ...(card.botId && bot && { bot: { id: card.botId, name: bot } }), ...(history && { history: `History: ${history}` }) });
}

export function appSurface(card: { id: string; server: string; tool: string; title?: string; summary?: string }, failed = false) {
  return statusSurface({ id: `app-${card.id}`, title: card.title || card.tool, caption: card.server, summary: card.summary,
    ...(failed && { badge: { label: "View unavailable", tone: "warning" } }) });
}
