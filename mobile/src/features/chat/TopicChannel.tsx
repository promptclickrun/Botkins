import { router, useLocalSearchParams, useNavigation, usePreventRemove } from "expo-router";
import { Check, UserRoundCheck, Users } from "lucide-react-native";
import { useRef, useState } from "react";
import { Alert, useWindowDimensions, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { matchScore } from "@/features/home/searchModel";
import type { Bot, ChatSummary } from "@/link/types";
import { useBots, useChat } from "@/state/hooks";
import { attempt, boundApi } from "@/state/link";
import { sameComputer } from "@/state/threadProjects";
import { BotAvatar, Button, EmptyState, Field, Group, LiquidSearchField, Row, Sheet, space, T, Tap, useTheme } from "@/ui";
import { WrapRows } from "@/ui/List";
import { confirmDiscard } from "@/ui/useDraftExit";
import { openChat } from "./navigate";
import { useTopicChannelAccess } from "./useTopicChannelAccess";

const MAX_AGENTS = 6;
const LEAD_HINT = "The Lead replies when it’s unclear who should answer.";
// The first agent is always the Lead, including in a one-agent channel.
type Team = { ids: string[]; personId?: string };
type Picker = "Agents" | "Lead";

function Footer({ title, disabled, busy, onPress }: { title: string; disabled: boolean; busy?: boolean; onPress: () => void }) {
  const insets = useSafeAreaInsets();
  return (
    <KeyboardStickyView offset={{ opened: insets.bottom }}>
      <View style={{ paddingHorizontal: space.xl, paddingTop: space.sm, paddingBottom: insets.bottom + space.sm }}>
        <Button wide wrapLabel size="lg" title={title} disabled={disabled} loading={busy} onPress={onPress} />
      </View>
    </KeyboardStickyView>
  );
}

function AgentPicker({ mode, bots, initial, existing, personFor, close, done }: {
  mode: Picker; bots: Bot[]; initial: Team; existing: string[]; personFor: (id: string) => string | undefined;
  close: () => void; done: (team: Team) => void;
}) {
  const { colors, control } = useTheme();
  const [search, setSearch] = useState("");
  const [team, setTeam] = useState(initial);
  const { ids } = team;
  const lead = mode === "Lead";
  const query = search.trim().replace(/^@/, "").trim();
  const shown = bots.filter(bot => (!lead || ids.includes(bot.id)) &&
    (!query || matchScore([bot.name, bot.role, bot.hostName].filter(Boolean).join(" "), query)));
  const lostAccess = ids.some(id => !personFor(id) || personFor(id) !== team.personId);
  const missing = ids.filter(id => !bots.some(bot => bot.id === id));
  const remove = (id: string, name: string) => {
    const uncheck = () => setTeam({ ...team, ids: ids.filter(other => other !== id) });
    if (!existing.includes(id)) return uncheck();
    Alert.alert("Remove " + name + "?", "This agent will leave the channel when you save. Past messages will stay here.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: uncheck },
    ]);
  };
  const blocked = (id: string) => {
    if (lead || ids.includes(id)) return;
    if (ids.length >= MAX_AGENTS) return "Uncheck an agent to choose another";
    if (ids.length && !sameComputer(ids[0], id)) return "Choose agents on the same computer";
  };
  const select = (bot: Bot) => {
    if (blocked(bot.id) || lostAccess) return;
    if (lead) return done({ ...team, ids: [bot.id, ...ids.filter(id => id !== bot.id)] });
    if (ids.includes(bot.id)) return remove(bot.id, bot.name);
    setTeam({ ids: [...ids, bot.id], personId: personFor(bot.id) });
  };
  const complete = !!ids.length && !missing.length && !lostAccess;
  return (
    <Sheet title={mode} onClose={close} footer={!lead &&
      <Footer title={"Done · " + ids.length + " selected"} disabled={!complete} onPress={() => complete && done(team)} />}>
      {lead ? <T variant="footnote" color="muted">{LEAD_HINT}</T> :
        <LiquidSearchField value={search} onChangeText={setSearch} placeholder="Search agents" />}
      {lostAccess ? <T variant="footnote" color="muted" accessibilityLiveRegion="polite">Your access changed. Check your connection and reopen the channel.</T> :
        !lead && !!missing.length && <Group>{missing.map(id => (
          <Row key={id} title={id === ids[0] && ids.length > 1 ? "Unavailable Lead" : "Unavailable agent"} value="Remove"
            tone="danger" onPress={() => remove(id, "this agent")} />
        ))}</Group>}
      {shown.length ? (
        <Group inset={space.lg + 36 + space.md}>
          {shown.map(bot => {
            const checked = lead ? bot.id === ids[0] : ids.includes(bot.id);
            const reason = blocked(bot.id);
            const detail = [bot.hostName, reason].filter(Boolean).join(" · ");
            return (
              <Tap key={bot.id} onPress={() => select(bot)} disabled={!!reason || lostAccess} preserveOpacity sink={1} hitSlop={0} feel="select"
                accessibilityRole={lead ? "radio" : "checkbox"} accessibilityLabel={[bot.name, detail].filter(Boolean).join(", ")}
                accessibilityState={{ checked, disabled: !!reason || lostAccess }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md, paddingHorizontal: space.lg, minHeight: Math.max(44, control.row) }}>
                  <BotAvatar bot={bot} size={36} still />
                  <View style={{ flex: 1 }}>
                    <T variant="callout" color={reason ? "muted" : "ink"}>{bot.name}</T>
                    {!!detail && <T variant="footnote" color="muted">{detail}</T>}
                  </View>
                  {checked && <Check size={20} color={colors.accentText} strokeWidth={2.5} />}
                </View>
              </Tap>
            );
          })}
        </Group>
      ) : <EmptyState title={query ? "No matching agents" : "No agents available"} action={query ? "Show all agents" : undefined} onAction={() => setSearch("")} />}
    </Sheet>
  );
}

