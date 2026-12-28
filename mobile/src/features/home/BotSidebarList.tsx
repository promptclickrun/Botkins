import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { Ellipsis, LayoutGrid, ListFilter, PanelLeft, Plus, Search, Star } from "lucide-react-native";
import { useMemo, useState } from "react";
import { SectionList, StyleSheet, View } from "react-native";
import { openSearch } from "@/features/all/open";
import { PersonBadge } from "@/features/chat/PersonBadge";
import { useFacePlaces } from "@/features/face/FaceMenu";
import { goFaceHome } from "@/features/face/navigation";
import { FACE_TOUCH } from "@/features/face/tokens";
import { useFaceAttention } from "@/features/face/useFaceAttention";
import { BrandIcon } from "@/features/market/art";
import { CATALOG_CAPABILITY } from "@/features/market/catalog";
import { useProfilePerson } from "@/features/settings/useProfilePerson";
import type { Bot } from "@/link/types";
import { useCan, useHostCapability, usePart } from "@/state/hooks";
import { BotAvatar, Glass, IconButton, radius, space, T, Tap, tint, useTheme } from "@/ui";
import { chatIdentity } from "../../../../desktop/src/shared/chatIdentity";
import { countAttention } from "../../../../desktop/src/shared/faceAttention";
import { type BotFilter, sidebarGroups } from "../../../../desktop/src/shared/botSidebar";
import { useWorkViewers } from "./useWorkAccess";

