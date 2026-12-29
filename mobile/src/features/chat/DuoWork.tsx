import { requireNativeView } from "expo";
import { Activity, Ellipsis, GitPullRequest, ListChecks, ListEnd, PanelRight, Users } from "lucide-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { Keyboard, View, type ViewProps } from "react-native";
import type Svg from "react-native-svg";
import { Fold } from "../../../modules/botkins-fold";
import { Row, Sheet, useEdgePaneRegistration, useTheme } from "@/ui";
import { markColored, ProviderIcon } from "@/ui/ProviderIcon";
import type { BarButton, ChatKey, WorkAction, WorkKey } from "./duoActions";
import { useElapsedClock } from "./useElapsedClock";
import { clock } from "../../../../desktop/src/shared/contextRail";

const icons = { todos: ListChecks, panes: PanelRight, agents: Users, activity: Activity, queue: ListEnd, pr: GitPullRequest, more: Ellipsis };
const Anchor = Fold?.hasWorkBar?.() ? requireNativeView<ViewProps & {
  items: (BarButton<string> & { selected: string })[];
  onWorkReady: (e: { nativeEvent: { ready: boolean } }) => void;
  onWorkPress: (e: { nativeEvent: { key: string } }) => void;
}>("BotkinsFold") : null;
/** This phone and build have the system's bar to put buttons in. */
export const hasDuoBar = !!Anchor;
// Older builds can show single actions, but a menu button would have no choices.
export const hasDuoMenus = hasDuoBar && !!Fold?.hasWorkMenus?.();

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

/** The model maker's mark as a picture for the native bar: the header's own drawing, made out of sight. */
function MarkPicture({ family, onPicture }: { family: string; onPicture: (data?: string) => void }) {
  const svg = useRef<Svg>(null);
  return (
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ position: "absolute", opacity: 0 }}>
      <ProviderIcon provider={family} size={20} svgRef={svg} onLayout={() => svg.current?.toDataURL(onPicture, { width: 20, height: 20 })} />
    </View>
  );
}

/** UIKit owns the buttons while ready. Otherwise the chat header fits them into the current pane. */
export function DuoBar<K extends string = WorkKey | ChatKey>({ actions, selected, pick, since, mark, onReady }: {
  actions: (BarButton<K> & { on?: "yes" })[]; selected?: K; pick: (key: K) => void;
  /** The model maker's mark, for the model button. */
  mark?: string;
  since?: number; onReady: (ready: boolean) => void;
}) {
  const active = !!Anchor && actions.length > 0;
  // Activity can move into More as the rail shrinks. Only a visible label needs the clock.
  const now = useElapsedClock(active && !!since && actions.some(item => item.key === "activity"));
  const [picture, setPicture] = useState<{ family: string; data?: string }>();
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
  const image = picture && picture.family === mark ? picture.data : undefined;
  return <>
    {!!mark && actions.some(item => item.key === "model") && <MarkPicture key={mark} family={mark} onPicture={data => setPicture({ family: mark, data })} />}
    <Anchor collapsable={false} pointerEvents="none" style={{ position: "absolute", width: 1, height: 1 }}
      items={actions.map(item => ({
        ...item, value: item.key === "activity" && since ? clock(now - since) : item.value,
        selected: item.on || item.key === selected ? "yes" : "no",
        ...(item.key === "model" && image && { image, ...(!markColored(mark!) && { template: "yes" as const }) }),
      }))}
      onWorkReady={e => { if (attached.current) onReady(e.nativeEvent.ready); }}
      onWorkPress={e => { if (attached.current) pick(e.nativeEvent.key as K); }} />
  </>;
}

export function WorkChoices({ actions, pick }: { actions: WorkAction[]; pick: (key: WorkKey) => void }) {
  const { colors } = useTheme();
  const rows = actions.map(item => {
    const Icon = icons[item.key];
    return <Row key={item.key} title={item.label} leading={<Icon color={colors.ink} size={20} />} onPress={() => pick(item.key)} />;
  });
  return <Sheet title="Chat work">{rows}</Sheet>;
}
