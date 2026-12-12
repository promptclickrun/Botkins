// Keep the saved start screen. A new phone starts on the team brief after setup.
import { openOtherMain } from "@/features/all/open";
import { useBots, useCan } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import BotHome from "./BotHome";
import Home from "./Home";
import Brief from "./InboxPage";

export default function Main() {
  const look = usePrefs((prefs) => prefs.mainChat);
  // The row of bots needs a bot to show and the right to chat: without them it is the list itself, so the list offers no way to it.
  const anyBot = useBots().some((bot) => !bot.hidden);
  const canChat = useCan("chats", "create");
  const hasRow = anyBot && canChat;
  if (look === "brief") return anyBot ? <Brief /> : <Home />;
  if (look === "list") return <Home onMain={hasRow ? () => openOtherMain("list") : undefined} />;
  return <BotHome />;
}
