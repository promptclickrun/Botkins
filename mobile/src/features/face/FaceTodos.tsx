// The person's own to-dos, their reminders and this phone's alarms, which Inbox used to hold. They belong
// to no bot, so the primary bot's profile opens them, and so do Search and a to-do's reminder.
import { Plus } from "lucide-react-native";
import { useState } from "react";
import { InboxAlarms } from "@/features/home/InboxAlarms";
import { InboxTodos } from "@/features/home/InboxTodos";
import { IconButton, T } from "@/ui";
import { FacePage } from "./FacePage";

export default function FaceTodos() {
  const [newItem, create] = useState(0);
  return (
    <FacePage title="My to-dos" actions={<IconButton icon={Plus} size={44} label="New to-do" onPress={() => create((n) => n + 1)} />}>
      <InboxTodos newItem={newItem} />
      <InboxAlarms />
      <T variant="footnote" color="muted">Your to-dos, their reminders and this phone’s alarms show here. Only you see them, unless you share a to-do.</T>
    </FacePage>
  );
}
