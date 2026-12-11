import { DecisionModelSetting, hasDecisionRouting } from "./DecisionRouting";
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  Bell,
  Bug,
  Boxes,
  ChartColumn,
  Cpu,
  FlaskConical,
  GitBranch,
  HardDrive,
  Info,
  LockKeyhole,
  MessageSquareMore,
  Monitor,
  MonitorSmartphone,
  PanelLeft,
  Wrench,
  Palette,
  Radio,
  Server,
  Store,
  Smartphone,
  Mic,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  ImagePlus,
  Sparkles,
  Users,
  UsersRound,
  UserCircle,
  ChevronLeft,
  ChevronRight,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { TAB_LABELS } from "./settingsLayout";
import { GlassTabBar } from "./GlisseUI";
import type { AppUpdate, AppInfo, TelemetryStatus, Bot, MarketAgentTemplate, Preferences, State, NotificationSettings } from "./types";
import ModelPicker from "./ModelPicker";
import ModelHolds from "./ModelHolds";
import { canRedeemBankedResets, useModelCatalog } from "./providers";
import { AppearanceSettings, BehaviorSettings, ChatDisplaySettings, CompactOnResumeSettings, BackgroundSettings, HarnessSettings, QuickChatSettings, SelfImprovementSettings, SummarySettings, TaskSettings } from "./Preferences";
import { HARNESS_MIGRATION_NOTICE_TEXT, hasHarnessMigrationNotice } from "./shared/harnessEngine";
import { OMP_MIGRATED_NOTICE } from "./shared/harness";
import Usage from "./Usage";
import FleetSettings from "./FleetSettings";
import AccessSettings from "./AccessSettings";
import { Group, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import ProviderSettings from "./ProviderSettings";
import SkillsSettings from "./SkillsSettings";
import McpSettings, { CredentialsSettings } from "./McpSettings";
import PhoneSettings from "./PhoneSettings";
import VoiceSettings from "./VoiceSettings";
import SidebarSettings from "./SidebarSettings";
import { hasSpaces } from "./spaces";
import TeamworkSettings from "./TeamworkSettings";
import PluginsSettings from "./PluginsSettings";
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
import { UpdateHost } from "./UpdateHost";
import { detectClientTimeZone, listIanaTimeZones } from "./shared/timezones";
import { botViewFor, pageFor, pagesOf, parentOf, SECTION_TEXT, sectionFor, type BotView, type SectionId } from "./settingsLayout";
import { hasModelRouter, RouterRow, RouterSettings } from "./RouterSettings";
import { CHAT_DISPLAY_SWITCHES_CAP, WORK_IN_CHAT_CAP } from "./shared/workStory";
import { GROUPS } from "./settingsLayout";
import "./settings.css";

const api = window.botkins;

export type { SectionId } from "./settingsLayout";
export { parentOf, sectionFor } from "./settingsLayout";

let nextView: BotView | undefined;
/**
 * Older callers opened a bot's Memory or Tools in Settings. Those views are on the bot's page now
 * (src/BotProfile.tsx): it reads this once as it opens.
 */
export function openBotViewNext(view: BotView) {
  nextView = view;
}
/** The bot-page view asked for with `openBotViewNext`, once. */
export function takeBotView(): BotView | undefined {
  const v = nextView;
  nextView = undefined;
  return v;
}
/** Whether an older Settings tab name ("Capabilities", "Bot", "Memory") now means a bot's page. */
export const isBotTab = (tab: string) => !!botViewFor(tab);

const ICONS: Record<SectionId, LucideIcon> = {
  general: Settings2,
  this: Monitor,
  running: Monitor,
  tools: Wrench,
  profile: UserCircle,
  people: UsersRound,
  appearance: Palette,
  sidebar: PanelLeft,
  chats: MessageSquareMore,
  notifications: Bell,
  channels: Radio,
  github: GitBranch,
  skills: Sparkles,
  marketplace: Store,
  mcp: Server,
  credentials: LockKeyhole,
  teamwork: UsersRound,
  team: Users,
  access: ShieldCheck,
  computers: MonitorSmartphone,
  node: Cpu,
  phone: Smartphone,
  voice: Mic,
  usage: ChartColumn,
  storage: HardDrive,
  account: Boxes,
  advanced: SlidersHorizontal,
  harness: SlidersHorizontal,
  router: SlidersHorizontal,
  images: ImagePlus,
  experimental: FlaskConical,
  feedback: Bug,
  about: Info,
};
const SECTIONS = (Object.keys(SECTION_TEXT) as SectionId[]).map((id) => ({ id, icon: ICONS[id], ...SECTION_TEXT[id] }));

/**
 * Settings: a full-window page in place of the app's side menu and page. On the left, Back, a
 * search and the sections in the phone's groups; on the right, one column of grouped rows.
 */
export default function Settings({
  state,
  bots,
  initialBot,
  initialTab,
  settings,
  initialJoin,
  runCount = 0,
  close,
  createBot,
  openChat,
}: {
  state: State;
  bots: Bot[];
  initialBot: string;
  initialTab: string;
  settings: Preferences;
  initialJoin?: string;
  /** Refreshes Usage when runs change. */
  runCount?: number;
  close?: () => void;
  /** Opens Create a bot filled in from an agent template (Marketplace › Agents). */
  createBot?: (template: MarketAgentTemplate) => void;
  openChat?: (chatId: string) => void;
}) {
  const [start] = useState<{ section: SectionId; teamView?: TeamView }>(() => {
    const key = initialTab.trim().toLowerCase();
    const teamView = /^team:(requests|invite|members|groups|roles)$/.exec(key)?.[1] as TeamView | undefined;
    return teamView ? { section: "team", teamView } : { section: sectionFor(initialTab) };
  });
  const [section, setSection] = useState<SectionId>(start.section),
    [skillToOpen, setSkillToOpen] = useState<string>(),
    // The installed plugin that Skills asked to show: Marketplace opens on its page.
    [pluginToOpen, setPluginToOpen] = useState<string>();
  useEffect(() => { if (section === "skills") setSkillToOpen(undefined); }, [section]);
  const teamView = start.teamView ?? "requests";
  const member = memberTeam(state);
  const memberHost = !!member || state.remote?.using?.member === true;
  // A computer this window reaches over the link may be older: routines have their own models from "routine-models-v1".
  const routineModels = !state.remote?.using || !!state.remote.using.capabilities?.includes("routine-models-v1");
  // Subagents have their own default from "subagent-models-v1".
  const subagentModels = !state.remote?.using || !!state.remote.using.capabilities?.includes("subagent-models-v1");
  // Compaction has its own default and compact-on-resume window from "compaction-models-v1".
  const compactionModels = !state.remote?.using || !!state.remote.using.capabilities?.includes("compaction-models-v1");
  // Background upkeep has its own default model from "upkeep-v1".
  const upkeepModels = !state.remote?.using || !!state.remote.using.capabilities?.includes("upkeep-v1");
  // A Backup model, and the holds it covers, from "model-failover-v1".
  const failover = !state.remote?.using || !!state.remote.using.capabilities?.includes("model-failover-v1");
  const modelCatalog = useModelCatalog();
  const sections = SECTIONS.filter((item) => {
    // An owner's own device does everything the other computer's window does (owner-calls.mjs); an older computer says so in its capabilities.
    if (item.id === "team" && state.remote?.using && (state.remote.using.member || !state.remote.using.capabilities?.includes("teams-v1"))) return false;
    if (item.id === "node" && state.remote?.using && (state.remote.using.member || !state.remote.using.capabilities?.includes("node-remote-v1"))) return false;
    // Advanced is the computer's own plumbing: a member never changes it.
    if ((item.id === "advanced" || item.id === "harness" || item.id === "router") && memberHost) return false;
    // A computer reached over the link may be older than this window: it says so in its capabilities.
    if (item.id === "experimental" && state.remote?.using && !state.remote.using.capabilities?.includes("proactive-agent-v2")) return false;
    if (!memberHost) return true;
    if (item.id === "experimental" || item.id === "node" || item.id === "people" || item.id === "channels" || item.id === "github" ||
      item.id === "team" || item.id === "credentials" || item.id === "teamwork" || item.id === "access" || item.id === "usage" || item.id === "storage" || item.id === "account" || item.id === "voice") return false;
    if (item.id === "skills") return teamCan(state, "skills");
    if (item.id === "marketplace") return teamCan(state, "plugins") || teamCan(state, "skills", "read");
    if (item.id === "mcp") return teamCan(state, "mcp");
    if (item.id === "notifications") return teamCan(state, "settings", "manage");
    return true;
  });
  // Shown at once as the person changes them, and brought in step whenever the saved settings
  // change, here or from somewhere else (a paired phone, or the app settling a choice).
  const [preferences, setPreferences] = useState(settings);
  useEffect(() => setPreferences(settings), [settings]);
  async function changePreferences(patch: Parameters<typeof api.setPreferences>[0]) {
    setPreferences((p) => ({
      ...p,
      ...patch,
      appearance: { ...p.appearance, ...patch.appearance },
      ...(p.proactive && patch.proactive && { proactive: { ...p.proactive, ...patch.proactive } }),
      ...(patch.chatDisplay && { chatDisplay: { ...p.chatDisplay, ...patch.chatDisplay } }),
      ...((patch.harness !== undefined || patch.harnessEngine !== undefined) && { harnessMigrationNotice: null, ompMigrated: null }),
    }) as Preferences);
    try {
      await api.setPreferences(patch);
    } catch (e) {
      setPreferences((await api.snapshot()).settings);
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
  const menu = useRef<HTMLDivElement>(null);
  // Open on the chosen section with focus in the side menu, as a native settings window does.
  useEffect(() => {
    const focus = () => {
      const chosen = menu.current?.querySelector<HTMLElement>("[aria-selected=true]");
      chosen?.focus();
      chosen?.scrollIntoView({ block: "nearest" });
    };
    focus();
    // The window that holds this page is shown just after it is drawn, and showing it puts focus on
    // the first thing that can take it. When the menu is too long for the window and scrolls, that
    // is the menu itself, not a section. So the chosen section takes focus again once it is shown.
    const frame = requestAnimationFrame(focus);
    return () => cancelAnimationFrame(frame);
  }, []);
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
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  // The search over every page, in every group: a page's name, its tab and the words of the rows
  // inside it ("harness", "cache", "node", "mcp", "vault"). Typing jumps straight to the first page
  // that matches; the side list keeps only the entries that do.
  const [find, setFind] = useState("");
  const query = find.trim().toLowerCase();
  // The pages under an entry that this person may open; an entry with none is left out.
  const kidsOf = (id: SectionId) => pagesOf(id).filter((kid) => sections.some((s) => s.id === kid));
  const entries = sections.filter((s) => GROUPS.some((g) => g.ids.includes(s.id)) && kidsOf(s.id).length > 0);
  const match = (id: SectionId) => pageFor(id, query, kidsOf(id));
  const shown = query ? entries.filter((s) => !!match(s.id)) : entries;
  // An entry opens its first page; a search opens the first page whose words match.
  const open = (id: SectionId) => setSection(match(id) || kidsOf(id)[0] || id);
  const searchFor = (text: string) => {
    setFind(text);
    const q = text.trim().toLowerCase();
    if (!q) return;
    const first = entries.map((s) => pageFor(s.id, q, kidsOf(s.id))).find((page) => !!page);
    if (first) setSection(first);
  };
  // A caller may name an entry that is not a page itself ("This computer"): show its first page.
  useEffect(() => {
    const kids = kidsOf(section);
    if (!kids.includes(section) && kids[0]) setSection(kids[0]);
  }, [section]);
  const entry = parentOf(section);
  function move(e: KeyboardEvent<HTMLDivElement>) {
    const at = shown.findIndex((s) => s.id === entry);
    const next =
      e.key === "ArrowDown"
        ? (at + 1) % shown.length
        : e.key === "ArrowUp"
          ? (at - 1 + shown.length) % shown.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? shown.length - 1
              : -1;
    if (next < 0 || !shown.length) return;
    e.preventDefault();
    open(shown[next].id);
    menu.current?.querySelectorAll<HTMLElement>("[role=tab]")[next]?.focus();
  }
  const current = sections.find((s) => s.id === entry) ?? sections.find((s) => s.id === section) ?? sections[0];
  const pages = kidsOf(entry);
  const focusable = shown.some((s) => s.id === entry) ? entry : shown[0]?.id;
  const requests = state.team && "requests" in state.team ? state.team.requests.length : 0;
  const settingsRemote = state.remote?.unified
    ? state.remote.settingsHost && state.remote.settingsHost !== "local"
      ? state.remote.unifiedHosts?.find((h) => h.id === state.remote?.settingsHost)
      : null
    : state.remote?.using;
  const cliUpdates = !memberHost && !settingsRemote ? (state.providers?.cliUpdates?.filter((u) => u.updateAvailable).length ?? 0) : 0;
  const remoteIsMember = !!(settingsRemote && "member" in settingsRemote && settingsRemote.member);
  const canRefreshModels = !memberHost && (!settingsRemote || (!remoteIsMember && !!settingsRemote.capabilities?.includes("models-refresh-v1")));
  const canUpdateCli = !memberHost && (!settingsRemote || (!remoteIsMember && !!settingsRemote.capabilities?.includes("provider-cli-update-v1")));
  return (
    <div className="settings-page">
      <nav className="set-sidebar" aria-label="Settings sections">
        {close && (
          <button type="button" className="set-back" aria-label="Back to Botkins" onClick={close}>
            <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" />
            Back
          </button>
        )}
        <h2 className="set-title">Settings</h2>
        <label className="set-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search settings"
            placeholder="Search settings (harness, cache, vault…)"
            value={find}
            onChange={(e) => searchFor(e.target.value)}
            onKeyDown={(e) => {
              // The first Escape clears the search; the next one closes Settings.
              if (e.key === "Escape" && find) {
                e.preventDefault();
                e.stopPropagation();
                setFind("");
              }
              if (e.key === "ArrowDown" && shown.length) {
                e.preventDefault();
                open(shown[0].id);
                menu.current?.querySelector<HTMLElement>("[role=tab]")?.focus();
              }
            }}
          />
        </label>
        <div role="tablist" aria-orientation="vertical" aria-label="Settings" ref={menu} onKeyDown={move}>
          {GROUPS.map((group, at) => {
            const items = group.ids.map((id) => shown.find((s) => s.id === id)).filter((s) => !!s);
            if (!items.length) return null;
            return (
              <Fragment key={at}>
                {!query && group.title && <span className="set-group-label" role="presentation">{group.title}</span>}
                {!query && group.rule && <span className="set-rule" role="presentation" />}
                {items.map(({ id: s, label, icon: Icon }) => (
                  <button
                    key={s}
                    type="button"
                    role="tab"
                    id={"set-tab-" + s}
                    aria-selected={entry === s}
                    aria-controls="set-pane"
                    tabIndex={focusable === s ? 0 : -1}
                    onClick={() => open(s)}
                  >
                    <span className={"icon-tile set-icon" + (group.tile ? " " + group.tile : "")} aria-hidden="true">
                      <Icon size={14} strokeWidth={2} />
                    </span>
                    <span className="set-tab-label">{label}</span>
                    {s === "team" && requests > 0 && (
                      <span className="count-badge set-tab-badge" aria-hidden="true">{requests}</span>
                    )}
                    {s === "account" && cliUpdates > 0 && (
                      <span className="count-badge set-tab-badge" aria-hidden="true">{cliUpdates}</span>
                    )}
                  </button>
                ))}
              </Fragment>
            );
          })}
        </div>
        {!shown.length && <p className="set-none" role="status">No settings match “{find.trim()}”.</p>}
      </nav>
      <div className="set-pane" id="set-pane" role="tabpanel" aria-labelledby={"set-tab-" + entry}>
        {/* Escape closes Settings too (the app listens for it). Smokes close Settings by this name. */}
        {close && (
          <button type="button" className="icon-btn set-close" aria-label="Close dialog" title="Close (Esc)" onClick={close}>
            <X size={18} />
          </button>
        )}
        <div className="set-scroll" key={section}>
          <div className={"set-page" + (section === "marketplace" || section === "usage" ? " wide" : "")}>
          <div className="page-head set-pane-head">
            <div className="page-heading">
              <h2 className="page-title">{current.label}</h2>
              <p className="page-sub">{current.about}</p>
            </div>
          </div>
          {pages.length > 1 && (
            <div className="set-toolbar set-views">
              <GlassTabBar
                aria-label={current.label}
                value={section}
                items={pages.map((page) => ({ value: page, label: TAB_LABELS[page] ?? SECTION_TEXT[page].label }))}
                onValueChange={(next) => setSection(next as SectionId)}
              />
            </div>
          )}
          {state.remote?.unified &&
            (state.remote.unifiedHosts?.length ?? 0) > 1 &&
            !["computers", "appearance", "sidebar", "profile", "feedback", "about"].includes(section) && (
              <div className="settings-host-bar">
                <label htmlFor="settings-target-host">Applying to computer</label>
                <select
                  id="settings-target-host"
                  value={state.remote.settingsHost ?? "local"}
                  onChange={(e) => {
                    void api.setSettingsHost(e.target.value).catch(fail);
                  }}
                >
                  {(state.remote.unifiedHosts ?? [])
                    .filter((h) => h.local || h.state === "online")
                    .map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.local ? h.name + " (this computer)" : h.name}
                      </option>
                    ))}
                </select>
              </div>
            )}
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
          {section === "general" && (
            <>
              <Group title="Default model">
                <div className="set-row stacked set-picker">
                  <ModelPicker scope="global" id={null} value={settings.model} bot={bots[0]} speedSettings={!state.remote?.using || state.remote.using.capabilities.includes("fast-mode-v1") ? { value: settings.fastMode } : undefined} openProviders={() => setSection("account")} />
                </div>
              </Group>
              {routineModels && (
                <Group title="Default routines model">
                  <div className="set-row stacked set-picker">
                    <ModelPicker scope="routines" id={null} value={settings.routineModel} inherited={settings.model} bot={bots[0]} openProviders={() => setSection("account")} />
                  </div>
                </Group>
              )}
              {subagentModels && (
                <Group title="Default subagents model" footer="A subagent uses this unless the bot that starts it names a model. With none set, it uses its parent chat's model.">
                  <div className="set-row stacked set-picker">
                    <ModelPicker scope="subagents" id={null} value={settings.subagentModel} bot={bots[0]} openProviders={() => setSection("account")} />
                  </div>
                </Group>
              )}
              {compactionModels && (
                <Group title="Default compaction model" footer="Compact on resume uses this model to summarize a large idle chat before your next turn. With none set, it uses the chat's model.">
                  <div className="set-row stacked set-picker">
                    <ModelPicker scope="compaction" id={null} value={settings.compactionModel} bot={bots[0]} openProviders={() => setSection("account")} />
                  </div>
                  <CompactOnResumeSettings settings={preferences} change={changePreferences} fail={fail} />
                </Group>
              )}
              {upkeepModels && !memberHost && (
                <Group title="Default upkeep model" footer="Background upkeep passes use this model. With none set, each pass uses the cheap model picked from the bot's own model.">
                  <div className="set-row stacked set-picker">
                    <ModelPicker scope="upkeep" id={null} value={settings.upkeepModel} bot={bots[0]} openProviders={() => setSection("account")} />
                  </div>
                </Group>
              )}
              {failover && (
                <Group title="Backup model" footer="When a model reaches its usage limit or its provider signs out, the turn goes on with this one, also in routines, tasks and workflows. It is used only when it can do what the turn needs: its files, tools, browser and computer control, and pictures. With none set, the turn ends and says why.">
                  <div className="set-row stacked set-picker">
                    <ModelPicker scope="backup" id={null} value={settings.backupModel} bot={bots[0]} openProviders={() => setSection("account")} />
                  </div>
                </Group>
              )}
              {failover && <ModelHolds holds={state.modelHolds ?? []} models={modelCatalog.models} canClear={!memberHost} fail={fail} />}
              {hasModelRouter(state) && !memberHost && (
                <Group>
                  <RouterRow state={state} open={() => setSection("router")} />
                </Group>
              )}
              {hasDecisionRouting(state) && !memberHost && (
                <Group title="Decision model" footer="Off unless you pick one. A small classifier that reads a project chat message that names no bot and sends it straight to the right specialist when it is sure, instead of spending a full Coordinator turn on routing. Each project can override it under Coordinator.">
                  <DecisionModelSetting state={state} fail={fail} />
                </Group>
              )}
              {!memberHost && (
                <TimeZoneLocationSettings
                  state={state}
                  timezones={preferences.timezones}
                  change={(timezones) => changePreferences({ timezones })}
                  fail={fail}
                />
              )}
              {!memberHost && (
                <Group>
                  <button type="button" className="set-row set-row-link" onClick={() => setSection("harness")}>
                    <span className="set-label">
                      <span className="set-name">Harness and tool loading</span>
                      <small>In Advanced</small>
                    </span>
                    <ChevronRight size={16} aria-hidden="true" className="set-chevron" />
                  </button>
                </Group>
              )}
            </>
          )}
          {/* Advanced › Runtime: what runs the bots' turns, how tools load, the prompt cache, the
              built-in browser and Claude artifacts. Kept whole here, out of General. */}
          {section === "router" && hasModelRouter(state) && !memberHost && <RouterSettings state={state} fail={fail} openDecision={() => setSection("general")} />}
          {section === "harness" && (
            <>
              <HarnessSettings
                settings={preferences}
                change={changePreferences}
                fail={fail}
                setup={!state.remote?.using || state.remote.using.capabilities.includes("provider-signin-v1")}
                windows={!state.remote?.using && /Windows/i.test(navigator.userAgent)}
              />
              <div className="access-settings set-advanced-browser">
                <NativeBrowserSection
                  enabled={state.settings.nativeBrowser === true}
                  displayMode={state.settings.nativeBrowserDisplay ?? "auto"}
                  persist={state.settings.nativeBrowserPersist !== false}
                />
              </div>
              {(!state.remote?.using || state.remote.using.capabilities.includes("claude-artifacts-v1")) && (
                <ClaudeArtifactsSettings bots={bots} providerRevision={state.providers?.revision} fail={fail} />
              )}
            </>
          )}
          {section === "running" && (
            <>
              <QuickChatSettings settings={preferences} change={changePreferences} fail={fail} />
              <BackgroundSettings settings={preferences} change={changePreferences} fail={fail} />
              <TaskSettings settings={preferences} limits={state.taskLimits} change={changePreferences} fail={fail} />
            </>
          )}
          {section === "profile" && <ProfileSettings state={state} />}
          {section === "people" && (
            <PeopleSettings
              state={state}
              bots={bots}
              share={preferences.continuityShare ?? "off"}
              onShareChange={(v) => void act(() => changePreferences({ continuityShare: v }))}
            />
          )}
          {section === "appearance" && (
            <AppearanceSettings settings={preferences} change={changePreferences} fail={fail} />
          )}
          {section === "sidebar" && <SidebarSettings settings={state.settings} spaces={hasSpaces(state)} fail={fail} />}
          {section === "chats" && <>
            <ChatDisplaySettings
              settings={{ ...settings, showUpdates: preferences.showUpdates, showRoutineChats: preferences.showRoutineChats, chatDisplay: preferences.chatDisplay }}
              change={changePreferences}
              chatMode={state.proactive?.chatMode}
              mainChats={!state.remote?.using || state.remote.using.capabilities.includes("main-chat-v1")}
              workSync={!state.remote?.using || state.remote.using.capabilities.includes(WORK_IN_CHAT_CAP)}
              switchSync={!state.remote?.using || state.remote.using.capabilities.includes(CHAT_DISPLAY_SWITCHES_CAP)}
              owner={!memberHost}
              fail={fail}
            />
            {(!memberHost || teamCan(state, "settings", "manage")) && <>
              <SummarySettings settings={preferences} change={changePreferences} fail={fail} />
              <SelfImprovementSettings settings={preferences} change={changePreferences} fail={fail} />
              <BehaviorSettings settings={preferences} change={changePreferences} fail={fail} />
            </>}
          </>}
          {section === "notifications" && (
            <NotificationPreferences
              value={preferences.notifications}
              bots={bots}
              change={(notifications) => changePreferences({ notifications })}
              fail={fail}
            />
          )}
          {section === "skills" && (
            <SkillsSettings key={state.remote?.using?.id ?? "local"}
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
          {section === "marketplace" && <PluginsSettings openSkill={name => { setSkillToOpen(name); setSection("skills"); }} key={pluginToOpen ?? ""} state={state} bots={bots} open={pluginToOpen} createBot={createBot} />}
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
          {/* Phones and computers paired to this one. While another computer is in use its own devices are managed there. */}
          {section === "phone" &&
            (state.remote?.using && !state.remote.using.capabilities?.includes("owner-host-v1") ? (
              <UpdateHost name={state.remote.using.name} what="manage its phones and computers from here" />
            ) : (
              <PhoneSettings state={state} />
            ))}
          {section === "computers" && <FleetSettings state={state} initialJoin={initialJoin} />}
          {section === "node" && <NodeHostSettings state={state} fail={fail} />}
          {section === "channels" && <ChannelsSettings state={state} />}
          {section === "github" && <GithubSettings state={state} />}
          {section === "voice" && <VoiceSettings state={state} preferences={preferences} changePreferences={changePreferences} />}
          {section === "images" && (!state.remote?.using || state.remote.using.capabilities.includes("image-gen-v1") ? <ImageGenSettings providerRevision={state.providers?.revision} fail={fail} /> : <UpdateHost name={state.remote.using.name} hostId={state.remote.using.id} what="choose how it makes pictures from here" />)}
          {section === "usage" && (
            <Usage
              key={state.remote?.unified ? (state.remote.settingsHost ?? "local") : (state.remote?.using?.id ?? "local")}
              runCount={runCount}
              costReports={!state.remote?.using || state.remote.using.capabilities.includes("usage-cost-v2")}
              canRedeemResetCredits={canRedeemBankedResets(state)}
              views={preferences.usageViews ?? []}
              saveViews={(usageViews) => changePreferences({ usageViews })}
              openChat={openChat}
            />
          )}
          {section === "storage" && (
            <StorageSettings
              settings={preferences}
              cache={cache}
              busy={busy}
              onClearCache={() =>
                act(async () => {
                  await api.clearCache();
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
              key={state.remote?.unified ? (state.remote.settingsHost ?? "local") : (state.remote?.using?.id ?? "local")}
              setup={!settingsRemote || !!settingsRemote.capabilities?.includes("provider-signin-v1")}
              windows={!settingsRemote && /Windows/i.test(navigator.userAgent)}
              canRedeemResetCredits={canRedeemBankedResets(state)}
              canRefreshModels={canRefreshModels}
              canUpdateCli={canUpdateCli}
              general={() => setSection("general")}
            />
          )}
          {section === "experimental" && <ExperimentalSettings state={state} bots={bots} settings={preferences} change={changePreferences} />}
          {section === "feedback" && <Feedback />}
          {section === "about" && <About />}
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
          </div>
        </div>
      </div>
    </div>
  );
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
  const status = update?.status;
  const label = status === "current" ? "You’re up to date." : status === "available" ? "Version " + update?.latest + " is available."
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
            {(status === "error" || (status === "available" && !update?.canInstall)) && <button type="button" className="set-button" onClick={() => void api.openAppRelease()}>Open release</button>}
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
  fail,
}: {
  value: NotificationSettings;
  bots: Bot[];
  change: (v: NotificationSettings) => Promise<void>;
  fail: (e: unknown) => void;
}) {
  const [sent, setSent] = useState("");
  const set = (patch: Partial<NotificationSettings>) => void change({ ...value, ...patch }).catch(fail);
  const quiet = value.quietHours;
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
        title="Quiet hours"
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
        <SwitchRow
          label="Silence notifications"
          help="Alerts in these hours are skipped, not sent later."
          checked={quiet.enabled}
          onChange={(on) => set({ quietHours: { ...quiet, enabled: on } })}
        />
        {quiet.enabled && (
          <div className="set-row">
            <div className="set-label">
              <span className="set-name">Hours</span>
            </div>
            <div className="set-control set-times">
              <label>
                From
                <input
                  type="time"
                  required
                  value={quiet.from}
                  onChange={(e) => e.target.value && set({ quietHours: { ...quiet, from: e.target.value } })}
                />
              </label>
              <label>
                To
                <input
                  type="time"
                  required
                  value={quiet.to}
                  onChange={(e) => e.target.value && set({ quietHours: { ...quiet, to: e.target.value } })}
                />
              </label>
            </div>
          </div>
        )}
      </Group>
    </>
  );
}
