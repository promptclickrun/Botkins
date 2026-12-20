import { cardTarget } from "./shared/projectCoordinator";
import { projectHistory, projectSurface } from "./shared/statusSurface";
import { HandoffBody } from "./HandoffBody";
import type { ChatFiles } from "./ChatFileLink";
import A2uiSurface from "./A2uiSurface";
import type { Bot, ProjectCard } from "./types";

export function ProjectResultCard({ id, card, bots, openChat, openTask, files, onToggle }: {
  files?: ChatFiles;
  onToggle?: () => void;
  id: string;
  card: ProjectCard;
  bots: Bot[];
  openChat?: (id: string) => void;
  openTask?: (id: string) => void;
}) {
  const target = cardTarget(card);
  const surface = projectSurface(card, id => bots.find(bot => bot.id === id)?.name);
  return <div id={id} className="project-result-card handoff-card">
    <A2uiSurface chatId={card.chatId ?? ""} surface={surface} localContent={{ id: "handoffBody", children:
      <HandoffBody key={card.seq ?? card.at} text={card.summary ?? ""} history={projectHistory(card)} files={files} onToggle={onToggle} /> }} />
    {target && ("chatId" in target ? openChat && <button type="button" onClick={() => openChat(target.chatId)}>Open chat</button>
      : openTask && <button type="button" onClick={() => openTask(target.taskId)}>{card.kind === "epic" ? "Open Epic" : "Open task"}</button>)}
  </div>;
}
