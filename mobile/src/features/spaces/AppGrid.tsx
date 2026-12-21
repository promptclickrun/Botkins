import { type MenuAction, MenuView } from "@react-native-menu/menu";
import { ArrowRight, ChevronDown, Ellipsis, LayoutGrid, List, Pin, Search, Users, X } from "lucide-react-native";
import { useState } from "react";
import { useWindowDimensions, View } from "react-native";
import type { PanelStart, SpaceSummary } from "@/link/types";
import { brand, Dot, EmptyState, Field, IconButton, radius, space as gap, T, Tap, tint, useTheme } from "@/ui";
import { appCover, type SpaceApp } from "../../../../desktop/src/shared/spaceApps";
import { openPanel, openSpace, setPanelPinned, shareApp, usePanelPinned } from "./data";
import { appType, gallerySections } from "./gallery";
import { coverIcon, spaceIcon, START_ICONS } from "./icons";
import { spaceTitle, STARTS } from "./logic";

type Create = (start: PanelStart) => void;

// Only the chosen format goes to the sheet. The description stays in the
// native field there until the person picks a bot and presses Create.
function Starter({ create, dismiss }: { create: Create; dismiss?: () => void }) {
  const { colors, dark, control } = useTheme();
  const [start, setStart] = useState<PanelStart>("app");
  const choice = STARTS.find(item => item.value === start)!;
  const Icon = START_ICONS[start];
  return (
    <View style={{ alignItems: "center", gap: gap.md, padding: gap.lg, backgroundColor: tint(brand.clay, dark ? 0.23 : 0.11), borderRadius: radius.lg }}>
      <Icon size={72} strokeWidth={1} color={dark ? brand.peach : brand.clay} />
      {dismiss && <IconButton icon={X} label="Dismiss starter" onPress={dismiss} style={{ position: "absolute", right: gap.xs, top: gap.xs }} />}
      <T variant="headline" center>What would you like to make?</T>
      <View style={{ flexDirection: "row", flexWrap: "wrap", width: "100%", maxWidth: 380, alignItems: "center", justifyContent: "center", gap: gap.sm }}>
        <MenuView title="Start from" actions={STARTS.map((item): MenuAction => ({ id: item.value, title: item.label, state: item.value === start ? "on" : "off" }))}
          onPressAction={({ nativeEvent }) => {
            const selected = STARTS.find(item => item.value === nativeEvent.event);
            if (selected) setStart(selected.value);
          }}>
          <View accessible accessibilityRole="button" accessibilityLabel={`Start from ${choice.label}`}
            style={{ flexDirection: "row", alignItems: "center", gap: gap.xs, borderRadius: radius.pill, backgroundColor: colors.surface, minHeight: Math.max(44, control.button.md), paddingHorizontal: gap.lg }}>
            <T variant="subhead" weight="600">{choice.label}</T>
            <ChevronDown size={16} color={colors.muted} />
          </View>
        </MenuView>
        <Tap hitSlop={0} accessibilityLabel={`Describe a new space, ${choice.label}`} onPress={() => create(start)}
          style={{ flexGrow: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: gap.sm, minHeight: Math.max(44, control.button.md), paddingHorizontal: gap.lg, backgroundColor: colors.accent, borderRadius: radius.pill }}>
          <T variant="subhead" weight="600" color="onAccent">Describe it</T>
          <ArrowRight size={18} color={colors.onAccent} />
        </Tap>
      </View>
    </View>
  );
}

function AppTile({ app, space, width, list }: { app: SpaceApp; space: SpaceSummary; width: number; list: boolean }) {
  const { colors } = useTheme();
  const pinned = usePanelPinned(space.id, app.id);
  const cover = appCover(app);
  const Icon = coverIcon(app);
  const shared = space.access !== "private" || space.external;
  const state = [appType(app), shared && "shared", pinned && "pinned", app.changed && "updated", app.hidden && "hidden"].filter(Boolean).join(", ");
  return (
    <View style={{ width, borderRadius: radius.lg, overflow: list ? "visible" : "hidden", backgroundColor: list ? "transparent" : colors.surface }}>
      <Tap hitSlop={0} sink={1} accessibilityLabel={`Open ${app.title}, ${state}`} onPress={() => openPanel(space.id, app.id)}
        style={list ? { flexDirection: "row", alignItems: "center" } : { flexGrow: 1 }}>
        <View style={{ ...(list ? { width: Math.min(84, width / 4), height: 58, borderRadius: radius.md } : { height: Math.min(190, width / 1.7) }), backgroundColor: cover.background, alignItems: "center", justifyContent: "center" }}>
          <Icon size={list ? 32 : Math.min(86, width * 0.38)} color={cover.ink} strokeWidth={1.45} />
          {app.changed && app.hidden && <View style={{ position: "absolute", top: 8, right: 8 }}><Dot size={9} /></View>}
          {pinned && <View style={{ position: "absolute", top: 6, left: 6 }}><Pin size={list ? 12 : 16} color={cover.ink} /></View>}
        </View>
        <View style={{ flex: list ? 1 : undefined, minHeight: 58, justifyContent: "center", paddingLeft: gap.md, paddingRight: 44, paddingVertical: gap.sm }}>
          <T variant="callout" weight="600" numberOfLines={2}>{app.title}</T>
          <View style={{ flexDirection: "row", alignItems: "center", gap: gap.xs }}>
            <T variant="footnote" color="muted" style={{ flexShrink: 1 }}>{appType(app)}</T>
            {shared && <Users size={15} color={colors.muted} />}
          </View>
        </View>
      </Tap>
      <View style={{ position: "absolute", bottom: gap.sm, right: 0 }}>
        <MenuView title={app.title} actions={[
          { id: "pin", title: pinned ? "Unpin from Home" : "Pin to Home", image: pinned ? "pin.slash" : "pin" },
          ...(space.can === "own" ? [{ id: "share", title: "Share and invite", image: "square.and.arrow.up" }] : []),
        ]} onPressAction={({ nativeEvent: { event } }) => {
          if (event === "pin") setPanelPinned({ spaceId: space.id, panelId: app.id }, !pinned);
          if (event === "share") shareApp(space, app.id);
        }}>
          <View accessible accessibilityRole="button" accessibilityLabel={`Options for ${app.title}`} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}><Ellipsis size={20} color={colors.ink} /></View>
        </MenuView>
      </View>
    </View>
  );
}

