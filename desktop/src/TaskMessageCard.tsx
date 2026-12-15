import { useState } from "react";
import A2uiSurface from "./A2uiSurface";
import { taskSurface } from "./shared/messageSurfaces";
import type { ChatFiles } from "./ChatFileLink";
import { RichText } from "./RichText";
import type { TaskChatCard } from "./shared/taskChatCard";

type Props = { card: TaskChatCard; recipient: string; time?: number; files?: ChatFiles; onToggle: () => void };

function TaskSection({ section, files, onToggle }: Pick<Props, "files" | "onToggle"> & { section: TaskChatCard["sections"][number] }) {
  const [open, setOpen] = useState(!!section.open);
  return (
    <details open={open} onToggle={event => {
      if (event.currentTarget.open === open) return;
      setOpen(event.currentTarget.open);
      onToggle();
    }}>
      <summary>{section.title}</summary>
      {open && <RichText text={section.text} files={files} />}
    </details>
  );
}

export function TaskMessageCard({ card, recipient, time, files, onToggle }: Props) {
  const stamp = time ? new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : undefined;
  return (
    <section className="task-message-card">
      <A2uiSurface chatId="" readOnly surface={taskSurface(String(time ?? card.title), card, recipient, stamp)} />
      {card.body && <RichText text={card.body} files={files} />}
      {card.sections.map((section, i) => <TaskSection key={i} section={section} files={files} onToggle={onToggle} />)}
    </section>
  );
}
