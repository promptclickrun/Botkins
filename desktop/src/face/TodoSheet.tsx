// The person's own to-dos and their reminders, which Inbox used to hold. They belong to no bot, so the
// primary bot's profile opens them, and so does a to-do's reminder.
import { Plus } from "lucide-react";
import { useState } from "react";
import { FrostSheet } from "../FrostSheet";
import { InboxTodos } from "../InboxTodos";
import type { State } from "../types";
import "./faceAttention.css";

export default function TodoSheet({ state, close }: { state: State; close: () => void }) {
  const [newItem, create] = useState(0);
  return (
    <FrostSheet title="My to-dos" close={close}>
      <div className="face-todo-sheet">
        <InboxTodos state={state} newItem={newItem} />
        <h2 className="face-todo-none">My to-dos</h2>
        <p className="face-todo-none">Your to-dos and their reminders show here.</p>
        <button type="button" className="btn primary" onClick={() => create((n) => n + 1)}><Plus size={16} aria-hidden="true" /> New to-do</button>
      </div>
    </FrostSheet>
  );
}
