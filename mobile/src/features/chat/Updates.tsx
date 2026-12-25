// Updates kept out of the conversation (desktop/src/shared/chatUpdates.ts). One glass pill under the
// face counts the unseen ones (FaceChatHeader); a tap or a pull opens them here, newest first, each
// opening to the card the chat would draw. Opening them marks them seen. The chat's Activity lists
// every one.
import { Bell, ChevronDown, ChevronUp, ListChecks, type LucideIcon, MessageSquare, Repeat, Workflow, X } from "lucide-react-native";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useKeyboardState } from "react-native-keyboard-controller";
import { I18nManager, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { create } from "zustand";
import { useMainWaiting } from "@/features/face/useFaceAttention";
import type { Bot, Message } from "@/link/types";
import { useBots, useCapability, useChat } from "@/state/hooks";
import { api } from "@/state/link";
import { useRoutineNews } from "@/state/push";
import { type ChatView, useApp } from "@/state/store";
import { ago } from "@/state/time";
import { BotAvatar, Glass, IconButton, IconTile, space, T, Tap, tint, useTheme } from "@/ui";
import type { PullPanel } from "@/ui/PullPanel";
import { CHAT_UPDATES_CAP, type ChatUpdates, chatUpdates, type Listed, panelUpdates, tucksUpdates, type UpdateKind } from "../../../../desktop/src/shared/chatUpdates";

/** What this phone has shown, before the computer says so, by chat. */
const useSeenHere = create<Record<string, number>>(() => ({}));
/** The chat whose panel is open: a panel a finger is still pulling hasn't shown anything yet. */
const useOpenPanel = create<{ chatId?: string }>(() => ({}));

const NONE: ChatUpdates<Message> = { all: [], unseen: [], since: 0, latest: 0 };

export function markSeen(chatId: string, at: number) {
  if (!at || (useSeenHere.getState()[chatId] ?? 0) >= at) return;
  useSeenHere.setState({ [chatId]: at });
  // Offline, this phone remembers it until a newer one is shown.
  Promise.resolve(api.setChatFlags(chatId, { updatesSeenAt: at })).catch(() => {});
}

/** A chat's updates, and whether they are kept out of its conversation. */
export function useChatUpdates(chatId: string, view: ChatView | undefined): ChatUpdates<Message> & { on: boolean } {
  const can = useCapability(CHAT_UPDATES_CAP);
  const chat = useChat(chatId);
  const bots = useBots();
  const here = useSeenHere((all) => all[chatId]);
  const on = !!(can && view && tucksUpdates(chat, view.messages, view.from));
  const saved = chat?.updatesSeenAt;
  const seenAt = saved === undefined && here === undefined ? undefined : Math.max(saved ?? 0, here ?? 0);
  const messages = view?.messages;
  const from = view?.from ?? 0;
  const runs = view?.runs;
  const running = useApp((state) => state.running[chatId]?.id);
  const own = chat?.botId;
  const routines = useRoutineNews();
  const found = useMemo(
    () => (on && messages ? chatUpdates(messages, from, seenAt, {
      nameOf: (id) => bots.find((bot) => bot.id === (id ?? own))?.name, turnHere: (id) => id === running || !!runs?.[id], routines,
    }) : NONE),
    [on, messages, from, seenAt, bots, own, runs, running, routines],
  );
  return useMemo(() => ({ ...found, on }), [found, on]);
}

const ICONS: Record<UpdateKind, LucideIcon> = { bot: MessageSquare, agent: MessageSquare, task: ListChecks, flow: Workflow, routine: Repeat, alert: Bell };

function UpdateRow({ one, bot, open, onPress }: { one: Listed<Message>; bot?: Bot; open: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  const { kind, who, title, line } = one.update;
  const when = ago(one.message.time);
  const meta = [who, when].filter(Boolean).join(" · ");
  const Mark = open ? ChevronUp : ChevronDown;
  return (
    <Tap feel="select" sink={0.98} testID="update-row" onPress={onPress} accessibilityRole="button" accessibilityState={{ expanded: open }}
      accessibilityLabel={[who, when, title, line !== title && line].filter(Boolean).join(", ")}
      accessibilityHint={open ? "Closes it" : "Opens it"}
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingVertical: space.sm }}>
      {bot ? <BotAvatar bot={bot} size={32} still animated={false} /> : <IconTile icon={ICONS[kind]} size={32} />}
      <View style={{ flex: 1, minWidth: 0 }}>
        <T weight="600" numberOfLines={1}>{title}</T>
        <T variant="footnote" color="muted" numberOfLines={1}>{meta}</T>
        {!!line && line !== title && <T variant="footnote" color="ink2" numberOfLines={1}>{line}</T>}
      </View>
      <Mark size={18} color={colors.muted} />
    </Tap>
  );
}

