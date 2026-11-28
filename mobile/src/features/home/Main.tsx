// The first tab, in the look the person chose (Settings › Appearance › Main chat): the row of
// bots over the chat with the one on show, or the list of bots. The button at the top left of either
// opens the other as a page to come back from (openOtherMain); it does not change the choice.
import { openOtherMain } from "@/features/all/open";
import { useBots, useCan } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import BotHome from "./BotHome";
import Home from "./Home";

export default function Main() {
  const look = usePrefs((prefs) => prefs.mainChat);
  // The row of bots needs a bot to show and the right to chat: without them it is the list itself, so the list offers no way to it.
  const anyBot = useBots().some((bot) => !bot.hidden);
  const canChat = useCan("agents", "chat");
  const hasRow = anyBot && canChat;
  if (look === "list") return <Home onMain={hasRow ? () => openOtherMain("list") : undefined} />;
  return <BotHome />;
}
