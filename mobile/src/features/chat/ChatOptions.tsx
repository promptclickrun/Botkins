import type { MenuAction } from "@react-native-menu/menu";
import { Archive, ArchiveRestore, ChevronLeft, Ellipsis, Eraser, Info, ListChecks, MessagesSquare, Minimize2, PanelsTopLeft, Pencil, Pin, PinOff, RotateCcw, Search, SquarePen, Target, Users, X } from "lucide-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useShape } from "@/ui/useShape";
import { menuBounds } from "@/ui/duoLayout";
import { Button, Glass, radius, Row, space, T, tint, useTheme } from "@/ui";
import { Modal } from "@/ui/Modal";
import { archiveExplanation, clearExplanation, resetExplanation } from "../../../../desktop/src/shared/chatCanvas";

type Props = {
  main?: boolean;
  contextSummary?: string;
  started: boolean;
  actions: MenuAction[];
  onClose: () => void;
  onViews?: () => void;
  onWork?: () => void;
  onPick: (id: string) => void;
};

export function ChatOptions({ main, started, contextSummary, actions, onClose, onPick, onViews, onWork }: Props) {
  const { colors, dark } = useTheme();
  const shape = useShape();
  const bounds = menuBounds({ ...shape.viewport, shape });
  const [pending, setPending] = useState<"clearCanvas" | "archive" | "reset">();
  const [showMore, setShowMore] = useState(false);
  const [submenu, setSubmenu] = useState<string>();
  // UIKit cannot present the Duo work sheet while the menu is still dismissing.
  const [afterDismiss, setAfterDismiss] = useState<() => void>();
  const visible = actions.filter(action => !action.attributes?.hidden);
  const byId = new Map(visible.map(action => [action.id, action]));
  const newThread = byId.get("new");
  const channel = byId.get("channel");
  const pin = byId.get("pin");
  const rename = byId.get("rename");
  const PinIcon = pin?.image === "pin.slash" ? PinOff : Pin;
  const clear = byId.get("clearCanvas");
  const archive = byId.get("archive");
  const restore = byId.get("restore");
  const compact = byId.get("compact");
  const reset = byId.get("reset");
  const goal = byId.get("goal");
  const todos = byId.get("todos");
  const agents = byId.get("agents");
  const openSheet = (id: string) => {
    if (Platform.OS === "ios") setAfterDismiss(() => () => onPick(id));
    else onPick(id);
  };
  const priority = [newThread, channel, pin, rename, clear, archive, restore, compact, reset, goal, todos, agents];
  const more = visible.filter(a => !priority.includes(a))
    .flatMap(a => a.displayInline && a.subactions ? a.subactions : [a]);
  const choices = submenu && more.find(a => a.id === submenu)?.subactions;
  const questions = {
    clearCanvas: { action: clear, message: clearExplanation },
    archive: { action: archive, message: archiveExplanation(!!main) },
    reset: { action: reset, message: resetExplanation },
  };
  const question = pending && questions[pending];
  const back = () => {
    setSubmenu(undefined);
    if (choices) return;
    if (pending) setPending(undefined);
    else if (showMore) setShowMore(false);
    else onClose();
  };
  const icon = { size: 20, color: colors.ink };
  const divider = { height: StyleSheet.hairlineWidth, backgroundColor: colors.line, marginHorizontal: space.lg, marginVertical: space.sm };
  const hasWork = !!(onViews || todos || agents || onWork || goal);
  const hasMore = !!(more.length || clear || compact || reset);
  return (
    <Modal visible={!afterDismiss} onDismiss={afterDismiss} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]} onRequestClose={back}>
      <View accessibilityViewIsModal onAccessibilityEscape={back} style={{ flex: 1, justifyContent: "flex-end", ...bounds }}>
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss chat options" onPress={onClose} style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} />
        <Glass tintColor={tint(colors.surface, dark ? 0.55 : 0.72)} style={{ borderRadius: radius.xl, overflow: "hidden", maxHeight: "100%", width: "100%", maxWidth: 540, alignSelf: "center", flexShrink: 1 }}>
          <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm, paddingTop: space.sm }}>
            <View style={{ flex: 1, paddingLeft: space.sm }}>{!pending && <T variant="footnote" numberOfLines={1} weight="600" color="muted" accessibilityRole="header">{showMore ? "More options" : "Chat"}</T>}</View>
            <Pressable accessibilityRole="button" accessibilityLabel="Close chat options" onPress={onClose}
              style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}><X {...icon} /></Pressable>
          </View>
          <ScrollView key={pending ?? submenu ?? (showMore ? "more" : "menu")} style={{ flexShrink: 1, minHeight: 0 }} contentInsetAdjustmentBehavior="never" keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: space.sm }}>
            {pending && question?.action ? (
              <View style={{ padding: space.lg, gap: space.md }}>
                <T variant="headline" accessibilityRole="header">{question.action.title}?</T>
                <T>{question.message}</T>
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
                  <Button size="lg" title="Cancel" variant="secondary" onPress={back} />
                  <Button size="lg" title={question.action.title} variant={pending === "reset" ? "danger" : "primary"} onPress={() => { setPending(undefined); onPick(pending); }} />
                </View>
              </View>
            ) : showMore ? (
              <>
                <Row title="Back" leading={<ChevronLeft {...icon} />} onPress={back} />
                {(choices || more).map(({ id, title, subtitle, attributes, state, subactions }) => id && !attributes?.hidden && (
                  <Row key={id} title={title} titleLines={0} subtitle={subtitle} subtitleLines={0}
                    disabled={attributes?.disabled} chevron={!!subactions} value={state === "on" ? "Selected" : undefined}
                    onPress={() => subactions ? setSubmenu(id) : id === "mode:yolo" ? openSheet(id) : onPick(id)} />
                ))}
                {!choices && <>
                  {(compact || clear || reset) && <View style={divider} />}
                  {compact && <Row title={compact.title} titleLines={0} subtitle="Summarize earlier messages to make room for more." subtitleLines={0}
                    disabled={compact.attributes?.disabled} leading={<Minimize2 {...icon} />} onPress={() => onPick("compact")} />}
                  {clear && <Row title={clear.title} subtitle="Hide messages. The bot can still use them." subtitleLines={0}
                    leading={<Eraser {...icon} />} onPress={() => setPending("clearCanvas")} />}
                  {reset && <Row title={reset.title} titleLines={0} subtitle="Start fresh. Keep messages visible." subtitleLines={0}
                    tone="danger" leading={<RotateCcw size={20} color={colors.danger} />} onPress={() => setPending("reset")} />}
                </>}
              </>
            ) : (
              <>
                {newThread && <Row title={newThread.title} titleLines={0} subtitle={newThread.subtitle} disabled={newThread.attributes?.disabled}
                  leading={<SquarePen {...icon} />} onPress={() => openSheet("new")} />}
                {channel && <Row title={channel.title} leading={<Pencil {...icon} />} onPress={() => openSheet("channel")} />}
                {started && <Row title="Find in chat" leading={<Search {...icon} />} onPress={() => onPick("find")} />}
                <Row title="Threads" leading={<MessagesSquare {...icon} />} onPress={() => onPick("threads")} />
                {hasWork && <View style={divider} />}
                {onViews && <Row title="Chat views" leading={<PanelsTopLeft {...icon} />} onPress={onViews} />}
                {todos && <Row title={todos.title} leading={<ListChecks {...icon} />} onPress={() => openSheet("todos")} />}
                {agents && <Row title={agents.title} leading={<Users {...icon} />} onPress={() => openSheet("agents")} />}
                {onWork && <Row title="Chat work" leading={<ListChecks {...icon} />} onPress={() => setAfterDismiss(() => onWork)} />}
                {goal && <Row title={goal.title} leading={<Target {...icon} />} onPress={() => onPick("goal")} />}
                <View style={divider} />
                {pin && <Row title={pin.title} leading={<PinIcon {...icon} />} onPress={() => onPick("pin")} />}
                {rename && <Row title={rename.title} leading={<Pencil {...icon} />} onPress={() => openSheet("rename")} />}
                {archive && <Row title={archive.title} subtitle="Move this chat out of your list." subtitleLines={0} leading={<Archive {...icon} />} onPress={() => setPending("archive")} />}
                {restore && <Row title={restore.title} leading={<ArchiveRestore {...icon} />} onPress={() => onPick("restore")} />}
                <Row title="Details and model" titleLines={0} subtitle={contextSummary} subtitleLines={0} leading={<Info {...icon} />} onPress={() => onPick("context")} />
                {hasMore && <Row title="More" leading={<Ellipsis {...icon} />} chevron onPress={() => setShowMore(true)} />}
              </>
            )}
          </ScrollView>
        </Glass>
      </View>
    </Modal>
  );
}
