// Phone Home. The avatar or the bot row opens Main. Tap the thread count
// to expand recent threads without changing the preview or opening a chat.
import { Eye, MessagesSquare, Search, X } from "lucide-react-native";
import { type ReactElement, useMemo, useState } from "react";
import { FlatList, View } from "react-native";
import { plainPreview } from "@/features/chat/preview";
import { isChatsPageChat } from "@/features/chat/unread";
import { FacePage } from "@/features/face/FacePage";
import { FACE_TOUCH } from "@/features/face/tokens";
import type { AccessFor } from "@/features/home/briefActivity";
import { useCreateMenu } from "@/features/home/CreateMenu";
import { ROW_AVATAR, RosterLine, RosterPin, RosterPins, RosterThread, pinSize, rosterTime } from "@/features/home/RosterLayout";
import { SidebarThread } from "@/features/home/SidebarThread";
import { useSidebarBotActions } from "@/features/home/useSidebarBotActions";
import { useRecentBotThreads } from "@/features/home/useSidebarSections";
import type { Bot, ChatSummary, Section } from "@/link/types";
import { usePart } from "@/state/hooks";
import { BotAvatar, EmptyState, Field, IconButton, LinkBanner, space, T, Tap, useTheme } from "@/ui";
import { chatIdentity } from "../../../../desktop/src/shared/chatIdentity";
import { toggleHidden } from "./menus";
import { phoneRoster } from "./phoneRoster";
import { useRosterFilter, type RosterChoice } from "./RosterFilter";
import { RosterHeading } from "./RosterHeading";
import { useHiddenSections } from "./useHiddenSections";
import { useFaceInsets } from "./FaceScroll";
import { usePrimary } from "./primary";

