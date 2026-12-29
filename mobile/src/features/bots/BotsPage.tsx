// Bots (/bots, the menu's first place): find, make, put in order and manage the person's bots. A tap
// opens a bot's Main chat, as on Home; Manage opens its space; a hold opens its menu. The order only
// changes under Edit order, so a scroll or a tap can never move a bot. Faces are still, as in every list.
import { MenuView } from "@react-native-menu/menu";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Ellipsis, Eye, EyeOff, Pin, PinOff, Plus, SlidersHorizontal } from "lucide-react-native";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { colorOf, lookOf } from "@/data/botLook";
import { openBotChat } from "@/features/chat/open";
import { useAttentionCount } from "@/features/face/useFaceAttention";
import { openFace } from "@/features/face/FaceHome";
import { useFaceType } from "@/features/face/tokens";
import { FacePage } from "@/features/face/FacePage";
import { BotMenu } from "@/features/home/BotBoard";
import { canUseChat } from "@/features/home/homeBot";
import { useHeldOrder } from "@/features/home/useHeldOrder";
import { useWorkAccess, useWorkViewers } from "@/features/home/useWorkAccess";
import type { Bot, Section } from "@/link/types";
import { useBotActivity, useBots, useCan, useChats, useMember, usePart } from "@/state/hooks";
import { api, attempt, wake } from "@/state/link";
import { useApp } from "@/state/store";
import { BotAvatar, Button, EmptyState, Field, IconButton, LinkBanner, Loading, space, T, Tap, useTextPrompt, useTheme } from "@/ui";
import { type FaceActivity, faceColors } from "../../../../desktop/src/shared/face";
import { attentionStatus } from "../../../../desktop/src/shared/faceAttention";
import { useTablet } from "@/ui/useShape";
import { PhoneBots } from "./PhoneBots";
import { useFaceInsets } from "./FaceScroll";
import { botHref, manageHref } from "./links";
import { runSectionAction, sectionActions, toggleHidden } from "./menus";
import { savePrimary, takeovers, usePrimary } from "./primary";
import { type RosterItem, rosterItems, stepRoster, visibleRoster } from "./roster";

const AVATAR = 56;
/** With fewer bots than this they are all in view, so there is nothing to search for. */
const SEARCH_FROM = 6;
const keyOf = (item: RosterItem) => item.key;

