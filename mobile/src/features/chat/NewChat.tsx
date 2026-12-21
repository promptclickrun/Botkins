import { type MenuAction, MenuView } from "@react-native-menu/menu";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { ArrowRight, Check, ChevronDown, ChevronUp, ChevronsUpDown, LockKeyhole } from "lucide-react-native";
import { useMemo, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import type { Bot, ChatMode } from "@/link/types";
import { canUseProject, MODE_LABELS } from "@/features/bots/projectAccess";
import { inboxChatChoices } from "@/features/home/inbox";
import { matchScore } from "@/features/home/searchModel";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { FolderChoice } from "../projects/ProjectFolders";
import { useChatPrefs } from "@/state/chatPrefs";
import { changeChatMode, CHAT_MODES } from "./ChatProject";
import { openChat } from "./navigate";
import { useBots, useCan, useHostCapability, useThreadProjects } from "@/state/hooks";
import { attempt, boundApi } from "@/state/link";
import { useApp } from "@/state/store";
import { sameComputer } from "@/state/threadProjects";
import { hostOfId, scopeId, unscopeId } from "@/state/unified";
import { BotAvatar, EmptyState, Group, Label, LinkBanner, LiquidSearchField, Mascot, Row, Segmented, Sheet, space, T, Tap, useTheme } from "@/ui";

const MAX_GROUP = 6;
type Kind = "one" | "group";

function BotChoice({ bot, multi, selected, busy, disabled, reason, onPress }: { bot: Bot; multi: boolean; selected: boolean; busy: boolean; disabled: boolean; reason?: string; onPress: () => void }) {
  const { colors } = useTheme();
  const description = [reason || bot.role, bot.hostName].filter(Boolean).join(" · ");
  return (
    <Tap onPress={onPress} disabled={disabled} preserveOpacity={!!reason} sink={1} feel="select" hitSlop={0}
      accessibilityLabel={bot.name + (bot.role ? ", " + bot.role : "")}
      accessibilityValue={reason || bot.hostName ? { text: [bot.hostName, reason].filter(Boolean).join(", ") } : undefined}
      accessibilityHint={!multi && !disabled ? "Starts a thread with this bot" : undefined}
      accessibilityState={{ disabled, busy, checked: multi ? selected : undefined }} accessibilityRole={multi ? "checkbox" : "button"}>
      <View style={{ minHeight: 64, paddingHorizontal: space.lg, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: space.md }}>
        <BotAvatar bot={bot} size={44} still />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <T variant="name" color={reason ? "muted" : "ink"} numberOfLines={2}>
            {bot.name}
          </T>
          {!!description && (
            <T variant="subhead" color="muted" numberOfLines={reason ? undefined : 2}>
              {description}
            </T>
          )}
        </View>
        {busy ? (
          <ActivityIndicator color={colors.muted} />
        ) : reason ? (
          <LockKeyhole size={18} color={colors.muted} strokeWidth={2.2} />
        ) : multi ? (
          <View style={{ width: 26, height: 26, borderRadius: 13, borderWidth: selected ? 0 : 1.5, borderColor: colors.lineStrong, backgroundColor: selected ? colors.primary : "transparent", alignItems: "center", justifyContent: "center" }}>
            {selected && <Check size={15} color={colors.onPrimary} strokeWidth={3} />}
          </View>
        ) : <ArrowRight size={19} color={colors.muted} strokeWidth={2.2} />}
      </View>
    </Tap>
  );
}

/** Filtering never changes eligibility, project choices or the bots included when Start is pressed. */
function BotList({ bots, multi, picked, busy, blocked, choose }: {
  bots: Bot[]; multi: boolean; picked: string[]; busy: string | null;
  blocked: (bot: Bot) => string | undefined; choose: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const query = search.trim().replace(/^@/, "").trim();
  const shown = query ? bots.filter(bot => matchScore([bot.name, bot.role, bot.hostName].filter(Boolean).join(" "), query)) : bots;
  return (
    <View>
      <Label>{multi ? "Pick 2 to 6 · " + picked.length + " chosen" : "Choose a bot"}</Label>
      {(bots.length > MAX_GROUP || !!search) && (
        <LiquidSearchField value={search} onChangeText={setSearch} placeholder="Search bots" style={{ marginBottom: space.sm }} />
      )}
      {multi && !!query && !!picked.length && (
        <T variant="footnote" color="muted" accessibilityLiveRegion="polite">
          {"Selected · " + bots.filter(bot => picked.includes(bot.id)).map(bot => bot.name).join(", ")}
        </T>
      )}
      {shown.length === 0 ? <EmptyState title="No matching bots" action="Show all bots" onAction={() => setSearch("")} /> : (
        <Group flat inset={space.lg + 44 + space.md}>
          {shown.map(bot => {
            const selected = multi && picked.includes(bot.id);
            const reason = blocked(bot) ?? (multi && !selected && picked.length >= MAX_GROUP ? "Uncheck a bot to choose another" : undefined);
            return <BotChoice key={bot.id} bot={bot} multi={multi} selected={selected}
              busy={busy === bot.id} disabled={!!busy || !!reason} reason={reason}
              onPress={() => choose(bot.id)} />;
          })}
        </Group>
      )}
    </View>
  );
}

export default function NewChat() {
  const { colors } = useTheme();
  // `project`: "New chat in this project" on a project's page starts with it chosen.
  const { botId, project, inbox, fromThreads } = useLocalSearchParams<{ botId?: string; project?: string; inbox?: Kind; fromThreads?: string }>();
  const navigation = useNavigation();
  const access = useWorkAccess();
  const allBots = useBots();
  const allProjects = useThreadProjects();
  const defaultProject = useChatPrefs(state => state.defaultProject);
  const canChat = useCan("chats", "create");
  const canCreate = useCan("agents", "create");
  const [kind, setKind] = useState<Kind>(inbox === "group" ? "group" : "one");
  const unified = useApp(state => state.unified);
  const connected = useApp(state => state.synced && state.link === "online");
  const choices = useMemo(() => (inbox || unified) && inboxChatChoices(allBots, access), [allBots, access, inbox, unified]);
  const bots = useMemo(() => {
    const shown = choices ? choices[kind] : allBots.filter((bot) => !bot.hidden || bot.id === botId);
    return [...shown].sort((a, b) => Number(b.id === botId) - Number(a.id === botId) || Number(!!b.pinned) - Number(!!a.pinned));
  }, [allBots, botId, choices, kind]);
  // A primary switch can give a different computer the same unprefixed IDs. Keep
  // the viewer and computer in the selection, but submit the live routing IDs.
  const primary = useApp(state => state.pairing?.serverId ?? null);
  const keyFor = (id: string) => JSON.stringify([hostOfId(id, primary), access(id)?.personId, unscopeId(id)]);
  const [keys, setKeys] = useState<string[]>(() => botId ? [keyFor(botId)] : []);
  const liveIds = new Map(bots.map(bot => [keyFor(bot.id), bot.id]));
  const picked = keys.flatMap(key => liveIds.get(key) ?? []);
  if (picked.length !== keys.length) setKeys(picked.map(keyFor));
  const multi = kind === "group";
  const first = multi ? bots.find(bot => bot.id === picked[0]) : undefined;
  const allows = (p: typeof allProjects[number], bot: Bot) => sameComputer(p.id, bot.id) && canUseProject(p.settings, bot, p);
  const projects = allProjects.filter(p => {
    if (multi && (p.folder || p.folders?.length)) return false;
    const available = bots.filter(bot => allows(p, bot));
    return available.length >= (multi ? 2 : 1) && picked.every(id => available.some(bot => bot.id === id));
  });
  // Pin a route's project to its original computer while the live list loads.
  // Null means No project, never a request to apply the default again.
  const [requested] = useState(() => project === undefined ? undefined : project ? scopeId(primary ?? "", project) : null);
  const [projectKey, setProjectKey] = useState<string | null>();
  const [projectLost, setProjectLost] = useState(false);
  const initial = requested === undefined ? defaultProject : requested;
  const chosen = projects.find(p => p.ref === (projectKey === undefined ? initial : projectKey));
  const projectId = chosen?.id;
  const unavailable = !!requested && projectKey === undefined && !chosen;
  const projectLabel = unavailable ? "Unavailable" : chosen?.name ?? "No project";
  const savedMode = useHostCapability("project-mode-v1", chosen ? hostOfId(chosen.id, primary) : undefined);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [folder, setFolder] = useState<string>();
  const [mode, setMode] = useState<ChatMode>("default");
  const [busy, setBusy] = useState<string | null>(null);
  const chooseProject = (ref: string | null, lost = false) => {
    setProjectKey(ref);
    setProjectLost(lost);
    setOptionsOpen(false);
    setFolder(undefined);
    setMode("default");
  };
  if (projectKey === undefined && chosen) setProjectKey(chosen.ref);
  else if (projectKey && !chosen) chooseProject(null, true);
  else if (folder && !chosen?.folders?.includes(folder)) setFolder(undefined);
  const chooseKind = (next: Kind) => {
    if (next === kind || busy) return;
    setKind(next);
    if (inbox || next === "one") setKeys([]);
    if (next === "group" && (chosen?.folder || chosen?.folders?.length)) chooseProject(null);
  };
  const blocked = (bot: Bot) => {
    if (unavailable) return "Project unavailable";
    if (first && !sameComputer(first.id, bot.id)) return "Choose bots on the same computer";
    if (chosen && !sameComputer(chosen.id, bot.id)) return "This project is on another computer";
    if (chosen && !allows(chosen, bot)) return "No access to this project";
  };
  const valid = (ids: string[]) => ids.every(id => bots.some(bot => bot.id === id && !blocked(bot)));
  const currentMode = savedMode ? chosen?.mode ?? "default" : mode;
  const summary = [folder && folder !== chosen?.folder && "Custom folder", currentMode !== "default" && MODE_LABELS[currentMode].label].filter(Boolean).join(" · ");
  const OptionsChevron = optionsOpen ? ChevronUp : ChevronDown;
  // A group can't work in a project with files. Don't offer a switch that would
  // silently drop the project when the person came from its page.
  const canSwitchKind = !(requested && chosen?.ref === requested && (chosen.folder || chosen.folders?.length));

  const start = async (botIds: string[], marker: string) => {
    if (busy || !valid(botIds)) return;
    setBusy(marker);
    const { api: bound, isCurrent } = boundApi();
    const id = await attempt(projectId
      ? bound.startProjectChat(botIds, projectId, currentMode, folder)
      : botIds.length === 1 ? bound.createChat(botIds[0]) : bound.createGroupChat(botIds));
    if (!id || !isCurrent() || !navigation.isFocused()) return setBusy(null);
    openChat(id, undefined, { fromThreads: fromThreads === "1", replace: true });
  };
  const toggle = (id: string) => {
    const key = keyFor(id);
    setKeys(current => current.includes(key) ? current.filter(k => k !== key) : current.length >= MAX_GROUP ? current : [...current, key]);
  };
  const ready = picked.length >= 2 && picked.length <= MAX_GROUP && valid(picked);
  if (!unified && !connected) return <Sheet title="New thread"><LinkBanner /><EmptyState title="Reconnect to start a thread" /></Sheet>;
  if (choices ? !choices.one.length : !canChat) return <Sheet title="New thread"><EmptyState title={choices ? "No connected bots available" : "You have view-only access"} /></Sheet>;

  if (multi && bots.length < 2) return (
    <Sheet title="Group chat">
      <EmptyState title="Group chat needs two bots on the same computer" action="Choose one bot" onAction={() => chooseKind("one")} />
    </Sheet>
  );
  if (bots.length === 0)
    return (
      <Sheet title="New thread">
        <EmptyState art={<Mascot state="happy" size={88} />} title="No bots yet" action={canCreate ? "Create a bot" : undefined} onAction={canCreate ? () => router.replace("/bot/new") : undefined} />
      </Sheet>
    );

  return (
    <Sheet title="New thread" action={multi ? "Start" : undefined} onAction={() => { if (ready) void start(picked, "group"); }} actionDisabled={!ready || !!busy} actionLoading={busy === "group"}>
      {canSwitchKind && (choices ? choices.group.length > 0 : bots.length > 1) && (
        <Segmented
          options={[
            { value: "one", label: "One bot" },
            { value: "group", label: "Group chat" },
          ]}
          wrapLabels value={kind}
          onChange={chooseKind}
        />
      )}

      {(!!projects.length || projectLost || unavailable) && (
        <View style={{ gap: space.md }}>
          <Group>
            <MenuView
              title="Project"
              actions={[
                { id: "project:", title: "No project", state: chosen || unavailable ? "off" : "on" },
                ...projects.map((p): MenuAction => ({ id: "project:" + p.ref, title: p.name, subtitle: p.hostName, state: p === chosen ? "on" : "off" })),
              ]}
              onPressAction={({ nativeEvent: { event } }) => {
                const next = projects.find(p => "project:" + p.ref === event);
                if (event === "project:") chooseProject(null);
                else if (next && next !== chosen) chooseProject(next.ref);
              }}
              isAnchoredToRight
            >
              <View accessible accessibilityRole="button" accessibilityLabel={"Project, " + projectLabel}>
                <Row title="Project" value={projectLabel} trailing={<ChevronsUpDown size={16} color={colors.muted} />} />
              </View>
            </MenuView>
            {!!chosen?.folder && (
              <Tap onPress={() => setOptionsOpen(open => !open)} accessibilityLabel="Thread options"
                accessibilityState={{ expanded: optionsOpen }} accessibilityValue={summary ? { text: summary } : undefined} hitSlop={0}>
                <Row title="Thread options" value={summary} trailing={<OptionsChevron size={16} color={colors.muted} />} />
              </Tap>
            )}
          </Group>
          {unavailable && <T variant="footnote" color="ink2" accessibilityLiveRegion="polite">This project isn’t available. Choose another project or select No project to continue.</T>}
          {projectLost && <T variant="footnote" color="ink2" accessibilityLiveRegion="polite">That project is no longer available. No project is selected.</T>}
          {optionsOpen && !!projectId && !!chosen?.folder && (
            <View style={{ gap: space.sm }}>
              <FolderChoice project={chosen} value={folder} change={setFolder} />
              <T variant="subhead" weight="600">{savedMode ? "Default for new threads in this project" : "How the bot works"}</T>
              <Segmented wrapLabels options={CHAT_MODES.map(value => ({ value, label: MODE_LABELS[value].label }))}
                value={currentMode}
                onChange={next => {
                  if (busy || next === currentMode) return;
                  changeChatMode(next, savedMode, bound => {
                    if (!savedMode) return setMode(next);
                    setBusy("mode");
                    void attempt(bound.updateProject(projectId, { mode: next })).finally(() => setBusy(null));
                  });
                }}
              />
            </View>
          )}
          {!!chosen?.folder && (optionsOpen || currentMode === "yolo" || busy === "mode") && (
            <T variant="footnote" color={currentMode === "yolo" ? "warning" : "muted"} accessibilityLiveRegion="polite">
              {busy === "mode" ? "Saving…" : MODE_LABELS[currentMode].hint}
            </T>
          )}
        </View>
      )}

      <BotList key={kind} bots={bots} multi={multi} picked={picked} busy={busy} blocked={blocked}
        choose={id => multi ? toggle(id) : void start([id], id)} />
    </Sheet>
  );
}
