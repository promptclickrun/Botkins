// Current hosts send a flat gallery. Keep the legacy page browser for older computers.
import { useScrollToTop } from "expo-router";
import { MailOpen, Menu, Plus } from "lucide-react-native";
import { openDrawer } from "@/ui/PhoneMenu";
import { usePageRoot } from "@/ui/pageRoot";
import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import Animated, { useAnimatedRef, useAnimatedScrollHandler, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { changedSpaces } from "@/features/chat/unread";
import type { BoardScroll } from "@/features/home/BotBoard";
import type { SpaceSummary } from "@/link/types";
import { useCan, useReady } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { type PanelPin, usePrefs } from "@/state/prefs";
import { panelHeadline } from "@/state/widgetData";
import { useApp } from "@/state/store";
import { BackdropLayer, CompactHeader, Dot, EmptyState, HoldMenu, IconButton, IconTile, Label, LinkBanner, Loading, Page, radius, space as gap, T, Tap, type TextPromptOptions, tint, useFrozenWhenHidden, useShape, useTabReady, useTextPrompt, useTheme } from "@/ui";
import { markSpacesRead, openNewPanel, openPanel, openShare, openSpace, setPanelPinned, setPinned, useArranging, useSpaceContent, useSpaces, useSpacesOn } from "./data";
import { AppGrid } from "./AppGrid";
import { DrawerCanvas } from "@/ui/drawerOffset";
import { spaceIcon } from "./icons";
import { panelPinsHere, rowLine, spaceSections, spaceTitle, withMove } from "./logic";

/** A tile's ground: translucent surface over a backdrop, solid surface without one (as `Group` does). */
function Tile({ children, height, style }: { children: ReactNode; height: number; style?: object }) {
  const { colors, dark } = useTheme();
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  const frame = { minHeight: height, borderRadius: radius.lg, padding: gap.md + 2, overflow: "hidden" as const, ...style };
  if (hasBackdrop) {
    return (
      <View
        style={[
          frame,
          {
            backgroundColor: tint(colors.surface, dark ? 0.62 : 0.84),
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: dark ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.09)",
          },
        ]}
      >
        {children}
      </View>
    );
  }
  return <View style={[frame, { backgroundColor: colors.surface }]}>{children}</View>;
}

/** What a pinned space's first panel says, for its tile: "Inbox · 4 need a reply". */
function FirstLine({ space }: { space: SpaceSummary }) {
  const { content } = useSpaceContent(space.id);
  const panel = content?.panels.find((one) => !one.hidden);
  const value = panel && panelHeadline(panel).value;
  if (!panel || !value) return null;
  return (
    <T variant="footnote" color="ink2" numberOfLines={2}>
      <T variant="footnote" weight="600" color="ink2">
        {panel.title}
      </T>
      {" · " + value}
    </T>
  );
}

function newSpace(ask: (options: TextPromptOptions) => void) {
  ask({
    title: "New space",
    confirm: "Create",
    onSubmit: (value) => void attempt(api["spaces.create"]({ name: value.slice(0, 40) })).then((id) => id && openSpace(id)),
  });
}

