import type { MenuAction } from "@react-native-menu/menu";
import { type Href, router } from "expo-router";
import { cloneElement, type ReactElement, useMemo } from "react";
import { BotMenuActions, EDIT_ORDER } from "@/features/bots/BotMenuActions";
import { unreadBotIds } from "@/features/chat/unread";
import { FACE_HOME } from "@/features/face/navigation";
import type { Bot } from "@/link/types";
import { useBots, useChats, usePart } from "@/state/hooks";
import { usePrefs } from "@/state/prefs";
import type { TapProps } from "@/ui/Tap";
import type { AccessFor } from "./briefActivity";

/** Keep the drawer and the docked list on the same editor as the Bots page. */
export function useSidebarBotActions(bots: readonly Bot[], primary: string | undefined, close: () => void, access: AccessFor, editOrder?: () => void) {
  const all = useBots();
  const sections = usePart("sections");
  const chats = useChats();
  const listHome = usePrefs(prefs => prefs.homeScreen === "bots");
  // Read all summaries once, even with many bot rows and the recent threads setting off.
  const unread = useMemo(() => unreadBotIds(chats), [chats]);
  const byHost = useMemo(() => {
    const map = new Map<string | undefined, Bot[]>();
    for (const bot of all) {
      const list = map.get(bot.hostId);
      if (list) list.push(bot);
      else map.set(bot.hostId, [bot]);
    }
    return map;
  }, [all]);
  const canEdit = all.length > 1 && bots.some(bot => {
    const viewer = access(bot.id);
    return viewer?.live && viewer.arrangeBots;
  });
  const menu: MenuAction[] = [
    ...(canEdit ? [EDIT_ORDER] : []),
    ...(all.some(bot => bot.hidden && access(bot.id)?.view) ? [{ id: "hidden", title: "Hidden bots", image: "eye.slash" }] : []),
  ];
  const run = (event: string) => {
    if (!menu.some(action => action.id === event)) return;
    close();
    const params = { botMenu: event };
    if (listHome) router.dismissTo({ pathname: FACE_HOME, params } as Href);
    else router.navigate({ pathname: "/bots", params } as Href);
  };
  const wrap = (bot: Bot, row: ReactElement<TapProps>) => {
    const own = byHost.get(bot.hostId) ?? [];
    return (
      <BotMenuActions bot={bot} bots={own} primary={bot.id === primary} viewer={access(bot.id)} sections={sections}
        hasUnread={unread.has(bot.id)} close={close} editOrder={canEdit ? editOrder ?? (() => run("order")) : undefined}>
        {props => cloneElement(row, props)}
      </BotMenuActions>
    );
  };
  return { menu, run, wrap, unread, listHome };
}
