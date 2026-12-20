import { type MenuAction, MenuView } from "@react-native-menu/menu";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { Check, ChevronsUpDown } from "lucide-react-native";
import { useMemo, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import type { Bot, ChatMode } from "@/link/types";
import { canUseProject } from "@/features/bots/projectAccess";
import { inboxChatChoices } from "@/features/home/inbox";
import { useWorkAccess } from "@/features/home/useWorkAccess";
import { FolderChoice } from "../projects/ProjectFolders";
import { useChatPrefs } from "@/state/chatPrefs";
import { openChat } from "./navigate";
import { useBots, useCan, useHostCapability, useThreadProjects } from "@/state/hooks";
import { api, attempt, boundApi } from "@/state/link";
import { useApp } from "@/state/store";
import { sameComputer } from "@/state/threadProjects";
import { hostOfId, scopeId, unscopeId } from "@/state/unified";
import { BotAvatar, EmptyState, Group, Label, Mascot, Row, Segmented, Sheet, space, T, Tap, useTheme } from "@/ui";

const MAX_GROUP = 6;
type Kind = "one" | "group";

function BotChoice({ bot, multi, selected, busy, disabled, onPress }: { bot: Bot; multi: boolean; selected: boolean; busy: boolean; disabled: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Tap onPress={onPress} disabled={disabled} sink={1} feel="select" hitSlop={0} accessibilityLabel={bot.name + (bot.role ? ", " + bot.role : "")} accessibilityState={multi ? { checked: selected } : undefined} accessibilityRole={multi ? "checkbox" : "button"}>
      <View style={{ minHeight: 64, paddingHorizontal: space.lg, paddingVertical: 10, flexDirection: "row", alignItems: "center", gap: space.md }}>
        <BotAvatar bot={bot} size={44} />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <T variant="callout" weight="600" numberOfLines={1}>
            {bot.name}
          </T>
          {!!(bot.role || bot.hostName) && (
            <T variant="footnote" color="muted" numberOfLines={1}>
              {[bot.role, bot.hostName].filter(Boolean).join(" · ")}
            </T>
          )}
        </View>
        {busy ? (
          <ActivityIndicator color={colors.muted} />
        ) : multi ? (
          <View style={{ width: 26, height: 26, borderRadius: 13, borderWidth: selected ? 0 : 1.5, borderColor: colors.lineStrong, backgroundColor: selected ? colors.primary : "transparent", alignItems: "center", justifyContent: "center" }}>
            {selected && <Check size={15} color={colors.onPrimary} strokeWidth={3} />}
          </View>
        ) : null}
      </View>
    </Tap>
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
  const savedMode = useHostCapability("project-mode-v1", chosen ? hostOfId(chosen.id, primary) : undefined);
  const [folder, setFolder] = useState<string>();
  const [mode, setMode] = useState<ChatMode>("default");
  const chooseProject = (ref: string | null, lost = false) => {
    setProjectKey(ref);
    setProjectLost(lost);
    setFolder(undefined);
    setMode("default");
  };
  if (projectKey === undefined && chosen) setProjectKey(chosen.ref);
  else if (projectKey && !chosen) chooseProject(null, true);
  else if (folder && !chosen?.folders?.includes(folder)) setFolder(undefined);
  const chooseKind = (next: Kind) => {
    setKind(next);
    if (inbox) setKeys([]);
    if (next === "group" && chosen?.folder) chooseProject(null);
  };
  const [busy, setBusy] = useState<string | null>(null);
  const eligible = (bot: Bot) => (!chosen || allows(chosen, bot)) && (!first || sameComputer(first.id, bot.id));
  const valid = (ids: string[]) => ids.every(id => bots.some(bot => bot.id === id && eligible(bot)));

  const start = async (botIds: string[], marker: string) => {
    if (busy || !valid(botIds)) return;
    setBusy(marker);
    const { api: bound, isCurrent } = boundApi();
    const id = await attempt(projectId
      ? bound.startProjectChat(botIds, projectId, savedMode ? chosen?.mode ?? "default" : mode, folder)
      : botIds.length === 1 ? bound.createChat(botIds[0]) : bound.createGroupChat(botIds));
    if (!id || !isCurrent() || !navigation.isFocused()) return setBusy(null);
    openChat(id, undefined, { fromThreads: fromThreads === "1", replace: true });
  };
  const toggle = (id: string) => {
    const key = keyFor(id);
    setKeys(current => current.includes(key) ? current.filter(k => k !== key) : current.length >= MAX_GROUP ? current : [...current, key]);
  };
  const ready = picked.length >= 2 && picked.length <= MAX_GROUP && valid(picked);
  if (choices ? !choices.one.length : !canChat) return <Sheet title="New chat"><EmptyState title={choices ? "No connected bots available" : "You can view, not chat"} /></Sheet>;

  if (choices && multi && !bots.length) return (
    <Sheet title="Group chat">
      <EmptyState title="Group chat needs two bots on the same computer" action="Choose one bot" onAction={() => chooseKind("one")} />
    </Sheet>
  );
  if (bots.length === 0)
    return (
      <Sheet title="New chat">
        <EmptyState art={<Mascot state="happy" size={88} />} title="No bots yet" action={canCreate ? "Create a bot" : undefined} onAction={canCreate ? () => router.replace("/bot/new") : undefined} />
      </Sheet>
    );

  return (
    <Sheet title="New chat" action={multi ? "Start" : undefined} onAction={() => { if (ready) void start(picked, "group"); }} actionDisabled={!ready} actionLoading={busy === "group"}>
      {(choices ? choices.group.length > 0 : bots.length > 1) && (
        <Segmented
          options={[
            { value: "one", label: "One bot" },
            { value: "group", label: "Group chat" },
          ]}
          value={kind}
          onChange={chooseKind}
        />
      )}

      {(!!projects.length || projectLost) && (
        <View style={{ gap: space.md }}>
          <Group>
            <MenuView
              title="Project"
              actions={[
                { id: "project:", title: "No project", state: chosen ? "off" : "on" },
                ...projects.map((p): MenuAction => ({ id: "project:" + p.ref, title: p.name, subtitle: p.hostName, state: p === chosen ? "on" : "off" })),
              ]}
              onPressAction={({ nativeEvent: { event } }) => {
                const next = projects.find(p => "project:" + p.ref === event);
                if (event === "project:") chooseProject(null);
                else if (next && next !== chosen) chooseProject(next.ref);
              }}
              isAnchoredToRight
            >
              <View accessible accessibilityRole="button" accessibilityLabel={"Project, " + (chosen?.name ?? "No project")}>
                <Row title="Project" value={chosen?.name ?? "No project"} trailing={<ChevronsUpDown size={16} color={colors.muted} />} />
              </View>
            </MenuView>
          </Group>
          {projectLost && <T variant="footnote" color="ink2" accessibilityLiveRegion="polite">That project is no longer available. No project is selected.</T>}
          <FolderChoice project={chosen} value={folder} change={setFolder} />
          {!!projectId && (!savedMode || !!chosen?.folder) && (
            <Segmented
              options={[
                { value: "default", label: "Default" },
                { value: "plan", label: "Plan" },
                { value: "yolo", label: "YOLO" },
              ]}
              value={savedMode ? chosen?.mode ?? "default" : mode}
              onChange={(next) => savedMode ? void attempt(api.updateProject(projectId, { mode: next })) : setMode(next)}
            />
          )}
        </View>
      )}

      <View>
        <Label>{multi ? "Pick 2 to 6 · " + picked.length + " chosen" : "Bots"}</Label>
        <Group>
          {bots.map((bot) => (
            <BotChoice
              key={bot.id}
              bot={bot}
              multi={multi}
              selected={picked.includes(bot.id)}
              busy={busy === bot.id}
              disabled={!!busy || !eligible(bot) || (multi && !picked.includes(bot.id) && picked.length >= MAX_GROUP)}
              onPress={() => (multi ? toggle(bot.id) : void start([bot.id], bot.id))}
            />
          ))}
        </Group>
      </View>
    </Sheet>
  );
}
