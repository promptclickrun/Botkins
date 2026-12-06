// A result card in a project chat ("project-coordinator-v1", desktop/coordinator.mjs): a thread the coordinator or the
// person started, or a project task that finished, failed or came to review. It opens the thread or the task.
import { ChevronRight, GitBranch, KanbanSquare, MessagesSquare } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { cardBadge, cardCaption, cardTarget } from "./shared/projectCoordinator";
import type { Bot, ProjectCard } from "./types";

export function ProjectResultCard({ id, card, bots, openChat, openTask }: { id: string; card: ProjectCard; bots: Bot[]; openChat?: (id: string) => void; openTask?: (id: string) => void }) {
  const bot = card.botId ? bots.find((b) => b.id === card.botId) : undefined;
  const badge = cardBadge(card);
  const target = cardTarget(card);
  const open = !target ? undefined : "chatId" in target ? (openChat ? () => openChat(target.chatId) : undefined) : openTask ? () => openTask(target.taskId) : undefined;
  const body = (
    <>
      <span className="prc-head">
        {bot ? <BotAvatar bot={bot} size={22} animated={false} /> : <span className="prc-icon" aria-hidden="true">{card.kind === "thread" ? <MessagesSquare size={16} /> : <KanbanSquare size={16} />}</span>}
        <span className="prc-title">{card.title}</span>
        <span className={"prc-badge " + badge.tone}>{badge.label}</span>
        {open && <ChevronRight size={15} aria-hidden="true" className="prc-chevron" />}
      </span>
      <span className="prc-caption">
        {cardCaption(card, (botId) => bots.find((b) => b.id === botId)?.name)}
        {card.branch && (
          <span className="prc-branch">
            <GitBranch size={12} aria-hidden="true" />
            {card.branch}
          </span>
        )}
      </span>
      {card.summary && <span className="prc-summary">{card.summary}</span>}
    </>
  );
  return (
    <div id={id} className="project-result-card" role="note" aria-label={badge.label + ": " + card.title}>
      {open ? (
        <button type="button" className="prc-body" onClick={open}>
          {body}
        </button>
      ) : (
        <div className="prc-body">{body}</div>
      )}
    </div>
  );
}
