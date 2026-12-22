import { MenuView } from "@react-native-menu/menu";
import { Bell, ChevronsUpDown, CircleCheck, Ellipsis, Inbox, LayoutPanelTop, MessageCircle, SquarePen, Users } from "lucide-react-native";
import { PLACE_ICONS } from "@/features/all/placeIcons";
import { usePlaces } from "@/features/all/usePlaces";
import { isAppTab, visibleTabs } from "@/state/tabs";
import { useAppShortcuts } from "@/features/spaces/data";
import { useMemo, useState } from "react";
import { Modal, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { usePageInsets } from "@/ui/windowRegion";
import { changeAppearance } from "@/features/settings/changes";
import type { Bot } from "@/link/types";
import { startBotId } from "@/state/homeTarget";
import { useBot, useBots } from "@/state/hooks";
import { type Prefs, type StartBot, setPrefs, usePrefs, usePrefsReady } from "@/state/prefs";
import { useApp } from "@/state/store";
import { hostOfId, unscopeId } from "@/state/unified";
import { useAppActive } from "@/state/useAppActive";
import { BotAvatar, Button, Glass, Row, space, T, Tap, tint, useMotion, useTheme } from "@/ui";
import { inboxHeader } from "../../../../desktop/src/shared/inboxSky";
import { faceColors } from "../../../../desktop/src/shared/face";
import { colorOf, lookOf } from "@/data/botLook";
import { homeBots, pickHomeBot } from "./homeBot";
import { inboxChatChoices } from "./inbox";
import { InboxCoast } from "./InboxCoast";
import { useWorkAccess } from "./useWorkAccess";

type Screen = Prefs["mainChat"];
const labels = { face: "Face", brief: "Inbox", carousel: "Chat", list: "Bots" };
const icons = { face: LayoutPanelTop, brief: Inbox, carousel: MessageCircle, list: Users };
const dockIcons = { ...PLACE_ICONS, index: MessageCircle, inbox: Inbox, all: Ellipsis };
const options: Screen[] = ["face", "carousel", "brief", "list"];
/** The first-run choice stays between the two views it has always offered. */
const firstOptions: Screen[] = ["carousel", "brief"];

/** Face: the first bots as bands in their own colors, the way Home shows them (src/features/face). */
function FacePreview({ bots }: { bots: Bot[] }) {
  const shown = bots.slice(0, 4);
  return <View accessible accessibilityLabel="Face preview" style={{ borderRadius: 22, overflow: "hidden", height: 228 }}>
    {shown.map((item, index) => {
      const colors = faceColors(lookOf(item), colorOf(item));
      return <View key={item.id} style={{ flex: index === 0 ? 1.8 : 1, flexDirection: "row", alignItems: "center", paddingLeft: space.md, backgroundColor: colors.fill, overflow: "hidden" }}>
        <T numberOfLines={1} style={{ flex: 1, color: colors.ink, fontWeight: "800", fontSize: index === 0 ? 26 : 18 }}>{item.name}</T>
        <BotAvatar bot={item} size={index === 0 ? 96 : 54} still style={{ marginRight: -8 }} />
      </View>;
    })}
  </View>;
}

// A preview never mounts a real chat, reads messages or creates a Main chat.
function Preview({ screen, bots, bot }: { screen: Screen; bots: Bot[]; bot?: Bot }) {
  const { colors } = useTheme();
  const [header] = useState(() => inboxHeader(Date.now(), null, undefined, null, "idle"));
  const name = bot?.name ?? "Your bot";
  const line = { flexDirection: "row", alignItems: "center", gap: space.sm } as const;
  const first = screen === "carousel" ? name : labels[screen];
  const bar = usePrefs(p => p.bar);
  const layout = usePrefs(p => p.barLayout);
  const available = usePlaces();
  const dock = visibleTabs(bar, layout, available, [...useAppShortcuts().keys()]);
  const active = screen === "brief" ? "inbox" : "index";
  return <View accessible accessibilityLabel={screen === "carousel" ? `Preview of ${name}'s chat` : `${first} preview`}
    style={{ backgroundColor: colors.canvas, borderRadius: 22, overflow: "hidden", gap: space.sm, paddingBottom: space.md }}>
    {screen === "brief" ? <>
      <View style={{ padding: space.lg, minHeight: 94 }}>
        <InboxCoast frame={header.frame} active={false} />
        <View style={{ alignSelf: "flex-start", backgroundColor: tint(colors.canvas, 0.9), borderRadius: 14, padding: space.sm }}>
          <T variant="caption">{header.date}</T><T variant="headline">{header.greeting}</T>
        </View>
      </View>
      <View style={{ ...line, paddingHorizontal: space.lg }}><Bell size={17} color={colors.accentText} /><T variant="footnote" style={{ flex: 1 }}>While you were away</T></View>
      <View style={{ ...line, paddingHorizontal: space.lg }}><CircleCheck size={17} color={colors.accentText} /><T variant="footnote" style={{ flex: 1 }}>Needs you</T></View>
    </> : screen === "list" ? <View style={{ padding: space.md, gap: space.sm }}>
      <T variant="headline">Bots</T>
      {bots.slice(0, 3).map(item => <View key={item.id} style={line}><BotAvatar bot={item} size={32} still /><T variant="footnote" style={{ flex: 1 }}>{item.name}</T></View>)}
    </View> : <View style={{ padding: space.md, gap: space.sm }}>
      <View style={{ ...line, justifyContent: "center" }}>
        {bot && <BotAvatar bot={bot} size={38} still />}
        <View style={{ flexShrink: 1 }}><T variant="headline" numberOfLines={1}>{name}</T><T variant="caption" color="muted">Main chat</T></View>
        <SquarePen size={19} color={colors.ink} />
      </View>
      <T variant="footnote" style={{ alignSelf: "flex-end", backgroundColor: colors.surface, padding: space.sm, borderRadius: 14 }}>What’s next?</T>
      <T variant="footnote">The trip plan is ready for you to review.</T>
      <T variant="footnote" color="muted" style={{ backgroundColor: colors.surface, borderRadius: 16, padding: space.sm }}>Message {name}</T>
    </View>}
    <View style={{ ...line, paddingHorizontal: space.md }}>
      <View style={{ ...line, flex: 1, padding: 4, backgroundColor: colors.surface, borderRadius: 28 }}>
        {dock.map(id => {
          const Icon = dockIcons[isAppTab(id) ? "spaces" : id];
          return <View key={id} style={{ flex: 1, alignItems: "center", paddingVertical: 6, borderRadius: 20, backgroundColor: id === active ? tint(colors.ink, 0.1) : undefined }}>
            <Icon size={18} color={colors.ink} />
          </View>;
        })}
      </View>
      {screen !== "carousel" && <View style={{ backgroundColor: colors.surface, padding: 10, borderRadius: 22 }}><SquarePen size={18} color={colors.ink} /></View>}
    </View>
  </View>;
}

function StartPicker({ first, close, onShow }: { first?: boolean; close: () => void; onShow?: () => void }) {
  const { colors } = useTheme();
  const { height, width, fontScale } = useWindowDimensions();
  const motion = useMotion();
  const insets = usePageInsets(useSafeAreaInsets());
  const primary = useApp(state => state.pairing?.serverId ?? null);
  const bots = useBots();
  const access = useWorkAccess();
  const choices = useMemo(() => homeBots(inboxChatChoices(bots, access).one), [bots, access]);
  const [screen, choose] = useState(() => usePrefs.getState().mainChat);
  const [target, pick] = useState(() => usePrefs.getState().startBot);
  const [followPrimary, setFollowPrimary] = useState(() => usePrefs.getState().startPrimary);
  const last = usePrefs(p => p.homeBot);
  const id = useApp(state => startBotId(state, target));
  const bot = target ? choices.find(b => b.id === id) : pickHomeBot(choices, followPrimary ? null : last);
  const entries = choices.flatMap(item => {
    const host = hostOfId(item.id, primary);
    const viewer = access(item.id);
    if (!host || !viewer?.main) return [];
    const ref: StartBot = { host, person: viewer.personId, bot: unscopeId(item.id) };
    return [{ id: JSON.stringify(ref), ref, title: item.hostName ? `${item.name} · ${item.hostName}` : item.name, selected: id === item.id }];
  });
  const selected = entries.find(entry => entry.selected);
  const canSave = screen !== "carousel" || (target ? !!selected : !!bot);
  const save = () => {
    if (!canSave) return;
    useApp.setState({ browsingHome: undefined });
    const patch = screen === "carousel" ? { mainChat: screen, startBot: target, startPrimary: followPrimary && !target } : { mainChat: screen };
    if (first) setPrefs(patch);
    else changeAppearance(patch);
    close();
  };
  const stack = width - (insets.left ?? 0) - insets.right < (first ? 290 : 370) * fontScale;
  const title = target ? selected?.title ?? "Unavailable" : followPrimary ? "Primary bot" : "Last used";
  return <Modal transparent visible supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]} animationType={motion ? "fade" : "none"} onShow={onShow} onRequestClose={close}>
    <View accessibilityViewIsModal onAccessibilityEscape={close} style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingLeft: space.lg + (insets.left ?? 0), paddingRight: space.lg + insets.right, paddingTop: insets.top, paddingBottom: insets.bottom, backgroundColor: "rgba(0,0,0,0.48)" }}>
      <Tap onPress={close} accessibilityLabel="Dismiss start screen" hitSlop={0} sink={1} feel="none" style={StyleSheet.absoluteFill} />
      <Glass style={{ maxHeight: height - insets.top - insets.bottom - 24, maxWidth: 412, width: "100%", borderRadius: 32, overflow: "hidden", backgroundColor: tint(colors.surface, 0.95) }}>
        <ScrollView bounces={false} contentContainerStyle={{ padding: space.lg, gap: space.md }}>
          <T center variant="title1" accessibilityRole="header">{first ? "Where should Botkins open?" : "Start screen"}</T>
          <T center color="muted" variant="subhead">{first ? "Try both views. You can change this later in Settings › Appearance." : "Choose what opens on this phone."}</T>
          <View style={{ flexDirection: stack ? "column" : "row", padding: 4, borderRadius: 26, backgroundColor: colors.sunken }}>
            {(first ? firstOptions : options).map(value => {
              const Icon = icons[value];
              return <Tap key={value} accessibilityRole="tab" accessibilityLabel={labels[value]} accessibilityState={{ selected: screen === value }}
                hitSlop={0} onPress={() => choose(value)} style={{ flex: stack ? undefined : 1, flexDirection: "row", justifyContent: "center", alignItems: "center", minHeight: 44, borderRadius: 22, gap: 5, backgroundColor: screen === value ? colors.surface : undefined }}>
                <Icon size={17} color={colors.ink} /><T variant="subhead">{labels[value]}</T>
              </Tap>;
            })}
          </View>
          {screen === "face" ? <FacePreview bots={homeBots(bots, access)} /> : <Preview screen={screen} bot={bot} bots={screen === "list" ? homeBots(bots) : choices} />}
          {screen === "carousel" ? <>
            <MenuView isAnchoredToRight actions={[{ id: "primary", title: "Primary bot", state: !target && followPrimary ? "on" : "off" },
              { id: "last", title: "Last used", state: !target && !followPrimary ? "on" : "off" },
              ...entries.map(entry => ({ id: entry.id, title: entry.title, state: entry.selected ? "on" as const : "off" as const }))]}
              onPressAction={({ nativeEvent }) => {
                if (nativeEvent.event === "last" || nativeEvent.event === "primary") {
                  setFollowPrimary(nativeEvent.event === "primary");
                  return pick(null);
                }
                const next = entries.find(entry => entry.id === nativeEvent.event);
                if (next) pick(next.ref);
              }}>
              <View accessible accessibilityRole="button" accessibilityLabel={`Open chat with ${title}`} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", minHeight: 48, gap: space.sm }}>
                <T variant="subhead" color="muted" style={{ marginRight: "auto" }}>Open chat with</T>
                {bot && target && <BotAvatar bot={bot} size={26} still />}<T variant="subhead" style={{ flexShrink: 1 }}>{title}</T><ChevronsUpDown size={16} color={colors.ink} />
              </View>
            </MenuView>
            {!canSave && <T variant="footnote" color="muted">Choose an available bot or wait for your computer to connect.</T>}
          </> : <T center variant="footnote" color="muted">{screen === "face" ? "See your whole team at a glance. Tap a bot to talk." : screen === "brief" ? "See updates and what needs your attention." : "See all your bots in one list."}</T>}
          <Button wide size="lg" wrapLabel title={first ? "Set as default" : "Save changes"} onPress={save} disabled={!canSave} style={{ borderRadius: 30 }} />
          <Button wide variant="ghost" wrapLabel title={first ? "Keep current setting" : "Cancel"} onPress={close} />
        </ScrollView>
      </Glass>
    </View>
  </Modal>;
}

