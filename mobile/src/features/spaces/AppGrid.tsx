import { MenuView } from "@react-native-menu/menu";
import { Ellipsis, Pin, Users } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";
import type { SpaceSummary } from "@/link/types";
import { Dot, EmptyState, Label, radius, space as gap, T, Tap, useTheme } from "@/ui";
import { appCover, galleryApps, type SpaceApp } from "../../../../desktop/src/shared/spaceApps";
import { openPanel, openSpace, setPanelPinned, shareApp, usePanelPinned } from "./data";
import { coverIcon, spaceIcon } from "./icons";

function AppTile({ app, space, width }: { app: SpaceApp; space: SpaceSummary; width: number }) {
  const { colors } = useTheme();
  const pinned = usePanelPinned(space.id, app.id);
  const cover = appCover(app);
  const Icon = coverIcon(app);
  return <View style={{ width, borderRadius: radius.lg, overflow: "hidden", backgroundColor: colors.surface }}>
    <Tap hitSlop={0} accessibilityLabel={`Open ${app.title}${app.changed ? ", changed" : ""}`} onPress={() => openPanel(space.id, app.id)}>
      <View style={{ height: Math.min(190, width / 1.38), backgroundColor: cover.background, alignItems: "center", justifyContent: "center" }}>
        <Icon size={Math.min(96, width * 0.43)} color={cover.ink} strokeWidth={1.45} />
        {pinned && <View style={{ position: "absolute", top: 10, left: 10 }}><Pin size={17} color={cover.ink} /></View>}
        {app.changed && <View style={{ position: "absolute", right: 12, top: 12 }}><Dot size={9} /></View>}
      </View>
      <View style={{ minHeight: 54, flexDirection: "row", gap: gap.xs, alignItems: "center", paddingLeft: gap.md, paddingRight: 46, paddingVertical: gap.sm }}>
        <T variant="callout" weight="600" style={{ flexShrink: 1 }}>{app.title}</T>
        {(space.access !== "private" || space.external) && <Users size={15} color={colors.muted} />}
      </View>
    </Tap>
    <View style={{ position: "absolute", bottom: 5, right: 1 }}>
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
  </View>;
}

export function AppGrid({ spaces, create }: { spaces: SpaceSummary[]; create?: () => void }) {
  const [width, setWidth] = useState(0);
  const { colors } = useTheme();
  const apps = galleryApps(spaces);
  const boards = spaces.filter(s => !s.apps || (s.builtin && s.builtin !== "today" && (s.mine || s.count > 0)));
  const columns = width >= 850 ? 4 : width >= 580 ? 3 : width >= 255 ? 2 : 1;
  const tileWidth = Math.floor((width - (columns - 1) * gap.md) / columns);
  return <View onLayout={e => setWidth(e.nativeEvent.layout.width)} style={{ gap: gap.lg }}>
    {!apps.length && <EmptyState title="No spaces yet" action={create ? "New space" : undefined} onAction={create} />}
    {tileWidth > 0 && [false, true].map(hidden => {
      const group = apps.filter(({ app }) => !!app.hidden === hidden);
      return group.length ? <View key={String(hidden)} style={{ gap: gap.sm }}>
        {hidden && <Label>Hidden</Label>}
        <View style={{ flexDirection: "row", alignItems: "flex-start", flexWrap: "wrap", gap: gap.md }}>
          {group.map(({ app, space }) => <AppTile key={app.id} space={space} app={app} width={tileWidth} />)}
        </View>
      </View> : null;
    })}
    {boards.length > 0 && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: gap.sm }}>
      {boards.map(s => {
        const Icon = spaceIcon(s);
        return <Tap key={s.id} accessibilityLabel={s.name} onPress={() => openSpace(s.id)} style={{ minHeight: 44, flexDirection: "row", gap: gap.sm, alignItems: "center", paddingHorizontal: gap.md }}>
          <Icon size={17} color={colors.muted} /><T variant="subhead">{s.name}</T>
        </Tap>;
      })}
    </View>}
  </View>;
}