const FILTERS: BotFilter[] = ["All bots", "Pinned", "Needs you"];
const circle = { width: FACE_TOUCH, height: FACE_TOUCH, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", overflow: "hidden" } as const;
const line = { flexDirection: "row", alignItems: "center", gap: space.sm } as const;

/** Draw from this computer's synced apps. Opening a drawer shouldn't request the whole catalog. */
function AppsShortcut({ open }: { open: () => void }) {
  const { colors } = useTheme();
  const allowed = useCan("mcp", "view");
  const supported = useHostCapability(CATALOG_CAPABILITY);
  const servers = usePart("mcp");
  if (!allowed || !supported) return null;
  const connected = servers?.filter(app => app.enabled && !app.needs?.length
    && (app.auth?.type !== "oauth" || (app.auth.signedIn && !app.auth.needsSignIn))).slice(0, 3);
  return (
    <Tap accessibilityLabel="Connected apps" onPress={open} hitSlop={0} style={{ minHeight: FACE_TOUCH, justifyContent: "center" }}>
      <Glass interactive style={{ ...line, gap: 0, paddingHorizontal: space.md, height: 38, borderRadius: radius.pill }}>
        {connected?.length ? connected.map((app, index) =>
          <View key={app.id} style={{ marginStart: index ? -6 : 0 }}><BrandIcon id={app.id} name={app.name} size={19} /></View>
        ) : <LayoutGrid size={17} color={colors.ink} />}
        <Plus size={16} color={colors.ink} />
      </Glass>
    </Tap>
  );
}

type Props = {
  bots: Bot[];
  current: string;
  primary?: string;
  landing: boolean;
  beside: boolean;
  pad: { top: number; start: number; bottom: number };
  toggle: () => void;
  close: () => void;
  select: (id: string) => void;
};

export function BotSidebarList({ bots, current, primary, landing, beside, pad, toggle, close, select }: Props) {
  const { colors, dark } = useTheme();
  const [filter, setFilter] = useState<BotFilter>("All bots");
  const { botHosts } = useWorkViewers();
  const person = useProfilePerson("Settings");
  const places = useFacePlaces();
  const { attentionFor } = useFaceAttention();
  const sections = useMemo(() => {
    // A personal order can cross computers. Keep the actual primary at the head of Pinned.
    const first = bots.find(bot => bot.id === primary);
    const roster = first && bots[0] !== first ? [first, ...bots.filter(bot => bot !== first)] : bots;
    return sidebarGroups(roster, filter, id => {
      const { decision, failure } = countAttention(attentionFor(id));
      return decision + failure;
    }).map(group => ({ title: group.name, data: group.bots }));
  }, [bots, primary, filter, attentionFor]);
  const go = (run: () => void) => { close(); run(); };
  const destinations = [
    ...(landing ? [] : [{ place: "Home", open: goFaceHome }]),
    ...places,
  ];
  return (
    <View style={{ flex: 1, backgroundColor: dark ? colors.surface : colors.sunken,
      borderEndWidth: StyleSheet.hairlineWidth, borderEndColor: tint(colors.ink, 0.08),
      paddingStart: pad.start + space.md, paddingEnd: space.md, paddingTop: pad.top + space.sm, paddingBottom: pad.bottom + space.sm }}>
      <View style={[line, { paddingHorizontal: space.xs }]}>
        {beside && <IconButton variant="glass" icon={PanelLeft} size={FACE_TOUCH} label="Hide sidebar" onPress={toggle} />}
        {beside && <View style={{ flex: 1 }} />}
        <IconButton variant="glass" icon={Search} size={FACE_TOUCH} label="Search" onPress={() => go(openSearch)} />
        {!beside && <View style={{ flex: 1 }} />}
        <MenuView title="Filter bots" actions={FILTERS.map(title => ({ id: title, title, state: title === filter ? "on" : "off" }))}
          onPressAction={({ nativeEvent }) => setFilter(nativeEvent.event as BotFilter)}>
          <View accessible accessibilityRole="button" accessibilityLabel={`Filter bots, ${filter}`}>
            <Glass interactive style={circle}><ListFilter size={22} color={filter === "All bots" ? colors.ink : colors.accent} /></Glass>
          </View>
        </MenuView>
        {botHosts.length > 0 && <IconButton variant="glass" icon={Plus} size={FACE_TOUCH} label="Create a bot" onPress={() => go(() => router.push("/bot/new"))} />}
      </View>
      <SectionList
        sections={sections}
        keyExtractor={item => item.id}
        extraData={current}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={{ paddingBottom: space.lg }}
        renderSectionHeader={({ section }) =>
          <T variant="subhead" color="muted" accessibilityRole="header" style={{ marginStart: space.sm, marginTop: space.xl, marginBottom: space.sm }}>{section.title}</T>}
        renderItem={({ item }) => {
          const active = item.id === current;
          const first = item.id === primary;
          const title = chatIdentity(item);
          return (
            <Tap accessibilityLabel={first ? `${title}, primary bot` : title} accessibilityState={{ selected: active }}
              onPress={() => select(item.id)} feel="select" hitSlop={0}
              style={[line, { minHeight: 48, paddingVertical: space.sm, paddingHorizontal: space.sm, gap: space.md,
                borderRadius: radius.lg, backgroundColor: active ? tint(colors.ink, dark ? 0.14 : 0.09) : "transparent" }]}>
              <View>
                <BotAvatar bot={item} size={30} still />
                {first && <Star size={14} color={colors.warning} fill={colors.warning} style={{ position: "absolute", end: -1, bottom: -1 }} />}
              </View>
              <T numberOfLines={1} style={{ flex: 1 }}>{title}</T>
            </Tap>
          );
        }}
        ListFooterComponent={filter === "Needs you" && !sections[0]?.data.length
          ? <T color="muted" variant="callout" style={{ paddingHorizontal: space.sm }}>No bots need you right now.</T> : undefined}
      />
      <View style={[line, { paddingStart: space.xs, gap: space.xs }]}>
        <Tap onPress={() => go(() => router.push("/settings"))} accessibilityLabel={`${person.name}, Settings`} hitSlop={0}
          style={[line, { flex: 1, minHeight: FACE_TOUCH }]}>
          <PersonBadge person={person} size={32} />
          <T numberOfLines={1} weight="600" style={{ flex: 1 }}>{person.name}</T>
        </Tap>
        <MenuView title="Botkins" actions={destinations.map(({ place }) => ({ id: place, title: place }))}
          onPressAction={({ nativeEvent }) => {
            const destination = destinations.find(({ place }) => place === nativeEvent.event);
            if (destination) go(destination.open);
          }}>
          <View accessible accessibilityRole="button" accessibilityLabel="More places" style={circle}>
            <Ellipsis size={21} color={colors.muted} />
          </View>
        </MenuView>
        <AppsShortcut open={() => go(() => router.push("/market/apps"))} />
      </View>
    </View>
  );
}