function SpaceTile({ space, spaces, big }: { space: SpaceSummary; spaces: SpaceSummary[]; /** On Home: taller, with what its first panel says. */ big?: boolean }) {
  const up = withMove(spaces, space.id, -1);
  const down = withMove(spaces, space.id, 1);
  const title = spaceTitle(space);
  const pinWord = space.pinned ? "Take off Home" : "Pin to Home";
  const actions = [
    ...(space.changed > 0 ? [{ name: "read", label: "Mark as read" }] : []),
    { name: "pin", label: pinWord },
    ...(up ? [{ name: "up", label: "Move up" }] : []),
    ...(down ? [{ name: "down", label: "Move down" }] : []),
  ];
  const run = (name: string) => {
    if (name === "read") void markSpacesRead([space.id]);
    else if (name === "pin") setPinned(spaces, space.id, !space.pinned);
    else if (name === "up" && up) void attempt(api["link.spaces.arrange"](up));
    else if (name === "down" && down) void attempt(api["link.spaces.arrange"](down));
    else if (name === "share") openShare(space.id);
  };
  return (
    <HoldMenu
      title={title}
      actions={[
        ...(space.changed > 0 ? [{ id: "read", title: "Mark as read", image: "envelope.open" }] : []),
        { id: "pin", title: pinWord, image: space.pinned ? "pin.slash" : "pin" },
        { id: "up", title: "Move up", image: "arrow.up", attributes: { disabled: !up } },
        { id: "down", title: "Move down", image: "arrow.down", attributes: { disabled: !down } },
        ...(space.can === "own" && !space.merged ? [{ id: "share", title: "Share", image: "square.and.arrow.up" }] : []),
      ]}
      onPressAction={({ nativeEvent }) => run(nativeEvent.event)}
    >
      <Tap
        onPress={() => openSpace(space.id)}
        feel="select"
        sink={1}
        hitSlop={0}
        accessibilityLabel={title + ", " + rowLine(space) + (space.changed > 0 ? ", changed" : "")}
        accessibilityHint="Long press for more"
        accessibilityActions={actions}
        onAccessibilityAction={(event) => run(event.nativeEvent.actionName)}
      >
        <Tile height={big ? 168 : 112}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: gap.sm }}>
            <IconTile icon={spaceIcon(space)} />
            {space.changed > 0 && <Dot size={8} />}
          </View>
          <T variant={big ? "title3" : "headline"} numberOfLines={1}>
            {title}
          </T>
          <T variant="footnote" color="muted" numberOfLines={big ? 1 : 2}>
            {rowLine(space)}
          </T>
          {big && (
            <View style={{ flex: 1, justifyContent: "flex-end", paddingTop: gap.sm }}>
              <FirstLine space={space} />
            </View>
          )}
        </Tile>
      </Tap>
    </HoldMenu>
  );
}


/**
 * Page's frame for a tab's root, with a scroll view the list can scroll itself: a dragged space
 * near the top or bottom edge scrolls the page (Page has no handle on its scroll view). Keep it
 * like Page's, and like Home's own frame. The title and its actions stay above the scroll view.
 */
function SpacesFrame({ children, scroll, scrollEnabled, actions }: { children: ReactNode; scroll: BoardScroll; scrollEnabled: boolean; actions?: ReactNode }) {
  useScrollToTop(scroll.ref);
  const { colors } = useTheme();
  const backdrop = usePrefs((prefs) => prefs.backdrop);
  const hasBackdrop = backdrop !== "clean";
  const insets = useSafeAreaInsets();
  // Beside the side rail on iPhone Duo, and with no room for a tab bar that is in the rail.
  const shape = useShape();
  const pushed = usePageRoot();
  const { height } = useWindowDimensions();
  const view = useSharedValue(0);
  const content = useSharedValue(0);
  const { edges, offset, max } = scroll;
  // The scroll view starts under the title bar: a dragged space scrolls it from the bar's bottom edge.
  const [scrollTop, setScrollTop] = useState(0);
  useEffect(() => {
    edges.value = { top: Math.max(insets.top, scrollTop), bottom: height - (shape.margins?.marginBottom ?? 0) - shape.tabRoom - insets.bottom };
  }, [edges, insets.top, insets.bottom, height, shape.tabRoom, scrollTop, shape.margins?.marginBottom]);
  const left = gap.xl + shape.left;
  const right = gap.xl + shape.right;
  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => {
      offset.value = event.contentOffset.y;
    },
  });
  return (
    <View style={{ flex: 1, ...shape.margins, backgroundColor: hasBackdrop ? "transparent" : colors.canvas }}>
      {hasBackdrop && <BackdropLayer backdrop={backdrop} />}
      <CompactHeader title={shape.phoneDock && !pushed ? "Spaces" : <View style={{ flexDirection: "row", alignItems: "center", gap: gap.md }}>
        <IconButton icon={Menu} label="Menu" size={44} variant="soft" onPress={openDrawer} />
        <T variant="title2" accessibilityRole="header" style={{ flexShrink: 1 }}>Spaces</T>
      </View>} actions={actions} top={pushed ? 0 : insets.top} left={left} right={right} />
      <Animated.ScrollView
        ref={scroll.ref}
        style={{ flex: 1, backgroundColor: "transparent" }}
        contentContainerStyle={{ paddingLeft: left, paddingRight: right, paddingTop: gap.xs, paddingBottom: shape.tabRoom + insets.bottom + gap.xxl, gap: gap.xl }}
        contentInsetAdjustmentBehavior="never"
        showsVerticalScrollIndicator={false}
        scrollEnabled={scrollEnabled}
        onScroll={onScroll}
        scrollEventThrottle={16}
        onLayout={(event) => {
          setScrollTop(event.nativeEvent.layout.y);
          view.value = event.nativeEvent.layout.height;
          max.value = Math.max(0, content.value - view.value);
        }}
        onContentSizeChange={(_, h) => {
          content.value = h;
          max.value = Math.max(0, content.value - view.value);
        }}
      >
        <LinkBanner />
        {children}
      </Animated.ScrollView>
    </View>
  );
}

