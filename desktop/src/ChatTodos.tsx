import { ListChecks, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { todoProgress } from "../desktop/link/session-todos";
import { TaskDrawer } from "./ChatActivity";
import type { Todo } from "./types";
import "./chat-todos.css";

type Plan = { todos: Todo[]; id: string };

export function TodoControl({ todos, id, open, toggle }: Plan & { open: boolean; toggle: () => void }) {
  const { fraction, spoken, failed, blocked } = todoProgress(todos);
  return <button type="button" className="chat-todos" data-issue={failed ? "failed" : blocked ? "blocked" : undefined}
    aria-label={spoken} title={spoken} aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle}>
    <ListChecks size={18} aria-hidden="true" /><span>Todos</span><bdi dir="ltr">{fraction}</bdi>
  </button>;
}

export function TodoPanel({ todos, id, close, transfer }: Plan & { close: () => void; transfer?: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const panel = ref.current!;
    const parent = panel.parentElement!;
    const trigger = document.activeElement;
    // Measure the conversation, not the window. Inbox and nested Studio chats can be much narrower.
    const fit = () => {
      const modal = parent.clientWidth < 760 || parent.classList.contains("with-side");
      if (panel.open && panel.matches(":modal") === modal) return;
      if (panel.open) panel.close();
      if (modal) panel.showModal();
      else panel.show();
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(parent);
    return () => {
      observer.disconnect();
      const restore = panel.contains(document.activeElement);
      panel.close();
      if (!restore) return;
      // If the header shortcut retired while open, the completed list now lives in Chat options.
      const target = trigger instanceof HTMLElement && trigger.isConnected && trigger !== document.body
        ? trigger : parent.querySelector<HTMLElement>(":scope > .chat-main .chathead-tools .chathead-menu > button");
      target?.focus({ preventScroll: true });
    };
  }, []);
  const { fraction } = todoProgress(todos);
  return <dialog ref={ref} id={id} className="chat-todo-panel" aria-label="Todos"
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
    <header><strong>Todos <bdi dir="ltr">{fraction}</bdi></strong>
      <button type="button" className="btn quiet" aria-label="Close Todos" onClick={close}><X size={18} aria-hidden="true" /></button>
    </header>
    <TaskDrawer todos={todos} transfer={transfer} />
  </dialog>;
}
