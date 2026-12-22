// New channel and Edit channel: a topic, what it is for, its bots and their Lead, and under Advanced a GitHub
// repository. The Lead is replaced by choice: taking it out asks who follows, and nothing is saved until then.
// What was chosen stays when the computer refuses it, and a channel that was made is never made twice.
import { router, useLocalSearchParams, useNavigation, usePreventRemove } from "expo-router";
import { Check, ChevronDown, ChevronUp, UserRoundCheck, Users } from "lucide-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Alert, useWindowDimensions, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Clash, Wrong } from "@/features/channels/bits";
import { attachRepo, RepoField } from "@/features/channels/ChannelRepo";
import { useChannel, useChannelHost } from "@/features/channels/data";
import { matchScore } from "@/features/home/searchModel";
import type { Bot, ChatSummary, Project } from "@/link/types";
import { useBots, useChat, usePart } from "@/state/hooks";
import { homeSelection, useHomeId } from "@/state/homeTarget";
import { boundApi } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { sameComputer } from "@/state/threadProjects";
import { BotAvatar, Button, EmptyState, Field, Group, LiquidSearchField, Row, Sheet, space, T, Tap, useTheme } from "@/ui";
import { WrapRows } from "@/ui/List";
import { confirmDiscard } from "@/ui/useDraftExit";
import { isConflict, MAX_TOPIC_BOTS, withoutBot, type ChannelDetails, type ChannelView } from "../../../../desktop/src/shared/channel";
import { openChat } from "./navigate";
import { useTopicChannelAccess } from "./useTopicChannelAccess";

/** A channel that is a project holds this many (desktop/desktop/channel-work.mjs). */
const MAX_PROJECT_BOTS = 32;
const LEAD_HINT = "The Lead replies when it’s unclear who should answer. The channel wears its color.";
const NO_LEAD = "The Lead is no longer in this channel. Choose who leads it now.";
/** `leadId` is null after the Lead was taken out, until the person chooses who follows. */
type Team = { ids: string[]; leadId: string | null; personId?: string };
type Picker = "Bots" | "Lead";
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const leadFirst = ({ ids, leadId }: Team) => [leadId!, ...ids.filter((id) => id !== leadId)];

function Footer({ title, disabled, busy, onPress, children }: { title: string; disabled: boolean; busy?: boolean; onPress: () => void; children?: ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <KeyboardStickyView offset={{ opened: insets.bottom }}>
      <View style={{ paddingHorizontal: space.xl, paddingTop: space.sm, paddingBottom: insets.bottom + space.sm, gap: space.sm }}>
        <Button wide wrapLabel size="lg" title={title} disabled={disabled} loading={busy} onPress={onPress} />
        {children}
      </View>
    </KeyboardStickyView>
  );
}