/** One panel pinned to Home, as a small tile: its title and space, and what it says. A tap opens it; a hold takes it off Home. */
function PinnedPanelTile({ pin, space }: { pin: PanelPin; space: SpaceSummary }) {
  const { content } = useSpaceContent(pin.spaceId);
  const panel = content?.panels.find((one) => one.id === pin.panelId);
  if (!panel) return null;
  const line = ["Panel in " + spaceTitle(space), panelHeadline(panel).value].filter(Boolean).join(" · ");
  const unpin = () => setPanelPinned(pin, false);
  return (
    <HoldMenu title={panel.title} actions={[{ id: "unpin", title: "Take off Home", image: "pin.slash" }]} onPressAction={unpin}>
      <Tap
        onPress={() => openPanel(pin.spaceId, pin.panelId)}
        feel="select"
        sink={1}
        hitSlop={0}
        accessibilityLabel={panel.title + ", " + line}
        accessibilityHint="Long press for more"
        accessibilityActions={[{ name: "unpin", label: "Take off Home" }]}
        onAccessibilityAction={unpin}
      >
        <Tile height={64} style={{ justifyContent: "center", paddingVertical: gap.sm }}>
          <T variant="caption" color="muted" weight="400" numberOfLines={1}>
            {panel.title + " · " + spaceTitle(space)}
          </T>
          <T variant="headline" numberOfLines={1}>
            {panelHeadline(panel).value ?? "Open"}
          </T>
        </Tile>
      </Tap>
    </HoldMenu>
  );
}

/** The panels pinned to Home, under the spaces. */
function PinnedPanels({ spaces }: { spaces: SpaceSummary[] }) {
  const saved = usePrefs((prefs) => prefs.homePanels);
  const pins = useMemo(() => panelPinsHere(saved, spaces), [saved, spaces]);
  if (!pins.length) return null;
  return (
    <View>
      <Label>Panels on Home</Label>
      <TwoUp>
        {pins.map((pin) => {
          const space = spaces.find((one) => one.id === pin.spaceId);
          return space ? <PinnedPanelTile key={pin.spaceId + ":" + pin.panelId} pin={pin} space={space} /> : null;
        })}
      </TwoUp>
    </View>
  );
}

/** Children two to a row, each half the width less the gap; a last one alone keeps a half. */
function TwoUp({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: gap.md }}>{children}</View>;
}
const HALF = { width: "48.2%" } as const;

const SECTION_TITLES = { Pinned: "On Home", More: "More", "From members": "From members" } as const;