export default function BotsPage() {
  const phone = !useTablet();
  const all = useBots();
  const access = useWorkAccess();
  const { botHosts } = useWorkViewers();
  const canCreate = botHosts.length > 0;
  const canArrange = all.some(bot => {
    const viewer = access(bot.id);
    return viewer?.live && viewer.arrangeBots;
  });
  const sections = usePart("sections");
  const chats = useChats();
  const { shown, carry } = useHeldOrder(all);
  const [query, setQuery] = useState("");
  const { botMenu } = useLocalSearchParams<{ botMenu?: string }>();
  const [asked, setEditing] = useState(botMenu === "order");
  const [showHidden, setShowHidden] = useState(botMenu === "hidden");
  const list = useRef<FlatList<RosterItem>>(null);
  const scrollToHidden = useRef(botMenu === "hidden");
  // Bots can already be mounted as Home. Consume a shortcut once, including on repeated visits.
  useEffect(() => {
    if (botMenu !== "order" && botMenu !== "hidden") return;
    setQuery("");
    setEditing(botMenu === "order");
    setShowHidden(botMenu === "hidden");
    scrollToHidden.current = botMenu === "hidden";
    router.setParams({ botMenu: undefined });
  }, [botMenu]);
  const editing = asked && canArrange;
  const compact = phone && !editing && !showHidden;

  const visible = useMemo(() => visibleRoster(shown, access), [shown, access]);
  const hidden = useMemo(() => shown.filter((bot) => bot.hidden), [shown]);
  const { items, groups, named } = useMemo(() => rosterItems({ visible, hidden, sections, query, showHidden }), [visible, hidden, sections, query, showHidden]);
  // Read once for the list: thirty rows must not each go through every chat.
  const talk = useMemo(() => {
    const map = new Map<string, number>();
    if (compact) return map;
    for (const chat of chats) {
      map.set(chat.botId, Math.max(map.get(chat.botId) ?? 0, chat.time));
    }
    return map;
  }, [chats, compact]);

  // Rows keep one set of callbacks, which read the list as it is when they are pressed.
  const now = useRef({ shown, visible, groups, carry, access });
  now.current = { shown, visible, groups, carry, access };
  const [acts] = useState(() => ({
    open: (bot: Bot) => {
      const viewer = now.current.access(bot.id);
      if (!viewer || !canUseChat(viewer)) router.push(botHref(bot.id));
      // Home never shows a hidden bot, so its chat opens by itself.
      else if (bot.hidden) void openBotChat(bot.id, "main");
      else openFace(bot.id);
    },
    step: (bot: Bot, by: -1 | 1) => {
      const { shown, visible, groups, carry } = now.current;
      const plan = stepRoster(shown, visible, groups, bot, by);
      if (plan) carry(bot.id, { order: plan.order }, plan.send);
    },
    pin: (bot: Bot) => now.current.carry(bot.id, { flags: { pinned: !bot.pinned } }),
  }));

  const profile = !!useNavigation().getState()?.routeNames.includes("face-profile");
  const primaryId = all[0]?.id;
  const searching = !!query.trim();
  const renderItem = ({ item }: { item: RosterItem }) => {
    if (item.kind === "head") return <Heading title={item.title} section={item.section} />;
    if (item.kind === "hidden") return <HiddenRow count={item.count} open={showHidden} toggle={() => setShowHidden(!showHidden)} />;
    const { bot } = item;
    const last = talk.get(bot.id);
    // Moving within a search or among hidden bots would have no place to show.
    const viewer = access(bot.id);
    const editable = !!viewer?.live && viewer.arrangeBots;
    const moves = editing && editable && !searching && !bot.hidden;
    const first = all.find(one => one.hostId === bot.hostId)?.id === bot.id;
    return (
      <BotLine bot={bot} last={last} editing={editing} editable={editable} acts={acts}
        up={moves && !!stepRoster(shown, visible, groups, bot, -1)} down={moves && !!stepRoster(shown, visible, groups, bot, 1)}
        keepShown={first && viewer?.personId === "owner"} marked={!named && groups.length > 1 && bot.id === primaryId} profile={profile} />
    );
  };
  const insets = useFaceInsets();
  // Keep the full editor (sections, moving and restoring bots) separate from the phone list.
  if (compact) {
    const reveal = () => { scrollToHidden.current = true; setShowHidden(true); };
    return <PhoneBots bots={visible} hiddenBots={hidden} sections={sections} chats={chats} access={access} open={acts.open} editOrder={() => setEditing(true)}
      empty={<Nobody canCreate={canCreate} searching={false} clear={() => {}} />} notice={<PrimaryNotice />}
      hidden={hidden.length ? <HiddenRow count={hidden.length} open={false} toggle={reveal} /> : undefined} />;
  }
  const done = () => { setEditing(false); setShowHidden(false); setQuery(""); };
  return (
    <FacePage title="Bots" back={false} scroll={false}
      toolbar={phone ? [{ key: "done", label: "Done", symbol: "checkmark", run: done }] : undefined}
      actions={<>
        {phone ? <Button title="Done" variant="ghost" size="sm" style={{ minHeight: 44 }} onPress={done} />
          : canArrange && all.length > 1 && <Button title={editing ? "Done" : "Edit order"} variant="ghost" size="sm" style={{ minHeight: 44 }} onPress={() => { setEditing(!editing); setQuery(""); }} />}
        {!phone && canCreate && <IconButton icon={Plus} label="Create a bot" variant="soft" size={48} onPress={() => router.push("/bot/new")} />}
      </>}>
      <FlatList ref={list} data={items} keyExtractor={keyOf} renderItem={renderItem} extraData={[editing, talk]} style={{ flex: 1 }}
        onContentSizeChange={() => {
          if (!scrollToHidden.current || !showHidden || !hidden.length) return;
          list.current?.scrollToEnd({ animated: false });
          scrollToHidden.current = false;
        }}
        initialNumToRender={12} windowSize={7} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="never" automaticallyAdjustKeyboardInsets showsVerticalScrollIndicator={false}
        contentContainerStyle={{ ...insets, paddingTop: space.sm }}
        ListHeaderComponent={
          <View style={{ gap: space.lg, paddingBottom: space.md }}>
            <LinkBanner />
            <PrimaryNotice />
            {!editing && (all.length >= SEARCH_FROM || !!query) && <Field value={query} onChangeText={setQuery} placeholder="Search bots" accessibilityLabel="Search bots" autoCapitalize="none" autoCorrect={false} returnKeyType="search" clearButtonMode="while-editing" />}
          </View>
        }
        ListEmptyComponent={<Nobody canCreate={canCreate} searching={searching} clear={() => setQuery("")} />} />
    </FacePage>
  );
}

