import type { MenuAction } from "@react-native-menu/menu";
import { Archive, ArchiveRestore, ChevronLeft, Ellipsis, Eraser, Info, ListChecks, MessagesSquare, Minimize2, RotateCcw, Search, Target, Users, X } from "lucide-react-native";
import { useState } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { useShape } from "@/ui/useShape";
import { menuBounds } from "@/ui/duoLayout";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Glass, radius, Row, space, T, tint, useTheme } from "@/ui";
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
  const insets = useSafeAreaInsets();
  const bounds = menuBounds({ ...useWindowDimensions(), insets, shape: useShape() });
  const [pending, setPending] = useState<"clearCanvas" | "archive" | "reset" | "more">();
  const [submenu, setSubmenu] = useState<string>();
  // UIKit cannot present the Duo work sheet while the menu is still dismissing.
  const [afterDismiss, setAfterDismiss] = useState<() => void>();
  const clear = actions.find(a => a.id === "clearCanvas");
  const archive = actions.find(a => a.id === "archive");
  const restore = actions.find(a => a.id === "restore");
  const compact = actions.find(a => a.id === "compact");
  const reset = actions.find(a => a.id === "reset");
  const goal = actions.find(a => a.id === "goal");
  const todos = actions.find(a => a.id === "todos");
  const agents = actions.find(a => a.id === "agents");
  const openWork = (id: "todos" | "agents") => {
    if (Platform.OS === "ios") setAfterDismiss(() => () => onPick(id));
    else onPick(id);
  };
  const more = actions.filter(a => !a.attributes?.hidden && a !== clear && a !== archive && a !== restore && a !== compact && a !== reset && a !== goal && a !== todos && a !== agents)
    .flatMap(a => a.displayInline && a.subactions ? a.subactions : [a]);
  const choices = submenu && more.find(a => a.id === submenu)?.subactions;
  const questions = {
    clearCanvas: { action: clear, message: clearExplanation },
    archive: { action: archive, message: archiveExplanation(!!main) },
    reset: { action: reset, message: resetExplanation },
  };
  const question = pending && pending !== "more" ? questions[pending] : undefined;
  const back = () => {
    setSubmenu(undefined);
    if (choices) return;
    if (pending) setPending(undefined);
    else onClose();
  };
  const icon = { size: 20, color: colors.ink };
  const divider = { height: StyleSheet.hairlineWidth, backgroundColor: colors.line, marginHorizontal: space.lg, marginVertical: space.sm };
  const heading = { paddingHorizontal: space.lg, paddingTop: space.sm };
  return (
    <Modal visible={!afterDismiss} onDismiss={afterDismiss} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]} onRequestClose={back}>
      <View accessibilityViewIsModal onAccessibilityEscape={back} style={{ flex: 1, justifyContent: "flex-end", ...bounds }}>
        <Pressable accessibilityRole="button" accessibilityLabel="Dismiss chat options" onPress={onClose} style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} />
        <Glass tintColor={tint(colors.surface, dark ? 0.55 : 0.72)} style={{ borderRadius: radius.xl, overflow: "hidden", maxHeight: "100%", width: "100%", maxWidth: 540, alignSelf: "center", flexShrink: 1 }}>
          <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm, paddingTop: space.sm }}>
            <View style={{ flex: 1, paddingLeft: space.sm }}>{!pending && <T variant="footnote" numberOfLines={1} weight="600" color="muted" accessibilityRole="header">Chat</T>}</View>
            <Pressable accessibilityRole="button" accessibilityLabel="Close chat options" onPress={onClose}
              style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}><X {...icon} /></Pressable>
          </View>
          <ScrollView key={submenu ?? pending ?? "menu"} style={{ flexShrink: 1, minHeight: 0 }} contentInsetAdjustmentBehavior="never" keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: space.sm }}>
            {pending === "more" ? (
              <>
                <Row title="Back" leading={<ChevronLeft {...icon} />} onPress={back} />
                {(choices || more).map(({ id, title, subtitle, attributes, state, subactions }) => id && !attributes?.hidden && (
                  <Row key={id} title={title} titleLines={0} subtitle={subtitle} subtitleLines={0}
                    disabled={attributes?.disabled} chevron={!!subactions} value={state === "on" ? "Selected" : undefined}
                    onPress={() => subactions ? setSubmenu(id) : onPick(id)} />
                ))}
              </>
            ) : pending && question?.action ? (
              <View style={{ padding: space.lg, gap: space.md }}>
                <T variant="headline" accessibilityRole="header">{question.action.title}?</T>
                <T>{question.message}</T>
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
                  <Button size="lg" title="Cancel" variant="secondary" onPress={back} />
                  <Button size="lg" title={question.action.title} variant={pending === "reset" ? "danger" : "primary"} onPress={() => { setPending(undefined); onPick(pending); }} />
                </View>
              </View>
            ) : (
              <>
                {started && <Row title="Find in chat" leading={<Search {...icon} />} onPress={() => onPick("find")} />}
                <Row title="Threads" leading={<MessagesSquare {...icon} />} onPress={() => onPick("threads")} />
                {onViews && <Row title="Chat views" onPress={onViews} />}
                {todos && <Row title={todos.title} leading={<ListChecks {...icon} />} onPress={() => openWork("todos")} />}
                {agents && <Row title={agents.title} leading={<Users {...icon} />} onPress={() => openWork("agents")} />}
                {onWork && <Row title="Chat work" onPress={() => setAfterDismiss(() => onWork)} />}
                {goal && <Row title={goal.title} leading={<Target {...icon} />} onPress={() => onPick("goal")} />}
                {clear && <Row title={clear.title} subtitle="Hide messages. Keep context." subtitleLines={0} leading={<Eraser {...icon} />} onPress={() => setPending("clearCanvas")} />}
                {archive && <Row title={archive.title} subtitle="Move this chat out of your list." subtitleLines={0} leading={<Archive {...icon} />} onPress={() => setPending("archive")} />}
                {restore && <Row title={restore.title} leading={<ArchiveRestore {...icon} />} onPress={() => onPick("restore")} />}
                <View style={divider} />
                <T variant="footnote" weight="600" color="muted" accessibilityRole="header" style={heading}>Context and details</T>
                <Row title="Details and model" titleLines={0} subtitle={contextSummary} subtitleLines={0} leading={<Info {...icon} />} onPress={() => onPick("context")} />
                {compact && <Row title={compact.title} titleLines={0} disabled={compact.attributes?.disabled} leading={<Minimize2 {...icon} />} onPress={() => onPick("compact")} />}
                {more.length > 0 && (
                  <Row title="More" leading={<Ellipsis {...icon} />} chevron onPress={() => setPending("more")} />
                )}
                {reset && <>
                  <View style={divider} />
                  <Row title={reset.title} titleLines={0} subtitle="Start fresh. Keep messages visible." subtitleLines={0} tone="danger" leading={<RotateCcw size={20} color={colors.danger} />} onPress={() => setPending("reset")} />
                </>}
              </>
            )}
          </ScrollView>
        </Glass>
      </View>
    </Modal>
  );
}
