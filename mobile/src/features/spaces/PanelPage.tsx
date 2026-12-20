// A panel opened as a full-screen app: zero header bar, edge-to-edge canvas, and floating glass
// corner controls. The gallery is one tap away even from a shortcut or a deep link.
import { MenuView } from "@react-native-menu/menu";
import { type Href, router, Stack, useIsFocused, useLocalSearchParams } from "expo-router";
import { ChevronLeft, Ellipsis, Menu, Pin, PinOff, StickyNote } from "lucide-react-native";
import { useEffect } from "react";
import { Alert, ScrollView, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DrawerCanvas } from "@/ui/drawerOffset";
import { usePageInsets } from "@/ui/windowRegion";
import { openChat } from "@/features/chat/navigate";
import { onBar } from "@/features/all/open";
import { useApp } from "@/state/store";
import type { PanelView, SpaceSummary } from "@/link/types";
import { useCan, useOnline } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Blocks, EmptyState, Glass, Loading, slopFor, space as gap, T, Tap, useEdgePaneRegistration, useTheme } from "@/ui";
import { markItemSeen, openVersions, panelState, setPanelPinned, shareApp, sharePanelSnapshot, usePanelPinned, usePanelSqliteSupported, useSpaces, useSpaceContent } from "./data";
import { isApp, noteBadge, panelLayout } from "./logic";

const SIZES: { value: PanelView["size"]; label: string }[] = [
  { value: "small", label: "Small" },
  { value: "wide", label: "Wide" },
  { value: "tall", label: "Tall" },
];

const GLASS_SIZE = 44;
const GLASS_ITEM = 44;

/** The panel's menu: refresh, size, order, hide, its chat, remove. What a person may do follows their role and what they may do in the space. */
function PanelMenu({ panel, space, first, last }: { panel: PanelView; space: SpaceSummary; first: boolean; last: boolean }) {
  const { colors } = useTheme();
  const canUse = useCan("today", "use");
  const canManage = useCan("today", "manage");
  const canDelete = useCan("today", "delete");
  const panelSqlite = usePanelSqliteSupported();
  const acts = space.can === "own" || space.can === "edit";
  const off = (disabled: boolean) => (disabled ? { attributes: { disabled: true } } : {});
  const hasVersions = panelSqlite && (panel.blocks.some((b) => b.type === "html") || (panel.versionCount ?? 0) > 0);
  const actions = [
    ...(space.apps && space.can === "own" ? [{ id: "share", title: "Share and invite", image: "square.and.arrow.up" }] : []),
    ...(canUse && acts ? [{ id: "refresh", title: "Refresh", image: "arrow.clockwise" }] : []),
    ...(hasVersions ? [{ id: "versions", title: "Versions", image: "clock.arrow.circlepath" }] : []),
    ...(panelSqlite ? [{ id: "snapshot", title: "Share a snapshot", image: "square.and.arrow.up" }] : []),
    ...(canManage && acts && !space.apps
      ? [
          { id: "size", title: "Panel size", subtitle: SIZES.find((size) => size.value === panel.size)?.label, image: "rectangle.expand.vertical", subactions: SIZES.map((size) => ({ id: "size:" + size.value, title: size.label, state: panel.size === size.value ? ("on" as const) : ("off" as const) })) },
          { id: "earlier", title: "Earlier", image: "arrow.up", ...off(first) },
          { id: "later", title: "Later", image: "arrow.down", ...off(last) },
          { id: "hide", title: panel.hidden ? "Show" : "Hide", image: panel.hidden ? "eye" : "eye.slash" },
        ]
      : []),
    ...(panel.chatId ? [{ id: "chat", title: "Open original chat", image: "bubble.left" }] : []),
    ...(panel.refreshChatId ? [{ id: "history", title: "Open refresh history", image: "clock.arrow.circlepath" }] : []),
    ...(space.apps && canManage && acts ? [{ id: "hide", title: panel.hidden ? "Show" : "Hide", image: panel.hidden ? "eye" : "eye.slash" }] : []),
    ...(canDelete && acts && (!space.standalone || space.can === "own") ? [{ id: "delete", title: space.apps ? "Remove space" : "Remove panel", image: "trash", attributes: { destructive: true } }] : []),
  ];
  if (!actions.length) return null;
  const remove = () =>
    Alert.alert("Remove " + panel.title + "?", undefined, [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => void attempt((space.standalone ? api["spaces.remove"](space.id) : api.changePanel(panel.id, "delete")).then(() => true), "Removed").then((done) => done && goBack()) },
    ]);
  return (
    <MenuView
      title={panel.title}
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        const action = nativeEvent.event;
        if (action === "refresh") void attempt(api.refreshPanel(panel.id), "Refreshing");
        else if (action === "share") shareApp(space, panel.id);
        else if (action === "versions") openVersions(space.id, panel.id);
        else if (action === "snapshot") sharePanelSnapshot(panel);
        else if (action.startsWith("size:")) void attempt(api.changePanel(panel.id, action.slice(5) as PanelView["size"]));
        else if (action === "earlier" || action === "later") void attempt(api.changePanel(panel.id, action));
        else if (action === "hide") void attempt(api.changePanel(panel.id, panel.hidden ? "show" : "hide"), panel.hidden ? "Shown" : "Hidden");
        else if (action === "chat" && panel.chatId) openChat(panel.chatId);
        else if (action === "history" && panel.refreshChatId) openChat(panel.refreshChatId);
        else if (action === "delete") remove();
      }}
    >
      <View accessible accessibilityRole="button" accessibilityLabel={"Options for " + panel.title} style={{ width: GLASS_ITEM, height: GLASS_ITEM, alignItems: "center", justifyContent: "center" }}>
        <Ellipsis size={19} color={colors.ink} strokeWidth={2.2} />
      </View>
    </MenuView>
  );
}

