// A widget's or a control's tap on a Botkin (botkins://open/bot/<id>): its last chat, a new chat,
// or talking with it, as the widget was set up. `opens` is "last" (the default), "new" or "talk".
import { useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { openLiveVoice } from "@/features/voice/api";
import { attempt, startBotThread } from "@/state/link";
import { Loading } from "@/ui";
import { type BotOpens, lastOrNewChat, showChat, showStart, switchToHost, whenSynced } from "./opening";

export default function OpenBot() {
  const { id, host, opens } = useLocalSearchParams<{ id: string; host?: string; opens?: BotOpens }>();
  useEffect(() => {
    void (async () => {
      await switchToHost(host);
      await whenSynced();
      const chat = opens === "new" ? await attempt(startBotThread(id)) : await lastOrNewChat(id);
      // A bot that is gone, or a chat that couldn't be made, must not leave this empty screen up.
      if (!chat) return showStart();
      showChat(chat);
      if (opens === "talk") openLiveVoice(chat, id);
    })();
  }, [id, host, opens]);
  return <Loading />;
}
