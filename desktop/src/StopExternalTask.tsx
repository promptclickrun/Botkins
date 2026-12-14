import { useAsk } from "./Pages";
import { teamCan } from "./teamAccess";
import type { Chat, State } from "./types";

export function StopExternalTask({ chat, state, fail }: { chat: Chat; state: State; fail: (error: unknown) => void }) {
  const dialogs = useAsk();
  const request = chat.externalTaskRequestId;
  if (!request || !teamCan(state, "chats", "control")) return null;
  const stop = async () => {
    if (await dialogs.ask({ title: "Stop this task?", body: "This cancels the external request and moves the task to Blocked.", confirm: "Stop task", danger: true })) {
      await window.botkins.stop(chat.id, request);
    }
  };
  return <>{dialogs.node}<button type="button" className="btn soft small" onClick={() => void stop().catch(fail)}>Stop task</button></>;
}
