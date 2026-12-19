import { useState } from "react";
import A2uiSurface from "./A2uiSurface";
import { HandoffBody } from "./HandoffBody";
import { handoffPreview, taskSurface } from "./shared/messageSurfaces";
import type { ChatFiles } from "./ChatFileLink";
import { RichText } from "./RichText";
import type { TaskChatCard } from "./shared/taskChatCard";

type Props = { card: TaskChatCard; recipient?: string; time?: number; files?: ChatFiles; onToggle: () => void };

function TaskSection({ section, files, onToggle, primary, plain }: Pick<Props, "files" | "onToggle"> & { section: TaskChatCard["sections"][number]; primary: boolean; plain?: boolean }) {
  const preview = handoffPreview(section.text);
  const [open, setOpen] = useState(!!section.open && !preview);
  return (
    <>
    {primary && !open && preview && <div className="handoff-text">{preview}</div>}
    <details open={open} onToggle={event => {
      if (event.currentTarget.open === open) return;
      setOpen(event.currentTarget.open);
      onToggle();
    }}>
      <summary>{section.title}</summary>
      {open && (plain ? <span className="handoff-plain">{section.text}</span> : <RichText text={section.text} files={files} />)}
    </details>
    </>
  );
}

export function TaskMessageCard({ card, recipient, time, files, onToggle }: Props) {
  const stamp = time ? new Date(time).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : undefined;
  const body = <>
    {card.body && <HandoffBody text={card.body} files={files} onToggle={onToggle} plain={card.external} security={card.security} />}
    {card.sections.map((section, i) => <TaskSection key={i} section={section} files={files} onToggle={onToggle}
      primary={!card.body && i === 0 && (!!section.open || section.title === "Task details")} plain={card.external} />)}
  </>;
  return (
    <section className="task-message-card handoff-card">
      <A2uiSurface chatId="" readOnly surface={taskSurface(String(time ?? card.title), card, recipient, stamp)}
        localContent={{ id: "handoffBody", children: body }} />
    </section>
  );
}
