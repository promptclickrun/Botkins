// Updates kept out of the conversation (desktop/src/shared/chatUpdates.ts). One glass pill under the
// face counts the unseen ones (FaceChatHeader); a tap or a pull opens them here, newest first, each
// opening to the card the chat would draw. Opening them marks them seen. The chat's Activity lists
// every one.
import { ArrowDownRight, Bell, ChevronDown, ChevronUp, ListChecks, type LucideIcon, MessageSquare, Repeat, Workflow, X } from "lucide-react-native";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useKeyboardState } from "react-native-keyboard-controller";
import { I18nManager, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { create } from "zustand";
import { useMainWaiting } from "@/features/face/useFaceAttention";
import type { Bot, Message } from "@/link/types";
import { useBots, useCapability, useChat } from "@/state/hooks";
import { api } from "@/state/link";
import { type ChatView, useApp } from "@/state/store";
import { ago } from "@/state/time";
import { BotAvatar, Glass, IconButton, IconTile, space, T, Tap, tint, useTheme } from "@/ui";
import type { PullPanel } from "@/ui/PullPanel";
import { CHAT_UPDATES_CAP, type ChatUpdates, chatUpdates, type Listed, tucksUpdates, type UpdateKind, waitingHere } from "../../../../desktop/src/shared/chatUpdates";

/** What this phone has shown, before the computer says so, by chat. */
const useSeenHere = create<Record<string, number>>(() => ({}));
/** The chat whose panel is open: a panel a finger is still pulling hasn't shown anything yet. */
const useOpenPanel = create<{ chatId?: string }>(() => ({}));

const NONE: ChatUpdates<Message> = { all: [], unseen: [], waiting: [], needsYou: false, since: 0, latest: 0 };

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
  const own = chat?.botId;
  const found = useMemo(
    () => (on && messages ? chatUpdates(messages, from, seenAt, (id) => bots.find((bot) => bot.id === (id ?? own))?.name) : NONE),
    [on, messages, from, seenAt, bots, own],
  );
  return useMemo(() => ({ ...found, on }), [found, on]);
}

const ICONS: Record<UpdateKind, LucideIcon> = { bot: MessageSquare, agent: MessageSquare, task: ListChecks, flow: Workflow, routine: Repeat, alert: Bell };

function UpdateRow({ one, bot, open, waiting, onPress }: { one: Listed<Message>; bot?: Bot; open?: boolean; /** It needs the person: it is in the chat, and this goes to it. */ waiting?: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  const { kind, who, title, line } = one.update;
  const when = ago(one.message.time);
  const meta = [who, when, waiting && "Needs you"].filter(Boolean).join(" · ");
  const Mark = waiting ? ArrowDownRight : open ? ChevronUp : ChevronDown;
  return (
    <Tap feel="select" sink={0.98} testID="update-row" onPress={onPress} accessibilityRole="button" accessibilityState={waiting ? undefined : { expanded: !!open }}
      accessibilityLabel={[who, when, title, line !== title && line, waiting && "needs you"].filter(Boolean).join(", ")}
      accessibilityHint={waiting ? "Goes to it in the chat" : open ? "Closes it" : "Opens it"}
      style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingVertical: space.sm }}>
      {bot ? <BotAvatar bot={bot} size={32} still animated={false} /> : <IconTile icon={ICONS[kind]} size={32} />}
      <View style={{ flex: 1, minWidth: 0 }}>
        <T weight="600" numberOfLines={1}>{title}</T>
        <T variant="footnote" color={waiting ? "warning" : "muted"} numberOfLines={1}>{meta}</T>
        {!!line && line !== title && <T variant="footnote" color="ink2" numberOfLines={1}>{line}</T>}
      </View>
      <Mark size={18} color={waiting ? colors.warning : colors.muted} />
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
  /** Goes to a message in the chat, by its place in it. */
  jump: (index: number) => void;
};

type Close = (then?: () => void) => void;

/** Where the pill is: the panel opens under it. */
export type UpdatesAnchor = { x: number; top: number };

export function updatesPanel(at: UpdatesAnchor, props: UpdatesPanelProps): PullPanel {
  return {
    dismiss: "Close updates",
    render: (close) => <Panel {...props} at={at} close={close} />,
    onShow: (shown) => useOpenPanel.setState({ chatId: shown ? props.chatId : undefined }),
  };
}

function Panel({ chatId, mainOf, outside, since, card, wrap, jump, at, close }: UpdatesPanelProps & { at: UpdatesAnchor; close: Close }) {
  const { colors } = useTheme();
  const bots = useBots();
  const box = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const view = useApp((state) => state.chats[chatId]);
  const updates = useChatUpdates(chatId, view);
  const { needs, news, tasks } = useMainWaiting(mainOf, mainOf && chatId);
  const waiting = waitingHere(updates.waiting, tasks);
  // A question can be answered here, so the panel ends above the keyboard.
  const keyboard = useKeyboardState((state) => (state.isVisible ? state.height : 0));
  const open = useOpenPanel((state) => state.chatId === chatId);
  // Also one that arrives while the panel is open.
  useEffect(() => {
    if (open) markSeen(chatId, updates.latest);
  }, [open, chatId, updates.latest]);
  const fresh = updates.all.filter((one) => (one.message.time ?? 0) > since);
  // Centered under the pill, which is in the middle of the chat (one page of an open Duo), inside the screen.
  const width = Math.min(440, box.width - insets.left - insets.right - 24);
  const maxHeight = Math.max(160, box.height - at.top - Math.max(insets.bottom, keyboard) - 24);
  const left = Math.max(insets.left + 12, Math.min(box.width - insets.right - 12 - width, at.x - width / 2));
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <Glass style={{ position: "absolute", top: at.top, start: I18nManager.isRTL ? box.width - left - width : left, width, maxHeight, borderRadius: 28, overflow: "hidden", backgroundColor: tint(colors.surface, 0.96) }}>
        <View style={{ flexDirection: "row", alignItems: "center", paddingStart: space.lg, paddingEnd: space.sm, paddingTop: space.xs }}>
          <T variant="headline" accessibilityRole="header" style={{ flex: 1 }}>Updates</T>
          <IconButton icon={X} size={44} label="Close updates" onPress={() => close()} />
        </View>
        {wrap(
          <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: space.lg, paddingBottom: space.md }} keyboardShouldPersistTaps="handled">
            {outside?.(Math.max(160, maxHeight - 72), close)}
            {waiting.map((one) => <UpdateRow key={one.index} one={one} bot={bots.find((bot) => bot.id === one.update.botId)} waiting onPress={() => close(() => jump(one.index))} />)}
            <UpdateList items={fresh} card={(one) => card(one, close)} />
            {!fresh.length && !waiting.length && !needs && !news && <T variant="footnote" color="muted" style={{ paddingVertical: space.md }}>Nothing new. Earlier updates are in Activity.</T>}
          </ScrollView>,
          close,
        )}
      </Glass>
    </View>
  );
}