export function AppGrid({ spaces, create }: { spaces: SpaceSummary[]; create?: Create }) {
  const [width, setWidth] = useState(0);
  const [list, setList] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [kind, setKind] = useState("");
  const { colors, type } = useTheme();
  const { fontScale } = useWindowDimensions();
  const { sections, types, boards } = gallerySections(spaces, query ?? "", kind);
  const hasApps = types.length > 0;
  const minWidth = Math.max(136, type.callout.fontSize * Math.min(1.35, fontScale) * 8);
  const columns = list ? 1 : Math.max(1, Math.min(4, Math.floor((width + gap.md) / (minWidth + gap.md))));
  const tileWidth = Math.floor((width - (columns - 1) * gap.md) / columns);
  return (
    <View onLayout={e => setWidth(e.nativeEvent.layout.width)} style={{ gap: gap.lg }}>
      {create && (!hasApps || (!dismissed && query === null && !kind)) && <Starter create={create} dismiss={hasApps ? () => setDismissed(true) : undefined} />}
      {!hasApps && !create && <EmptyState title="No spaces yet" />}
      {hasApps && <View style={{ gap: gap.sm }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
          <MenuView title="Filter spaces" actions={["", ...types].map((label): MenuAction => ({ id: label || "all", title: label || "All types", state: kind === label ? "on" : "off" }))}
            onPressAction={({ nativeEvent }) => setKind(nativeEvent.event === "all" ? "" : nativeEvent.event)}>
            <View accessible accessibilityRole="button" accessibilityLabel={`Filter spaces, ${kind || "All types"}`} style={{ minHeight: 44, flexDirection: "row", gap: gap.sm, alignItems: "center" }}>
              <T variant="headline">{kind || "All types"}</T>
              <ChevronDown size={16} color={colors.muted} />
            </View>
          </MenuView>
          <View style={{ flexDirection: "row", gap: gap.sm }}>
            <IconButton icon={query === null ? Search : X} label={query === null ? "Search spaces" : "Close search"} onPress={() => setQuery(query === null ? "" : null)} />
            <IconButton icon={list ? LayoutGrid : List} label={list ? "Show grid" : "Show list"} onPress={() => setList(!list)} />
          </View>
        </View>
        {query !== null && <Field autoFocus placeholder="Search spaces" autoCapitalize="none" autoCorrect={false} returnKeyType="search" value={query} onChangeText={setQuery} />}
      </View>}
      {hasApps && !sections.length && !boards.length && <EmptyState title="No matching spaces" action="Clear filters" onAction={() => { setKind(""); setQuery(null); }} />}
      {tileWidth > 0 && sections.map(({ title, entries }) => (
        <View key={title} style={{ gap: gap.md }}>
          {!!title && <T accessibilityRole="header" variant="title3">{title} <T color="muted" variant="callout">{entries.length}</T></T>}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: gap.md }}>
            {entries.map(({ app, space }) => <AppTile key={app.id} space={space} app={app} width={tileWidth} list={list} />)}
          </View>
        </View>
      ))}
      {boards.length > 0 && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: gap.sm }}>
        {boards.map(s => {
          const Icon = spaceIcon(s);
          return <Tap key={s.id} accessibilityLabel={spaceTitle(s)} onPress={() => openSpace(s.id)} style={{ minHeight: 44, flexDirection: "row", gap: gap.sm, alignItems: "center", paddingHorizontal: gap.md }}>
            <Icon size={17} color={colors.muted} /><T variant="subhead" style={{ flexShrink: 1 }}>{spaceTitle(s)}</T>
          </Tap>;
        })}
      </View>}
    </View>
  );
}