function Nobody({ canCreate, searching, clear }: { canCreate: boolean; searching: boolean; clear: () => void }) {
  const synced = useApp((state) => state.synced);
  const link = useApp((state) => state.link);
  const computer = useApp((state) => state.pairing?.name) ?? "your computer";
  const member = useMember();
  if (searching) return <EmptyState title="No bot matches" action="Clear search" onAction={clear} />;
  if (link === "revoked") return <EmptyState title={"This phone was removed from " + computer} action="Open settings" onAction={() => router.push("/settings/desktop")} />;
  if (link === "offline") return <EmptyState title={"Can't reach " + computer} text="Your bots are on it. Check that it is on and Botkins is open." action="Try again" onAction={() => void wake()} />;
  if (!synced) return <Loading />;
  if (member && !canCreate) return <EmptyState title="No bots are shared with you" text="Ask the owner to share one." action="Your access" onAction={() => router.push("/settings/team")} />;
  return <EmptyState title="No bots yet" action={canCreate ? "Create a bot" : undefined} onAction={canCreate ? () => router.push("/bot/new") : undefined} />;
}

/** The primary bot is gone, or can't be reached. A new one is only ever the person's own choice. */
function PrimaryNotice() {
  const { status, kept } = usePrimary();
  const bots = useBots();
  const canManage = useCan("agents", "manage");
  const host = useApp((state) => state.pairing?.serverId ?? null);
  const [busy, setBusy] = useState<string>();
  if (!status || !kept) return null;
  if (status.kind === "away") return <T variant="callout" color="muted">{status.name + " is on " + (status.computer ?? "a computer") + ", which is offline."}</T>;
  if (status.kind !== "missing") return null;
  // Someone who can't change the first bot can still say the one the computer put there will do.
  const choices = canManage ? takeovers(bots, kept.id, host) : bots.filter((bot) => bot.id === status.next);
  const choose = async (bot: Bot) => {
    setBusy(bot.id);
    if (!canManage || (await attempt(api.makePrimary(bot.id).then(() => true), bot.name + " is first now"))) savePrimary(bot);
    setBusy(undefined);
  };
  return (
    <View accessibilityLiveRegion="polite" style={{ gap: space.sm }}>
      <T variant="callout" weight="600">{status.name + " isn't here any more. Choose your primary bot."}</T>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {choices.map((bot) => (
          <Button key={bot.id} title={bot.name} variant="secondary" size="sm" style={{ minHeight: 44 }} loading={busy === bot.id} disabled={!!busy} accessibilityLabel={"Make " + bot.name + " primary"} onPress={() => void choose(bot)} />
        ))}
      </View>
    </View>
  );
}

function Heading({ title, section }: { title: string; section?: Section }) {
  const { colors } = useTheme();
  const { fontFamily, fontWeight } = useFaceType().display;
  const prompt = useTextPrompt();
  const sections = usePart("sections") ?? [];
  const canManage = useCan("agents", "manage");
  const member = useMember();
  return (
    <View style={{ minHeight: 52, paddingTop: space.sm, flexDirection: "row", alignItems: "center" }}>
      <T variant="title3" accessibilityRole="header" style={{ flex: 1, fontFamily, fontWeight }}>{title}</T>
      {section && canManage && !member && (
        <MenuView title={section.name} actions={sectionActions(sections, section)} onPressAction={({ nativeEvent }) => runSectionAction(sections, section, nativeEvent.event, prompt.ask)}>
          <View accessible accessibilityRole="button" accessibilityLabel={"Options for section " + section.name} style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
            <Ellipsis size={20} color={colors.muted} />
          </View>
        </MenuView>
      )}
      {prompt.node}
    </View>
  );
}

