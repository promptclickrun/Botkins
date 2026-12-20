import { requireNativeView } from "expo";
import { Activity, GitPullRequest, Layers, ListChecks, ListEnd, PanelRight, Users } from "lucide-react-native";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { Keyboard, Modal, Pressable, StyleSheet, View, type ViewProps } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { Fold } from "../../../modules/botkins-fold";
import { Row, Sheet, useEdgePaneRegistration, useTheme } from "@/ui";
import { WorkPage } from "@/ui/Screen";
import { SwipeAway } from "@/ui/SwipeAway";
import { menuBounds, type WindowBox } from "@/ui/duoLayout";
import { visibleWork, type WorkAction, type WorkKey } from "./duoActions";
import { useElapsedClock } from "./useElapsedClock";
import { clock } from "../../../../desktop/src/shared/contextRail";

type Props = { actions: WorkAction[]; selected?: WorkKey; pick: (key: WorkKey) => void };
const icons = { todos: ListChecks, panes: PanelRight, agents: Users, activity: Activity, queue: ListEnd, pr: GitPullRequest, more: Layers };
const Anchor = Fold?.hasWorkBar?.() ? requireNativeView<ViewProps & {
  items: (WorkAction & { selected: string })[];
  onWorkReady: (e: { nativeEvent: { ready: boolean } }) => void;
  onWorkPress: (e: { nativeEvent: { key: WorkKey } }) => void;
}>("BotkinsFold") : null;

/** Swipes open work; only an explicit button press toggles it closed. */
export function useWorkPicker({ focused, pane, agents, selected, close, select }: {
  focused: boolean; pane: { tabs: number; show: () => void }; agents?: "panel" | (() => void);
  selected?: WorkKey; close: () => void; select: (key: WorkKey) => void;
}) {
  const open = (key: WorkKey) => {
    Keyboard.dismiss();
    if (key === selected) return;
    if (key === "panes") return pane.show();
    if (selected === "panes") close();
    select(key);
  };
  useEdgePaneRegistration({
    active: focused,
    trailing: pane.tabs > 0 ? { open: () => pane.show(), label: "Side pane" }
      : agents ? { open: agents === "panel" ? () => open("agents") : agents, label: "Agents" } : null,
  });
  return (key: WorkKey) => key === selected ? close() : open(key);
}

/** UIKit owns the shortcuts while ready. Otherwise the chat header fits them into the current pane. */
export function DuoBar({ actions, selected, pick, vertical, height, since, onReady }: Props & {
  vertical: boolean; height: number; since?: number; onReady: (ready: boolean) => void;
}) {
  const active = vertical && !!Anchor && actions.length > 0;
  const items = visibleWork(actions, height);
  // Activity can move into More as the rail shrinks. Only a visible label needs the clock.
  const now = useElapsedClock(active && !!since && items.some(item => item.key === "activity"));
  const attached = useRef(false);
  useLayoutEffect(() => {
    if (!active) return;
    attached.current = true;
    return () => {
      attached.current = false;
      onReady(false);
    };
  }, [active, onReady]);
  if (!active || !Anchor) return null;
  return <Anchor collapsable={false} pointerEvents="none" style={{ position: "absolute", width: 1, height: 1 }}
    items={items.map(item => ({
      ...item, value: item.key === "activity" && since ? clock(now - since) : item.value,
      selected: item.key === selected ? "yes" : "no",
    }))}
    onWorkReady={e => { if (attached.current) onReady(e.nativeEvent.ready); }}
    onWorkPress={e => { if (attached.current) pick(e.nativeEvent.key); }} />;
}

export function WorkChoices({ actions, pick }: Props) {
  const { colors } = useTheme();
  const rows = actions.map(item => {
    const Icon = icons[item.key];
    return <Row key={item.key} title={item.label} leading={<Icon color={colors.ink} size={20} />} onPress={() => pick(item.key)} />;
  });
  return <Sheet title="Chat work">{rows}</Sheet>;
}

/** A chat's work page: beside the chat, under the fold, or over the chat. Dragged away by its top or its leading edge (SwipeAway). */
export function WorkSurface({ box, modal, close, children }: { box: WindowBox; modal: boolean; close: () => void; children: ReactNode }) {
  const { colors } = useTheme();
  const body = <WorkPage.Provider value={close}>
    <SwipeAway close={close} leaves style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
      <View onAccessibilityEscape={close} style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: colors.canvas, overflow: "hidden", borderRadius: modal ? 24 : 0 }}>
        {children}
      </View>
    </SwipeAway>
  </WorkPage.Provider>;
  if (!modal) return body;
  return <Modal visible transparent animationType="fade" onRequestClose={close} supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}>
    {/* Android delivers no gestures inside a Modal without a root of its own. */}
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View accessibilityViewIsModal onAccessibilityEscape={close} style={{ flex: 1, ...menuBounds(box) }}>
        <Pressable style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} onPress={close} accessibilityRole="button" accessibilityLabel="Dismiss chat work" />
        {body}
      </View>
    </GestureHandlerRootView>
  </Modal>;
}
