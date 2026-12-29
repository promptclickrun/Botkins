import { memo, type ReactElement } from "react";
import { StyleSheet, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { runThreadAction, threadMenu, type ThreadRules } from "@/features/chat/threadMenu";
import { isUnreadChat } from "@/features/chat/unread";
import { FACE_TOUCH } from "@/features/face/tokens";
import type { ChatSummary } from "@/link/types";
import { usePart } from "@/state/hooks";
import { Dot, HoldMenu, space, T, Tap, tint, useTextPrompt, useTheme } from "@/ui";
import type { AccessFor } from "./briefActivity";

type Props = {
  chat: ChatSummary;
  viewer: ReturnType<AccessFor>;
  first: boolean;
  last: boolean;
  close: () => void;
  children?: ReactElement;
};

/** Use the thread's own computer for actions, even when Settings is looking at another one. */
export const SidebarThread = memo(function SidebarThread({ chat, viewer, first, last, close, children }: Props) {
  const { colors } = useTheme();
  const prompt = useTextPrompt();
  const sections = usePart("chatSections");
  const supports = (key: string) => !!viewer?.capabilities?.includes(key);
  const rules: ThreadRules | undefined = viewer?.live && viewer.view && viewer.viewChats ? {
    me: viewer.personId,
    canView: viewer.view,
    canChat: viewer.chat,
    manage: viewer.manageChats,
    canDelete: viewer.deleteChats,
    canRegenerateTitle: supports("chat-title-regeneration-v1"),
    canExportChats: viewer.exportChats && supports("chat-export-v1"),
    sections: supports("chat-sections-v1") ? sections ?? [] : undefined,
  } : undefined;
  const actions = rules ? threadMenu(chat, rules) : [];
  // Expose each choice directly to VoiceOver and TalkBack, including nested destinations.
  const spoken = actions.flatMap(action => action.subactions
    ? action.subactions.flatMap(choice => choice.id ? [{ name: choice.id, label: action.title + ", " + choice.title }] : [])
    : action.id ? [{ name: action.id, label: action.title }] : []);
  const pick = (id: string) => {
    if (!rules || !spoken.some(choice => choice.name === id)) return;
    if (id === "section:new") close();
    runThreadAction(chat, id, rules, prompt.ask);
  };
  const title = chat.title || "Thread";
  const unread = isUnreadChat(chat);
  const line = (
    <Tap onPress={() => { close(); openChat(chat.id); }} feel="select" hitSlop={0}
      accessibilityLabel={[title, unread && "unread", chat.pinned && "pinned"].filter(Boolean).join(", ")}
      accessibilityHint={actions.length ? "Long press for more" : undefined}
      accessibilityActions={spoken}
      onAccessibilityAction={event => pick(event.nativeEvent.actionName)}
      style={children ? undefined : { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: FACE_TOUCH,
        paddingStart: 50, paddingEnd: space.lg, paddingVertical: space.xs }}>
      {children ?? <>
        <View pointerEvents="none" style={{ position: "absolute", start: 23, top: first ? 6 : 0, bottom: last ? 6 : 0,
          width: StyleSheet.hairlineWidth, backgroundColor: tint(colors.ink, 0.18) }} />
        <T variant="subhead" color="muted" numberOfLines={1} style={{ flex: 1 }}>{title}</T>
        {unread && <Dot size={7} />}
      </>}
    </Tap>
  );
  if (!actions.length) return line;
  return (
    <>
      <HoldMenu title={title} actions={actions} onPressAction={({ nativeEvent }) => pick(nativeEvent.event)}>{line}</HoldMenu>
      {prompt.node}
    </>
  );
});