function HiddenRow({ count, open, toggle }: { count: number; open: boolean; toggle: () => void }) {
  const { colors } = useTheme();
  const Fold = open ? ChevronDown : ChevronRight;
  return (
    <Tap onPress={toggle} feel="select" sink={1} hitSlop={0} accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={"Hidden bots, " + count}
      style={{ minHeight: 56, flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <T variant="callout" color="muted" style={{ flex: 1 }}>{"Hidden · " + count}</T>
      <Fold size={20} color={colors.muted} />
    </Tap>
  );
}

type Acts = { open: (bot: Bot) => void; step: (bot: Bot, by: -1 | 1) => void; pin: (bot: Bot) => void };

/** One bot. Its activity hook keeps a working bot's line current without drawing the others again. */
const BotLine = memo(function BotLine({ bot, last, editing, editable, up, down, keepShown, marked, profile, acts }: {
  bot: Bot; last?: number; editing: boolean; editable: boolean; up: boolean; down: boolean;
  /** The owner's primary bot, which the computer refuses to hide. */
  keepShown: boolean;
  /** Said in its line when no heading says it. */
  marked: boolean;
  /** Whether this app has the profile panel. */
  profile: boolean;
  acts: Acts;
}) {
  const { colors } = useTheme();
  const activity = useBotActivity(bot.id) as FaceActivity;
  const unified = useApp((state) => state.unified);
  // The same words and face as its band on Home.
  const { status, pose } = attentionStatus(activity, useAttentionCount(bot.id), last, Date.now());
  const { fill } = useMemo(() => faceColors(lookOf(bot), colorOf(bot)), [bot]);
  // Free and Asleep are the usual, so only VoiceOver, which can't see the face, hears them.
  const usual = status.tone === "free" || status.tone === "asleep";
  const about = [marked && "Primary", bot.role, unified && bot.hostName];
  const line = [!usual && status.label, ...about].filter(Boolean).join(" · ");
  const body = (
    <>
      <View style={{ width: AVATAR, height: AVATAR, borderRadius: 18, backgroundColor: fill, alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
        <BotAvatar bot={bot} size={AVATAR - 8} state={pose} still />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <T variant="headline" fit minimumFontScale={0.75}>{bot.name}</T>
        <T variant="footnote" color={status.tone === "needs" ? "warning" : "muted"} numberOfLines={2}>{line || status.label}</T>
      </View>
    </>
  );
  const shape = { flex: 1, minWidth: 0, minHeight: 76, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.sm } as const;
  const divider = { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line } as const;
  if (editing)
    return (
      <View style={divider}>
        <View style={shape}>{body}</View>
        {editable && <View style={{ flexDirection: "row", flexWrap: "wrap", paddingLeft: AVATAR, paddingBottom: space.sm }}>
          <IconButton icon={ArrowUp} size={48} label={"Move " + bot.name + " up"} disabled={!up} onPress={() => acts.step(bot, -1)} />
          <IconButton icon={ArrowDown} size={48} label={"Move " + bot.name + " down"} disabled={!down} onPress={() => acts.step(bot, 1)} />
          <IconButton icon={bot.pinned ? PinOff : Pin} size={48} label={(bot.pinned ? "Unpin " : "Pin ") + bot.name} onPress={() => acts.pin(bot)} />
          <IconButton icon={bot.hidden ? Eye : EyeOff} size={48} label={(bot.hidden ? "Show " : "Hide ") + bot.name} disabled={keepShown && !bot.hidden} onPress={() => toggleHidden(bot)} />
        </View>}
      </View>
    );
  return (
    <View style={{ ...divider, flexDirection: "row", alignItems: "center" }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <BotMenu bot={bot}>
          <Tap onPress={() => acts.open(bot)} feel="select" sink={0.98} hitSlop={0} accessibilityRole="button" accessibilityLabel={bot.name + ", " + [status.label, ...about].filter(Boolean).join(" · ")} accessibilityHint="Opens Main chat. Hold for more." style={shape}>{body}</Tap>
        </BotMenu>
      </View>
      <Tap onPress={() => router.push(manageHref(bot.id, profile))} feel="select" hitSlop={0} accessibilityRole="button" accessibilityLabel={"Manage " + bot.name}
        style={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}>
        <SlidersHorizontal size={20} color={colors.muted} strokeWidth={1.9} />
      </Tap>
    </View>
  );
});
