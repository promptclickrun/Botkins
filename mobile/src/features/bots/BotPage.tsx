import { MenuView } from "@react-native-menu/menu";
import { type Href, router, Stack, useLocalSearchParams } from "expo-router";
import {
  Activity,
  AlertCircle,
  AudioLines,
  Bell,
  BellOff,
  BookmarkPlus,
  Brain,
  CalendarClock,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  Folder,
  FolderKanban,
  Gauge,
  KeyRound,
  LayoutGrid,
  LibraryBig,
  type LucideIcon,
  MessageCircle,
  Palette,
  Pin,
  Plus,
  Repeat,
  ScreenShare,
  ScrollText,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Star,
  Trash2,
  TrendingUp,
  Users,
  Wrench,
  FileText,
} from "lucide-react-native";
import { Children, isValidElement, type ReactNode, useMemo, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { bubbleLabelFor, isValidHexColor } from "@/features/chat/agentBubble";
import { openChat } from "@/features/chat/navigate";
import { newBotChat, openBotChat } from "@/features/chat/open";
import { defaultProviderOf, describeChoice } from "@/features/models/shared";
import type { Bot } from "@/link/types";
import { shareFrom } from "@/state/files";
import { useBot, useBotActivity, useBots, useCan, useCapability, useChats, useHostCapability, useHostMember, useMember, useModelsFor, useOnline, useProvidersFor, usePart, useRoutines, useSettings, useSkills, useCanArrange } from "@/state/hooks";
import { api, attempt, hostView } from "@/state/link";
import { setBotNotificationsMuted, usePush, usePushPrefs } from "@/state/push";
import { isBotMuted } from "@/state/pushPrefs";
import { useApp } from "@/state/store";
import { cadenceLabel } from "@/state/time";
import { AvatarMotion, BotAvatar, brand, Button, EmptyState, Group, IconTile, Label, Loading, Page, ProviderIcon, Row, Segmented, space, T, Tap, useTextPrompt, useTheme } from "@/ui";
import { BotArtifacts } from "@/features/artifacts/ArtifactBits";
import { sectionOf } from "@/features/home/arrange";
import { usePhoneVoice } from "@/features/voice/prefs";
import { botVoiceSummary } from "@/features/voice/settings/summary";
import { useBotVoiceSupported, useVoiceSettings } from "@/features/voice/state";
import { grantSummary } from "./projectAccess";
import { useSupported as useCredentialVault } from "@/features/credentials/shared";
import { botSkills } from "@/features/skills/shared";
import { myself } from "@/features/chat/people";
import { peopleOf, PROACTIVE_CAPABILITY, proactiveStanding } from "./proactive";
import { botUpkeepLimitValue, learningHost, SELF_IMPROVEMENT, UPKEEP, upkeepLimitHref } from "./upkeepLimit";
import { PROFILE_FILES_CAPABILITY } from "./profileFileTabs";
import { TOOL_POLICY_CAPABILITY } from "./BotTools";
import { moveToSection, runSectionChoice, toggleHidden } from "./menus";
import { BOT_PAGE_TABS, botPanelCount, type BotActivityRow, type BotActivityTopic, type BotPageTab, buildBotActivity } from "./botSettingsGroups";

function BotPageScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const synced = useApp((state) => state.synced);
  if (!bot)
    return <Page>{synced ? <EmptyState title="This bot is gone" action="Go back" onAction={() => router.back()} /> : <Loading />}</Page>;
  return <BotDetail bot={bot} />;
}

/** A labeled group of rows. Nothing shows when the person's role leaves it no rows. */
function Section({ label, header, children }: { label?: string; header?: ReactNode; children: ReactNode }) {
  if (!Children.toArray(children).some(isValidElement)) return null;
  return (
    <View>
      {header ?? (label ? <Label>{label}</Label> : null)}
      <Group>{children}</Group>
    </View>
  );
}

