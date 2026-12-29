import { MenuView } from "@react-native-menu/menu";
import { router } from "expo-router";
import { ChevronDown, ChevronLeft, ChevronRight, Ellipsis, LayoutGrid, ListFilter, PanelLeft, Plus, Search } from "lucide-react-native";
import { type Dispatch, type SetStateAction, useMemo, useState } from "react";
import { I18nManager, SectionList, StyleSheet, View } from "react-native";
import { openSearch } from "@/features/all/open";
import { PersonBadge } from "@/features/chat/PersonBadge";
import { useFacePlaces } from "@/features/face/FaceMenu";
import { goFaceHome } from "@/features/face/navigation";
import { FACE_TOUCH } from "@/features/face/tokens";
import { channelFaces } from "@/features/channels/channelFaces";
import { ChannelRow } from "@/features/channels/ChannelsPage";
import { useCanCreateTopicChannel, useTopicChannelAccess } from "@/features/chat/useTopicChannelAccess";
import { BrandIcon } from "@/features/market/art";
import { CATALOG_CAPABILITY } from "@/features/market/catalog";
import { useProfilePerson } from "@/features/settings/useProfilePerson";
import type { Bot } from "@/link/types";
import { useBots, useCan, useHostCapability, usePart } from "@/state/hooks";
import { BotAvatar, Glass, IconButton, radius, space, T, Tap, tint, useTheme } from "@/ui";
import { chatIdentity } from "../../../../desktop/src/shared/chatIdentity";
import { SidebarThread } from "./SidebarThread";
import { useSidebarBotActions } from "./useSidebarBotActions";
import { type SidebarFolds, type SidebarItem, useSidebarSections } from "./useSidebarSections";
import type { BotFilter } from "../../../../desktop/src/shared/botSidebar";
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
  folds: SidebarFolds;
  setFolds: Dispatch<SetStateAction<SidebarFolds>>;
};

function Chevron({ folded }: { folded: boolean }) {
  const { colors } = useTheme();
  const Icon = folded ? (I18nManager.isRTL ? ChevronLeft : ChevronRight) : ChevronDown;
  return <Icon color={colors.muted} size={16} />;
}

export function BotSidebarList({ bots, current, primary, landing, beside, pad, toggle, close, select, folds, setFolds }: Props) {
  const { colors, dark } = useTheme();
  const [filter, setFilter] = useState<BotFilter>("All bots");
  const { botHosts, access } = useWorkViewers();
  const person = useProfilePerson("Settings");
  const places = useFacePlaces();
  const channels = places.find(item => item.place === "Channels");
  const sections = useSidebarSections(bots, primary, filter, folds, !!channels, access);
  // A channel can include a visible bot that isn't in the swipeable chat roster.
  const all = useBots();
  const byId = useMemo(() => new Map(all.map(bot => [bot.id, bot])), [all]);
  const botActions = useSidebarBotActions(bots, primary, close, access);
  const topicAccess = useTopicChannelAccess();
  const canCreateChannel = useCanCreateTopicChannel();
  const go = (run: () => void) => { close(); run(); };
  const toggleThreads = (id: string) => setFolds(previous => {
    const threads = new Set(previous.threads);
    if (threads.has(id)) threads.delete(id);
    else threads.add(id);
    return { ...previous, threads };
  });

  const heading = (title: string) => {
    const label = <T variant="subhead" color="muted" weight="500" accessibilityRole="header">{title}</T>;
    if (title !== "Bots" && title !== "Channels")
      return <View style={{ minHeight: 48, marginStart: space.sm, justifyContent: "center" }}>{label}</View>;
    const key = title === "Bots" ? "bots" : "channels";
    const folded = !!folds[key];
    const menu = title === "Bots" ? botActions.menu : [
      { id: "channels", title: "All channels", image: "number" },
      ...(canCreateChannel ? [{ id: "new", title: "New channel", image: "plus" }] : []),
    ];
    return (
      <View style={[line, { minHeight: 48, marginTop: space.sm }]}>
        <Tap accessibilityLabel={title} accessibilityState={{ expanded: !folded }} hitSlop={0} feel="select"
          onPress={() => setFolds(previous => ({ ...previous, [key]: !previous[key] }))}
          style={[line, { flex: 1, minHeight: FACE_TOUCH, paddingStart: space.sm, gap: space.xs }]}>
          {label}<Chevron folded={folded} />
        </Tap>
        {!!menu.length && <MenuView title={title} actions={menu} onPressAction={({ nativeEvent: { event } }) => {
          if (title === "Bots") botActions.run(event);
          else if (event === "channels" && channels) go(channels.open);
          else if (event === "new" && canCreateChannel) go(() => router.push("/topic-channel"));
        }}>
          <View accessible accessibilityRole="button" accessibilityLabel={"Manage " + key} style={circle}>
            <Ellipsis size={19} color={colors.muted} />
          </View>
        </MenuView>}
      </View>
    );
  };
  const row = ({ item }: { item: SidebarItem }) => {
    if (item.kind === "thread")
      return <SidebarThread chat={item.chat} viewer={access(item.chat.id)} close={close} first={item.first} last={item.last} />;
    if (item.kind === "channel") {
      const { channel, chat } = item;
      const viewer = access(channel.id);
      return <ChannelRow id={channel.id} title={channel.title} members={channelFaces(channel, byId)} chat={chat} closeSidebar={close}
        canView={!!viewer?.live && viewer.view} canChat={!!viewer?.live && viewer.chat} canEdit={topicAccess.canEdit(chat)} />;
    }
    const { bot, hasThreads } = item;
    const active = bot.id === current;
    const first = bot.id === primary;
    const title = chatIdentity(bot);
    const name = bot.name.trim();
    const role = title.slice(name.length);
    const folded = !!folds.threads?.has(bot.id);
    return (
      <View style={[line, { gap: 0, borderRadius: radius.lg, backgroundColor: active ? tint(colors.ink, dark ? 0.14 : 0.09) : "transparent" }]}>
        <View style={{ flex: 1, minWidth: 0 }}>
          {botActions.wrap(bot, (
            <Tap accessibilityLabel={first ? `${title}, primary bot` : title} accessibilityState={{ selected: active }}
              onPress={() => select(bot.id)} feel="select" hitSlop={0}
              style={[line, { minHeight: 48, paddingVertical: space.sm, paddingStart: space.sm, paddingEnd: hasThreads ? 0 : space.sm, gap: space.md }]}>
              <BotAvatar bot={bot} size={30} still />
              <T numberOfLines={1} style={{ flex: 1 }}>
                {name}{!!role && <T variant="subhead" color={tint(colors.ink, 0.86)}>{role}</T>}
              </T>
            </Tap>
          ))}
        </View>
        {hasThreads && <Tap accessibilityLabel={"Recent threads for " + bot.name} accessibilityState={{ expanded: !folded }}
          onPress={() => toggleThreads(bot.id)} hitSlop={0} feel="select" style={circle}>
          <Chevron folded={folded} />
        </Tap>}
      </View>
    );
  };
  const botsHome = botActions.listHome && places.some(({ place }) => place === "Bots");
  const destinations = [
    ...(landing || botsHome ? [] : [{ place: "Home", open: goFaceHome }]),
    ...places.map(item => botsHome && item.place === "Bots" ? { ...item, open: goFaceHome } : item),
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
        keyExtractor={item => item.key}
        windowSize={5}
        extraData={current}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={{ paddingTop: space.xs, paddingBottom: space.lg }}
        renderSectionHeader={({ section }) => heading(section.title)}
        renderItem={row}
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
