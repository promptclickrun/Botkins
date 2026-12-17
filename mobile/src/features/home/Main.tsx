// Chat opens the list when an explicit target is missing. Never substitute another bot.
import { openOtherMain } from "@/features/all/open";
import { useBots, useCan } from "@/state/hooks";
import { fixedStart, startBotId } from "@/state/homeTarget";
import { usePrefs } from "@/state/prefs";
import { useApp } from "@/state/store";
import { canUseChat } from "./homeBot";
import { useWorkAccess } from "./useWorkAccess";
import BotHome from "./BotHome";
import Home from "./Home";

export default function Main() {
  const look = usePrefs((prefs) => prefs.mainChat);
  // The row of bots needs a bot to show and the right to chat: without them it is the list itself, so the list offers no way to it.
  const bots = useBots();
  const anyBot = bots.some(bot => !bot.hidden);
  const unified = useApp(state => state.unified);
  const access = useWorkAccess();
  const canChat = useCan("chats", "create");
  const hasRow = unified ? bots.some(bot => !bot.hidden && canUseChat(access(bot.id))) : anyBot && canChat;
  const target = usePrefs(fixedStart);
  const id = useApp(state => startBotId(state, target));
  const available = id && bots.some(bot => bot.id === id && !bot.hidden) && canUseChat(access(id));
  if (look === "list" || (target ? !available : look === "brief")) {
    return <Home onMain={hasRow ? () => openOtherMain("list") : undefined} />;
  }
  return <BotHome />;
}
