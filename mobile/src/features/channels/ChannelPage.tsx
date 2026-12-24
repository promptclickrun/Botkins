// Everything a channel holds, in its Lead's color: who is in it, its goals and Brief, and behind the tabs its chats,
// work, notes, wiki and files, with the settings last. A project is a channel (desktop/src/shared/channel.ts), so an
// old project link opens here. A topic channel gets its project the first time it needs one (channelWork.grow); until then
// its page is About alone, with no tabs over nothing.
import { router, useIsFocused, useNavigation } from "expo-router";
import { MessageCircle, Pencil, UserPlus } from "lucide-react-native";
import { type ReactNode, useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { myPlace, myself, OWNER, starterOf } from "@/features/chat/people";
import { useTopicChannelAccess } from "@/features/chat/useTopicChannelAccess";
import { FacePage } from "@/features/face/FacePage";
import { GuestInvite, useChannelGuests } from "@/features/face/guests/GuestInvite";
import { FACE_TOUCH, useFaceRoles } from "@/features/face/tokens";
import { briefByline } from "@/features/projects/coordinator";
import { PROJECT_CHAT } from "@/features/projects/projectChat";
import { Checklist, SharedTasks } from "@/features/work/TeamWork";
import type { ChatSummary, Project } from "@/link/types";
import { useBots, useCan, useCapability, useChat, useHostCapability, useOnline, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { parseScopedId, scopeId } from "@/state/unified";
import { Badge, BotAvatar, Button, EmptyState, Group, IconButton, Loading, radius, Row, space, T, Tap, TwoUp, useTheme } from "@/ui";
import { channelMembers, type ChannelGuest, type ChannelView } from "../../../../desktop/src/shared/channel";
import { faceColors } from "../../../../desktop/src/shared/face";
import { Quiet, Section } from "./bits";
import { ChannelBrief, ChannelGoals } from "./ChannelGoals";
import { ChannelShared } from "./ChannelShared";
import { channelLook, useChannel, useChannelHost } from "./data";

const TABS = [["about", "About"], ["chats", "Chats"], ["work", "Work"], ["notes", "Notes and wiki"], ["files", "Files"], ["settings", "Settings"]] as const;
export type ChannelTab = (typeof TABS)[number][0];
/** A repository is looked at again when its channel opens, unless that just happened. */
const RECENT = 60_000;

export type ChannelPageProps = {
  /** A project's id, a topic channel's or a project chat's. */
  channelId: string | undefined;
  tab?: ChannelTab;
  /** The guests let in by link, and the control that lets one in (another part of Face draws it). */
  guests?: ChannelGuest[];
  invite?: ReactNode;
};

export function ChannelPage(props: ChannelPageProps) {
  const channel = useChannel(props.channelId);
  const synced = useApp((state) => state.synced);
  if (!channel) return (
    <FacePage title="Channel">
      {synced ? <EmptyState title="This channel is no longer here" action="Channels" onAction={() => router.replace("/channels")} /> : <Loading />}
    </FacePage>
  );
  // Keyed by the id it was opened with: a topic channel that grows into a project stays the same page.
  return <ChannelFor key={props.channelId} {...props} channel={channel} />;
}
/** Guest links are the owner's: a teammate's page doesn't ask for them. */
function ChannelFor(props: ChannelPageProps & { channel: ChannelView }) {
  return useChannelHost(props.channel.id).member ? <Channel {...props} /> : <OwnersChannel {...props} />;
}
function OwnersChannel(props: ChannelPageProps & { channel: ChannelView }) {
  const { id, title } = props.channel;
  const guests = useChannelGuests(id);
  return <Channel {...props} guests={props.guests ?? guests} invite={props.invite ?? <GuestInvite channel={{ id, name: title }} />} />;
}

function Channel({ channel, tab: first, guests, invite }: ChannelPageProps & { channel: ChannelView }) {
  const { colors: theme } = useTheme();
  const bots = useBots();
  const project = useApp((state) => state.parts.projects?.find((item) => item.id === channel.projectId));
  const chat = useChat(channel.chatId);
  const { host, shared, member } = useChannelHost(channel.id);
  const synced = useApp((state) => state.synced);
  const online = useOnline();
  const focused = useIsFocused();
  const navigation = useNavigation();
  const contribute = useCan("projects", "contribute");
  const canChat = useCan("agents", "chat");
  const seeProjects = useCan("projects", "view");
  const canEditTopic = useTopicChannelAccess().canEdit(chat);
  const chatOn = useHostCapability(PROJECT_CHAT, host) && !member && canChat;
  const [tab, setTab] = useState<ChannelTab>(first ?? "about");
  const [opening, setOpening] = useState(false);
  const [growing, setGrowing] = useState(false);
  const { lead, colors } = channelLook(bots, channel.leadId);
  const roles = useFaceRoles(colors ?? faceColors({ head: "", palette: "" }, theme.accent));
  const live = focused && online && synced;

  const repo = project?.repo;
  const projectId = project?.id;
  // Once for each time the page comes to the front, never again while it stays there.
  const look = live && shared && !member;
  useEffect(() => {
    const kept = look && projectId ? useApp.getState().parts.projects?.find((item) => item.id === projectId)?.repo : undefined;
    if (!kept || kept.state === "syncing" || Date.now() - (kept.checkedAt ?? 0) <= RECENT) return;
    // Quiet: a sync that can't run says so in the repository's own section.
    void api["channelWork.syncRepo"](projectId!).catch(() => {});
  }, [projectId, look]);

  const openMain = async () => {
    if (chat) return openChat(chat.id);
    if (!project || opening) return;
    setOpening(true);
    const id = await attempt(api.projectChat(project.id));
    setOpening(false);
    // projectChat returns a bare id even when the channel lives on a secondary computer.
    if (id && navigation.isFocused()) openChat(scopeId(parseScopedId(project.id)?.hostId ?? "", id));
  };
  const grow = async () => {
    if (growing) return;
    setGrowing(true);
    // On success the page waits for the project to arrive; the channel's old id still finds it.
    if (!(await attempt(api["channelWork.grow"](channel.id)))) setGrowing(false);
  };

  const mayEdit = member ? canEditTopic : !!project || canEditTopic;
  const tabs = !project ? [] : member ? TABS.filter(([id]) => id === "about" || (id === "work" && seeProjects)) : TABS;
  const shown = tabs.some(([id]) => id === tab) ? tab : "about";
  const goals = project?.goals ?? [];
  return (
    <FacePage title={channel.title} accent={colors?.fill}
      actions={mayEdit && <IconButton icon={Pencil} label="Edit channel" variant="soft" size={48} disabled={!synced} onPress={() => router.push({ pathname: "/topic-channel", params: { chatId: channel.id } })} />}>
      {!!channel.purpose && <T variant="callout" color="ink2">{channel.purpose}</T>}
      {(!!chat || (!!project && chatOn)) && <Button title="Open chat" icon={MessageCircle} size="lg" wide loading={opening} disabled={!synced && !chat} onPress={() => void openMain()} />}
      {tabs.length > 1 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityRole="tablist" style={{ flexGrow: 0, marginHorizontal: -space.xl }} contentContainerStyle={{ gap: space.xs, paddingHorizontal: space.xl }}>
          {tabs.map(([id, label]) => {
            const on = id === shown;
            const paused = id === "settings" && repo?.state === "paused";
            return (
              <Tap key={id} onPress={() => setTab(id)} feel="select" hitSlop={0} accessibilityRole="tab" accessibilityState={{ selected: on }}
                accessibilityLabel={label + (paused ? ", sync paused" : "")}
                style={{ minHeight: FACE_TOUCH, paddingHorizontal: space.lg, borderRadius: radius.pill, flexDirection: "row", alignItems: "center", gap: space.xs, backgroundColor: on ? roles.selection : "transparent" }}>
                <T variant="subhead" weight="600" color={on ? roles.onSelection : "ink2"}>{label}</T>
                {paused && <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.warning }} />}
              </Tap>
            );
          })}
        </ScrollView>
      )}
      {/* Kept while another tab shows, so nothing typed here is dropped. */}
      <View style={{ gap: space.xl, display: shown === "about" ? "flex" : "none" }}>
        <TwoUp>
          <Members channel={channel} chat={chat} guests={guests} member={member}>{!member && invite}</Members>
          {(shared || goals.length > 0) && (
            <View style={{ gap: space.xl }}>
              <ChannelGoals channelId={channel.id} goals={goals} edit={shared && synced && (!member || (!!project && contribute))} />
              {!member && shared && project && <ChannelBrief project={project} shared line={briefByline(project.brief, (id) => bots.find((bot) => bot.id === id)?.name)} />}
            </View>
          )}
        </TwoUp>
        {!project && !member && (
          <View style={{ gap: space.md }}>
            <Quiet>{shared ? "Give this channel a place for chats, tasks, notes and files. The conversation stays as it is." : "Update Botkins on this channel’s computer to keep shared work here."}</Quiet>
            {shared && canEditTopic && <Button title="Add shared work" variant="secondary" loading={growing} disabled={!live} style={{ alignSelf: "flex-start" }} onPress={() => void grow()} />}
          </View>
        )}
      </View>
      {shown === "about" || !project ? null : member ? <TeamShared project={project} /> : (
        <ChannelShared channel={channel} project={project} tab={shown} host={host} shared={shared} chatOn={chatOn} live={live} lead={lead?.name} keepsChat={!!chat?.topicChannel} />
      )}
    </FacePage>
  );
}