const openNotes = (spaceId: string, panelId: string) => router.push(("/space/notes?spaceId=" + encodeURIComponent(spaceId) + "&panelId=" + encodeURIComponent(panelId)) as unknown as Href);

/** Notes button inside the top-right floating glass pill. */
function NotesButton({ count, onPress }: { count: number; onPress: () => void }) {
  const { colors } = useTheme();
  const badge = noteBadge(count);
  return (
    <Tap onPress={onPress} sink={0.9} hitSlop={slopFor(GLASS_ITEM)} accessibilityLabel={count ? "Notes, " + count : "Notes"} accessibilityHint="Opens the panel's notes" style={{ width: GLASS_ITEM, height: GLASS_ITEM, alignItems: "center", justifyContent: "center" }}>
      <StickyNote size={18} color={colors.ink} strokeWidth={2.2} />
      {!!badge && (
        <View pointerEvents="none" style={{ position: "absolute", top: 2, right: 1, minWidth: 16, minHeight: 16, paddingHorizontal: 3, borderRadius: 8, backgroundColor: colors.accent, alignItems: "center", justifyContent: "center" }}>
          <T variant="caption" weight="700" color="onAccent" numberOfLines={1} maxFontSizeMultiplier={1}>
            {badge}
          </T>
        </View>
      )}
    </Tap>
  );
}

function goBack() {
  router.dismissTo(onBar("spaces") ? "/spaces" : "/place/spaces");
}

