// Edit bot (view=edit on a bot's page): every setting of the bot, in the groups both apps share
// (EDIT_GROUPS in desktop/src/shared/botSpace.ts), then what can be done with the bot itself. Each
// row shows by its own permission, and a group with no rows is left out.
import { MenuView } from "@react-native-menu/menu";
import { type Href, router } from "expo-router";
import {
  AudioLines,
  Bell,
  BellOff,
  BookmarkPlus,
  Brain,
  Copy,
  Download,
  Eye,
  EyeOff,
  Folder,
  FolderKanban,
  KeyRound,
  LibraryBig,
  MessageCircle,
  Palette,
  Pin,
  Plus,
  Repeat,
  ScreenShare,
  ScrollText,
  SlidersHorizontal,
  Smile,
  Sparkles,
  SquarePen,
  Star,
  Trash2,
  TrendingUp,
  Users,
  Wrench,
  FileText,
} from "lucide-react-native";
import { Children, Fragment, isValidElement, type ReactNode, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { bubbleLabelFor, isValidHexColor } from "@/features/chat/agentBubble";
import { defaultProviderOf, describeChoice } from "@/features/models/shared";
import type { Bot } from "@/link/types";
import { shareFrom } from "@/state/files";
import { useBots, useCan, useCapability, useHostCapability, useHostMember, useMember, useModelsFor, useOnline, useProvidersFor, usePart, useRoutines, useSettings, useSkills, useCanArrange } from "@/state/hooks";
import { api, attempt, hostView } from "@/state/link";
import { setBotNotificationsMuted, usePush, usePushPrefs } from "@/state/push";
import { isBotMuted } from "@/state/pushPrefs";
import { useApp } from "@/state/store";
import { cadenceLabel } from "@/state/time";
import { brand, IconTile, ProviderIcon, Row, T, useTextPrompt, useTheme } from "@/ui";
import { FacePage } from "@/features/face/FacePage";
import { sectionOf } from "@/features/home/arrange";
import { usePhoneVoice } from "@/features/voice/prefs";
import { botVoiceSummary } from "@/features/voice/settings/summary";
import { useBotVoiceSupported, useVoiceSettings } from "@/features/voice/state";
import { grantSummary } from "./projectAccess";
import { useSupported as useCredentialVault } from "@/features/credentials/shared";
import { botSkills } from "@/features/skills/shared";
import { myself } from "@/features/chat/people";
import { peopleOf, PROACTIVE_CAPABILITY, proactiveStanding } from "./proactive";
import { learningHost, SELF_IMPROVEMENT } from "./upkeep";
import { PROFILE_FILES_CAPABILITY } from "./profileFileTabs";
import { TOOL_POLICY_CAPABILITY } from "./BotTools";
import { moveToSection, runSectionChoice, toggleHidden } from "./menus";
import { EDIT_GROUPS, EDIT_MORE, EDIT_TITLES, type EditRow, VIEW_TITLES } from "./botSpace";
import { FaceScroll, FaceSection } from "./FaceScroll";
import { savePrimary } from "./primary";
import { removeBot } from "./removeBot";

/** A row's fragment holds its rows and `false`s: only what is drawn counts. */
const drawn = (node: ReactNode): ReactNode[] => Children.toArray(node).flatMap((child) => (isValidElement<{ children?: ReactNode }>(child) ? (child.type === Fragment ? drawn(child.props.children) : [child]) : []));

export function BotEdit({ bot, accent }: { bot: Bot; accent: string }) {
  const { colors } = useTheme();
  const prompt = useTextPrompt();
  const canFiles = useCapability("files-v1");
  const bots = useBots();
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
  const proactiveSupported = useCapability(PROACTIVE_CAPABILITY);
  const learningSupported = useHostCapability(SELF_IMPROVEMENT, botHostId);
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
  const skillsOn = skills && botSkills(skills, bot, skillsOffForAll).filter((skill) => skill.enabled && !bot.skillsOff?.includes(skill.name)).length;
  const toolsOn = servers?.filter((server) => server.enabled && !bot.mcpOff?.includes(server.id)).length ?? 0;
  const capabilities = skillsOn === undefined ? undefined : skillsOn + toolsOn + " on";
  const primary = bots[0]?.id === bot.id;

  const duplicate = async () => {
    const copy = await attempt(api.duplicateBot(bot.id), "Bot duplicated");
    if (copy) router.push({ pathname: "/bot/[id]", params: { id: copy } });
  };

  const rows: Record<EditRow, ReactNode> = {
    look: (
      <>
        {canManage && <Row leading={<IconTile icon={Palette} color={colors.accent} />} title={EDIT_TITLES.look} chevron onPress={() => router.push({ pathname: "/bot/[id]/look", params: { id: bot.id } })} />}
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
      </>
    ),
    identity: (
      <>
        {canManage && <Row leading={<IconTile icon={SquarePen} color={colors.ink2} />} title={EDIT_TITLES.identity} value={bot.name} chevron onPress={() => router.push({ pathname: "/bot/[id]/edit", params: { id: bot.id } })} />}
      </>
    ),
    personality: (
      <>
        {!member && profileFilesSupported && <Row leading={<IconTile icon={Smile} color={colors.ink2} />} title={EDIT_TITLES.personality} chevron onPress={() => router.push(("/bot/" + encodeURIComponent(bot.id) + "/profile?file=PERSONALITY.md") as Href)} />}
      </>
    ),
    voice: (
      <>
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
      </>
    ),
    instructions: (
      <>
        {canManage && <Row leading={<IconTile icon={ScrollText} color={colors.info} />} title={EDIT_TITLES.instructions} subtitle={firstLine ?? "None yet"} chevron onPress={() => router.push({ pathname: "/bot/[id]/instructions", params: { id: bot.id } })} />}
      </>
    ),
    intelligence: (
      <>
        <Row
          leading={<ProviderIcon provider={model.provider} name={model.providerLabel} size={32} tile />}
          title="Model"
          subtitle={bot.model ? undefined : "Default"}
          value={models ? model.label : undefined}
          chevron={canManage}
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
      </>
    ),
    memory: (
      <>
        {!member && <Row leading={<IconTile icon={Brain} color={colors.warning} />} title="Memory" chevron onPress={() => router.push({ pathname: "/bot/[id]/memory", params: { id: bot.id } })} />}
        {!member && <Row leading={<IconTile icon={LibraryBig} color={brand.clay} />} title="Wiki" chevron onPress={() => router.push("/wiki")} />}
      </>
    ),
    files: (
      <>
        {/* The bot's profile files are the owner's, as its memory is (desktop/src/BotProfileFiles.tsx). The route is new: typed routes learn it the next time Metro starts. */}
        {!member && profileFilesSupported && <Row leading={<IconTile icon={FileText} color={colors.warning} />} title="Profile files" chevron onPress={() => router.push(("/bot/" + encodeURIComponent(bot.id) + "/profile") as Href)} />}
      </>
    ),
    learning: (
      <>
        {/* What the bot learned is the owner's, as its memory is (desktop/src/BotLearning.tsx). The route is new: typed routes learn it the next time Metro starts. */}
        {canOpenLearning && <Row leading={<IconTile icon={TrendingUp} color={colors.success} />} title="Self-improvement" value={botHostSettings?.selfImprovement === false ? "Off on computer" : bot.learning?.on === false ? "Off" : "On"} chevron onPress={() => router.push({ pathname: "/bot/[id]/learning", params: { id: bot.id } })} />}
      </>
    ),
    capabilities: (
      <>
        {!member && <Row leading={<IconTile icon={Wrench} color={colors.success} />} title={EDIT_TITLES.capabilities} value={capabilities} chevron onPress={() => router.push({ pathname: "/bot/[id]/capabilities", params: { id: bot.id } })} />}
      </>
    ),
    flows: (
      <>
        {(canSeeToday ? mine : []).map((routine) => (
              <Row
                key={routine.id}
                leading={<IconTile icon={Repeat} color={routine.entry.enabled === false ? colors.muted : colors.accent} />}
                title={routine.entry.name ?? routine.chat.title}
                subtitle={routine.entry.enabled === false ? "Paused" : cadenceLabel(routine.entry.cadence)}
                chevron
                onPress={() => router.push({ pathname: "/routine/[id]", params: { id: routine.id } })}
              />
            ))}
        {canSeeToday && canCreateToday && <Row leading={<IconTile icon={Plus} />} title="New routine" tone="accent" onPress={() => router.push({ pathname: "/routine/[id]", params: { id: "new", botId: bot.id } })} />}
        {canSeeToday && (
          <Row
            leading={<IconTile icon={Repeat} color={colors.accent} />}
            title="All routines"
            subtitle="Every bot's"
            chevron
            onPress={() => router.push(("/work/routines") as Href)}
          />
        )}
      </>
    ),
    proactive: (
      <>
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
      </>
    ),
    loading: (
      <>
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
      </>
    ),
    access: (
      <>
        {/* The route is new: typed routes learn it the next time Metro starts. */}
        {!member && <Row leading={<IconTile icon={FolderKanban} color={colors.info} />} title={EDIT_TITLES.access} value={projects ? grantSummary(settings, bot, projects) : undefined} chevron onPress={() => router.push(("/bot/access?id=" + encodeURIComponent(bot.id)) as Href)} />}
        {!member && <Row leading={<IconTile icon={ScreenShare} color={colors.ink2} />} title="Computer control" subtitle={"Watch " + bot.name + " work on your computer"} chevron onPress={() => router.push("/remote")} />}
      </>
    ),
    vault: (
      <>
        {/* The vault is the owner's. The route is new: typed routes learn it the next time Metro starts. */}
        {!member && credentialVault && <Row leading={<IconTile icon={KeyRound} color={brand.clay} />} title={EDIT_TITLES.vault} subtitle="Grants and recent use" chevron onPress={() => router.push(("/bot/" + encodeURIComponent(bot.id) + "/credentials") as Href)} />}
      </>
    ),
    teamwork: (
      <>
        {canManage && settings?.teamwork !== false && (
          <Row leading={<IconTile icon={Users} color={colors.ink2} />} title="Teamwork" subtitle="Other bots can ask it for help" toggled={bot.teamwork !== false} onToggle={(teamwork) => void attempt(api.setBotFlags(bot.id, { teamwork }))} />
        )}
      </>
    ),
    notifications: (
      <>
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
      </>
    ),
  };

  return (
    <FacePage title={canManage ? VIEW_TITLES.edit : "Bot settings"} accent={accent} scroll={false}>
      <FaceScroll>
        {prompt.node}
        <T variant="subhead" color="muted">{bot.name}</T>
        {EDIT_GROUPS.map((group) => (
          <FaceSection key={group.title} title={group.title}>{group.rows.flatMap((row) => drawn(rows[row]).map((node, index) => <Fragment key={row + index}>{node}</Fragment>))}</FaceSection>
        ))}
        <FaceSection title="This bot">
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
          {canManage && !primary && <Row leading={<IconTile icon={Star} color={colors.ink2} />} title="Make primary" subtitle="Shown first on Home" onPress={() => void attempt(api.makePrimary(bot.id).then(() => savePrimary(bot)), bot.name + " is first now")} />}
          {canArrange && (
            <Row
              leading={<IconTile icon={bot.hidden ? Eye : EyeOff} color={colors.ink2} />}
              title={bot.hidden ? "Show" : "Hide"}
              subtitle={primary && !bot.hidden ? "The primary bot can't be hidden" : bot.hidden ? "Hidden from the bot list" : undefined}
              disabled={primary && !bot.hidden}
              onPress={() => toggleHidden(bot)}
            />
          )}
          {canDelete && <Row leading={<IconTile icon={Trash2} color={colors.danger} />} title="Delete bot" tone="danger" onPress={() => removeBot(bot, bots, canManage, true)} />}
        </FaceSection>
        <FaceSection title="More">{EDIT_MORE.flatMap((row) => drawn(rows[row]).map((node, index) => <Fragment key={row + index}>{node}</Fragment>))}</FaceSection>
      </FaceScroll>
    </FacePage>
  );
}
