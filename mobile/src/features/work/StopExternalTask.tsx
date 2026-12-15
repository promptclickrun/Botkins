import { Alert } from "react-native";
import { useCan, useChat } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Button } from "@/ui";

export function StopExternalTask({ chatId }: { chatId: string }) {
  const request = useChat(chatId)?.externalTaskRequestId;
  const canControl = useCan("chats", "control");
  const synced = useApp(state => state.synced);
  if (!request || !canControl) return null;
  const stop = () => Alert.alert("Stop this task?", "This cancels the external request and moves the task to Blocked.", [
    { text: "Cancel", style: "cancel" },
    { text: "Stop task", style: "destructive", onPress: () => void attempt(api.stop(chatId, request)) },
  ]);
  return <Button title="Stop task" variant="secondary" disabled={!synced} onPress={stop} />;
}