/** What the owner shared with a teammate's role: the checklist, their chats and files, and the tasks. */
function TeamShared({ project }: { project: Project }) {
  const tasks = useCan("tasks", "view");
  return (
    <View style={{ gap: space.xl }}>
      <Checklist project={project} />
      {tasks && <SharedTasks project={project} />}
    </View>
  );
}

function Members({ channel, chat, guests, member, children }: { channel: ChannelView; chat?: ChatSummary; guests?: ChannelGuest[]; member: boolean; children: ReactNode }) {
  const bots = useBots();
  const people = usePart("team")?.people ?? [];
  const me = myself(usePart("meta"));
  const canShare = useCapability("team-people-v1");
  const canInvite = useCan("chats", "invite");
  const place = chat && canShare && !chat.hostDispatch ? myPlace(chat, me) : "out";
  // People are named where the computer has a team; alone, a channel is its bots and its owner.
  const known = !!chat && (people.length > 1 || !!chat.invited?.length);
  const members = channelMembers(channel, { creator: known ? starterOf(chat) : undefined, people: known ? chat.invited : [], guests });
  const invites = place === "manages" && canInvite && people.length > 1;
  return (
    <Section title="Members">
      <Group inset={space.lg + 40 + space.md}>
        {members.map((item) => {
          if (item.kind === "bot") {
            const bot = bots.find((one) => one.id === item.id);
            if (!bot) return null;
            return <Row key={"bot:" + bot.id} title={bot.name} subtitle={bot.role || "Bot"} leading={<BotAvatar bot={bot} size={40} still />}
              trailing={item.lead ? <Badge label="Lead" tone="accent" /> : undefined} chevron={!member}
              onPress={member ? undefined : () => router.push({ pathname: "/bot/[id]", params: { id: bot.id } })} />;
          }
          const guest = item.kind === "guest";
          const name = guest ? item.name : item.id === me ? "You" : people.find((person) => person.id === item.id)?.name ?? (item.id === OWNER ? "Owner" : "A teammate");
          return <Row key={item.kind + ":" + item.id} title={name} leading={<Initial name={name} />} trailing={guest ? <Badge label="Guest" /> : undefined}
            subtitle={guest ? "Can " + (item.access === "write" ? "write" : "read") : item.creator ? "Started this channel" : "Member"} />;
        })}
      </Group>
      {(invites || place === "invited") && chat && (
        <Button title={invites ? "Add people" : "People in this channel"} icon={UserPlus} variant="secondary" style={{ alignSelf: "flex-start" }}
          onPress={() => router.push({ pathname: "/chat/people", params: { id: chat.id } })} />
      )}
      {children}
    </Section>
  );
}

function Initial({ name }: { name: string }) {
  const { colors } = useTheme();
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: colors.sunken }}>
      <T variant="headline" color="ink2" maxFontSizeMultiplier={1.2}>{name.slice(0, 1).toUpperCase()}</T>
    </View>
  );
}
