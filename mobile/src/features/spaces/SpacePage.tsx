// A space: its name, who can open it, its panels and cards. The bar pins it to Home, shares it (its maker
// only) and has its menu. Add panel belongs to the Duo rail or the header, never over content.
import { requireNativeView } from "expo";
import { MenuView } from "@react-native-menu/menu";
import { type Href, router, Stack, useLocalSearchParams } from "expo-router";
import { Ellipsis, Pin, PinOff, Plus, Share } from "lucide-react-native";
import { type ComponentRef, useCallback, useEffect, useRef, useState } from "react";
import { Alert, ScrollView, View, type ViewProps } from "react-native";
import { Fold } from "../../../modules/botkins-fold";
import type { SpaceSummary } from "@/link/types";
import { useCan, usePart } from "@/state/hooks";
import { trackResource } from "@/state/ledger";
import { api, attempt } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { useAppActive } from "@/state/useAppActive";
import { EmptyState, IconButton, Loading, Page, space as gap, type TextPromptOptions, useOnShow, useShape, useTextPrompt, useTheme } from "@/ui";
import { resolveAccessibleSpace } from "../../../link-host/a2ui.mjs";
import { lookingAt, openNewPanel, openShare, setPinned, useSpaces, useSpacesOn } from "./data";
import { holds, NOTIFY, spaceRoute, spaceTitle, whoCanOpen } from "./logic";
import { SpaceView } from "./SpaceView";

function rename(space: SpaceSummary, ask: (options: TextPromptOptions) => void) {
  ask({
    title: "Rename space",
    value: space.name,
    confirm: "Rename",
    onSubmit: (value) => {
      const name = value.slice(0, 40);
      if (name !== space.name) void attempt(api["spaces.rename"](space.id, name));
    },
  });
}

function remove(space: SpaceSummary) {
  Alert.alert("Delete " + space.name + " and its " + holds(space) + "?", undefined, [
    { text: "Cancel", style: "cancel" },
    {
      text: "Delete",
      style: "destructive",
      onPress: () =>
        void attempt(api["spaces.remove"](space.id).then(() => true)).then((done) => {
          if (done && router.canGoBack()) router.back();
        }),
    },
  ]);
}

/** Pin, Share and the menu, for the bar. Also used over a space shown from the list. */
function BarButtons({ space, spaces, mayAdd, onRail }: { space: SpaceSummary; spaces: SpaceSummary[]; mayAdd: boolean; onRail: boolean }) {
  const { colors } = useTheme();
  const prompt = useTextPrompt();
  const own = space.can === "own" && !space.merged;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: gap.xs }}>
      <IconButton icon={space.pinned ? PinOff : Pin} label={space.pinned ? "Take off Home" : "Pin to Home"} onPress={() => setPinned(spaces, space.id, !space.pinned)} />
      {own && <IconButton icon={Share} label="Share" onPress={() => openShare(space.id)} />}
      <MenuView
        title={spaceTitle(space)}
        actions={[
          ...(mayAdd ? [{ id: "panel", title: "New panel…", image: "plus.rectangle" }] : []),
          { id: "notify", title: "Notify me", image: "bell", subactions: NOTIFY.map((choice) => ({ id: "notify:" + choice.value, title: choice.label, state: space.notify === choice.value ? ("on" as const) : ("off" as const) })) },
          ...(own ? [{ id: "rename", title: "Rename", image: "pencil", attributes: { disabled: !!space.builtin } }] : []),
          ...(own && !space.builtin ? [{ id: "delete", title: "Delete space", image: "trash", attributes: { destructive: true } }] : []),
        ]}
        onPressAction={({ nativeEvent }) => {
          const action = nativeEvent.event;
          if (action === "panel") openNewPanel(space.id);
          else if (action === "rename") rename(space, prompt.ask);
          else if (action === "delete") remove(space);
          else if (action.startsWith("notify:")) void attempt(api["link.spaces.notify"](space.id, action.slice(7) as SpaceSummary["notify"]));
        }}
      >
        <View accessible accessibilityRole="button" accessibilityLabel={"Options for " + spaceTitle(space)} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
          <Ellipsis size={20} color={colors.ink} strokeWidth={2.2} />
        </View>
      </MenuView>
      {mayAdd && !onRail && <IconButton icon={Plus} label="Add panel" size={44} onPress={() => openNewPanel(space.id)} />}
      {prompt.node}
    </View>
  );
}

