import { requireNativeView } from "expo";
import { Activity, Ellipsis, GitPullRequest, ListChecks, ListEnd, PanelRight, Users } from "lucide-react-native";
import { useLayoutEffect, useRef } from "react";
import { Keyboard, type ViewProps } from "react-native";
import { Fold } from "../../../modules/botkins-fold";
import { Row, Sheet, useEdgePaneRegistration, useTheme } from "@/ui";
import type { WorkAction, WorkKey } from "./duoActions";
import { useElapsedClock } from "./useElapsedClock";
import { clock } from "../../../../desktop/src/shared/contextRail";

type Props = { actions: WorkAction[]; selected?: WorkKey; pick: (key: WorkKey) => void };
const icons = { todos: ListChecks, panes: PanelRight, agents: Users, activity: Activity, queue: ListEnd, pr: GitPullRequest, more: Ellipsis };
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
export function DuoBar({ actions, selected, pick, since, onReady }: Props & {
  since?: number; onReady: (ready: boolean) => void;
}) {
  const active = !!Anchor && actions.length > 0;
  // Activity can move into More as the rail shrinks. Only a visible label needs the clock.
  const now = useElapsedClock(active && !!since && actions.some(item => item.key === "activity"));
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
    items={actions.map(item => ({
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
