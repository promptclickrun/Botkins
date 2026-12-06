// The drawer from the first tab's top-left button (route /drawer, over the tab, see-through): Home,
// the bot on show and All; what waits on the person (Allow and Deny right there for an ordinary
// approval); pinned threads and the latest ones in one flat list; and at its foot New, Search,
// Settings and the computer in use (a tap opens it, a hold switches). Settings and the computer stay
// one tap away while the first tab shows its row of bots. The lists are drawerModel.ts and needsYou.ts.
import { type Href, router } from "expo-router";
import { House, LayoutGrid, Search as SearchIcon, Settings, SquarePen, X } from "lucide-react-native";
import { useMemo } from "react";
import { ScrollView, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openOtherMain } from "@/features/all/open";
import { openChat } from "@/features/chat/navigate";
import { isUnreadChat } from "@/features/chat/unread";
import { computerActions } from "@/state/computers";
import { useBots, useCan, useChats } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { useProfileHosts } from "@/state/profile";
import { useApp } from "@/state/store";
import { BotAvatar, Dot, Glass, Group, HoldMenu, IconButton, Label, radius, Row, space, T, Tap, tint, useTheme } from "@/ui";
import { isRoutineChat } from "../../../link-host/routine-chat.mjs";
import { runComputerChoice } from "./computers";
import { computerLine, drawerThreads } from "./drawerModel";
import { NeedsYou } from "./Home";
import { homeBots, pickHomeBot } from "./homeBot";
import { needsYouList, needsYouTitle } from "./needsYou";

/** The drawer's width: most of a phone, never so wide the chat behind can't be tapped to close it. */
const drawerWidth = (width: number) => Math.min(360, Math.round(width * 0.86));

