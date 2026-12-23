import { cardBadge, cardCaption, cardTrail, trailTime, type ProjectCard } from "./projectCoordinator";
import { handoffCut, handoffPreview } from "./handoff";

type Status = {
  id: string;
  title: string;
  caption?: string;
  badge?: ReturnType<typeof cardBadge>;
  bot?: { id: string; name: string };
  summary?: string;
  history?: string;
  error?: string;
  compact?: boolean;
};

export function statusSurface({ id, title, caption, badge, bot, summary, history, error, compact }: Status) {
  const preview = compact && summary ? handoffPreview(summary) : undefined;
  const cut = preview && summary ? handoffCut(summary, preview) : 0;
  const fold = compact && (!!preview || !!history);
  const content = [
    ...(bot ? [{ id: "bot", component: "BotAvatar", botId: bot.id, name: bot.name, size: "sm", animated: false }] : []),
    { id: "title", component: "Text", variant: "h3", text: title },
    ...(caption ? [{ id: "caption", component: "Text", variant: "caption", text: caption }] : []),
    ...(badge ? [{ id: "status", component: "Badge", label: badge.label, tone: badge.tone }] : []),
  ];
  const description = [
    ...(summary ? [{ id: "summary", component: "Text", text: preview ?? summary }] : []),
    ...(fold ? [{ id: "more", component: "Collapsible", label: "Show details", expandedLabel: "Hide details", defaultOpen: false, child: "details" }] : []),
    ...(error ? [{ id: "error", component: "Text", text: error }] : []),
  ];
  const extra = [
    ...(preview && summary ? [{ id: "rest", component: "Text", text: summary.slice(cut) }] : []),
    ...(history ? [{ id: "history", component: "Text", variant: "caption", text: history }] : []),
  ];
  const slot = compact && description.length ? [{ id: "handoffBody", component: "Column", children: description.map(item => item.id) }] : [];
  return { surfaceId: id, version: "1.0" as const, catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {}, components: [
    { id: "root", component: "Card", child: "body" },
    { id: "body", component: "Column", children: [...content, ...(slot.length ? slot : description), ...(fold ? [] : extra)].map(item => item.id) },
    ...content, ...slot, ...description,
    ...(fold ? [{ id: "details", component: "Column", children: extra.map(item => item.id) }] : []), ...extra,
  ] };
}

export function projectHistory(card: ProjectCard) {
  return cardTrail(card).map(item => `${item.label} ${trailTime(item.at)}`).join(" · ");
}

export function projectSurface(card: ProjectCard, name: (id: string) => string | undefined) {
  const bot = card.botId && name(card.botId);
  const history = projectHistory(card);
  return statusSurface({ id: `project-${card.key ?? card.taskId ?? card.chatId ?? card.at}`, title: card.title, compact: true,
    caption: [cardCaption(card, name), card.branch, card.at && trailTime(card.at)].filter(Boolean).join(" · "), summary: card.summary, badge: cardBadge(card),
    ...(card.botId && bot && { bot: { id: card.botId, name: bot } }), ...(history && { history: `History: ${history}` }) });
}

/** A server's name that says nothing its tool's title doesn't ("BraveSearch" under "Brave Web Search"). */
export function repeatsName(server: string, title: string) {
  const words = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[\s\-_.:/()]+/).filter(Boolean);
  const said = words(title);
  const named = words(server).filter((word) => word !== "mcp" && word !== "server");
  return named.every((word) => said.includes(word)) || named.join("") === said.join("");
}
export function appSurface(card: { id: string; server: string; tool: string; title?: string; summary?: string }, failed = false) {
  // Saved summaries are clipped model output, not display copy. This also covers cards from older hosts.
  const title = card.title || card.tool;
  const caption = repeatsName(card.server, title) ? undefined : card.server;
  return statusSurface({ id: `app-${card.id}`, title, caption,
    ...(failed && { badge: { label: "View unavailable", tone: "warning" } }) });
}