/** Every space, in its section, as tiles. A move from a tile's menu is shown at once; the computer's own order follows. */
function SpaceGrid({ spaces, onNew }: { spaces: SpaceSummary[]; onNew?: () => void }) {
  const { colors } = useTheme();
  const you = useApp((state) => state.parts.meta?.you);
  const viewer = { owner: you?.kind !== "member", admin: you?.kind === "owner" && you.admin === true };
  const shown = useArranging(spaces).shown;
  const sections = spaceSections(shown, viewer);
  return (
    <View style={{ gap: gap.xl }}>
      {sections.map((section) => (
        <View key={section.title}>
          <Label>{SECTION_TITLES[section.title]}</Label>
          <TwoUp>
            {section.spaces.map((space) => (
              <View key={space.id} style={HALF}>
                <SpaceTile space={space} spaces={shown} big={section.title === "Pinned"} />
              </View>
            ))}
            {section.title === "More" && onNew && (
              <Tap onPress={onNew} feel="select" accessibilityLabel="New space" style={{ width: "100%", height: 52, borderRadius: radius.lg, borderWidth: 1.5, borderStyle: "dashed", borderColor: colors.lineStrong, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: gap.sm }}>
                <Plus size={18} color={colors.ink2} strokeWidth={2.2} />
                <T variant="subhead" weight="600" color="ink2">
                  New space
                </T>
              </Tap>
            )}
          </TwoUp>
        </View>
      ))}
    </View>
  );
}

const SpacesBody = memo(function SpacesBody({
  synced,
  spaces,
  canCreate,
  onNew,
}: {
  synced: boolean;
  spaces: SpaceSummary[];
  canCreate: boolean;
  onNew: () => void;
}) {
  if (!synced) return <Loading />;
  if (spaces.some(space => space.apps)) return <AppGrid spaces={spaces} create={canCreate ? onNew : undefined} />;
  return (
    <>
      {!spaces.length ? (
        <EmptyState title="No spaces yet" action={canCreate ? "New space" : undefined} onAction={canCreate ? onNew : undefined} />
      ) : (
        <SpaceGrid spaces={spaces} onNew={canCreate ? onNew : undefined} />
      )}
      <PinnedPanels spaces={spaces} />
    </>
  );
});

export default function Spaces() {
  const ready = useTabReady();
  const on = useSpacesOn();
  const rawSynced = useReady();
  const rawSpaces = useSpaces();
  const mayCreate = useCan("today", "create");
  const mayChat = useCan("agents", "chat");
  const prompt = useTextPrompt();
  const frozen = useFrozenWhenHidden({ synced: rawSynced, spaces: rawSpaces });
  const { synced, spaces } = frozen;
  const source = spaces.find(s => s.builtin === "today" && s.mine && s.apps);
  const canCreate = mayCreate && (!spaces.some(s => s.apps) || (!!source && mayChat));
  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const scrollOffset = useSharedValue(0);
  const scrollMax = useSharedValue(0);
  const scrollEdges = useSharedValue({ top: 0, bottom: 0 });
  const scroll = useMemo<BoardScroll>(
    () => ({ ref: scrollRef, offset: scrollOffset, max: scrollMax, edges: scrollEdges }),
    [scrollRef, scrollOffset, scrollMax, scrollEdges],
  );
  const [dragging, setDragging] = useState(false);
  // A page left in the middle of a drag must not keep its scrolling off.
  useEffect(() => () => setDragging(false), []);
  if (!on)
    return (
      <Page tab title="Spaces">
        <EmptyState title="Update the app on your computer" />
      </Page>
    );
  const ask = () => source ? openNewPanel(source.id, true) : newSpace(prompt.ask);
  const unreadSpaces = changedSpaces(spaces);
  const headerActions = (unreadSpaces.length > 0 || canCreate) ? (
    <>
      {unreadSpaces.length > 0 && (
        <IconButton
          icon={MailOpen}
          label="Mark all as read"
          variant="soft"
          size={44}
          onPress={() => void markSpacesRead(unreadSpaces.map((space) => space.id))}
        />
      )}
      {canCreate && <IconButton icon={Plus} label="New space" variant="accent" size={44} onPress={ask} />}
    </>
  ) : undefined;
  return (
    <DrawerCanvas><SpacesFrame scroll={scroll} scrollEnabled={!dragging} actions={headerActions}>
      {prompt.node}
      {!ready ? <Loading /> : <SpacesBody synced={synced} spaces={spaces} canCreate={canCreate} onNew={ask} />}
    </SpacesFrame></DrawerCanvas>
  );
}