/** Scannable activity row with title, one-line subtitle, timestamp, and right-side squircle topic icon tile. */
function BotActivityItem({ item, onPress }: { item: BotActivityRow; onPress?: () => void }) {
  const { colors, control } = useTheme();
  const topicMeta: Record<BotActivityTopic, { icon: LucideIcon; color: string }> = {
    active: { icon: Activity, color: colors.accent },
    work: { icon: CheckCircle2, color: colors.success },
    error: { icon: AlertCircle, color: colors.warning },
    schedule: { icon: CalendarClock, color: colors.info },
    chat: { icon: MessageCircle, color: colors.ink2 },
  };
  const { icon, color } = topicMeta[item.topic];
  const content = (
    <View
      style={{
        minHeight: control.row,
        paddingHorizontal: space.lg,
        paddingVertical: control.size === "compact" ? 8 : control.size === "large" ? 13 : 11,
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
      }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm }}>
          <T variant="callout" weight="600" color="ink" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
            {item.title}
          </T>
          {!!item.timestamp && (
            <T variant="footnote" color="muted" numberOfLines={1}>
              {item.timestamp}
            </T>
          )}
        </View>
        <T variant="footnote" color="muted" numberOfLines={1}>
          {item.subtitle}
        </T>
      </View>
      <IconTile icon={icon} color={color} size={36} />
    </View>
  );
  if (!onPress) return content;
  return (
    <Tap
      onPress={onPress}
      sink={1}
      feel="select"
      hitSlop={0}
      accessibilityLabel={[item.title, item.subtitle, item.timestamp].filter(Boolean).join(", ")}
    >
      {content}
    </Tap>
  );
}

function EditButton({ id }: { id: string }) {
  return (
    <Tap onPress={() => router.push({ pathname: "/bot/[id]/edit", params: { id } })} feel="select" accessibilityLabel="Edit name and role" style={{ minWidth: 44, height: 44, paddingHorizontal: 6, alignItems: "center", justifyContent: "center" }}>
      <T variant="headline" color="accentText">
        Edit
      </T>
    </Tap>
  );
}