function FirstChoice({ shown, claim, close }: { shown: boolean; claim: () => void; close: () => void }) {
  const bots = useBots();
  const access = useWorkAccess();
  const active = useAppActive(true);
  if (!shown && (!active || !inboxChatChoices(bots, access).one.length)) return null;
  return <StartPicker first onShow={claim} close={close} />;
}

export function StartPrompt() {
  const ready = usePrefsReady();
  const synced = useApp(state => state.synced);
  const seen = usePrefs(p => p.startPromptSeen);
  const [phase, setPhase] = useState<"waiting" | "shown" | "closed">("waiting");
  if (phase === "closed" || (phase === "waiting" && (seen || !ready || !synced))) return null;
  // A launch interrupted after presentation counts. Never record a preview as a choice.
  const claim = () => {
    if (!usePrefs.getState().startPromptSeen) setPrefs({ startPromptSeen: true });
  };
  return <FirstChoice shown={phase === "shown"} claim={() => { setPhase(current => current === "closed" ? current : "shown"); claim(); }} close={() => { setPhase("closed"); claim(); }} />;
}

export function StartScreenSetting() {
  const [open, setOpen] = useState(false);
  const screen = usePrefs(p => p.mainChat);
  const target = usePrefs(p => p.startBot);
  const followPrimary = usePrefs(p => p.startPrimary);
  const bot = useBot(useApp(state => startBotId(state, target)) ?? undefined);
  const name = target ? bot && !bot.hidden ? bot.name : "Unavailable" : followPrimary ? "Primary bot" : "Last used";
  return <>
    <Row title="Start screen" subtitle={screen === "carousel" ? `Chat · ${name}` : labels[screen]} chevron onPress={() => setOpen(true)} />
    {open && <StartPicker close={() => setOpen(false)} />}
  </>;
}