const panelAction = [{ key: "add-panel", label: "Add panel", symbol: "plus", value: "", selected: "no" }];
const Rail = Fold?.hasWorkBar?.() ? requireNativeView<ViewProps & {
  items: typeof panelAction;
  onWorkReady: (e: { nativeEvent: { ready: boolean } }) => void;
  onWorkPress: (e: { nativeEvent: { key: string } }) => void;
}>("BotkinsFold") : null;

export default function SpacePage() {
  const { id, panel } = useLocalSearchParams<{ id: string; panel?: string }>();
  const on = useSpacesOn();
  const synced = useApp((state) => state.synced);
  const spaces = useSpaces();
  const space = resolveAccessibleSpace(spaces, id);
  const target = space?.apps?.find(app => panel ? app.key === panel || app.id === panel : space.standalone);
  useEffect(() => {
    if (target && space && synced) router.replace(spaceRoute(space.id, target.id) as Href);
  }, [synced, space?.id, target?.id]);
  const projects = usePart("projects");
  const shown = useOnShow();
  const shape = useShape();
  const mayAdd = useCan("today", "create") && !space?.apps && (space?.can === "own" || space?.can === "edit");
  const rail = on && shown && mayAdd && shape.duo && shape.hasWorkRail && Rail;
  const [ready, setReady] = useState(false);
  useEffect(() => { if (!rail) setReady(false); }, [rail]);
  const active = useAppActive(shown);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const deniedToastForRef = useRef("");
  const scrollToPanelY = useCallback((y: number) => {
    scrollRef.current?.scrollTo({ y: Math.max(0, y - 24), animated: true });
  }, []);
  // Surface a clear error toast when a deep link targets an unknown or forbidden space.
  useEffect(() => {
    if (!on || !synced || space || !id) return;
    if (deniedToastForRef.current === id) return;
    deniedToastForRef.current = id;
    showToast(`Space "${id}" isn't available or you don't have access to it.`, "error");
  }, [on, synced, space, id]);
  // The computer is told who is looking, so others see it and no alert is sent about what is on screen.
  // It forgets after a while, so the page says it again — only while visible and the app is active.
  useEffect(() => {
    if (!on || !space?.id || !active) return;
    const entry = trackResource("timer", "SpacePage", "presence");
    lookingAt(space.id);
    const again = setInterval(() => {
      entry.bump();
      lookingAt(space.id);
    }, 60_000);
    return () => {
      clearInterval(again);
      entry.release();
      lookingAt(null);
    };
  }, [on, space?.id, active]);

  if (!on)
    return (
      <Page title="Spaces">
        <EmptyState title="Update the app on your computer" />
      </Page>
    );
  if (!space) return <Page title="Space">{synced ? <EmptyState title="Space unavailable" text="This space doesn't exist or you don't have access to it." /> : <Loading />}</Page>;
  if (target) return <Loading />;
  const project = space.projectId ? projects?.find((one) => one.id === space.projectId)?.name : undefined;
  return (
    <View style={{ flex: 1 }}>
      <Page scrollRef={scrollRef} title={spaceTitle(space)} caption={[whoCanOpen(space), project].filter(Boolean).join(" · ")}>
        <Stack.Screen options={{ headerRight: () => <BarButtons space={space} spaces={spaces} mayAdd={mayAdd} onRail={!!rail && ready} /> }} />
        <SpaceView space={space} focusPanelKey={panel} onFocusPanelY={scrollToPanelY} />
      </Page>
      {rail && Rail && <Rail collapsable={false} pointerEvents="none" style={{ position: "absolute", width: 1, height: 1 }}
        items={panelAction} onWorkReady={e => setReady(e.nativeEvent.ready)}
        onWorkPress={e => { if (e.nativeEvent.key === "add-panel") openNewPanel(space.id); }} />}
    </View>
  );
}