function BotPicker({ mode, bots, initial, existing, max, personFor, close, done }: {
  mode: Picker; bots: Bot[]; initial: Team; existing: string[]; max: number; personFor: (id: string) => string | undefined;
  close: () => void; done: (team: Team) => void;
}) {
  const { colors, control } = useTheme();
  const [search, setSearch] = useState("");
  const [team, setTeam] = useState(initial);
  const { ids, leadId } = team;
  const lead = mode === "Lead";
  const query = search.trim().replace(/^@/, "").trim();
  const shown = bots.filter(bot => (!lead || ids.includes(bot.id)) &&
    (!query || matchScore([bot.name, bot.role, bot.hostName].filter(Boolean).join(" "), query)));
  const lostAccess = ids.some(id => !personFor(id) || personFor(id) !== team.personId);
  const missing = ids.filter(id => !bots.some(bot => bot.id === id));
  const remove = (id: string, name: string) => {
    const uncheck = () => {
      const next = withoutBot({ botIds: ids, leadId }, id);
      setTeam({ ...team, ids: next.botIds, leadId: next.leadId });
    };
    if (!existing.includes(id)) return uncheck();
    Alert.alert("Remove " + name + "?", "This bot will leave the channel when you save. Past messages will stay here.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: uncheck },
    ]);
  };
  const blocked = (id: string) => {
    if (lead || ids.includes(id)) return;
    if (ids.length >= max) return "A channel holds up to " + max + " bots";
    if (ids.length && !sameComputer(ids[0], id)) return "Choose bots on the same computer";
  };
  const select = (bot: Bot) => {
    if (blocked(bot.id) || lostAccess) return;
    if (lead) return done({ ...team, leadId: bot.id });
    if (ids.includes(bot.id)) return remove(bot.id, bot.name);
    setTeam({ ids: [...ids, bot.id], leadId: ids.length ? leadId : bot.id, personId: personFor(bot.id) });
  };
  const complete = !!ids.length && !missing.length && !lostAccess;
  return (
    <Sheet title={mode} onClose={close} footer={!lead &&
      <Footer title={"Done · " + ids.length + " selected"} disabled={!complete} onPress={() => complete && done(team)} />}>
      {lead ? <T variant="footnote" color="muted">{LEAD_HINT}</T> :
        <LiquidSearchField value={search} onChangeText={setSearch} placeholder="Search bots" />}
      {!lead && !!ids.length && !leadId && <T variant="footnote" color="danger" accessibilityLiveRegion="polite">{NO_LEAD}</T>}
      {lostAccess ? <T variant="footnote" color="muted" accessibilityLiveRegion="polite">Your access changed. Check your connection and reopen the channel.</T> :
        !lead && !!missing.length && <Group>{missing.map(id => (
          <Row key={id} title={id === leadId && ids.length > 1 ? "Unavailable Lead" : "Unavailable bot"} value="Remove"
            tone="danger" onPress={() => remove(id, "this bot")} />
        ))}</Group>}
      {shown.length ? (
        <Group inset={space.lg + 36 + space.md}>
          {shown.map(bot => {
            const checked = lead ? bot.id === leadId : ids.includes(bot.id);
            const reason = blocked(bot.id);
            const detail = [bot.hostName, reason].filter(Boolean).join(" · ");
            return (
              <Tap key={bot.id} onPress={() => select(bot)} disabled={!!reason || lostAccess} preserveOpacity sink={1} hitSlop={0} feel="select"
                accessibilityRole={lead ? "radio" : "checkbox"} accessibilityLabel={[bot.name, detail].filter(Boolean).join(", ")}
                accessibilityState={{ checked, disabled: !!reason || lostAccess }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md, paddingHorizontal: space.lg, minHeight: Math.max(48, control.row) }}>
                  <BotAvatar bot={bot} size={36} still />
                  <View style={{ flex: 1 }}>
                    <T variant="callout" color={reason ? "muted" : "ink"}>{bot.name}</T>
                    {!!detail && <T variant="footnote" color="muted">{detail}</T>}
                  </View>
                  {!lead && bot.id === leadId && <T variant="footnote" color="muted">Lead</T>}
                  {checked && <Check size={20} color={colors.accentText} strokeWidth={2.5} />}
                </View>
              </Tap>
            );
          })}
        </Group>
      ) : <EmptyState title={query ? "No matching bots" : "No bots available"} action={query ? "Show all bots" : undefined} onAction={() => setSearch("")} />}
    </Sheet>
  );
}