export default function Drawer() {
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const bots = useBots();
  const chats = useChats();
  const canChat = useCan("agents", "chat");
  const saved = usePrefs((prefs) => prefs.homeBot);
  const bot = pickHomeBot(homeBots(bots), saved);
  const requests = useApp((state) => state.parts.live?.requests);
  const waiting = useMemo(() => needsYouList(requests, 3), [requests]);
  const threads = useMemo(() => drawerThreads(chats.map((chat) => ({ id: chat.id, title: chat.title, botId: chat.botId, time: chat.time, pinned: chat.pinned, archived: chat.archived, routine: isRoutineChat(chat) }))), [chats]);
  const unread = useMemo(() => new Set(chats.filter(isUnreadChat).map((chat) => chat.id)), [chats]);
  const unified = useApp((state) => state.unified);
  const hosts = useApp((state) => state.unifiedHosts);
  const name = useApp((state) => state.pairing?.name);
  const link = useApp((state) => state.link);
  const computers = useApp((state) => state.pairings);
  const inUse = useApp((state) => state.pairing?.serverId);
  const order = usePrefs((prefs) => prefs.computerOrder);
  const directory = useProfileHosts();
  const computer = computerLine({ unified, name, hosts: hosts.filter((h) => h.included).map((h) => ({ online: h.state === "online" })) });
  const online = unified ? computer.online : link === "online";
  const close = () => router.back();
  // Each choice closes the drawer first, then goes, so the next screen isn't drawn under it.
  const go = (then: () => void) => () => {
    close();
    setTimeout(then, 0);
  };
  const botName = (id: string) => bots.find((b) => b.id === id);

  const thread = (chat: (typeof threads.recent)[number]) => {
    const owner = botName(chat.botId);
    return (
      <Row
        key={chat.id}
        leading={owner ? <BotAvatar bot={owner} size={28} badge={false} /> : undefined}
        title={chat.title || "New chat"}
        trailing={unread.has(chat.id) ? <Dot tone="accent" size={8} /> : undefined}
        onPress={go(() => openChat(chat.id))}
      />
    );
  };

  return (
    <View style={{ flex: 1, flexDirection: "row" }}>
      <Glass tintColor={tint(colors.canvas, dark ? 0.72 : 0.8)} style={{ width: drawerWidth(width), paddingTop: insets.top + space.xs, paddingBottom: insets.bottom, borderTopRightRadius: radius.xl, borderBottomRightRadius: radius.xl, overflow: "hidden" }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.lg, paddingBottom: space.sm }}>
          <T variant="title2" accessibilityRole="header">
            Botkins
          </T>
          <IconButton icon={X} label="Close" variant="soft" size={36} onPress={close} />
        </View>
        <ScrollView contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.xl, gap: space.lg }} showsVerticalScrollIndicator={false}>
          <Group>
            <Row leading={<House size={20} color={colors.ink} />} title="Home" subtitle="All your bots" onPress={go(() => openOtherMain("carousel"))} />
            {bot && <Row leading={<BotAvatar bot={bot} size={28} badge={false} />} title={bot.name} subtitle="On show" onPress={close} />}
            <Row leading={<LayoutGrid size={20} color={colors.ink} />} title="More" subtitle="Spaces, projects, work and files" onPress={go(() => router.navigate("/all" as Href))} />
          </Group>

          {waiting.total > 0 && (
            <View>
              <Label>{needsYouTitle(waiting.total)}</Label>
              <Group inset={space.lg + 40 + space.md}>
                {waiting.rows.map(({ request }) => (
                  <NeedsYou key={request.id} request={request} bot={botName(request.botId)} />
                ))}
              </Group>
              {waiting.more > 0 && (
                <T variant="footnote" color="muted" style={{ marginTop: space.xs, marginLeft: space.lg }}>
                  {waiting.more + " more in Work"}
                </T>
              )}
            </View>
          )}

          {threads.pinned.length > 0 && (
            <View>
              <Label>Pinned</Label>
              <Group>{threads.pinned.map(thread)}</Group>
            </View>
          )}
          {threads.recent.length > 0 && (
            <View>
              <Label>Recent</Label>
              <Group>{threads.recent.map(thread)}</Group>
            </View>
          )}
        </ScrollView>

        {/* The foot: the computer in use, then New, Search and Settings, all one tap away. */}
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, gap: space.sm, borderTopWidth: 0.5, borderTopColor: colors.line }}>
          <HoldMenu title="Computers" actions={computerActions(computers, inUse, directory, order, unified)} onPressAction={({ nativeEvent }) => runComputerChoice(nativeEvent.event)}>
            <Tap
              onPress={go(() => router.push((unified ? "/settings/computers" : "/settings/desktop") as Href))}
              feel="select"
              accessibilityLabel={computer.label + (online ? ", connected" : ", not connected")}
              accessibilityHint="Hold to switch computers"
              style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingHorizontal: space.sm }}
            >
              <Dot tone={online ? "success" : "warning"} size={8} />
              <T variant="subhead" weight="600" numberOfLines={1} style={{ flex: 1 }}>
                {computer.label}
              </T>
              <T variant="footnote" color="muted">
                Switch
              </T>
            </Tap>
          </HoldMenu>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingBottom: space.sm }}>
            {canChat && bot && (
              <Tap
                onPress={go(() => void attempt(api.createChat(bot.id)).then((id) => id && openChat(id)))}
                feel="select"
                accessibilityRole="button"
                accessibilityLabel={"New thread with " + bot.name}
                style={{ flexDirection: "row", alignItems: "center", gap: space.xs, height: 44, paddingHorizontal: space.lg, borderRadius: 22, backgroundColor: colors.accent }}
              >
                <SquarePen size={16} color={colors.onAccent} strokeWidth={2.4} />
                <T variant="subhead" weight="600" color={colors.onAccent}>
                  New
                </T>
              </Tap>
            )}
            <View style={{ flex: 1 }} />
            <IconButton icon={SearchIcon} label="Search" variant="soft" size={44} onPress={go(() => router.push("/search" as Href))} />
            <IconButton icon={Settings} label="Settings" variant="soft" size={44} onPress={go(() => router.push("/settings" as Href))} />
          </View>
        </View>
      </Glass>
      {/* The chat behind: a tap here closes the drawer. */}
      <Tap onPress={close} accessibilityLabel="Close drawer" style={{ flex: 1 }} feel="none">
        <View style={{ flex: 1 }} />
      </Tap>
    </View>
  );
}

/** Opens the drawer, from the first tab's top-left button. */
export const openDrawer = () => router.push("/drawer" as Href);

