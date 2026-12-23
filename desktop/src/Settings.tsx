import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronRight, Clock3 } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { SettingsLink, SettingsNavigation } from "./SettingsNavigation";
import { DOCK_HERE, DockSettings } from "./DockSettings";
import { dockWhere } from "./shared/dock";
import { SettingsModels } from "./SettingsModels";
import { preferenceChange, undoPatch, type PreferenceChange } from "./settingsHistory";
import { settingsHostId, settingsState } from "./settingsHost";
import { Personalities } from "./Personalities";
import { parseScopedBotId } from "./botRowOrder";
import { openBotPage } from "./access";
import { useAsk } from "./Pages";
import { GlassTabBar } from "./GlisseUI";
import type { AppUpdate, AppInfo, TelemetryStatus, Bot, MarketAgentTemplate, Preferences, State, NotificationSettings } from "./types";
import { canRedeemBankedResets } from "./providers";
import { LearningSettings } from "./LearningSettings";
import { LEARNING_POLICY_CAP } from "./shared/learningConsent";
import { AppearanceSettings, AppearanceStudio, ThinkingStyleSettings, BehaviorSettings, ChatDisplaySettings, BackgroundSettings, HarnessSettings, QuickChatSettings, SelfImprovementSettings, ReplySettings, SummarySettings, TaskSettings } from "./Preferences";
import { HARNESS_MIGRATION_NOTICE_TEXT, hasHarnessMigrationNotice } from "./shared/harnessEngine";
import { OMP_MIGRATED_NOTICE } from "./shared/harness";
import Usage from "./Usage";
import FleetSettings from "./FleetSettings";
import DeviceAccessSettings from "./DeviceAccess";
import AccessSettings from "./AccessSettings";
import { Group, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import ProviderSettings from "./ProviderSettings";
import { PROVIDER_CLI_CAPABILITY } from "./shared/providerCli";
import SkillsSettings from "./SkillsSettings";
import McpSettings, { CredentialsSettings } from "./McpSettings";
import PhoneSettings from "./PhoneSettings";
import VoiceSettings from "./VoiceSettings";
import ComputerSwitch from "./SettingsComputer";
import TeamworkSettings from "./TeamworkSettings";
import PluginsSettings from "./PluginsSettings";
import HooksSettings from "./HooksSettings";
import PiPackages from "./PiPackages";
import TeamSettings, { type TeamView } from "./TeamSettings";
import ExperimentalSettings from "./ExperimentalSettings";
import ProfileSettings from "./ProfileSettings";
import PeopleSettings from "./PeopleSettings";
import NodeHostSettings from "./NodeHostSettings";
import ChannelsSettings from "./ChannelsSettings";
import StorageSettings from "./StorageSettings";
import GithubSettings from "./GithubSettings";
import { ClaudeArtifactsSettings } from "./ClaudeArtifactsSettings";
import { ImageGenSettings } from "./ImageGenSettings";
import { NativeBrowserSection } from "./AccessSettings";
import { memberTeam, teamCan } from "./teamAccess";
import { resourceRows, type HostResources } from "./shared/hostResources";
import { UpdateHost } from "./UpdateHost";
import { detectClientTimeZone, listIanaTimeZones } from "./shared/timezones";
import { botViewFor, CHILDREN, quietLabel, quietRanges, SECTION_TEXT, sectionFor, type BotView, type SectionId } from "./settingsLayout";
import { DecisionModelPage, hasModelRouter, RouterSettings } from "./RouterSettings";
import { hasDecisionRouting } from "./DecisionRouting";
import ProviderLimits from "./ProviderLimits";
import { CHAT_DISPLAY_SWITCHES_CAP, WORK_IN_CHAT_CAP } from "./shared/workStory";
import "./settings.css";
import "./settingsStudy.css";
import "./settingsFace.css";

const api = window.botkins;

export type { SectionId } from "./settingsLayout";
export { parentOf, sectionFor } from "./settingsLayout";

/** Whether an older Settings tab name ("Capabilities", "Bot", "Memory") now means a bot's page. */
export const isBotTab = (tab: string) => !!botViewFor(tab);

type SettingsProps = {
  state: State;
  initialBot: string;
  initialTab: string;
  initialJoin?: string;
  /** Refreshes Usage when runs change. */
  close?: () => void;
  /** Opens Create a bot filled in from an agent template (Marketplace › Agents). */
  createBot?: (template: MarketAgentTemplate) => void;
  openChat?: (chatId: string) => void;
};

// In memory only. Reopening Settings in this window keeps the last few eligible edits.
let recent: PreferenceChange[] = [];

export default function Settings(props: SettingsProps) {
  const state = useMemo(() => settingsState(props.state), [props.state]);
  const [problem, setProblem] = useState("");
  const [page, setPage] = useState<SectionId>(() => /^team:(requests|invite|members|groups|roles|external|audit)$/i.test(props.initialTab.trim()) ? "team" : /^phone:pair$/i.test(props.initialTab.trim()) ? "phone" : sectionFor(props.initialTab));
  if (!state) return <div className="settings-page settings-study">
    <div className="set-page">
      <p role="alert">{problem || "The selected computer is offline."}</p>
      <button type="button" className="set-button" onClick={() => void api.setSettingsHost("local").catch((e) => setProblem(errorText(e)))}>Use this computer</button>
      <button type="button" className="set-button" onClick={props.close}>Back</button>
    </div>
  </div>;
  return <HostSettings {...props} state={state} windowState={props.state} key={settingsHostId(state)} page={page} setSection={setPage} />;
}

function HostSettings({ state, windowState, page, setSection, initialBot, initialTab, initialJoin, close, createBot, openChat }: SettingsProps & {
  windowState: State; page: SectionId; setSection: (id: SectionId) => void;
}) {
  const { settings, bots } = state;
  const dialogs = useAsk();
  const host = settingsHostId(state);
  // Pin reads and reset confirmations to this Settings selection, never a chat's computer.
  const settingsTarget = state.remote?.unified ? host : undefined;
  const [history, setHistory] = useState(() => recent.filter((item) => item.host === host));
  const teamView = /^team:(requests|invite|members|groups|roles|external|audit)$/.exec(initialTab.trim().toLowerCase())?.[1] as TeamView | undefined;
  const [skillToOpen, setSkillToOpen] = useState<string>(),
    // The installed plugin that Skills asked to show: Marketplace opens on its page.
    [pluginToOpen, setPluginToOpen] = useState<string>();
  const member = memberTeam(state);
  const memberHost = !!member || state.remote?.using?.member === true;
  const settingsRemote = state.remote?.using;
  const supports = (cap: string) => !settingsRemote || settingsRemote.capabilities?.includes(cap);
  const allowed = (Object.keys(SECTION_TEXT) as SectionId[]).filter((id) => {
    if (id === "team") return !!member || !!supports("teams-v1");
    if (id === "personalities") return !memberHost && !!supports("personalities-v1");
    // A hook runs a command on the computer: its owner's alone (desktop/link/team.mjs).
    if (id === "hooks") return !memberHost;
    if (id === "node" && !supports("node-remote-v1")) return false;
    // This computer's own, whichever computer Settings shows.
    if (id === "dock") return DOCK_HERE || !!settings.dock?.enabled;
    if (id === "experimental" && !supports("proactive-agent-v2")) return false;
    if ((id === "router" || id === "pool") && !hasModelRouter(state)) return false;
    if (id === "decision" && !hasDecisionRouting(state)) return false;
    if (id === "limits" && !supports("provider-usage-v1")) return false;
    if ((id === "quiet" || id === "notifications") && !settings.notifications) return false;
    if (!memberHost) return true;
    // The choice and the permissions are this window's own, whoever the computer in use belongs to.
    if (id === "device" || id === "permissions") return true;
    if (id === "skills") return teamCan(state, "skills");
    if (id === "marketplace") return teamCan(state, "plugins") || teamCan(state, "skills", "read");
    if (id === "mcp") return teamCan(state, "mcp");
    if (id === "tools") return teamCan(state, "plugins") || teamCan(state, "skills") || teamCan(state, "mcp");
    return ["overview", "profile", "roster", "history", "appearance", "sliders", "chats", "this", "computers", "advanced", "about", "feedback"].includes(id);
  });
  const section = allowed.includes(page) ? page : "overview";
  useEffect(() => { if (section === "skills") setSkillToOpen(undefined); }, [section]);
  // Shown at once as the person changes them, and brought in step whenever the saved settings
  // change, here or from somewhere else (a paired phone, or the app settling a choice).
  const [preferences, setPreferences] = useState(settings);
  useEffect(() => setPreferences(settings), [settings]);
  async function changePreferences(patch: Parameters<typeof api.setPreferences>[0], undo?: PreferenceChange) {
    const change = !memberHost && !undo && preferenceChange(host, preferences, patch);
    setPreferences((p) => ({
      ...p,
      ...patch,
      appearance: { ...p.appearance, ...patch.appearance },
      ...(patch.notifications && { notifications: { ...p.notifications, ...patch.notifications,
        quietHours: { ...p.notifications.quietHours, ...patch.notifications.quietHours } } }),
      ...(p.proactive && patch.proactive && { proactive: { ...p.proactive, ...patch.proactive } }),
      ...(patch.chatDisplay && { chatDisplay: { ...p.chatDisplay, ...patch.chatDisplay } }),
      ...(p.dock && patch.dock && { dock: { ...p.dock, ...patch.dock } }),
      ...((patch.harness !== undefined || patch.harnessEngine !== undefined) && { harnessMigrationNotice: null, ompMigrated: null }),
    }) as Preferences);
    try {
      await api.setPreferences(patch, undo ? { host, area: undo.area, key: undo.key, after: undo.after } : { host });
      if (change || undo) {
        recent = change ? [change, ...recent].slice(0, 30) : recent.filter((item) => item !== undo);
        setHistory(recent.filter((item) => item.host === host));
      }
    } catch (e) {
      setPreferences(settings);
      throw e;
    }
  }
  const [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  const [cache, setCache] = useState<{ bytes: number; catalogs: number }>();
  useEffect(() => {
    setError("");
    setMessage("");
  }, [section]);
  useEffect(() => {
    if (section === "storage")
      api
        .cacheInfo()
        .then(setCache)
        .catch((e) => setError(String(e)));
  }, [section]);
  async function act(fn: () => Promise<void>) {
    setError("");
    setMessage("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const fail = useCallback((e: unknown) => setError(errorText(e)), []);
  const canRefreshModels = !memberHost && supports("models-refresh-v1");
  const canUpdateCli = !memberHost && supports("provider-cli-update-v1");
  const shownHistory = memberHost ? [] : history.slice(0, section === "overview" ? 1 : 16);
  const undo = (item: PreferenceChange) => act(async () => {
    const fresh = settingsState(await api.snapshot());
    const patch = fresh && !fresh.remote?.using?.member && !memberTeam(fresh) && undoPatch(item, settingsHostId(fresh), fresh.settings);
    if (!patch) throw new Error("This setting changed elsewhere. Nothing was undone.");
    await changePreferences(patch, item);
    setMessage(item.label + " restored.");
  });
  const roster = bots.filter((bot) => !bot.hidden);
  const previewBot = roster.find((b) => b.id === initialBot) ?? roster[0];
  const links = (title: string, pages: SectionId[]) => {
    const visible = pages.filter((id) => allowed.includes(id));
    return visible.length ? <Group title={title}>{visible.map((id) => (
      <SettingsLink key={id} page={id} open={setSection} value={summary[id]} detail={summary[id] == null ? SECTION_TEXT[id].about : undefined} />
    ))}</Group> : null;
  };
  const summary: Partial<Record<SectionId, string | number | undefined>> = {
    profile: state.profile?.profile?.name, team: state.team && "members" in state.team ? state.team.name : undefined,
    teamwork: preferences.teamwork === false ? "Off" : "On", zones: preferences.timezones?.home ?? undefined,
    channels: state.channels?.length, mcp: state.mcpServers?.length, hooks: state.hooks?.count, computers: state.remote && state.remote.hosts.length + 1,
    phone: state.remotePhones?.length, harness: preferences.harness, running: preferences.background?.keepRunning ? "Keep running" : undefined,
    dock: preferences.dock && dockWhere(preferences.dock),
    access: preferences.access?.allBots === false ? "By bot" : "All bots", history: !memberHost ? history.length : undefined,
  };
  return (
    <SettingsNavigation state={state} section={section} allowed={allowed} open={setSection} close={close} fail={fail}>
          <header className="set-study-head">
            <h2>{SECTION_TEXT[section].label}</h2>
            {section === "overview" && roster.length > 0 && <button className="set-roster" type="button" aria-label="Team and people" onClick={() => setSection("roster")}>
              {roster.slice(0, 5).map((bot) => <BotAvatar key={bot.id} bot={bot} size={34} />)}
              {roster.length > 5 && <small>+{roster.length - 5}</small>}<ChevronRight size={16} />
            </button>}
          </header>
          {page !== section && <p role="status" className="set-foot">This page isn't available for your role or computer.</p>}
          {!memberHost && preferences.ompMigrated ? (
            <div className="set-notice" role="status">
              <p>{OMP_MIGRATED_NOTICE}</p>
              <div className="set-notice-actions">
                {section !== "harness" && (
                  <button type="button" className="set-button" onClick={() => setSection("harness")}>
                    Harness
                  </button>
                )}
                <button
                  type="button"
                  className="set-button"
                  onClick={() => void changePreferences({ ompMigrated: null }).catch(fail)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          ) : !memberHost && hasHarnessMigrationNotice(preferences) && (
            <div className="set-notice" role="status">
              <p>{HARNESS_MIGRATION_NOTICE_TEXT}</p>
              <div className="set-notice-actions">
                {section !== "harness" && (
                  <button type="button" className="set-button" onClick={() => setSection("harness")}>
                    Harness
                  </button>
                )}
                <button
                  type="button"
                  className="set-button"
                  onClick={() => void changePreferences({ harnessMigrationNotice: null }).catch(fail)}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}
          {!memberHost && (section === "general" || section === "overview" || section === "defaults") && (
            <SettingsModels page={section} state={state} bots={roster} preferences={preferences} bot={previewBot} change={changePreferences} open={setSection} fail={fail} />
          )}
          {memberHost && section === "overview" && links("Quick settings", ["appearance", "chats", "roster", "this"])}
          {(section === "history" || section === "overview") && (shownHistory.length ? (
            <Group title={section === "overview" ? "Last change" : "This window"}>
              {shownHistory.map((item, index) => <div className="set-row" key={index}>
                <Clock3 size={17} aria-hidden="true" />
                <span className="set-label"><span>{item.label}</span><small>{[item.before, item.after].map(preferenceLabel).join(" → ")}</small></span>
                {undoPatch(item, host, settings) ? <button type="button" className="set-link" disabled={busy} onClick={() => void undo(item)}>Undo</button> : <small>Changed since</small>}
              </div>)}
            </Group>
          ) : (section === "history" || !memberHost) && <p className="set-foot">{section === "history" ? "No changes yet. Reversible owner preferences appear here until you reload this window." : "Use the clock beside Settings to review or undo changes."}</p>)}
          {section === "roster" && <>
            {links("People", ["profile", "team", "people", "zones"])}
            <Group title="Bots">
              {roster.map((bot) => <button key={bot.id} type="button" className="set-row set-row-link" onClick={() => openBotPage(bot.id)}>
                <BotAvatar bot={bot} size={34} /><span className="set-label"><span>{bot.name}</span><small>{bot.role}</small></span><ChevronRight size={16} />
              </button>)}
              {!roster.length && <p className="set-row">No visible bots on this computer.</p>}
            </Group>
            {links("Teamwork", ["teamwork", "access"])}
          </>}
          {section === "tools" && <>{links("Connections", ["channels", "github", "mcp"])}{links("Skills and apps", ["skills", "hooks", "marketplace"])}</>}
          {section === "permissions" && links("Access and sharing", CHILDREN.permissions!)}
          {section === "this" && <><ComputerSwitch state={windowState} connect={() => setSection("computers")} />{links("Connected devices", ["computers", "phone"])}{links(settingsRemote?.name ?? "This computer", ["storage"])}</>}
          {section === "advanced" && <>
            {links("System", ["harness", "storage", "running", "images", "node", "experimental"])}
            {!memberHost && <BackgroundSettings settings={preferences} change={changePreferences} fail={fail} />}
            {links("Botkins", ["history", "about", "feedback"])}
          </>}
          {section === "zones" && <TimeZoneLocationSettings state={state} timezones={preferences.timezones} change={(timezones) => changePreferences({ timezones })} fail={fail} />}
          {section === "router" && <RouterSettings key={host} state={state} fail={fail} />}
          {section === "pool" && <RouterSettings key={host} state={state} fail={fail} poolOnly />}
          {section === "decision" && <DecisionModelPage key={host} state={state} fail={fail} />}
          {section === "limits" && <ProviderLimits key={host} hostId={settingsTarget} supported={supports("provider-usage-v1")} canRedeemResetCredits={canRedeemBankedResets(state)} />}
          {section === "harness" && (
            <>
              <HarnessSettings
                hostId={host}
                settings={preferences}
                change={changePreferences}
                fail={fail}
                setup={supports("provider-signin-v1")}
                cliSetup={!!supports(PROVIDER_CLI_CAPABILITY)}
                olderHost={settingsRemote && !supports(PROVIDER_CLI_CAPABILITY) ? { name: settingsRemote.name, id: settingsRemote.id } : undefined}
                computer={settingsRemote?.name ?? "This computer"}
                windows={!state.remote?.using && /Windows/i.test(navigator.userAgent)}
              />
              <TaskSettings settings={preferences} limits={state.taskLimits} change={changePreferences} fail={fail} />
              <ReplySettings settings={preferences} limits={state.replyLimits} change={changePreferences} fail={fail} />
              <div className="access-settings set-advanced-browser">
                <NativeBrowserSection
                  remote={!!settingsRemote}
                  enabled={state.settings.nativeBrowser === true}
                  displayMode={state.settings.nativeBrowserDisplay ?? "auto"}
                  persist={state.settings.nativeBrowserPersist !== false}
                />
              </div>
              {teamCan(state, "plugins") && <PiPackages key={host} state={state} refreshed={0} />}
              {supports("claude-artifacts-v1") && (
                <ClaudeArtifactsSettings bots={bots} providerRevision={state.providers?.revision} fail={fail} />
              )}
            </>
          )}
          {section === "dock" && <DockSettings settings={preferences} bots={roster} change={changePreferences} fail={fail} />}
          {section === "running" && (
            <>
              <QuickChatSettings settings={preferences} change={changePreferences} fail={fail} />
              <BackgroundSettings settings={preferences} change={changePreferences} fail={fail} />
              <TaskSettings settings={preferences} limits={state.taskLimits} change={changePreferences} fail={fail} />
              <ReplySettings settings={preferences} limits={state.replyLimits} change={changePreferences} fail={fail} />
            </>
          )}
          {section === "profile" && <>
            <ProfileSettings state={state} />
            {links("Preferences", ["zones", "appearance", "notifications"])}
          </>}
          {section === "people" && (
            <PeopleSettings
              state={state}
              bots={bots}
              share={preferences.continuityShare ?? "off"}
              onShareChange={(v) => void act(() => changePreferences({ continuityShare: v }))}
            />
          )}
          {section === "appearance" && (
            <AppearanceSettings settings={preferences} change={changePreferences} fail={fail} bot={previewBot} open={setSection} manageConversations={teamCan(state, "settings", "manage")} />
          )}
          {section === "sliders" && <ThinkingStyleSettings settings={preferences} change={changePreferences} fail={fail} />}
          {section === "chats" && <>
            {preferences.appearance && <AppearanceStudio appearance={preferences.appearance} bot={previewBot} />}
            <ChatDisplaySettings
              windowState={windowState}
              settings={{ ...settings, showUpdates: preferences.showUpdates, showRoutineChats: preferences.showRoutineChats, chatDisplay: preferences.chatDisplay }}
              change={changePreferences}
              chatMode={state.proactive?.chatMode}
              mainChats={supports("main-chat-v1")}
              workSync={supports(WORK_IN_CHAT_CAP)}
              switchSync={supports(CHAT_DISPLAY_SWITCHES_CAP)}
              owner={!memberHost}
              fail={fail}
            />
            {!memberHost && <>
              <Group title="Messages">
                <SwitchRow label="Bot replies in bubbles" checked={preferences.appearance.agentMessages === "bubbles"} onChange={(on) => void changePreferences({ appearance: { agentMessages: on ? "bubbles" : "canvas" } }).catch(fail)} />
                <SettingsLink page="appearance" open={setSection} />
              </Group>
              <SummarySettings settings={preferences} change={changePreferences} fail={fail} />
              {/* Learn as you go and the history where the computer has the learning policy, else the earlier switch. */}
              {!memberHost && supports(LEARNING_POLICY_CAP) ? (
                <LearningSettings
                  host={host}
                  marker={settings.learningRevision}
                  bots={bots}
                  fallback={<SelfImprovementSettings settings={preferences} change={changePreferences} fail={fail} />}
                  rest={(on) => <SelfImprovementSettings settings={preferences} change={changePreferences} fail={fail} learning={{ on }} />}
                />
              ) : (
                <SelfImprovementSettings settings={preferences} change={changePreferences} fail={fail} />
              )}
              <BehaviorSettings settings={preferences} change={changePreferences} fail={fail} />
            </>}
          </>}
          {section === "notifications" && (
            <NotificationPreferences
              value={preferences.notifications}
              bots={state.remote?.unified && settingsRemote ? bots.map((bot) => ({ ...bot, id: parseScopedBotId(bot.id)?.rawId ?? bot.id })) : bots}
              change={(notifications) => changePreferences({ notifications })}
              open={setSection}
              fail={fail}
            />
          )}
          {section === "quiet" && <QuietHours value={preferences.notifications.quietHours} change={(quietHours) => void changePreferences({ notifications: { quietHours } }).catch(fail)} />}
          {section === "skills" && (
            <SkillsSettings key={state.remote?.using?.id ?? "local"}
              state={state}
              initialSkill={skillToOpen}
              stamp={JSON.stringify(state.skills ?? null)}
              plugins={state.plugins}
              hostId={state.remote?.using?.id}
              scriptsAllowed={!state.remote?.using || (!!state.remote.using.capabilities?.includes("script-commands-v1") && !state.remote.using.member)}
              openPlugin={(id) => {
                setPluginToOpen(id);
                setSection("marketplace");
              }}
            />
          )}
          {section === "hooks" && <HooksSettings key={host} state={state} />}
          {section === "marketplace" && <PluginsSettings openHooks={() => setSection("hooks")} key={pluginToOpen ?? ""} state={state} bots={bots} open={pluginToOpen} createBot={createBot} />}
          {section === "mcp" && <McpSettings state={state} credentials={() => setSection("credentials")} />}
          {section === "credentials" && <CredentialsSettings state={state} mcp={() => setSection("mcp")} />}
          {section === "teamwork" && (
            <TeamworkSettings
              state={state}
              on={preferences.teamwork !== false}
              change={(teamwork) => void changePreferences({ teamwork }).catch(fail)}
              fail={setError}
            />
          )}
          {section === "team" && <TeamSettings state={state} initialView={teamView} />}
          {section === "access" && <AccessSettings state={state} />}
          {section === "device" && <DeviceAccessSettings state={windowState} />}
          {/* Phones and computers paired to this one. While another computer is in use its own devices are managed there. */}
          {section === "phone" &&
            (state.remote?.using && !state.remote.using.capabilities?.includes("owner-host-v1") ? (
              <UpdateHost name={state.remote.using.name} what="manage its phones and computers from here" />
            ) : (
              <PhoneSettings state={state} pairNow={/^phone:pair$/i.test(initialTab.trim())} />
            ))}
          {section === "computers" && <FleetSettings state={windowState} initialJoin={initialJoin} />}
          {section === "node" && <NodeHostSettings state={state} fail={fail} />}
          {section === "channels" && <ChannelsSettings state={state} />}
          {section === "github" && <GithubSettings state={state} />}
          {section === "voice" && <VoiceSettings state={state} preferences={preferences} changePreferences={changePreferences} />}
          {section === "personalities" && <Personalities bots={bots} />}
          {section === "images" && (!state.remote?.using || state.remote.using.capabilities.includes("image-gen-v1") ? <ImageGenSettings providerRevision={state.providers?.revision} fail={fail} /> : <UpdateHost name={state.remote.using.name} hostId={state.remote.using.id} what="choose how it makes pictures from here" />)}
          {section === "usage" && (
            <Usage
              key={host}
              state={state}
              runCount={state.runs.length}
              costReports={supports("usage-cost-v2")}
              canRedeemResetCredits={canRedeemBankedResets(state)}
              views={preferences.usageViews ?? []}
              saveViews={(usageViews) => changePreferences({ usageViews })}
              openChat={openChat}
            />
          )}
          {section === "storage" && (
            <StorageSettings
              host={host}
              settings={preferences}
              cache={cache}
              busy={busy}
              onClearCache={() =>
                act(async () => {
                  if (!await dialogs.ask({ title: "Clear cache on " + (settingsRemote?.name ?? "this computer") + "?", body: "Your chats, bots, panels and routines will stay.", confirm: "Clear cache", danger: true })) return;
                  await api.clearCache({ host });
                  setCache(await api.cacheInfo());
                  setMessage("Cache cleared.");
                })
              }
              onChangePreferences={changePreferences}
              onStatus={setMessage}
              onError={fail}
            />
          )}
          {section === "account" && (
            <ProviderSettings
              key={host}
              computerId={host}
              hostId={settingsTarget}
              setup={!settingsRemote || !!settingsRemote.capabilities?.includes("provider-signin-v1")}
              canConfigure={supports("keyed-providers-v1")}
              canViewLimits={supports("provider-usage-v1")}
              windows={!settingsRemote && /Windows/i.test(navigator.userAgent)}
              canRedeemResetCredits={canRedeemBankedResets(state)}
              canRefreshModels={canRefreshModels}
              canUpdateCli={canUpdateCli}
              cliSetup={!!supports(PROVIDER_CLI_CAPABILITY)}
              olderHost={settingsRemote && !supports(PROVIDER_CLI_CAPABILITY) ? { name: settingsRemote.name, id: settingsRemote.id } : undefined}
              computer={settingsRemote?.name ?? "This computer"}
              general={() => setSection("general")}
            />
          )}
          {section === "experimental" && <ExperimentalSettings state={state} bots={bots} settings={preferences} change={changePreferences} />}
          {section === "feedback" && <Feedback />}
          {section === "about" && <>
            <About />
            {!memberHost && (settingsRemote && !supports("host-resources-v1")
              ? <UpdateHost name={settingsRemote.name} hostId={settingsRemote.id} what="see computer resources" />
              : <ComputerResources key={settingsRemote?.id ?? "local"} />)}
            <Group><SettingsLink page="feedback" open={setSection} /></Group>
          </>}
          {error && (
            <p className="set-status error-text" role="alert">
              {error}
            </p>
          )}
          {message && (
            <p className="set-status" role="status">
              {message}
            </p>
          )}
          {dialogs.node}
    </SettingsNavigation>
  );
}

function preferenceLabel(value: PreferenceChange["after"]) {
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (value === null) return "Same as light mode";
  return String(value).replace(/^./, (letter) => letter.toUpperCase());
}

/** Settings › Send feedback: a bug report or a feature request, opened as an issue on the public Botkins repo. */
function Feedback() {
  const [kind, setKind] = useState<"bug" | "feature">("bug");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [sent, setSent] = useState<{ number: number; url: string } | null>(null);
  // Checked by default: the issue then lists the version, the OS, the Object ID and the Device ID.
  const [diagnostics, setDiagnostics] = useState(true);
  const ready = title.trim().length >= 4 && body.trim().length >= 4 && !busy;
  async function send() {
    setBusy(true);
    setProblem("");
    try {
      setSent(await api.sendFeedback({ kind, title: title.trim(), body: body.trim(), diagnostics }));
      setTitle("");
      setBody("");
    } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  }
  if (sent) return (
    <Group>
      <Row label={"Thanks. It\u2019s issue #" + sent.number + "."} help="You can follow it, and add to it, on GitHub.">
        {(id) => <div className="set-buttons">
          <button id={id} type="button" className="set-button" onClick={() => void api.openLink(sent.url)}>Open on GitHub</button>
          <button type="button" className="set-button" onClick={() => setSent(null)}>Send another</button>
        </div>}
      </Row>
    </Group>
  );
  return (
    <Group
      footer={diagnostics ? "Opens a public GitHub issue with your text, app version, OS, Object ID and Device ID. Leave out anything private." : "Opens a public GitHub issue with your text only. Leave out anything private."}
      actions={<button type="button" className="set-button primary" disabled={!ready} onClick={() => void send()}>{busy ? "Sending\u2026" : kind === "bug" ? "Report bug" : "Send request"}</button>}
    >
      <Row label="Kind">
        {(id) => <select id={id} value={kind} onChange={(e) => setKind(e.target.value === "feature" ? "feature" : "bug")}>
          <option value="bug">Bug report</option>
          <option value="feature">Feature request</option>
        </select>}
      </Row>
      <Row label="Title" stacked>
        {(id) => <input id={id} value={title} maxLength={120} placeholder={kind === "bug" ? "What went wrong, in a few words" : "What you\u2019d like, in a few words"} onChange={(e) => setTitle(e.target.value)} />}
      </Row>
      <Row label={kind === "bug" ? "What happened" : "Details"} help={problem || undefined} stacked>
        {(id, describedBy) => <textarea id={id} aria-describedby={describedBy} rows={8} value={body} maxLength={8000} placeholder={kind === "bug" ? "What you did, what you expected, and what happened instead." : "What it would let you do"} onChange={(e) => setBody(e.target.value)} />}
      </Row>
      <label className="set-check">
        <input type="checkbox" checked={diagnostics} onChange={(e) => setDiagnostics(e.target.checked)} />
        You agree to include app analytics for diagnostics
      </label>
    </Group>
  );
}

/** One random id with a Copy button (Settings › About). */
function IdRow({ label, help, value, copied, onCopy }: { label: string; help: string; value: string; copied: boolean; onCopy: () => void }) {
  return (
    <Row label={label} help={help}>
      {(id, describedBy) => <div className="set-buttons">
        <code className="set-id" aria-describedby={describedBy}>{value}</code>
        <button id={id} type="button" className="set-button" aria-label={"Copy " + label} onClick={onCopy}>{copied ? "Copied" : "Copy"}</button>
      </div>}
    </Row>
  );
}

function ComputerResources() {
  const [view, setView] = useState<HostResources>();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState("");
  const rows = view && resourceRows(view);
  async function refresh() {
    setPending(true);
    setProblem("");
    try { setView(await api.hostResources()); }
    catch (error) { setView(undefined); setProblem(errorText(error)); }
    finally { setPending(false); }
  }
  return <Group title="Computer resources" footer={view?.isolation}>
    <Row label={rows?.summary || "Commands on this computer"} help={problem || (rows && !rows.jobs.length ? "No recent commands." : undefined)}>
      {id => <button id={id} type="button" className="set-button" disabled={pending} onClick={() => void refresh()}>
        {pending ? "Loading…" : view ? "Refresh" : "Show resources"}
      </button>}
    </Row>
    {rows?.jobs.map(job => <ValueRow key={job.id} label={job.title} value={job.state} help={job.detail} />)}
  </Group>;
}

/** Settings › About: the app mark and version. */
function About() {
  const [info, setInfo] = useState<AppInfo>();
  const [update, setUpdate] = useState<AppUpdate>();
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    let mounted = true;
    const refresh = () => api.appUpdateStatus().then(value => { if (mounted) setUpdate(value); }).catch(() => {});
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, []);
  async function updateAction(install: boolean) {
    setWorking(true);
    setProblem("");
    try { setUpdate(await (install ? api.installAppUpdate() : api.checkAppUpdate())); }
    // The reason as the app said it, without the words the window's bridge puts in front of an error.
    catch (error) { setProblem(errorText(error)); }
    finally { setWorking(false); }
  }
  async function change(call: () => Promise<AppUpdate>) {
    setWorking(true);
    setProblem("");
    try { setUpdate(await call()); }
    catch (error) { setProblem(errorText(error)); }
    finally { setWorking(false); }
  }
  const openRelease = () => void api.openAppRelease().catch((error) => setProblem(errorText(error)));
  /** From a preview to stable: what can't be promised is in the question, before the yes. */
  function goBack(back: NonNullable<AppUpdate["back"]>) {
    if (!back.canInstall) return openRelease();
    if (!window.confirm("Go back to Botkins " + back.version + " and restart?\n\n" + (back.warning ?? "Your data stays as it is now."))) return;
    void change(() => api.goBackAppUpdate());
  }
  const status = update?.status;
  const busy = working || status === "downloading" || status === "restarting";
  const preview = !!update?.latest?.includes("-preview.");
  const label = status === "current" ? "You’re up to date." : status === "available" ? (preview ? "Preview " : "Version ") + update?.latest + " is available." + (preview && !update?.current.includes("-preview.") ? " Your data is copied first." : "")
    : status === "checking" ? "Checking GitHub…" : status === "downloading" ? "Downloading update…" : status === "restarting" ? "Restarting after the current request…" : "";
  useEffect(() => {
    api.appInfo().then(setInfo).catch(() => {});
    api.telemetryStatus().then(setTelemetry).catch(() => {});
  }, []);
  const [telemetry, setTelemetry] = useState<TelemetryStatus>();
  const [copied, setCopied] = useState("");
  const copy = (what: string, value: string) => {
    void api.copyText(value).then(() => {
      setCopied(what);
      window.setTimeout(() => setCopied((now) => (now === what ? "" : now)), 1500);
    }, () => {});
  };
  const platform: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };
  const lockedWhy = telemetry?.locked === "DO_NOT_TRACK" ? "Off because DO_NOT_TRACK is set on this computer." : telemetry?.locked === "BOTKINS_TELEMETRY" ? "Off because BOTKINS_TELEMETRY=0 is set on this computer." : telemetry?.locked === "config" ? "Off in this computer's config." : "";
  return (
    <>
      <div className="set-about">
        <img src="./icon.png" alt="" />
        <strong>Botkins</strong>
        <small>{info ? "Version " + info.version : "Version …"}</small>
        <p>A workspace for your AI bots, on your computer.</p>
      </div>
      <Group>
        <ValueRow label="Version" value={info?.version ?? "…"} />
        <Row label="Updates" help={problem || update?.message || label || "Botkins checks GitHub Releases automatically."}>
          {(id) => <div className="set-buttons">
            <button id={id} type="button" className="set-button" disabled={working || status === "downloading" || status === "restarting"} onClick={() => void updateAction(!!update?.canInstall)}>{update?.canInstall ? "Update and restart" : "Check for updates"}</button>
            {(status === "error" || (status === "available" && !update?.canInstall)) && <button type="button" className="set-button" onClick={openRelease}>Open release</button>}
          </div>}
        </Row>
        {typeof update?.auto === "boolean" && <SwitchRow label="Install updates automatically"
          help="Restart to install a signed update when your bots are idle." checked={update.auto} disabled={working}
          onChange={async (on) => {
            setWorking(true);
            setProblem("");
            try { setUpdate(await api.setAppUpdateAuto(on)); }
            catch (error) { setProblem(errorText(error)); }
            finally { setWorking(false); }
          }} />}
        {typeof update?.preview === "boolean" && <SwitchRow label="Preview builds"
          help={"Get new versions before they are finished, so they may have bugs." + (update.previewNote ? " " + update.previewNote : "")}
          checked={update.preview} disabled={busy} onChange={(on) => void change(() => api.setAppUpdatePreview(on))} />}
        {update?.back && <Row label="Go back to stable" help={[update.back.message, update.back.warning].filter(Boolean).join(" ") || "Your data stays as it is now."}>
          {(id) => <button id={id} type="button" className="set-button" disabled={busy} onClick={() => goBack(update.back!)}>{update.back!.canInstall ? "Go back to " + update.back!.version : "Open release"}</button>}
        </Row>}
        {update?.backup && <ValueRow label="Data copy" value="Saved" help={"Your data from before the preview is in " + update.backup} />}
        <ValueRow label="Electron" value={info?.electron ?? "…"} />
        <ValueRow label="Chromium" value={info?.chrome ?? "…"} />
        <ValueRow label="Platform" value={info ? platform[info.platform] ?? info.platform : "…"} />
      </Group>
      {telemetry && (
        <Group
          title="Privacy"
          footer="Botkins sends no personal data: never what you or your bots write, file names, names, emails or addresses. The IDs are random and not made from your account or this computer."
        >
          <SwitchRow
            label="Share usage and diagnostics"
            help={lockedWhy || "Which features are used, how long the app is open, timings, errors, crashes and hangs. Turning it off stops sending at once."}
            checked={telemetry.enabled}
            disabled={!!telemetry.locked}
            onChange={async (on) => {
              try { setTelemetry(await api.setTelemetry(on)); }
              catch (error) { setProblem(errorText(error)); }
            }}
          />
          <IdRow label="Object ID" help="You, across your computers and phones." value={telemetry.objectId} copied={copied === "object"} onCopy={() => copy("object", telemetry.objectId)} />
          <IdRow label="Device ID" help="This computer." value={telemetry.deviceId} copied={copied === "device"} onCopy={() => copy("device", telemetry.deviceId)} />
        </Group>
      )}
    </>
  );
}

/** Settings › Notifications: what alerts, per-agent filters, quiet hours and a test. */
function TimeZoneLocationSettings({
  state,
  timezones,
  change,
  fail,
}: {
  state: State;
  timezones: Preferences["timezones"];
  change: (timezones: { home?: string | null; work?: string | null }) => Promise<void>;
  fail: (error: unknown) => void;
}) {
  const remote = state.remote?.using;
  const supported = !remote || !!remote.capabilities?.includes("timezones-v1");
  const zones = useMemo(() => listIanaTimeZones(), []);
  const localTz = useMemo(() => detectClientTimeZone(), []);
  const home = timezones?.home ?? "";
  const work = timezones?.work ?? "";

  if (!supported && remote) {
    return (
      <Group title="Time zones and location">
        <UpdateHost name={remote.name} hostId={remote.id} what="configure home and work time zones from here" />
      </Group>
    );
  }

  return (
    <Group
      title="Time zones and location"
      footer="Turns from a device use that device's time zone first, then your home time zone, then this computer's time zone. Opt-in geofence places (Home, Work, Gym) are managed on your paired phone in Settings › Location; place coordinates stay on your phone."
    >
      <Row
        label="Home time zone"
        help={localTz ? `Defaults to this computer (${localTz}) when unset.` : "Used as fallback for turns, routines, and upkeep."}
      >
        {(id) => (
          <select
            id={id}
            value={home}
            onChange={(e) => void change({ home: e.target.value || null }).catch(fail)}
          >
            <option value="">{localTz ? `Computer default (${localTz})` : "Computer default"}</option>
            {home && !zones.includes(home) && <option value={home}>{home}</option>}
            {zones.map((tz) => (
              <option key={tz} value={tz}>
                {tz.replace(/_/g, " ")}
              </option>
            ))}
          </select>
        )}
      </Row>
      <Row
        label="Work time zone"
        help="Optional separate time zone for work schedules and context."
      >
        {(id) => (
          <select
            id={id}
            value={work}
            onChange={(e) => void change({ work: e.target.value || null }).catch(fail)}
          >
            <option value="">Not set (optional)</option>
            {work && !zones.includes(work) && <option value={work}>{work}</option>}
            {zones.map((tz) => (
              <option key={tz} value={tz}>
                {tz.replace(/_/g, " ")}
              </option>
            ))}
          </select>
        )}
      </Row>
      <ValueRow
        label="Phone geofences"
        help="Opt-in low-power region monitoring is configured on your phone."
        value="Managed on phone (Settings › Location)"
      />
    </Group>
  );
}

function NotificationPreferences({
  value,
  bots,
  change,
  open,
  fail,
}: {
  value: NotificationSettings;
  bots: Bot[];
  change: (v: Partial<NotificationSettings>) => Promise<void>;
  open: (id: SectionId) => void;
  fail: (e: unknown) => void;
}) {
  const [sent, setSent] = useState("");
  const set = (patch: Partial<NotificationSettings>) => void change(patch).catch(fail);
  const botsFilter = value.bots ?? { mode: "all" as const, ids: [] as string[] };
  const mutedBots = value.mutedBots ?? [];
  const toggles: [keyof NotificationSettings, string, string][] = [
    ["replies", "Replies", "When a bot finishes while Botkins is in the background."],
    ["routines", "Routines", "When a routine finishes or fails."],
    ["requests", "Questions & approvals", "When a bot needs your answer or approval."],
  ];
  // One plain reminder for what is left waiting, for each person and their own phones too. No model. Missing on an older computer.
  const reminders = value.reminders;
  // Opt-in notification when overnight goal study writes a new weekly Goal Briefing Letter.
  const goalLetters = value.goalLetters;
  const toggleAllowed = (botId: string, on: boolean) => {
    const ids = new Set(botsFilter.ids);
    if (on) ids.add(botId);
    else ids.delete(botId);
    set({ bots: { mode: "only", ids: [...ids] } });
  };
  const toggleMuted = (botId: string, enabled: boolean) => {
    const next = new Set(mutedBots);
    if (enabled) next.delete(botId);
    else next.add(botId);
    set({ mutedBots: [...next] });
  };
  return (
    <>
      <Group title="Schedule"><SettingsLink page="quiet" tile="tide" open={open} value={quietLabel(value.quietHours)} /></Group>
      <Group title="Notify me about">
        {toggles.map(([key, label, hint]) => (
          <SwitchRow key={key} label={label} help={hint} checked={value[key] as boolean} onChange={(on) => set({ [key]: on })} />
        ))}
        {reminders !== undefined && <SwitchRow label="Reminders" help="Once, when a bot is left waiting on someone." checked={reminders} onChange={(on) => set({ reminders: on })} />}
        {goalLetters !== undefined && <SwitchRow label="Goal Briefing Letters" help="When overnight study writes a new weekly Goal Briefing Letter." checked={goalLetters} onChange={(on) => set({ goalLetters: on })} />}
      </Group>
      {bots.length > 0 && (
        <Group
          title="Bots"
          footer="Approvals, questions, and @mentions always come through."
        >
          <div className="set-row">
            <div className="set-label">
              <span className="set-name">Notify for</span>
            </div>
            <div className="set-control">
              <GlassTabBar
                aria-label="Bot notification filter"
                value={botsFilter.mode}
                items={[
                  { value: "all", label: "All bots" },
                  { value: "only", label: "Only these" },
                ]}
                onValueChange={(mode) => set({ bots: { mode: mode === "only" ? "only" : "all", ids: botsFilter.ids } })}
              />
            </div>
          </div>
          {botsFilter.mode === "only" &&
            bots.map((bot) => (
              <SwitchRow
                key={"allow-" + bot.id}
                label={bot.name}
                help={bot.role || undefined}
                checked={botsFilter.ids.includes(bot.id)}
                onChange={(on) => toggleAllowed(bot.id, on)}
              />
            ))}
          {botsFilter.mode === "all" &&
            bots.map((bot) => (
              <SwitchRow
                key={"mute-" + bot.id}
                label={bot.name}
                help={mutedBots.includes(bot.id) ? "Muted for replies and routines" : bot.role || undefined}
                checked={!mutedBots.includes(bot.id)}
                onChange={(on) => toggleMuted(bot.id, on)}
              />
            ))}
        </Group>
      )}
      <Group
        title="Delivery"
        actions={
          <>
            {sent && (
              <span className="set-wait" role="status">
                {sent}
              </span>
            )}
            <button
              type="button"
              className="set-button"
              onClick={() =>
                window.botkins
                  .testNotification()
                  .then(() => setSent("Sent. Nothing? Allow Botkins in your system settings."))
                  .catch(fail)
              }
            >
              Send test
            </button>
          </>
        }
      >
        <div className="set-row">Test notifications on the selected computer.</div>
      </Group>
    </>
  );
}

function QuietHours({ value, change }: {
  value: NotificationSettings["quietHours"]; change: (patch: Partial<NotificationSettings["quietHours"]>) => void;
}) {
  const ranges = quietRanges(value.from, value.to);
  return <Group footer={value.enabled && !ranges.length ? "Choose different times to silence notifications." : "Alerts in these hours are skipped, not sent later."}>
    <SwitchRow label="Silence notifications" checked={value.enabled} onChange={(enabled) => change({ enabled })} />
    {value.enabled && <>
      <div className="set-row stacked set-schedule">
        <strong>{quietLabel(value)}</strong>
        <div className="set-day" aria-hidden="true">
          {ranges.map(([start, end]) => <span key={start} style={{ left: start / 14.4 + "%", width: (end - start) / 14.4 + "%" }} />)}
        </div>
        <div className="set-ticks" aria-hidden="true"><span>12 AM</span><span>6 AM</span><span>12 PM</span><span>6 PM</span><span>12 AM</span></div>
      </div>
      {(["from", "to"] as const).map((key) => <Row key={key} label={key === "from" ? "From" : "To"} help={key === "to" && value.to < value.from ? "Next day" : undefined}>
        {(id, desc) => <input id={id} aria-describedby={desc} type="time" required value={value[key]} onChange={(e) => e.target.value && change({ [key]: e.target.value })} />}
      </Row>)}
    </>}
  </Group>;
}
