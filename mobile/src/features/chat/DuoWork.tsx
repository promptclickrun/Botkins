import { requireNativeView } from "expo";
import { Activity, GitPullRequest, Layers, ListChecks, ListEnd, PanelRight, Users } from "lucide-react-native";
import { type ReactNode, useEffect, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, View, type ViewProps } from "react-native";
import { Fold } from "../../../modules/botkins-fold";
import { Glass, Row, Sheet, space, T, Tap, useTheme } from "@/ui";
import { WorkPage } from "@/ui/Screen";
import { menuBounds, type WindowBox } from "@/ui/duoLayout";
import { visibleWork, type WorkAction, type WorkKey } from "./duoActions";
import { clock } from "../../../../desktop/src/shared/contextRail";

type Props = { actions: WorkAction[]; selected?: WorkKey; pick: (key: WorkKey) => void };
const icons = { todos: ListChecks, panes: PanelRight, agents: Users, activity: Activity, queue: ListEnd, pr: GitPullRequest, more: Layers };
const Anchor = Fold?.hasWorkBar?.() ? requireNativeView<ViewProps & {
  items: (WorkAction & { selected: string })[];
  onWorkReady: (e: { nativeEvent: { ready: boolean } }) => void;
  onWorkPress: (e: { nativeEvent: { key: WorkKey } }) => void;
}>("BotkinsFold") : null;

/** If the embedded chat has no owning navigation controller, the same actions remain reachable. */
export function DuoBar({ actions, selected, pick, vertical, height, since }: Props & { vertical: boolean; height: number; since?: number }) {
  const { colors } = useTheme();
  const [ready, setReady] = useState(false);
  const [now, setNow] = useState(Date.now);
  // Only the toolbar ticks, never the message list or composer.
  useEffect(() => {
    if (!since) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  const native = vertical && Anchor && actions.length > 0;
  useEffect(() => { if (!native) setReady(false); }, [native]);
  if (!actions.length) return null;
  const shown = visibleWork(actions, vertical ? height : 1000).map(item => item.key === "activity" && since ? { ...item, value: clock(now - since) } : item);
  return <>
    {native && <Anchor collapsable={false} pointerEvents="none" style={{ position: "absolute", width: 1, height: 1 }}
      items={shown.map(item => ({ ...item, selected: item.key === selected ? "yes" : "no" }))}
      onWorkReady={e => setReady(e.nativeEvent.ready)} onWorkPress={e => pick(e.nativeEvent.key)} />}
    {!(native && ready) && <Glass style={{ height: 44, flexShrink: 0, borderRadius: 22, maxWidth: "100%", alignSelf: "center", overflow: "hidden" }}>
      <ScrollView horizontal style={{ flexGrow: 0, height: 44 }} showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: space.xs, alignItems: "center" }}>
        {shown.map(item => {
          const Icon = icons[item.key];
          const on = selected === item.key;
          return <Tap key={item.key} onPress={() => pick(item.key)} accessibilityLabel={item.label} accessibilityState={{ selected: on }}
            style={{ height: 44, minWidth: 44, paddingHorizontal: space.sm, justifyContent: "center", alignItems: "center", gap: 1 }}>
            <Icon size={18} color={on ? colors.accentText : colors.ink} />
            {!!item.value && <T variant="caption" weight="600" numberOfLines={1} maxFontSizeMultiplier={1.25} color={on ? "accentText" : "ink2"}>{item.value}</T>}
          </Tap>;
        })}
      </ScrollView>
    </Glass>}
  </>;
}

export function WorkChoices({ actions, pick, landing }: Props & { landing?: boolean }) {
  const { colors } = useTheme();
  const rows = actions.map(item => {
    const Icon = icons[item.key];
    return <Row key={item.key} title={item.label} leading={<Icon color={colors.ink} size={20} />} onPress={() => pick(item.key)} />;
  });
  return landing ? <ScrollView contentContainerStyle={{ padding: space.md }}>
    <T variant="headline" accessibilityRole="header" style={{ padding: space.md }}>Chat work</T>{rows}
  </ScrollView> : <Sheet title="Chat work">{rows}</Sheet>;
}

export function WorkSurface({ box, modal, close, children }: { box: WindowBox; modal: boolean; close: () => void; children: ReactNode }) {
  const { colors } = useTheme();
  const body = <WorkPage.Provider value={close}><View style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: colors.canvas, overflow: "hidden", borderRadius: modal ? 24 : 0 }}>{children}</View></WorkPage.Provider>;
  if (!modal) return body;
  return <Modal visible transparent animationType="fade" onRequestClose={close} supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]}>
    <View accessibilityViewIsModal onAccessibilityEscape={close} style={{ flex: 1, ...menuBounds(box) }}>
      <Pressable style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} onPress={close} accessibilityLabel="Dismiss chat work" />
      {body}
    </View>
  </Modal>;
}