const stay = () => {};
const NO_SECTIONS: Section[] = [];
function flipped(previous: ReadonlySet<string>, id: string) {
  const next = new Set(previous);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

const keyOf = (bot: Bot) => bot.id;
const botName = (bot: Bot) => bot.name.trim() || "Unnamed bot";

type Props = {
  bots: Bot[];
  hiddenBots: Bot[];
  sections?: Section[];
  chats: readonly ChatSummary[];
  access: AccessFor;
  open: (bot: Bot) => void;
  editOrder: () => void;
  notice: ReactElement;
  hidden?: ReactElement;
  empty: ReactElement;
};

type Item =
  | { kind: "section"; key: string; section?: Section }
  | { kind: "bot" | "expandedPin"; key: string; bot: Bot }
  | { kind: "thread"; key: string; chat: ChatSummary; first: boolean; last: boolean };

export function PhoneBots({ bots, hiddenBots, sections = NO_SECTIONS, chats, access, open, editOrder, notice, hidden, empty }: Props) {
  const { colors } = useTheme();
  const { first, status } = usePrimary();
  const primary = status?.kind === "ok" ? first?.id : undefined;
  const { wrap, unread, menu } = useSidebarBotActions(bots, primary, stay, access, editOrder);
  const [query, setQuery] = useState<string | null>(null);
  const [choice, setChoice] = useState<RosterChoice>("all");
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const visibility = useHiddenSections();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const insets = useFaceInsets();
  const routines = usePart("settings")?.showRoutineChats;
  const needle = query?.trim() ?? "";
  const { active, title, shown, pins, named, other } = useMemo(() =>
    phoneRoster({ bots, hiddenBots, sections, hidden: visibility.hidden, primary, choice, needle }),
  [bots, hiddenBots, sections, visibility.hidden, primary, choice, needle]);
  const choose = (value: RosterChoice) => { setQuery(null); setChoice(value); };
  const toggleSection = (id: string) => {
    visibility.toggle(id);
    setFolded(previous => {
      const next = new Set(previous);
      next.delete(id);
      return next;
    });
    choose("all");
  };

  const latest = useMemo(() => {
    const result = new Map<string, ChatSummary>();
    for (const chat of chats) {
      if (!chat.last || chat.panelId || chat.botIds?.length || chat.topicChannel || chat.projectChat || chat.hostDispatch ||
          !isChatsPageChat(chat, { showRoutineChats: routines })) continue;
      const previous = result.get(chat.botId);
      if (!previous || (previous.last?.time || previous.time) < (chat.last.time || chat.time)) result.set(chat.botId, chat);
    }
    return result;
  }, [chats, routines]);
  const readable = useMemo(() => shown.filter(bot => access(bot.id)?.viewChats), [shown, access]);
  const recent = useRecentBotThreads(chats, readable);
  // Show a full bot row above each open group, including pins. The parent stays
  // identifiable even after its shortcut scrolls out of view.
  const items = useMemo(() => {
    const data: Item[] = [];
    const append = (bot: Bot, pinned: boolean) => {
      const threads = expanded.has(bot.id) && recent?.get(bot.id);
      if (pinned && !threads) return;
      data.push({ kind: pinned ? "expandedPin" : "bot", key: "bot:" + bot.id, bot });
      if (threads) threads.forEach((chat, index) => data.push({
        kind: "thread", key: JSON.stringify([bot.id, chat.id]), chat, first: index === 0, last: index === threads.length - 1,
      }));
    };
    for (const bot of pins) append(bot, true);
    for (const { section, bots } of named) {
      data.push({ kind: "section", key: "section:" + section.id, section });
      if (!folded.has(section.id)) for (const bot of bots) append(bot, false);
    }
    if (named.length && other.length) data.push({ kind: "section", key: "other" });
    for (const bot of other) append(bot, false);
    return data;
  }, [pins, named, other, folded, expanded, recent]);

  const threadCount = (bot: Bot, caption: string, placement: "pin" | "expandedPin" | "bot") => {
    const count = recent?.get(bot.id)?.length;
    if (!count) return null;
    const pinned = placement === "pin";
    const visible = expanded.has(bot.id);
    const ink = visible ? colors.accent : colors.muted;
    return (
      <Tap accessibilityLabel={(placement === "expandedPin" ? "Collapse threads for " : "Recent threads for ") + botName(bot)} accessibilityState={{ expanded: visible }}
        accessibilityValue={{ text: count === 1 ? "1 thread" : count + " threads" }} hitSlop={0} feel="select"
        onPress={() => setExpanded(previous => flipped(previous, bot.id))}
        style={{ minHeight: FACE_TOUCH, minWidth: FACE_TOUCH, maxWidth: pinned ? "100%" : "32%",
          justifyContent: pinned ? "flex-start" : "center", alignItems: pinned ? "center" : "flex-end", gap: space.xs,
          paddingTop: pinned ? space.sm : space.xs, paddingBottom: space.xs, paddingHorizontal: pinned ? space.xs : 0 }}>
        {!!caption && <T variant="footnote" color={pinned ? "ink2" : "muted"} fit minimumFontScale={0.8}>{caption}</T>}
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <MessagesSquare size={15} color={ink} />
          <T variant="caption" color={ink}>{count}</T>
        </View>
      </Tap>
    );
  };

  const pin = (bot: Bot, width: number) => {
    const title = botName(bot);
    const hasThreads = !!recent?.has(bot.id);
    const first = primary === bot.id;
    const fresh = unread.has(bot.id) && access(bot.id)?.viewChats;
    return (
      <View style={{ width }}>
        {wrap(bot, <Tap onPress={() => open(bot)} feel="select" hitSlop={0} style={{ width }}
          accessibilityLabel={[chatIdentity(bot), first && "Primary bot", fresh && "Unread"].filter(Boolean).join(", ")}>
          <RosterPin title={hasThreads ? undefined : title} width={width} unread={fresh}
            avatar={<BotAvatar bot={bot} size={pinSize(width)} still />} />
        </Tap>)}
        {threadCount(bot, title, "pin")}
      </View>
    );
  };

  const render = ({ item }: { item: Item }) => {
    if (item.kind === "section") {
      const { section } = item;
      if (!section) return <T accessibilityRole="header" variant="subhead" color="muted" style={{ paddingVertical: space.md }}>Other bots</T>;
      return <RosterHeading section={section} sections={sections} viewer={access(section.id)} folded={folded.has(section.id)}
        onFold={() => setFolded(previous => flipped(previous, section.id))} onHide={() => toggleSection(section.id)} />;
    }
    if (item.kind === "thread") return (
      <SidebarThread chat={item.chat} viewer={access(item.chat.id)} close={stay} first={item.first} last={item.last}>
        <RosterThread chat={item.chat} first={item.first} />
      </SidebarThread>
    );
    const { bot } = item;
    const viewer = access(bot.id);
    const readable = viewer?.viewChats;
    const chat = readable ? latest.get(bot.id) : undefined;
    const time = chat?.last?.time || chat?.time;
    const title = botName(bot);
    const role = bot.role?.trim();
    const preview = (chat?.last && plainPreview(chat.last.text)) ||
      (role && role.toLocaleLowerCase() !== title.toLocaleLowerCase() ? role : bot.summary);
    const fresh = readable && unread.has(bot.id);
    const when = rosterTime(time);
    const count = threadCount(bot, when, item.kind);
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          {wrap(bot, <Tap onPress={() => open(bot)} feel="select" hitSlop={0}
            accessibilityLabel={[title, bot.hostName, preview, when, fresh && "Unread"].filter(Boolean).join(", ")}>
            <RosterLine title={title} avatar={<BotAvatar bot={bot} size={ROW_AVATAR} still />} preview={preview} time={count ? undefined : time} unread={fresh} />
          </Tap>)}
        </View>
        {bot.hidden && viewer?.live && viewer.arrangeBots
          ? <IconButton icon={Eye} size={FACE_TOUCH} variant="plain" label={"Show " + title} onPress={() => toggleHidden(bot)} />
          : count}
      </View>
    );
  };
  const creation = useCreateMenu();
  const filter = useRosterFilter({
    active, title, choose, sections, hidden: visibility.hidden, restore: toggleSection,
    editOrder: menu?.some(action => action.id === "order") ? editOrder : undefined,
  });
  const search = {
    key: "search", label: query === null ? "Search bots" : "Close search", symbol: query === null ? "magnifyingglass" : "xmark",
    run: () => setQuery(query === null ? "" : null),
  };
  return (
    <FacePage title="" back={false} glassMenu scroll={false}
      toolbar={[...(creation ? [creation.action] : []), search, filter.action]}
      actions={<>
        <IconButton icon={query === null ? Search : X} variant="glass" size={FACE_TOUCH} label={search.label} onPress={search.run} />
        {filter.button}
        {creation?.button}
      </>}>
      {active !== "all" && <View style={{ ...insets, paddingBottom: 0, flexDirection: "row", alignItems: "center" }}>
        <T variant="headline" accessibilityRole="header" numberOfLines={1} style={{ flex: 1 }}>{title}</T>
        <IconButton icon={X} label="Clear filter" variant="plain" size={FACE_TOUCH} onPress={() => choose("all")} />
      </View>}
      {query !== null && <Field autoFocus value={query} onChangeText={setQuery} placeholder="Search bots" accessibilityLabel="Search bots"
        autoCapitalize="none" autoCorrect={false} returnKeyType="search" clearButtonMode="while-editing"
        containerStyle={{ ...insets, paddingBottom: space.md }} />}
      <FlatList key={active} data={items} keyExtractor={item => item.key} renderItem={render}
        style={{ flex: 1 }} contentContainerStyle={insets} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets contentInsetAdjustmentBehavior="never" showsVerticalScrollIndicator={false} windowSize={7}
        ListHeaderComponent={<><LinkBanner />{notice}<RosterPins items={pins} keyOf={keyOf} render={pin} /></>}
        ListFooterComponent={active === "all" && !needle ? hidden : undefined}
        ListEmptyComponent={pins.length ? undefined : needle ? <EmptyState title="No bot matches" action="Clear search" onAction={() => setQuery("")} />
          : active !== "all" ? <EmptyState title={active === "hidden" ? "No hidden bots" : "No bots in this view"} action="All bots" onAction={() => choose("all")} />
          : hidden || bots.length ? undefined : empty} />
    </FacePage>
  );
}
