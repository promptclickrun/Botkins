import type { MenuAction } from "@react-native-menu/menu";
import { router } from "expo-router";
import type { ReactNode } from "react";
import { Platform } from "react-native";
import type { AccessFor } from "@/features/home/briefActivity";
import { markBotRead, newBotChat } from "@/features/chat/open";
import type { Bot, Section } from "@/link/types";
import { api, attempt } from "@/state/link";
import { isScopedId } from "@/state/unified";
import { HoldMenu, useTextPrompt } from "@/ui";
import type { TapProps } from "@/ui/Tap";
import { hideAction, moveToSection, runSectionChoice, toggleHidden } from "./menus";
import { savePrimary } from "./primary";
import { removeBot } from "./removeBot";

export const EDIT_ORDER = { id: "order", title: "Edit order", image: "arrow.up.arrow.down" };

type Props = {
  bot: Bot;
  bots: Bot[];
  sections?: Section[];
  viewer: ReturnType<AccessFor>;
  primary?: boolean;
  hasUnread: boolean;
  close?: () => void;
  editOrder?: () => void;
  children: ReactNode | ((props: TapProps) => ReactNode);
};

/** The same native menu on the board, the Bots page and the sidebar. Only navigation dismisses a drawer. */
export function BotMenuActions({ bot, bots, sections, viewer, primary, hasUnread, close, editOrder, children }: Props) {
  const prompt = useTextPrompt();
  if (!viewer?.view) return typeof children === "function" ? children({}) : children;
  const member = viewer.personId !== "owner";
  const first = primary || bots[0]?.id === bot.id;
  const peer = isScopedId(bot.id);
  // Never borrow another computer's sections, primary or replacement candidates.
  const canManage = viewer.live && viewer.manageBots && !peer && !member;
  const canArrange = viewer.live && viewer.arrangeBots;
  const canDelete = viewer.live && viewer.deleteBots && !(peer && first);
  // UIKit can draw inline groups. Keep Move to section at the top level because
  // the native bridge only carries a single level of submenu actions.
  const inline = (id: string, items: MenuAction[]): MenuAction[] => Platform.OS === "ios" && items.length
    ? [{ id, title: "", displayInline: true, subactions: items }] : items;
  const actions: MenuAction[] = [
    ...inline("chat", [
      ...(viewer.live && viewer.chat && viewer.createChat ? [{ id: "new", title: "New chat", image: "square.and.pencil" }] : []),
      { id: "page", title: "Bot page", image: "person.crop.circle" },
      ...(viewer.live && viewer.viewChats && hasUnread ? [{ id: "read", title: "Mark as read", image: "envelope.open" }] : []),
    ]),
    // Pinning and hiding are a person's own view. Sections and the primary bot belong to the owner.
    ...(canArrange ? [{ id: "pin", title: bot.pinned ? "Unpin" : "Pin", image: bot.pinned ? "pin.slash" : "pin" }] : []),
    ...(canArrange && editOrder ? [EDIT_ORDER] : []),
    ...(canManage ? [moveToSection(bot, sections?.filter(section => !isScopedId(section.id)))] : []),
    ...(canManage && !first ? [{ id: "primary", title: "Make primary", image: "star" }] : []),
    ...(canArrange && !(first && !member && !bot.hidden) ? [hideAction(bot)] : []),
    ...inline("manage", [
      ...(viewer.live && viewer.createBots ? [{ id: "duplicate", title: "Duplicate", image: "doc.on.doc" }] : []),
      ...(canDelete ? [{ id: "delete", title: "Delete…", image: "trash", attributes: { destructive: true, disabled: bots.length < 2 } }] : []),
    ]),
  ];
  const choices = actions.flatMap(action => action.subactions ?? [action]).filter(action => !action.attributes?.disabled);
  const run = (event: string) => {
    if (!choices.some(action => action.id === event)) return;
    if (runSectionChoice(bot, event, prompt.ask)) return;
    if (event === "new" || event === "page") close?.();
    if (event === "new") void newBotChat(bot.id);
    else if (event === "page") router.push({ pathname: "/bot/[id]", params: { id: bot.id } });
    else if (event === "read") void markBotRead(bot.id);
    else if (event === "pin") void attempt(api.setBotFlags(bot.id, { pinned: !bot.pinned }));
    else if (event === "order") editOrder?.();
    else if (event === "primary") void attempt(api.makePrimary(bot.id).then(() => savePrimary(bot)), bot.name + " is first now");
    else if (event === "duplicate") void attempt(api.duplicateBot(bot.id), "Bot duplicated");
    else if (event === "hide") toggleHidden(bot);
    else if (event === "delete") removeBot(bot, bots, canManage);
  };
  return (
    <>
      <HoldMenu actions={actions} onPressAction={({ nativeEvent }) => run(nativeEvent.event)}>
        {typeof children === "function" ? children({
          accessibilityHint: "Opens Main chat. Hold for more.",
          accessibilityActions: choices.map(({ id, title }) => ({ name: id!, label: id?.startsWith("section:") ? "Move to section, " + title : title })),
          onAccessibilityAction: event => run(event.nativeEvent.actionName),
        }) : children}
      </HoldMenu>
      {prompt.node}
    </>
  );
}