function BotDetail({ bot }: { bot: Bot }) {
  const { colors } = useTheme();
  const prompt = useTextPrompt();
  const [segment, setSegment] = useState<BotPageTab>("activity");
  const canFiles = useCapability("files-v1");
  const state = useBotActivity(bot.id);
  const bots = useBots();
  const chats = useChats();
  const runs = usePart("runs");
  const live = usePart("live");
  const panels = usePart("panels");
  const settings = useSettings();
  // The bot's own computer's models (the unified view shows several computers).
  const { value: models } = useModelsFor(bot.hostId);
  const defaultProvider = defaultProviderOf(useProvidersFor(bot.hostId).value);
  const skills = useSkills();
  const skillsOffForAll = usePart("skills")?.disabled;
  const servers = usePart("mcp");
  const routines = useRoutines();
  const sections = usePart("sections");
  const projects = usePart("projects");
  const section = sectionOf(bot, sections);
  const canChat = useCan("agents", "chat");
  const canCreate = useCan("agents", "create");
  const canManage = useCan("agents", "manage");
  const canArrange = useCanArrange();
  const canDelete = useCan("agents", "delete");
  const canSeeToday = useCan("today", "view");
  const botVoice = useBotVoiceSupported();
  const sharedVoice = useVoiceSettings();
  const phoneVoice = usePhoneVoice((prefs) => prefs.bots?.[bot.id]);
  const canCreateToday = useCan("today", "create");
  const member = useMember();
  const unified = useApp((state) => state.unified);
  const primaryHostId = useApp((state) => state.pairing?.serverId ?? null);
  const botHostId = learningHost(bot, primaryHostId);
  const botHostMember = useHostMember(botHostId);
  const mainChats = useCapability("main-chat-v1");
  const proactiveSupported = useCapability(PROACTIVE_CAPABILITY);
  const learningSupported = useHostCapability(SELF_IMPROVEMENT, botHostId);
  const upkeepSupported = useHostCapability(UPKEEP, botHostId);
  const canOpenLearning = !botHostMember && learningSupported;
  const botHostSettings = unified && botHostId ? hostView(botHostId).parts.settings : settings;
  const profileFilesSupported = useHostCapability(PROFILE_FILES_CAPABILITY, botHostId) && !botHostMember;
  const toolPolicySupported = useCapability(TOOL_POLICY_CAPABILITY);
  const credentialVault = useCredentialVault();
  const proactivePart = usePart("proactive");
  const me = myself(usePart("meta"));
  const online = useOnline();
  const push = usePush();
  const pushPrefs = usePushPrefs();
  const [pendingMuted, setPendingMuted] = useState<boolean | null>(null);
  const pushActive = push.wanted && push.status === "on" && pushPrefs != null;
  const muted = pendingMuted ?? isBotMuted(pushPrefs, bot.id);
  const toggleNotifications = async (enabled: boolean) => {
    setPendingMuted(!enabled);
    await attempt(setBotNotificationsMuted(bot.id, !enabled));
    setPendingMuted(null);
  };
  // Where the bot's agent stands for the person looking, in a word and one line (the same words as on its own page).
  const standing = proactiveStanding(proactivePart, proactivePart?.bots?.[bot.id], me);
  const looksOutForMe = !!peopleOf(proactivePart?.bots?.[bot.id])[me];

  const model = describeChoice(bot.model ?? settings?.model, models, defaultProvider);
  // A backup of the bot's own, before the one in Models ("model-failover-v1").
  const failoverSupported = useCapability("model-failover-v1");
  const backup = describeChoice(bot.backupModel ?? settings?.backupModel, models, defaultProvider);
  const firstLine = bot.instructions.split("\n").find((line) => line.trim())?.trim();
  const mine = useMemo(() => routines.filter((routine) => routine.chat.botId === bot.id), [routines, bot.id]);
  const panelCount = useMemo(() => botPanelCount(panels, bot.id), [panels, bot.id]);
  const activity = useMemo(
    () => buildBotActivity({ botId: bot.id, runs, live, chats, routines: mine }),
    [bot.id, runs, live, chats, mine],
  );

  const skillsOn = skills && botSkills(skills, bot, skillsOffForAll).filter((skill) => skill.enabled && !bot.skillsOff?.includes(skill.name)).length;
  const toolsOn = servers?.filter((server) => server.enabled && !bot.mcpOff?.includes(server.id)).length ?? 0;
  const capabilities = skillsOn === undefined ? undefined : skillsOn + toolsOn + " on";
  const primary = bots[0]?.id === bot.id;

  const openActivityRow = (item: BotActivityRow) => {
    if (item.routineId) {
      router.push({ pathname: "/routine/[id]", params: { id: item.routineId } });
      return;
    }
    if (item.chatId) openChat(item.chatId);
  };

  const remove = () =>
    Alert.alert("Delete " + bot.name + "?", "Its chats and history are deleted too.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => {
          router.back();
          void attempt(api.deleteBot(bot.id), bot.name + " deleted");
        },
      },
    ]);
  const duplicate = async () => {
    const copy = await attempt(api.duplicateBot(bot.id), "Bot duplicated");
    if (copy) router.push({ pathname: "/bot/[id]", params: { id: copy } });
  };

  const brainHeader = (
    <View
      accessible
      accessibilityRole="header"
      accessibilityLabel="Brain"
      style={{ paddingHorizontal: space.xs, marginBottom: space.sm, flexDirection: "row", alignItems: "center" }}
    >
      <Brain size={16} color={colors.muted} strokeWidth={2.2} />
    </View>
  );

  return (
    <Page viewKey={segment} pinned={<Segmented options={BOT_PAGE_TABS} value={segment} onChange={setSegment} />}>
      <Stack.Screen options={{ title: "Bot", headerRight: canManage ? () => <EditButton id={bot.id} /> : undefined }} />
      {prompt.node}

      <View style={{ alignItems: "center", gap: space.lg }}>
        <BotAvatar bot={bot} state={state} size={136} />
        <View style={{ alignItems: "center", gap: 2, paddingHorizontal: space.md }}>
          <T variant="title1" center accessibilityRole="header" numberOfLines={2}>
            {bot.name}
          </T>
          {!!bot.role && (
            <T variant="callout" color="muted" center numberOfLines={2}>
              {bot.role}
            </T>
          )}
          {!!bot.summary && (
            <T variant="footnote" color="ink2" center numberOfLines={3} style={{ marginTop: space.xs }}>
              {bot.summary}
            </T>
          )}
        </View>
        {canChat && (
          <View style={{ flexDirection: "row", gap: space.md, alignSelf: "stretch" }}>
            <Button title={mainChats ? "Main chat" : "Chat"} icon={MessageCircle} onPress={() => void openBotChat(bot.id, mainChats ? "main" : undefined)} style={{ flex: 1 }} accessibilityLabel={"Chat with " + bot.name} />
            <Button title="New chat" icon={SquarePen} variant="secondary" onPress={() => void newBotChat(bot.id)} style={{ flex: 1 }} />
          </View>
        )}
        {!member && <Button title="Computer control" icon={ScreenShare} variant="secondary" wide onPress={() => router.push("/remote")} style={{ alignSelf: "stretch" }} accessibilityLabel={"Computer control. Watch " + bot.name + " work on your computer"} />}
      </View>

      {segment === "activity" ? (
        activity.all.length === 0 ? (
          <T variant="callout" color="muted" center style={{ paddingVertical: space.huge }}>
            No recent activity yet.
          </T>
        ) : (
          <View style={{ gap: space.xxl }}>
            {activity.active.length > 0 && (
              <View>
                <Label>Active</Label>
                <Group>
                  {activity.active.map((item) => (
                    <BotActivityItem key={item.id} item={item} onPress={() => openActivityRow(item)} />
                  ))}
                </Group>
              </View>
            )}
            {activity.recent.length > 0 && (
              <View>
                <Label>Recent</Label>
                <Group>
                  {activity.recent.map((item) => (
                    <BotActivityItem key={item.id} item={item} onPress={() => openActivityRow(item)} />
                  ))}
                </Group>
              </View>
            )}
            {activity.upcoming.length > 0 && (
              <View>
                <Label>Upcoming</Label>
                <Group>
                  {activity.upcoming.map((item) => (
                    <BotActivityItem key={item.id} item={item} onPress={() => openActivityRow(item)} />
                  ))}
                </Group>
              </View>
            )}
          </View>
        )
      ) : (
        <View style={{ gap: space.xxl }}>
          <Section header={brainHeader}>
            <Row
              leading={<ProviderIcon provider={model.provider} name={model.providerLabel} size={32} tile />}
              title="Model"
              subtitle={bot.model ? undefined : "Default"}
              value={models ? model.label : undefined}
              chevron
              onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "bot", id: bot.id } }) : undefined}
            />
            {failoverSupported && (
              <Row
                leading={<ProviderIcon provider={backup.provider} name={backup.providerLabel} size={32} tile />}
                title="Backup model"
                subtitle={bot.backupModel ? undefined : settings?.backupModel ? "From Models" : "Not set"}
                value={models && (bot.backupModel || settings?.backupModel) ? backup.label : undefined}
                chevron={canManage}
                onPress={canManage ? () => router.push({ pathname: "/chat/model", params: { scope: "botBackup", id: bot.id } }) : undefined}
              />
            )}
            {/* A role that manages bots sets a bot's voice. The shared settings are sent to it without keys or addresses; an older computer sends a member none, and then there is nothing to choose from. */}
            {canManage && (!member || !!sharedVoice) && (
              <Row
                leading={<IconTile icon={AudioLines} color={colors.ink2} />}
                title="Voice"
                subtitle={botVoice ? botVoiceSummary(bot.voice, sharedVoice, phoneVoice) : "Update the app on your computer"}
                chevron={botVoice}
                disabled={!botVoice}
                onPress={botVoice ? () => router.push({ pathname: "/bot/[id]/voice", params: { id: bot.id } }) : undefined}
              />
            )}
            {canManage && <Row leading={<IconTile icon={Palette} color={colors.accent} />} title="Look" chevron onPress={() => router.push({ pathname: "/bot/[id]/look", params: { id: bot.id } })} />}
            {canManage && (
              <Row
                leading={
                  isValidHexColor(bot.bubbleColor) ? (
                    <View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: bot.bubbleColor, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }} />
                  ) : (
                    <IconTile icon={MessageCircle} color={colors.muted} />
                  )
                }
                title="Message bubble"
                value={bubbleLabelFor(bot.bubbleColor)}
                chevron
                onPress={() => router.push(("/bot/" + encodeURIComponent(bot.id) + "/bubble") as Href)}
              />
            )}
            {/* The vault is the owner's. The route is new: typed routes learn it the next time Metro starts. */}
            {!member && credentialVault && <Row leading={<IconTile icon={KeyRound} color={brand.clay} />} title="Credential Vault" subtitle="Grants and recent use" chevron onPress={() => router.push(("/bot/" + encodeURIComponent(bot.id) + "/credentials") as Href)} />}
          </Section>

          <Section label="Knowledge">
            {canManage && <Row leading={<IconTile icon={ScrollText} color={colors.info} />} title="Instructions" subtitle={firstLine ?? "None yet"} chevron onPress={() => router.push({ pathname: "/bot/[id]/instructions", params: { id: bot.id } })} />}
            {!member && <Row leading={<IconTile icon={Brain} color={colors.warning} />} title="Memory" chevron onPress={() => router.push({ pathname: "/bot/[id]/memory", params: { id: bot.id } })} />}
            {/* The bot's profile files are the owner's, as its memory is (desktop/src/BotProfileFiles.tsx). The route is new: typed routes learn it the next time Metro starts. */}
            {!member && profileFilesSupported && <Row leading={<IconTile icon={FileText} color={colors.warning} />} title="Profile files" chevron onPress={() => router.push(("/bot/" + encodeURIComponent(bot.id) + "/profile") as Href)} />}
            {!member && <Row leading={<IconTile icon={LibraryBig} color={brand.clay} />} title="Wiki" chevron onPress={() => router.push("/wiki")} />}
          </Section>

          {!member && <BotArtifacts botId={bot.id} />}

          <Section label="Actions">
            {!member && <Row leading={<IconTile icon={Wrench} color={colors.success} />} title="Apps & Skills" value={capabilities} chevron onPress={() => router.push({ pathname: "/bot/[id]/capabilities", params: { id: bot.id } })} />}
            {canSeeToday && (
              <Row
                leading={<IconTile icon={Repeat} color={colors.accent} />}
                title="Routines"
                value={String(mine.length)}
                chevron
                onPress={() => router.push(("/work/routines") as Href)}
              />
            )}
            {/* The route is new: typed routes learn it the next time Metro starts. A role that manages bots sets a bot's Proactive agent up; anyone it looks out for has their own alerts there. */}
            {proactiveSupported && (canManage || looksOutForMe) && (
              <Row
                leading={<IconTile icon={Sparkles} color={colors.accent} />}
                title="Proactive"
                subtitle={standing === "paused" ? "Paused on this computer" : standing === "mine-off" ? "Your alerts are off" : standing === "out" ? "Doesn't look out for you" : undefined}
                value={standing === "setup" ? "Set up" : standing === "on" ? "On" : standing === "out" ? undefined : "Off"}
                chevron
                onPress={() => router.push(("/bot/" + encodeURIComponent(bot.id) + "/proactive") as Href)}
              />
            )}
            {canSeeToday && panels !== undefined && (
              <Row
                leading={<IconTile icon={LayoutGrid} color={colors.info} />}
                title="Today panels"
                value={String(panelCount)}
                chevron
                onPress={() => router.push("/today")}
              />
            )}
            {canManage && settings?.teamwork !== false && (
              <Row leading={<IconTile icon={Users} color={colors.ink2} />} title="Teamwork" subtitle="Other bots can ask it for help" toggled={bot.teamwork !== false} onToggle={(teamwork) => void attempt(api.setBotFlags(bot.id, { teamwork }))} />
            )}
          </Section>

          {canSeeToday && (mine.length > 0 || canCreateToday) && (
            <View>
              <Label>Routines</Label>
              <Group>
                {mine.slice(0, 3).map((routine) => (
                  <Row
                    key={routine.id}
                    leading={<IconTile icon={Repeat} color={routine.entry.enabled === false ? colors.muted : colors.accent} />}
                    title={routine.entry.name ?? routine.chat.title}
                    subtitle={routine.entry.enabled === false ? "Paused" : cadenceLabel(routine.entry.cadence)}
                    chevron
                    onPress={() => router.push({ pathname: "/routine/[id]", params: { id: routine.id } })}
                  />
                ))}
                {canCreateToday && <Row leading={<IconTile icon={Plus} />} title="New routine" tone="accent" onPress={() => router.push({ pathname: "/routine/[id]", params: { id: "new", botId: bot.id } })} />}
              </Group>
            </View>
          )}

          <Section label="Safety">
            {/* The route is new: typed routes learn it the next time Metro starts. */}
            {!member && <Row leading={<IconTile icon={FolderKanban} color={colors.info} />} title="Access" value={projects ? grantSummary(settings, bot, projects) : undefined} chevron onPress={() => router.push(("/bot/access?id=" + encodeURIComponent(bot.id)) as Href)} />}
            {pushActive && (
              <Row
                leading={<IconTile icon={muted ? BellOff : Bell} color={muted ? colors.muted : colors.ink2} />}
                title="Notifications"
                subtitle={muted ? "Replies, routines, and spaces muted" : "Approvals and @mentions always come through"}
                toggled={!muted}
                disabled={!online}
                onToggle={(enabled) => void toggleNotifications(enabled)}
              />
            )}
          </Section>

          <Section label="Advanced">
            {!member && (
              <Row
                leading={<IconTile icon={SlidersHorizontal} color={brand.tide} />}
                title="Tool loading"
                subtitle={toolPolicySupported ? "Always, on demand or off" : "Update the app on your computer"}
                chevron={toolPolicySupported}
                disabled={!toolPolicySupported}
                onPress={toolPolicySupported ? () => router.push(("/bot/" + encodeURIComponent(bot.id) + "/tools") as Href) : undefined}
              />
            )}
            {/* What the bot learned is the owner's, as its memory is (desktop/src/BotLearning.tsx). The route is new: typed routes learn it the next time Metro starts. */}
            {canOpenLearning && <Row leading={<IconTile icon={TrendingUp} color={colors.success} />} title="Self-improvement" value={botHostSettings?.selfImprovement === false ? "Off on computer" : bot.learning?.on === false ? "Off" : "On"} chevron onPress={() => router.push({ pathname: "/bot/[id]/learning", params: { id: bot.id } })} />}
            {canOpenLearning && upkeepSupported && (
              <Row
                leading={<IconTile icon={Gauge} color={brand.honey} />}
                title="Daily upkeep limit"
                subtitle="Background upkeep and alert checks"
                value={botUpkeepLimitValue(bot.learning?.upkeepLimit)}
                chevron
                onPress={() => router.push(upkeepLimitHref(bot.id))}
              />
            )}
          </Section>

          {(canCreate || canManage || canArrange || canDelete || !member) && (
            <Section label="Manage">
              {canArrange && <Row leading={<IconTile icon={Pin} color={colors.ink2} />} title="Pinned" toggled={!!bot.pinned} onToggle={(pinned) => void attempt(api.setBotFlags(bot.id, { pinned }))} />}
              {canManage && !member && sections && (
                <MenuView title="Move to section" actions={moveToSection(bot, sections).subactions ?? []} onPressAction={({ nativeEvent }) => runSectionChoice(bot, nativeEvent.event, prompt.ask)}>
                  <View accessible accessibilityRole="button" accessibilityLabel={"Section, " + (section?.name ?? "None")} accessibilityHint="Moves the bot to a section">
                    <Row leading={<IconTile icon={Folder} color={colors.ink2} />} title="Section" value={section?.name ?? "None"} chevron />
                  </View>
                </MenuView>
              )}
              {canCreate && <Row leading={<IconTile icon={Copy} color={colors.ink2} />} title="Duplicate" onPress={() => void duplicate()} />}
              {!member && <Row leading={<IconTile icon={BookmarkPlus} color={colors.ink2} />} title="Save as template" onPress={() => void attempt(api.saveTemplate(bot.id), "Saved as a template")} />}
              {!member && (
                <Row
                  leading={<IconTile icon={Download} color={colors.ink2} />}
                  title="Export template…"
                  subtitle={canFiles ? undefined : "Update the app on your computer"}
                  disabled={!canFiles}
                  onPress={() => void shareFrom(api.exportTemplateText({ botId: bot.id }), "Template exported. Anyone with Botkins can import it.")}
                />
              )}
              {canManage && !primary && <Row leading={<IconTile icon={Star} color={colors.ink2} />} title="Make primary" subtitle="Shown first on Home" onPress={() => void attempt(api.makePrimary(bot.id), bot.name + " is first now")} />}
              {canArrange && (
                <Row
                  leading={<IconTile icon={bot.hidden ? Eye : EyeOff} color={colors.ink2} />}
                  title={bot.hidden ? "Show" : "Hide"}
                  subtitle={primary && !bot.hidden ? "The primary bot can't be hidden" : bot.hidden ? "Hidden from the bot list" : undefined}
                  disabled={primary && !bot.hidden}
                  onPress={() => toggleHidden(bot)}
                />
              )}
              {canDelete && <Row leading={<IconTile icon={Trash2} color={colors.danger} />} title="Delete bot" tone="danger" onPress={remove} />}
            </Section>
          )}
        </View>
      )}
    </Page>
  );
}

/** Avatars move on this screen (see `AvatarMotion`). */
export default function BotPage() {
  return (
    <AvatarMotion>
      <BotPageScreen />
    </AvatarMotion>
  );
}