function ChannelForm({ channel, chat, project, active, fromThreads, access }: {
  channel?: ChannelView; chat?: ChatSummary; project?: Project;
  /** The bot a new channel starts with. */
  active: string | null; fromThreads: boolean; access: ReturnType<typeof useTopicChannelAccess>;
}) {
  const { colors, type } = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const navigation = useNavigation();
  const { primary, viewerFor, canChoose, canEdit } = access;
  const topic = chat?.topicChannel;
  // A project's channel is its owner's. A topic channel is its starter's too.
  const mine = useChannelHost(channel?.id);
  const work = mine.shared && !mine.member;
  const personFor = (id: string) => channel && !topic ? "owner" : viewerFor(id)?.personId;
  /** A computer from before channels held shared work keeps a project's name and description, and no bots of its own. */
  const namesOnly = !!channel && !topic && !work;
  const max = channel && !topic ? MAX_PROJECT_BOTS : MAX_TOPIC_BOTS;
  const bots = useBots().filter(bot => !bot.hidden && (channel
    ? sameComputer(channel.id, bot.id) && (!topic || canChoose(bot.id)) : canChoose(bot.id) && viewerFor(bot.id)?.create));

  // As it is now. A topic channel names every bot in it, also one that is hidden.
  const now: ChannelDetails | undefined = channel && {
    title: channel.title, purpose: channel.purpose,
    botIds: topic ? chat.botIds ?? [chat.botId] : channel.botIds, leadId: topic ? chat.botIds?.[0] ?? chat.botId : channel.leadId ?? null,
  };
  const [original] = useState(now);
  // Nobody chose these yet: they are read from who worked here, which each side may count a little differently.
  const [derived] = useState({ botIds: !topic && !project?.channel?.botIds, leadId: !topic && !project?.coordinator });
  const first = channel ? undefined : bots.find(bot => bot.id === active) ?? bots[0];
  const start: Team = original ? { ids: original.botIds, leadId: original.leadId, personId: personFor(channel!.id) }
    : { ids: first ? [first.id] : [], leadId: first?.id ?? null, personId: first && personFor(first.id) };
  const [name, setName] = useState(original?.title ?? "");
  const [purpose, setPurpose] = useState(original?.purpose ?? "");
  const [picked, setTeam] = useState<Team>();
  const [mode, setMode] = useState<Picker>();
  const [advanced, setAdvanced] = useState(false);
  const [repository, setRepository] = useState("");
  // A channel that was made while its repository could not be attached: the form is about the repository from then on.
  const [made, setMade] = useState<{ id: string; branches?: string[] }>();
  const [clash, setClash] = useState<ChannelDetails>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);

  const team = picked ?? start;
  const chosen = team.ids.map(id => bots.find(bot => bot.id === id));
  const lead = chosen.find(bot => bot?.id === team.leadId);
  const repoHost = useChannelHost(team.ids[0] ?? first?.id);
  const canAttach = !channel && repoHost.shared && !repoHost.member;
  const want: ChannelDetails = { title: name.trim(), purpose: purpose.trim(), botIds: team.ids, leadId: team.leadId };
  const dirty = original ? !same(want, { ...original, title: original.title.trim(), purpose: original.purpose.trim() })
    : !!want.title || !!want.purpose || !!repository.trim() || (!!picked && !same(picked.ids, start.ids));
  const allowRemove = usePreventRemove(!!mode || busy || !!clash || (dirty && !made), ({ repeat }) => {
    if (saving.current) return;
    if (mode) return setMode(undefined);
    confirmDiscard(repeat);
  });
  // The computer compares each change with what it started from. One that can't is protected here.
  const changed = !!topic && !work && !same(now, original);
  const unavailable = !primary || (channel ? (topic ? !canEdit(chat) : mine.member) : !bots.length) ||
    (!namesOnly && team.ids.some(id => !personFor(id) || personFor(id) !== team.personId));
  const missing = !namesOnly && chosen.some(bot => !bot);
  const needsLead = !namesOnly && !!team.ids.length && !lead;
  const ready = !busy && !changed && !unavailable && !!want.title && want.title.length <= 120 && want.purpose.length <= (max === MAX_PROJECT_BOTS ? 2000 : 500) &&
    (channel ? dirty : !!want.purpose) &&
    (namesOnly || (!missing && !!lead && team.ids.length <= max && team.ids.every(id => sameComputer(team.ids[0], id))));

  /** One call at a time. What was typed and chosen stays when it fails, and the failure is said here. */
  const run = async (what: (bound: ReturnType<typeof boundApi>) => Promise<void>) => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      await what(boundApi());
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn't work.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const close = () => {
    allowRemove();
    if (router.canGoBack()) router.back();
    else router.replace("/projects");
  };
  const show = (id: string) => {
    allowRemove();
    openChat(id, undefined, { fromThreads, replace: true });
  };
  const connect = async (id: string, isCurrent: () => boolean, follow?: string) => {
    const branches = await attachRepo(id, repository.trim(), follow);
    if (!isCurrent() || !navigation.isFocused()) return;
    if (branches) setMade({ id, branches });
    else show(id);
  };
  const create = () => run(async ({ api, isCurrent }) => {
    const id = await api.createTopicChannel(leadFirst(team), want.title, want.purpose);
    if (!id || !isCurrent()) return;
    if (canAttach && repository.trim()) {
      setMade({ id });
      await connect(id, isCurrent);
    } else if (navigation.isFocused()) show(id);
  });
  const save = (from: ChannelDetails) => run(async ({ api, isCurrent }) => {
    if (work) {
      const keys = (Object.keys(want) as (keyof ChannelDetails)[]).filter(key => !same(want[key], from[key]));
      const open = { botIds: derived.botIds && !project?.channel?.botIds, leadId: derived.leadId && !project?.coordinator };
      const based = keys.filter(key => !(key === "botIds" || key === "leadId") || !open[key]);
      const part = (of: ChannelDetails, which: (keyof ChannelDetails)[]) => Object.fromEntries(which.map(key => [key, of[key]])) as Partial<ChannelDetails>;
      const answer = await api["channelWork.update"](channel!.id, part(want, keys), part(from, based));
      if (!isCurrent()) return;
      if (isConflict<ChannelDetails>(answer)) {
        if (!answer.conflict.current) throw new Error("This channel is no longer here.");
        return setClash(answer.conflict.current);
      }
    } else if (topic) await api.updateTopicChannel(chat.id, leadFirst(team), want.title, want.purpose);
    else await api.updateProject(channel!.id, { name: want.title, description: want.purpose });
    setClash(undefined);
    if (isCurrent() && navigation.isFocused()) close();
  });

  if (mode) return (
    <BotPicker mode={mode} bots={bots} initial={team} existing={original?.botIds ?? []} max={max} personFor={personFor}
      close={() => setMode(undefined)} done={next => { setTeam(next); setMode(undefined); }} />
  );
  const nameOf = (id: string) => bots.find(bot => bot.id === id)?.name ?? "A bot";
  if (clash) {
    const told = (details: ChannelDetails) => [details.title, details.purpose, details.botIds.map(nameOf).join(", "), details.leadId && "Lead: " + nameOf(details.leadId)].filter(Boolean).join("\n");
    return (
      <Sheet title="Someone changed this channel">
        <Clash theirs={told(clash)} mine={told(want)} busy={busy} keep={close} use={() => void save(clash)} />
        <Wrong>{error}</Wrong>
      </Sheet>
    );
  }
  if (made) return (
    <Sheet title={want.title + " is ready"} footer={
      <Footer title={made.branches ? "Open channel" : "Connect"} disabled={busy || (!made.branches && !repository.trim())} busy={busy}
        onPress={() => made.branches ? show(made.id) : void run(({ isCurrent }) => connect(made.id, isCurrent))}>
        {!made.branches && <Button wide wrapLabel variant="secondary" size="lg" title="Open channel" disabled={busy} onPress={() => show(made.id)} />}
      </Footer>}>
      <T variant="subhead" color="ink2" accessibilityLiveRegion="polite">{busy ? "Connecting " + repository.trim() + "…"
        : "Its repository isn’t connected yet. You can finish that now or later, under Settings and Advanced on the channel’s page."}</T>
      <RepoField channelId={made.id} value={repository} change={(value) => { setRepository(value); setMade({ id: made.id }); }} branches={made.branches} busy={busy}
        follow={(branch) => void run(({ isCurrent }) => connect(made.id, isCurrent, branch))} />
      <Wrong>{error}</Wrong>
    </Sheet>
  );

  const multi = team.ids.length > 1 || needsLead;
  const help = changed ? "This channel changed elsewhere. Reopen it to see the latest changes." :
    unavailable ? "Channel settings are unavailable. Check your connection and access to these bots." :
    missing ? "A bot is unavailable. Open Bots to choose a replacement." :
    needsLead ? NO_LEAD :
    multi ? LEAD_HINT : lead ? lead.name + " will answer in this channel." : "Choose one or more bots for this topic.";
  const Fold = advanced ? ChevronUp : ChevronDown;
  return (
    <Sheet title={channel ? "Edit channel" : "New channel"} footer={<Footer title={channel ? "Save changes" : "Create channel"} disabled={!ready} busy={busy}
      onPress={() => { if (ready) void (channel ? save(original!) : create()); }} />}>
      <Field label="Topic" placeholder="Launch hub" value={name} onChangeText={setName} maxLength={120} editable={!busy} />
      <Field label="Description" placeholder="What’s this channel for?" value={purpose} onChangeText={setPurpose} maxLength={max === MAX_PROJECT_BOTS ? 2000 : 500} editable={!busy} multiline
        hint={!channel && !!want.title && !want.purpose ? "Say what the channel is for." : undefined} />
      {!namesOnly && <View style={{ gap: space.sm }}>
        <WrapRows.Provider value={width - 40 < type.callout.fontSize * fontScale * 17}>
          <Group inset={space.lg + 20 + space.md}>
            <Row title="Bots" leading={<Users size={20} color={colors.ink2} />} chevron disabled={busy} onPress={() => setMode("Bots")}
              value={chosen.length ? String(chosen.length) : "Choose"} trailing={!!chosen.length && <View style={{ flexDirection: "row" }}>
                {chosen.slice(0, 2).map((bot, index) => bot && <View key={bot.id} style={{ marginLeft: index ? -space.xs : 0 }}>
                  <BotAvatar bot={bot} size={28} still />
                </View>)}
              </View>} />
            {multi && <Row title={needsLead && !missing ? "Choose a new Lead" : "Lead"} tone={needsLead && !missing ? "danger" : undefined} leading={<UserRoundCheck size={20} color={colors.ink2} />} chevron disabled={busy || unavailable || missing}
              onPress={() => setMode("Lead")} value={lead?.name} trailing={lead && <BotAvatar bot={lead} size={28} still />} />}
          </Group>
        </WrapRows.Provider>
        <T variant="footnote" color={needsLead && !missing ? "danger" : "muted"} style={{ paddingHorizontal: space.xs }} accessibilityLiveRegion="polite">{help}</T>
      </View>}
      {canAttach && <View style={{ gap: space.md }}>
        <Tap onPress={() => setAdvanced(!advanced)} feel="select" sink={1} hitSlop={0} accessibilityLabel="Advanced" accessibilityState={{ expanded: advanced }}>
          <Group><Row title="Advanced" subtitle="GitHub repository" trailing={<Fold size={20} color={colors.muted} />} /></Group>
        </Tap>
        {advanced && <RepoField channelId={team.ids[0] ?? ""} value={repository} change={setRepository} busy={busy} />}
      </View>}
      <Wrong>{error}</Wrong>
    </Sheet>
  );
}

/** `chatId`: any id of the channel to edit, its project's too. `bot`: the bot a new channel starts with. */
export default function TopicChannel() {
  const { chatId, fromThreads, bot } = useLocalSearchParams<{ chatId?: string; fromThreads?: string; bot?: string }>();
  const access = useTopicChannelAccess();
  // A switch can give a different computer the same unprefixed bot and chat IDs.
  const [primary] = useState(access.primary);
  const channel = useChannel(chatId);
  const chat = useChat(channel?.chatId);
  const project = usePart("projects")?.find(item => item.id === channel?.projectId);
  const shown = useHomeId(usePrefs(homeSelection), usePrefs(prefs => prefs.homeBot));
  if (primary !== access.primary || (chatId !== undefined && !channel)) {
    return <Sheet title="Channel"><EmptyState title="Channel unavailable" text="Close this sheet and try again from the original computer." /></Sheet>;
  }
  return <ChannelForm key={chatId} channel={channel} chat={chat} project={project} active={bot ?? shown} fromThreads={fromThreads === "1"} access={access} />;
}