function PanelBack({ top }: { top: number }) {
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const { left, right } = usePageInsets(useSafeAreaInsets());
  const { id } = useLocalSearchParams<{ id: string }>();
  const focused = useIsFocused();
  const openMenu = () => router.push({ pathname: "/drawer", params: { app: id } } as Href);
  useEdgePaneRegistration({ active: focused, leading: { open: openMenu, label: "Menu" } });
  return (
    <View style={{ position: "absolute", top, left: left + gap.md, zIndex: 10, flexDirection: "row", gap: gap.sm }}>
      <Tap onPress={openMenu} sink={0.92} accessibilityLabel="Menu" accessibilityRole="button">
        <Glass interactive style={{ width: GLASS_SIZE, height: GLASS_SIZE, borderRadius: GLASS_SIZE / 2, alignItems: "center", justifyContent: "center", overflow: "hidden" }}><Menu size={21} color={colors.ink} /></Glass>
      </Tap>
      <Tap onPress={goBack} sink={0.92} hitSlop={slopFor(GLASS_SIZE)} accessibilityLabel="Back to Spaces" accessibilityRole="button">
        <View pointerEvents="none">
          <Glass interactive style={{ minWidth: GLASS_SIZE, height: GLASS_SIZE, flexDirection: "row", paddingHorizontal: gap.sm, borderRadius: GLASS_SIZE / 2, alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
            <ChevronLeft size={22} color={colors.ink} strokeWidth={2.2} />
            {width - left - right >= 370 && <T variant="subhead" weight="600" maxFontSizeMultiplier={1.25} style={{ paddingRight: 4 }}>Spaces</T>}
          </Glass>
        </View>
      </Tap>
    </View>
  );
}

function FloatingControls({ panel, space, first, last, notes, top }: { panel: PanelView; space: SpaceSummary; first: boolean; last: boolean; notes: boolean; top: number }) {
  const { colors } = useTheme();
  const pinned = usePanelPinned(space.id, panel.id);
  const { right } = usePageInsets(useSafeAreaInsets());
  return (
    <View style={{ position: "absolute", top, right: right + gap.md, zIndex: 10 }}>
      <Glass interactive style={{ height: GLASS_SIZE, borderRadius: GLASS_SIZE / 2, flexDirection: "row", alignItems: "center", paddingHorizontal: 4, overflow: "hidden" }}>
        {notes && <NotesButton count={panel.notes?.length ?? 0} onPress={() => openNotes(space.id, panel.id)} />}
        <Tap
          onPress={() => setPanelPinned({ spaceId: space.id, panelId: panel.id }, !pinned)}
          sink={0.9}
          hitSlop={slopFor(GLASS_ITEM)}
          accessibilityLabel={pinned ? "Unpin from Home" : "Pin to Home"}
          accessibilityRole="button"
          style={{ width: GLASS_ITEM, height: GLASS_ITEM, alignItems: "center", justifyContent: "center" }}
        >
          {pinned ? <PinOff size={18} color={colors.ink} strokeWidth={2.2} /> : <Pin size={18} color={colors.ink} strokeWidth={2.2} />}
        </Tap>
        <PanelMenu panel={panel} space={space} first={first} last={last} />
      </Glass>
    </View>
  );
}

export default function PanelPage() {
  const { spaceId: source, id } = useLocalSearchParams<{ spaceId: string; id: string }>();
  const insets = usePageInsets(useSafeAreaInsets());
  const { colors } = useTheme();
  const spaces = useSpaces();
  const space = spaces.find(s => s.apps?.some(app => app.id === id)) ?? spaces.find(s => s.id === source);
  const spaceId = space?.id ?? source;
  const { content, loading, error, retry } = useSpaceContent(spaceId);
  const synced = useApp(state => state.synced);
  const online = useOnline();
  const canUse = useCan("today", "use");
  const panelSqlite = usePanelSqliteSupported();
  const panels = content?.panels ?? [];
  const panel = (!space?.apps || space.apps.some(app => app.id === id)) ? panels.find((one) => one.id === id) : undefined;
  // Opened, so seen: its dot clears in its space, here and on the person's other devices; again when it changes while open.
  const updatedAt = panel?.updatedAt;
  const seenBefore = Math.max(content?.seenAt ?? 0, (id && content?.seenItems?.[id]) || 0);
  useEffect(() => {
    if (spaceId && id && updatedAt !== undefined && updatedAt > seenBefore) markItemSeen(spaceId, id, updatedAt);
  }, [spaceId, id, updatedAt, seenBefore]);
  const controlsTop = insets.top + gap.xs;
  const contentTop = controlsTop + GLASS_SIZE + gap.sm;
  if (!space || !panel) {
    return (
      <View onAccessibilityEscape={goBack} style={{ flex: 1, backgroundColor: colors.canvas }}>
        <PanelBack top={controlsTop} />
        <ScrollView contentContainerStyle={{ paddingTop: contentTop, paddingHorizontal: gap.xl, paddingBottom: insets.bottom }}>
          {!online ? <EmptyState title="This computer is offline" />
            : error ? <EmptyState title="Couldn't load this space" text={error} action="Try again" onAction={retry} />
            : !synced || (loading && space) ? <Loading /> : <EmptyState title="Space unavailable" />}
        </ScrollView>
      </View>
    );
  }
  const index = panels.indexOf(panel);
  const acts = space.can === "own" || space.can === "edit";
  const layout = panelLayout(panel, acts);
  return (
    <DrawerCanvas><View onAccessibilityEscape={goBack} style={{ flex: 1, backgroundColor: colors.canvas }}>
      <PanelBack top={controlsTop} />
      <Stack.Screen options={{ headerShown: false }} />
      {layout.fill ? (
        // Edge-to-edge full-screen HTML app: background extends under the status bar and floating glass controls.
        <Blocks blocks={panel.blocks} title={panel.title} fill top={contentTop} bottom={insets.bottom} state={panelState(panel, space, canUse, panelSqlite)} />
      ) : (
        <ScrollView
          style={{ flex: 1 }}
          contentInsetAdjustmentBehavior="never"
          contentContainerStyle={{ paddingTop: contentTop, paddingBottom: insets.bottom + gap.xl, paddingHorizontal: gap.xl, gap: gap.lg }}
        >
          <Blocks blocks={panel.blocks} title={panel.title} state={isApp(panel) ? panelState(panel, space, canUse, panelSqlite) : undefined} />
        </ScrollView>
      )}
      <FloatingControls panel={panel} space={space} first={index === 0} last={index === panels.length - 1} notes={layout.notesButton} top={controlsTop} />
    </View></DrawerCanvas>
  );
}