/** The updates, each opening to its card. One is open at a time. */
export function UpdateList({ items, card }: { items: readonly Listed<Message>[]; card: (one: Listed<Message>) => ReactNode }) {
  const bots = useBots();
  const [open, setOpen] = useState<number>();
  return (
    <>
      {items.map((one) => (
        <View key={one.index}>
          <UpdateRow one={one} bot={bots.find((bot) => bot.id === one.update.botId)} open={open === one.index} onPress={() => setOpen((now) => (now === one.index ? undefined : one.index))} />
          {open === one.index && <View style={{ paddingBottom: space.md }}>{card(one)}</View>}
        </View>
      ))}
    </>
  );
}

export type UpdatesPanelProps = {
  chatId: string;
  /** The bot whose Main this is. */
  mainOf?: string;
  /** What waits outside this Main, in at most `room`. */
  outside?: (room: number, close: Close) => ReactNode;
  /** Updates after this were unseen when the panel was asked for. */
  since: number;
  /** A card as the chat draws it, and what it needs around it. `close` runs what it opens once the panel is gone. */
  card: (one: Listed<Message>, close: Close) => ReactNode;
  wrap: (children: ReactNode, close: Close) => ReactNode;
};

export type Close = (then?: () => void) => void;

/** Where the pill is: the panel opens under it. */
export type UpdatesAnchor = { x: number; top: number };

export function updatesPanel(at: UpdatesAnchor, props: UpdatesPanelProps): PullPanel {
  return {
    dismiss: "Close updates",
    render: (close) => <Panel {...props} at={at} close={close} />,
    onShow: (shown) => useOpenPanel.setState({ chatId: shown ? props.chatId : undefined }),
  };
}

/** What a pill under the face opens: a glass panel under it, with its title and Close. */
export function PillPanel({ title, at, close, wrap = (body) => body, children }: { title: string; at: UpdatesAnchor; close: Close; wrap?: (body: ReactNode) => ReactNode; children: ReactNode | ((maxHeight: number) => ReactNode) }) {
  const { colors } = useTheme();
  const box = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // Something can be typed in it, so the panel ends above the keyboard.
  const keyboard = useKeyboardState((state) => (state.isVisible ? state.height : 0));
  // Centered under the pill, which is in the middle of the chat (one page of an open Duo), inside the screen.
  const width = Math.min(440, box.width - insets.left - insets.right - 24);
  const maxHeight = Math.max(160, box.height - at.top - Math.max(insets.bottom, keyboard) - 24);
  const left = Math.max(insets.left + 12, Math.min(box.width - insets.right - 12 - width, at.x - width / 2));
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <Glass style={{ position: "absolute", top: at.top, start: I18nManager.isRTL ? box.width - left - width : left, width, maxHeight, borderRadius: 28, overflow: "hidden", backgroundColor: tint(colors.surface, 0.96) }}>
        <View style={{ flexDirection: "row", alignItems: "center", paddingStart: space.lg, paddingEnd: space.sm, paddingTop: space.xs }}>
          <T variant="headline" accessibilityRole="header" style={{ flex: 1 }}>{title}</T>
          <IconButton icon={X} size={44} label={"Close " + title[0]!.toLowerCase() + title.slice(1)} onPress={() => close()} />
        </View>
        {wrap(
          <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: space.lg, paddingBottom: space.md }} keyboardShouldPersistTaps="handled">
            {typeof children === "function" ? children(maxHeight) : children}
          </ScrollView>,
        )}
      </Glass>
    </View>
  );
}

function Panel({ chatId, mainOf, outside, since, card, wrap, at, close }: UpdatesPanelProps & { at: UpdatesAnchor; close: Close }) {
  const view = useApp((state) => state.chats[chatId]);
  const updates = useChatUpdates(chatId, view);
  const { needs, news } = useMainWaiting(mainOf, mainOf && chatId, useRoutineNews());
  const open = useOpenPanel((state) => state.chatId === chatId);
  // Also one that arrives while the panel is open.
  useEffect(() => {
    if (open) markSeen(chatId, updates.latest);
  }, [open, chatId, updates.latest]);
  const { fresh, earlier } = panelUpdates(updates.all, since);
  return (
    <PillPanel title="Updates" at={at} close={close} wrap={(body) => wrap(body, close)}>
      {(maxHeight) => (
        <>
          {outside?.(Math.max(160, maxHeight - 72), close)}
          <UpdateList items={fresh} card={(one) => card(one, close)} />
          {/* Not counted: answered in the chat, or a routine's with their notifications off. */}
          {earlier.length > 0 && <T variant="footnote" weight="600" color="muted" accessibilityRole="header" style={{ paddingTop: space.md }}>Earlier</T>}
          <UpdateList items={earlier} card={(one) => card(one, close)} />
          {!fresh.length && !earlier.length && !needs && !news && <T variant="footnote" color="muted" style={{ paddingVertical: space.md }}>Nothing new. Earlier updates are in Activity.</T>}
        </>
      )}
    </PillPanel>
  );
}
