// Search on the phone (route /search, a sheet): one field over bots, threads, messages, projects,
// routines and places, and "@bot prompt" starts a thread with that bot at once. The same rules as the
// desktop app's command palette (shared/commandPalette.ts, re-exported as ./search.ts).
import { type Href, router } from "expo-router";
import { ArrowRight, Bot as BotIcon, Clock, CornerDownLeft, FolderClosed, MessageSquare, MessagesSquare, Search as SearchIcon, Settings2, type LucideIcon } from "lucide-react-native";
import { useMemo, useState } from "react";
import { FlatList, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PLACES, placesFor } from "@/features/all/places";
import { openPlace } from "@/features/all/open";
import { openChat } from "@/features/chat/navigate";
import { isChatsPageChat } from "@/features/chat/unread";
import { useSpacesOn } from "@/features/spaces/data";
import { useBots, useCan, useChats, useMember, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { setPrefs } from "@/state/prefs";
import { BotAvatar, Group, Label, Row, space, T, Tap, useTheme } from "@/ui";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { KIND_TITLES, type PaletteItem, type PaletteKind, type PaletteSource, paletteResults, quickThread } from "./searchModel";

const ICONS: Record<PaletteKind, LucideIcon> = { bot: BotIcon, thread: MessagesSquare, message: MessageSquare, project: FolderClosed, routine: Clock, place: ArrowRight, setting: Settings2 };

/** Settings' pages a search can find on the phone (the same words as the desktop app's sections). */
const SETTINGS: PaletteSource["settings"] = [
  { tab: "/settings", title: "Settings", words: "preferences options" },
  { tab: "/settings/appearance", title: "Appearance", words: "theme dark light color backdrop font text size" },
  { tab: "/settings/chat", title: "Chat", words: "steps thinking markdown code timestamps typing" },
  { tab: "/settings/notifications", title: "Notifications", words: "alerts replies routines live activities" },
  { tab: "/settings/voice", title: "Voice", words: "dictation reading aloud live voice speech" },
  { tab: "/settings/computers", title: "Computers", words: "pair switch computer desktop host" },
  { tab: "/models", title: "Model providers", words: "models sign in api key limits" },
  { tab: "/tools", title: "Tools", words: "mcp servers apps" },
  { tab: "/skills", title: "Skills", words: "skill scripts commands" },
];

export default function Search() {
  const { colors, dark, type, control } = useTheme();
  const insets = useSafeAreaInsets();
  const bots = useBots();
  const chats = useChats();
  const projects = usePart("projects");
  const member = !!useMember();
  const canChat = useCan("agents", "chat");
  const spacesOn = useSpacesOn();
  const today = useCan("today", "view");
  const [query, setQuery] = useState("");
  const source = useMemo<PaletteSource>(() => {
    const places = placesFor({ member, spaces: spacesOn && today, today });
    return {
      bots,
      chats: chats.map((chat) => ({ id: chat.id, title: chat.title, botId: chat.botId, archived: chat.archived, time: chat.time, routine: isRoutineChat(chat) })),
      projects: member ? [] : projects?.map((project) => ({ id: project.id, name: project.name })),
      places: PLACES.filter((place) => places.includes(place.id)).map((place) => ({ id: place.id, title: place.title })),
      settings: SETTINGS,
    };
  }, [bots, chats, projects, member, spacesOn, today]);
  const quick = useMemo(() => quickThread(query, source.bots, canChat), [query, source.bots, canChat]);
  const items = useMemo(() => paletteResults(query, source, canChat), [query, source, canChat]);
  // Messages aren't on the phone until a chat is opened, so they come from the computer's list of threads only by title.

  const start = async () => {
    if (!quick) return;
    const id = await attempt(api.createChat(quick.botId));
    if (!id) return;
    api.send(id, quick.prompt);
    router.back();
    openChat(id);
  };
  const pick = (item: PaletteItem) => {
    if (item.kind === "bot" && query.trimStart().startsWith("@")) return setQuery("@" + (bots.find((b) => b.id === item.target)?.name.replace(/\s+/g, "") ?? "") + " ");
    router.back();
    if (item.kind === "thread" || item.kind === "routine" || item.kind === "message") openChat(item.target);
    else if (item.kind === "bot") {
      setPrefs({ homeBot: item.target });
      router.navigate("/" as Href);
    } else if (item.kind === "project") router.push({ pathname: "/projects/[id]", params: { id: item.target } } as unknown as Href);
    else if (item.kind === "place") openPlace(item.target as Parameters<typeof openPlace>[0]);
    else if (item.kind === "setting") router.push(item.target as Href);
  };

  let last: PaletteKind | "" = "";
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas, paddingTop: space.lg }}>
      <View style={{ marginHorizontal: space.lg, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, height: control.field, borderRadius: control.field / 2, backgroundColor: colors.surface }}>
        <SearchIcon size={17} color={colors.muted} strokeWidth={2.3} />
        <TextInput
          autoFocus
          value={query}
          onChangeText={setQuery}
          onSubmitEditing={() => (quick ? void start() : items[0] && pick(items[0]))}
          placeholder={canChat ? "Search, or @bot to start a thread" : "Search"}
          placeholderTextColor={colors.faint}
          keyboardAppearance={dark ? "dark" : "light"}
          selectionColor={colors.accent}
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType={quick ? "send" : "search"}
          accessibilityLabel="Search bots, threads, projects and places"
          style={[type.callout, { flex: 1, color: colors.ink, paddingVertical: 0, height: control.field }]}
        />
      </View>
      <FlatList
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.lg, paddingBottom: insets.bottom + space.xl, gap: space.xs }}
        data={items}
        keyExtractor={(item) => item.key}
        ListHeaderComponent={
          quick ? (
            <View style={{ marginBottom: space.md }}>
              <Label>New thread</Label>
              <Group>
                <Row
                  leading={bots.find((b) => b.id === quick.botId) ? <BotAvatar bot={bots.find((b) => b.id === quick.botId)!} size={32} /> : undefined}
                  title={"Ask " + quick.botName}
                  subtitle={quick.prompt}
                  trailing={<CornerDownLeft size={16} color={colors.muted} />}
                  onPress={() => void start()}
                />
              </Group>
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          !quick && query.trim() ? (
            <T variant="subhead" color="muted" center style={{ marginTop: space.xl }}>
              {canChat && query.trimStart().startsWith("@") ? "No bot by that name" : "Nothing found"}
            </T>
          ) : undefined
        }
        renderItem={({ item }) => {
          const head = item.kind !== last ? KIND_TITLES[item.kind] : "";
          last = item.kind;
          const bot = item.kind === "bot" ? bots.find((b) => b.id === item.target) : undefined;
          const Icon = ICONS[item.kind];
          return (
            <View>
              {!!head && <Label style={{ marginTop: space.sm }}>{head}</Label>}
              <Tap onPress={() => pick(item)} feel="select" accessibilityRole="button" accessibilityLabel={item.title + (item.detail ? ", " + item.detail : "")}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingVertical: space.xs }}>
                  <View style={{ width: 28, alignItems: "center" }}>{bot ? <BotAvatar bot={bot} size={28} badge={false} /> : <Icon size={18} color={colors.muted} />}</View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <T variant="body" numberOfLines={1}>
                      {item.title}
                    </T>
                    {!!item.detail && (
                      <T variant="footnote" color="muted" numberOfLines={1}>
                        {item.detail}
                      </T>
                    )}
                  </View>
                </View>
              </Tap>
            </View>
          );
        }}
      />
    </View>
  );
}

/** Opens search, from the drawer or Home's search capsule. */
export const openSearch = () => router.push("/search" as Href);
