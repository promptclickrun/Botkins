// Search on the phone (route /search, a sheet): one field over bots, threads, messages, projects,
// routines and places, and "@bot prompt" starts a thread with that bot at once. The same rules as the
// desktop app's command palette (shared/commandPalette.ts, re-exported as ./searchModel.ts).
import { type Href, router, useLocalSearchParams } from "expo-router";
import { CircleX, Bot as BotIcon, Clock, CornerDownLeft, FolderClosed, MessageSquare, MessagesSquare, Search as SearchIcon, Settings2, type LucideIcon } from "lucide-react-native";
import { type ComponentRef, useMemo, useRef, useState } from "react";
import { ScrollView, TextInput, View } from "react-native";
import { PLACE_ICONS } from "@/features/all/placeIcons";
import { type PlaceId, PLACES } from "@/features/all/places";
import { openPlace } from "@/features/all/open";
import { openChat } from "@/features/chat/navigate";
import { openBotChat, openInboxChat } from "@/features/chat/open";
import { useWorkAccess } from "./useWorkAccess";
import { pickThread } from "./pickThread";
import { useShape } from "@/ui";
import { canUseChat } from "./homeBot";
import { usePlaces } from "@/features/all/usePlaces";
import { useBots, useCan, useChats, usePart } from "@/state/hooks";
import { api, attempt, startBotThread } from "@/state/link";
import { setPrefs, usePrefs } from "@/state/prefs";
import { browseHome, fixedStart } from "@/state/homeTarget";
import { useApp } from "@/state/store";
import { BotAvatar, Group, IconButton, IconTile, Label, radius, Row, Sheet, space, T, useTheme } from "@/ui";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { KIND_TITLES, type PaletteItem, type PaletteKind, type PaletteSource, paletteResults, quickThread } from "./searchModel";

const ICONS: Record<PaletteKind, LucideIcon> = { bot: BotIcon, thread: MessagesSquare, message: MessageSquare, project: FolderClosed, routine: Clock, place: FolderClosed, setting: Settings2 };

/** Settings' pages a search can find on the phone (the same words as the desktop app's sections). */
const SETTINGS: PaletteSource["settings"] = [
  { tab: "/settings", title: "Settings", words: "preferences options" },
  { tab: "/settings/appearance", title: "Appearance", words: "theme dark light color backdrop font text size" },
  { tab: "/settings/tabs", title: "Tabs", words: "bar arrange order pin inbox threads" },
  { tab: "/settings/chat", title: "Chat", words: "steps thinking markdown code timestamps typing" },
  { tab: "/settings/notifications", title: "Notifications", words: "alerts replies routines live activities" },
  { tab: "/settings/voice", title: "Voice", words: "dictation reading aloud live voice speech" },
  { tab: "/settings/computers", title: "Computers", words: "pair switch computer desktop host" },
  { tab: "/models", title: "Model providers", words: "models sign in api key limits" },
  { tab: "/tools", title: "Tools", words: "mcp servers apps" },
  { tab: "/skills", title: "Skills", words: "skill scripts commands" },
];

