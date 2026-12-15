import { useState } from "react";
import { CircleCheck, ClipboardList, MessageSquareReply } from "lucide-react";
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
  const Icon = card.warning ? MessageSquareReply : card.label === "Completed" ? CircleCheck : ClipboardList;
  const people = card.sender ? (card.sender === recipient ? recipient : `${card.sender} → ${recipient}`) : `To ${recipient}`;
  return (
    <section className="task-message-card">
      <div className="task-message-meta">
        <strong><Icon size={15} aria-hidden /> {card.label}</strong>
        <span>{people}{time ? ` · ${new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : ""}</span>
      </div>
      <h3>{card.title}</h3>
      {card.stage && <div className="task-message-stage">{card.stage}</div>}
      {card.body && <RichText text={card.body} files={files} />}
      {card.sections.map((section, i) => <TaskSection key={i} section={section} files={files} onToggle={onToggle} />)}
    </section>
  );
}