const members = (chat?: ChatSummary) => chat ? chat.botIds ?? [chat.botId] : [];

function ChannelForm({ chat, fromThreads, access }: {
  chat?: ChatSummary; fromThreads: boolean; access: ReturnType<typeof useTopicChannelAccess>;
}) {
  const { colors, type } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const navigation = useNavigation();
  const { primary, viewerFor, canChoose, canEdit } = access;
  const [original] = useState(chat);
  const [name, setName] = useState(chat?.title ?? "");
  const [purpose, setPurpose] = useState(chat?.topicChannel?.purpose ?? "");
  const [team, setTeam] = useState<Team>(() => ({ ids: members(chat), personId: chat && viewerFor(chat.id)?.personId }));
  const [mode, setMode] = useState<Picker>();
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const bots = useBots().filter(bot => !bot.hidden && canChoose(bot.id) && (chat ? sameComputer(chat.id, bot.id) : viewerFor(bot.id)?.create));
  const chosen = team.ids.map(id => bots.find(bot => bot.id === id));
  const multi = chosen.length > 1;
  const dirty = name.trim() !== (original?.title ?? "") || purpose.trim() !== (original?.topicChannel?.purpose ?? "") ||
    JSON.stringify(team.ids) !== JSON.stringify(members(original));
  const allowRemove = usePreventRemove(!!mode || dirty || busy, ({ repeat }) => {
    if (saving.current) return;
    if (mode) return setMode(undefined);
    confirmDiscard(repeat);
  });
  const changed = chat && (chat.title !== original?.title || chat.topicChannel?.purpose !== original?.topicChannel?.purpose ||
    JSON.stringify(members(chat)) !== JSON.stringify(members(original)));
  const unavailable = !primary || (chat ? !canEdit(chat) : !bots.length) || team.ids.some(id => viewerFor(id)?.personId !== team.personId);
  const missing = chosen.some(bot => !bot);
  const ready = dirty && !busy && !changed && !unavailable && !missing && !!name.trim() && name.trim().length <= 120 && purpose.trim().length <= 500 &&
    !!chosen.length && chosen.length <= MAX_AGENTS && team.ids.every(id => sameComputer(team.ids[0], id));

  const save = async () => {
    if (!ready || saving.current) return;
    saving.current = true;
    setBusy(true);
    const { api, isCurrent } = boundApi();
    const id = await attempt(chat
      ? api.updateTopicChannel(chat.id, team.ids, name.trim(), purpose.trim())
      : api.createTopicChannel(team.ids, name.trim(), purpose.trim()));
    if (!id || !isCurrent() || !navigation.isFocused()) {
      saving.current = false;
      setBusy(false);
      return;
    }
    allowRemove();
    if (!chat) openChat(id, undefined, { fromThreads, replace: true });
    else if (router.canGoBack()) router.back();
    else router.replace("/");
  };
  if (mode) return (
    <AgentPicker mode={mode} bots={bots} initial={team} existing={members(original)} personFor={id => viewerFor(id)?.personId}
      close={() => setMode(undefined)} done={next => { setTeam(next); setMode(undefined); }} />
  );

  const title = chat ? "Edit channel" : "New channel";
  const help = changed ? "This channel changed elsewhere. Reopen it to see the latest changes." :
    unavailable ? "Channel settings are unavailable. Check your connection and access to these agents." :
    missing ? "An agent is unavailable. Open Agents to choose a replacement." :
    multi ? LEAD_HINT : chosen[0] ? chosen[0].name + " will answer in this channel." : "Choose one to six agents for this topic.";
  return (
    <Sheet title={title} footer={<Footer title={chat ? "Save changes" : "Create channel"} disabled={!ready} busy={busy} onPress={save} />}>
      <Field label="Name" placeholder="Launch hub" value={name} onChangeText={setName} maxLength={120} editable={!busy} />
      <Field label="Purpose (optional)" placeholder="What’s this channel for?" value={purpose} onChangeText={setPurpose} maxLength={500} editable={!busy} multiline />
      <View style={{ gap: space.sm }}>
        <WrapRows.Provider value={width - 40 < type.callout.fontSize * fontScale * 17}>
          <Group inset={space.lg + 20 + space.md}>
            <Row title="Agents" leading={<Users size={20} color={colors.ink2} />} chevron disabled={busy} onPress={() => setMode("Agents")}
              value={chosen.length ? String(chosen.length) : "Choose"} trailing={!!chosen.length && <View style={{ flexDirection: "row" }}>
                {chosen.slice(0, 2).map((bot, index) => bot && <View key={bot.id} style={{ marginLeft: index ? -space.xs : 0 }}>
                  <BotAvatar bot={bot} size={28} still />
                </View>)}
              </View>} />
            {multi && <Row title="Lead" leading={<UserRoundCheck size={20} color={colors.ink2} />} chevron disabled={busy || unavailable || missing}
              onPress={() => setMode("Lead")} value={chosen[0]?.name} trailing={chosen[0] && <BotAvatar bot={chosen[0]} size={28} still />} />}
          </Group>
        </WrapRows.Provider>
        <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }} accessibilityLiveRegion="polite">{help}</T>
      </View>
    </Sheet>
  );
}

export default function TopicChannel() {
  const { chatId, fromThreads } = useLocalSearchParams<{ chatId?: string; fromThreads?: string }>();
  const access = useTopicChannelAccess();
  // A switch can give a different computer the same unprefixed agent and chat IDs.
  const [primary] = useState(access.primary);
  const chat = useChat(chatId);
  if (primary !== access.primary || (chatId !== undefined && !chat?.topicChannel)) {
    return <Sheet title="Channel"><EmptyState title="Channel unavailable" text="Close this sheet and try again from the original computer." /></Sheet>;
  }
  return <ChannelForm key={chatId} chat={chat} fromThreads={fromThreads === "1"} access={access} />;
}