export default function Search() {
  const { duo } = useShape();
  const { inbox } = useLocalSearchParams<{ inbox?: string }>();
  const openThread = inbox === "1" ? openInboxChat : openChat;
  const { colors, dark, type, control } = useTheme();
  const results = useRef<ComponentRef<typeof ScrollView>>(null);
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const access = useWorkAccess();
  const carousel = usePrefs(prefs => prefs.mainChat === "carousel");
  const bots = useBots();
  const chats = useChats();
  const projects = usePart("projects");
  const places = usePlaces();
  const models = useCan("agents", "view");
  const tools = useCan("mcp", "view");
  const skills = useCan("skills", "read");
  const demo = useApp(state => state.hostedDemo);
  const [query, setQuery] = useState("");
  const source = useMemo<PaletteSource>(() => ({
    bots: bots.filter(bot => access(bot.id)?.view),
    chats: chats.filter(chat => access(chat.id)?.viewChats).map((chat) => ({ id: chat.id, title: chat.title, botId: chat.botId, archived: chat.archived, time: chat.time, routine: isRoutineChat(chat) })),
    projects: projects?.filter(project => access(project.id)?.projects).map((project) => ({ id: project.id, name: project.name })),
    places: PLACES.filter((place) => places.includes(place.id)).map((place) => ({ id: place.id, title: place.title })),
    settings: SETTINGS.filter(({ tab }) => (!demo || (tab !== "/settings/notifications" && tab !== "/settings/computers")) &&
      (tab !== "/models" || models) && (tab !== "/tools" || tools) && (tab !== "/skills" || skills)),
  }), [bots, chats, projects, places, access, models, tools, skills, demo]);
  const startable = useMemo(() => source.bots.filter(bot => {
    const viewer = access(bot.id);
    return viewer?.live && canUseChat(viewer);
  }), [source.bots, access]);
  const canChat = startable.length > 0;
  const quick = useMemo(() => quickThread(query, startable), [query, startable]);
  const items = useMemo(() => paletteResults(query, canChat && query.trimStart().startsWith("@") ? { ...source, bots: startable } : source, canChat), [query, source, canChat, startable]);
  const sections = useMemo(() => {
    const groups = new Map<PaletteKind, PaletteItem[]>();
    for (const item of items) {
      if (!groups.has(item.kind)) groups.set(item.kind, []);
      groups.get(item.kind)!.push(item);
    }
    return [...groups];
  }, [items]);
  const change = (text: string) => {
    setQuery(text);
    results.current?.scrollTo({ y: 0, animated: false });
  };

  const start = async () => {
    if (!quick) return;
    const id = await attempt(startBotThread(quick.botId));
    if (!id) return;
    api.send(id, quick.prompt);
    router.back();
    openThread(id);
  };
  const pick = (item: PaletteItem) => {
    if (item.kind === "bot" && query.trimStart().startsWith("@") && startable.some(bot => bot.id === item.target)) return change("@" + (bots.find((b) => b.id === item.target)?.name.replace(/\s+/g, "") ?? "") + " ");
    router.back();
    if (item.kind === "thread" && inbox !== "1") return pickThread(item.target, duo);
    if (item.kind === "thread" || item.kind === "routine" || item.kind === "message") {
      openThread(item.target, inbox === "1" && item.messageIndex !== undefined ? { at: String(item.messageIndex) } : undefined);
    } else if (item.kind === "bot") {
      const viewer = access(item.target);
      if (!viewer?.chat || (carousel && inbox !== "1" && !canUseChat(viewer))) router.push({ pathname: "/bot/[id]", params: { id: item.target } });
      else if (carousel && inbox !== "1") {
        browseHome(item.target, fixedStart(usePrefs.getState()), setPrefs);
        router.navigate("/conversation");
      } else void openBotChat(item.target, undefined, viewer, openThread);
    } else if (item.kind === "project") router.push({ pathname: "/projects/[id]", params: { id: item.target } } as unknown as Href);
    else if (item.kind === "place") openPlace(item.target as Parameters<typeof openPlace>[0]);
    else if (item.kind === "setting") router.push(item.target as Href);
  };

  const quickBot = quick && bots.find(bot => bot.id === quick.botId);
  const leading = (item: PaletteItem) => {
    const botId = item.kind === "bot" ? item.target : item.kind === "thread" ? chats.find(chat => chat.id === item.target)?.botId : undefined;
    const bot = botId && bots.find(entry => entry.id === botId);
    if (bot) return <BotAvatar bot={bot} size={32} still badge={false} />;
    return <IconTile icon={item.kind === "place" ? PLACE_ICONS[item.target as PlaceId] : ICONS[item.kind]} />;
  };

  return (
    <Sheet title="Search" scroll={false} contentStyle={{ gap: space.sm, paddingTop: 0 }}>
      <View collapsable={false} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.lg, paddingRight: space.xs,
        minHeight: Math.max(44, control.field), borderRadius: radius.pill, backgroundColor: colors.sunken }}>
        <SearchIcon size={18} color={colors.muted} strokeWidth={2.2} />
        <TextInput
          ref={field}
          autoFocus
          value={query}
          onChangeText={change}
          onSubmitEditing={() => (quick ? void start() : items[0] && pick(items[0]))}
          placeholder={canChat ? "Search or ask @bot" : "Search"}
          placeholderTextColor={colors.muted}
          keyboardAppearance={dark ? "dark" : "light"}
          selectionColor={colors.accent}
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType={quick ? "send" : "search"}
          accessibilityLabel="Search bots, threads, projects and places"
          style={[type.callout, { flex: 1, color: colors.ink, paddingVertical: space.sm, minHeight: control.field }]}
        />
        {!!query && <IconButton icon={CircleX} label="Clear search" color={colors.muted} size={40} onPress={() => { change(""); field.current?.focus(); }} />}
      </View>
      <ScrollView
        ref={results}
        style={{ flex: 1 }}
        contentInsetAdjustmentBehavior="never"
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingTop: space.md, paddingBottom: space.md, gap: space.xl }}
      >
        {quick && (
          <View>
            <Label>New thread</Label>
            <Group>
              <Row
                leading={quickBot && <BotAvatar bot={quickBot} size={32} still />}
                title={"Ask " + quick.botName}
                subtitle={quick.prompt}
                subtitleLines={3}
                trailing={<CornerDownLeft size={18} color={colors.muted} />}
                onPress={() => void start()}
              />
            </Group>
          </View>
        )}
        {!quick && !items.length && (
          <T variant="subhead" color="muted" center style={{ marginTop: space.xl }}>
            {canChat && query.trimStart().startsWith("@") ? "No bot by that name" : "Nothing found"}
          </T>
        )}
        {sections.map(([kind, rows]) => (
          <View key={kind}>
            <Label>{kind === "thread" && !query.trim() ? "Recent threads" : KIND_TITLES[kind]}</Label>
            <Group flat={kind === "thread" || kind === "bot"} inset={space.lg + 32 + space.md}>
              {rows.map(item => (
                <Row key={item.key} leading={leading(item)} title={item.title} subtitle={kind === "setting" ? undefined : item.detail}
                  chevron={kind === "place" || kind === "setting"} onPress={() => pick(item)} />
              ))}
            </Group>
          </View>
        ))}
      </ScrollView>
    </Sheet>
  );
}

/** Opens search, from the drawer or Home's search capsule. */
export const openSearch = () => router.push("/search" as Href);
export const openInboxSearch = () => router.push({ pathname: "/search", params: { inbox: "1" } });
