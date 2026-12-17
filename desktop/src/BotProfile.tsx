import { Children, isValidElement, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  AudioLines,
  Bell,
  BellOff,
  Copy,
  EyeOff,
  Eye,
  FileText,
  FolderKanban,
  LibraryBig,
  MessageSquarePlus,
  PanelsTopLeft,
  Palette,
  Pencil,
  Pin,
  PinOff,
  Puzzle,
  Radio,
  ScrollText,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  TrendingUp,
  BookmarkPlus,
  Brain,
  BrainCircuit,
  CalendarClock,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Download,
  KeyRound,
  MessageCircle,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { Switch } from "glisse";
import { BotAvatar, activityLabel, botActivity } from "./Avatar";
import { BotStudio } from "./BotStudio";
import { avatarHost } from "./GenerateAvatar";
import { availableHeads, lookOf, sameLook } from "./botkins";
import { AGENT_BUBBLE_SWATCHES, inkOn } from "./themes";
import ModelPicker from "./ModelPicker";
import { listHost, modelName, openProviderSettings } from "./providers";
import { ChatRow, deleteBot, keepsMainChats, useAsk, type PageActions } from "./Pages";
import { isRoutineChat } from "../desktop/link/routine-chat.mjs";
import { BotRoutines, routineItems } from "./Routines";
import BotAccess from "./BotAccess";
import BotProactive, { showsProactive } from "./BotProactive";
import BotLearning, { canManageUpkeepLimit, hasLearning, remoteHostFor } from "./BotLearning";
import BotVoiceCard from "./BotVoiceCard";
import BotCredentials from "./BotCredentials";
import BotIntegrations from "./BotIntegrations";
import BotMemory from "./BotMemory";
import BotProfileFiles from "./BotProfileFiles";
import BotTools from "./BotTools";
import { grantSummary, type BotPageTarget } from "./access";
import { memberTeam, teamCan } from "./teamAccess";
import { takeBotView } from "./Settings";
import { activityRows, activityWhen, counted, detailForView, type ActivityRow, type BotDetail, type BotGroup } from "./botPageModel";
import "./integrations.css";
import type { Bot, BotLook, Catalog, State } from "./types";
import { Group, errorText } from "./SettingsRows";
import "./agents.css";
import "./botpage.css";

const DETAIL_TITLES: Record<BotDetail, string> = {
  model: "Model",
  voice: "Voice",
  look: "Look",
  vault: "Credential Vault",
  instructions: "Instructions",
  memory: "Memory",
  files: "Profile files",
  apps: "Apps & Skills",
  routines: "Routines",
  proactive: "Proactive",
  access: "Project access",
  tools: "Tool loading",
  learning: "Self-improvement",
};

/** One row of the bot's Settings: an icon tile, a name, a value and a chevron. The detail is one click deeper. */
function SettingRow({ icon: Icon, tile, title, value, onClick }: { icon: LucideIcon; tile?: string; title: string; value?: string; onClick: () => void }) {
  return (
    <button type="button" className="group-row" onClick={onClick}>
      <span className={"icon-tile" + (tile ? " " + tile : "")} aria-hidden="true">
        <Icon size={15} />
      </span>
      <span className="row-main">
        <span className="row-title">{title}</span>
      </span>
      {value && <span className="row-value">{value}</span>}
      <ChevronRight size={16} className="row-chevron" aria-hidden="true" />
    </button>
  );
}

/** A labelled group of rows; the first is labelled with a Brain icon. Nothing shows when it has no rows. */
function SettingGroup({ label, children }: { label: BotGroup; children: ReactNode }) {
  if (!Children.toArray(children).some(isValidElement)) return null;
  return (
    <section className="bot-group" aria-label={label}>
      <h3 className="group-label">{label === "Brain" ? <Brain size={15} aria-hidden="true" className="bot-group-brain" /> : label}</h3>
      <div className="group">{children}</div>
    </section>
  );
}

/** The bot's Settings as grouped rows: Brain, Knowledge, Actions, Safety and Advanced. */
function BotSettingsRows({ state, bot, panels, open }: { state: State; bot: Bot; panels: number; open: (detail: BotDetail) => void }) {
  const member = memberTeam(state);
  const owner = !member && !state.remote?.using?.member && !bot.hostMember;
  const manages = teamCan(state, "agents", "manage");
  const model = bot.model ? modelName(bot.model) : "Default";
  const routineCount = routineItems(state, bot.id).length;
  const off = (bot.skillsOff?.length ?? 0) + (bot.mcpOff?.length ?? 0);
  const firstLine = bot.instructions.split("\n").find((line) => line.trim())?.trim();
  const muted = state.settings.notifications?.mutedBots?.includes(bot.id) ?? false;
  const toolPolicy = !state.remote?.using || state.remote.using.capabilities.includes("tool-policy-v1");
  const profileHost = remoteHostFor(state, bot);
  const profileFiles = profileHost === undefined || !!profileHost?.capabilities?.includes("bot-profile-files-v1");
  return (
    <div className="bot-settings">
      <SettingGroup label="Brain">
        <SettingRow icon={BrainCircuit} tile="tide" title="Model" value={model} onClick={() => open("model")} />
        {manages && <SettingRow icon={AudioLines} tile="tide" title="Voice" onClick={() => open("voice")} />}
        {manages && <SettingRow icon={Palette} tile="tide" title="Look" onClick={() => open("look")} />}
        {owner && <SettingRow icon={KeyRound} tile="tide" title="Credential Vault" onClick={() => open("vault")} />}
      </SettingGroup>
      <SettingGroup label="Knowledge">
        {manages && <SettingRow icon={ScrollText} tile="fern" title="Instructions" value={firstLine ? (firstLine.length > 28 ? firstLine.slice(0, 27) + "…" : firstLine) : "None yet"} onClick={() => open("instructions")} />}
        <SettingRow icon={Brain} tile="fern" title="Memory" onClick={() => open("memory")} />
        {owner && profileFiles && <SettingRow icon={FileText} tile="fern" title="Profile files" onClick={() => open("files")} />}
        <SettingRow icon={LibraryBig} tile="fern" title="Wiki" onClick={() => window.dispatchEvent(new CustomEvent("botkins-open-wiki"))} />
      </SettingGroup>
      <SettingGroup label="Actions">
        {owner && <SettingRow icon={Puzzle} tile="clay" title="Apps & Skills" value={off ? off + " off" : "All on"} onClick={() => open("apps")} />}
        <SettingRow icon={CalendarClock} tile="clay" title="Routines" value={counted(routineCount, "routine")} onClick={() => open("routines")} />
        {showsProactive(state, bot) && <SettingRow icon={Sparkles} tile="clay" title="Proactive" onClick={() => open("proactive")} />}
        <div className="group-row bot-row-static">
          <span className="icon-tile clay" aria-hidden="true">
            <PanelsTopLeft size={15} />
          </span>
          <span className="row-main">
            <span className="row-title">Today panels</span>
          </span>
          <span className="row-value">{panels}</span>
        </div>
      </SettingGroup>
      <SettingGroup label="Safety">
        <SettingRow icon={FolderKanban} tile="honey" title="Project access" value={grantSummary(state, bot)} onClick={() => open("access")} />
        <label className="group-row bot-row-switch">
          <span className="icon-tile honey" aria-hidden="true">
            {muted ? <BellOff size={15} /> : <Bell size={15} />}
          </span>
          <span className="row-main">
            <span className="row-title">Notifications</span>
            <span className="row-sub">{muted ? "Replies and routines muted" : "Approvals and @mentions always come through"}</span>
          </span>
          <Switch
            aria-label={"Notifications from " + bot.name}
            checked={!muted}
            onCheckedChange={(on) => {
              const list = new Set(state.settings.notifications?.mutedBots ?? []);
              if (on) list.delete(bot.id);
              else list.add(bot.id);
              void window.botkins.setPreferences({ notifications: { ...state.settings.notifications, mutedBots: [...list] } }).catch(() => {});
            }}
          />
        </label>
      </SettingGroup>
      <SettingGroup label="Advanced">
        {owner && <SettingRow icon={SlidersHorizontal} tile="rose" title="Tool loading" value={toolPolicy ? "Always, on demand or off" : "Update the computer"} onClick={() => open("tools")} />}
        {owner && hasLearning(state, bot) && <SettingRow icon={TrendingUp} tile="rose" title="Self-improvement" value={bot.learning?.on === false ? "Off" : "On"} onClick={() => open("learning")} />}
      </SettingGroup>
    </div>
  );
}

/** Apps & Skills: the skills and MCP servers this bot leaves out, Teamwork, and a way to Tool loading. */
function BotApps({ state, bot, openTools }: { state: State; bot: Bot; openTools: () => void }) {
  const go = (section: "skills" | "mcp" | "teamwork") => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: section === "mcp" ? "MCP servers" : section === "skills" ? "Skills" : "Teamwork" }));
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inspect = async () => {
    setBusy(true);
    setError("");
    try {
      setCatalog(await window.botkins.catalog(bot.id, undefined, true));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="profile-card bot-apps">
      <BotIntegrations state={state} bot={bot} teamworkOn={state.settings.teamwork !== false} go={go} />
      <div className="group bot-apps-tools">
        <SettingRow icon={SlidersHorizontal} tile="rose" title="Tool loading: always, on demand or off" onClick={openTools} />
      </div>
      {/* What the bot can use, as its harness sees it: kept from Settings › Bots & capabilities. */}
      <Group title="Inspect">
        <div className="set-row">
          <div className="set-label">
            <span className="set-name">What {bot.name} can use</span>
            <small>Plugins, MCP servers, skills, commands and tools.</small>
          </div>
          <div className="set-control">
            <button type="button" className="set-button" disabled={busy} onClick={() => void inspect()}>
              {busy ? "Working…" : "Inspect capabilities"}
            </button>
          </div>
        </div>
        {catalog && (
          <div className="set-row stacked inventory">
            <h3>Available to {bot.name}</h3>
            <small>
              {catalog.choices.filter((c) => c.kind === "Skill").length} skills · {catalog.choices.filter((c) => c.kind === "Command").length} commands ·{" "}
              {catalog.choices.filter((c) => c.kind === "Tool").length} tools
            </small>
            <details>
              <summary>Plugins ({catalog.plugins.length})</summary>
              {catalog.plugins.map((p, i) => (
                <small key={i}>
                  {p.name} · {p.enabled ? "enabled" : "disabled"}
                </small>
              ))}
            </details>
            <details>
              <summary>MCP servers ({catalog.servers.length})</summary>
              {catalog.servers.map((s) => (
                <small key={s.name}>
                  {s.name} · {s.status}
                </small>
              ))}
            </details>
            <details>
              <summary>Commands, skills and tools</summary>
              {catalog.choices.map((c) => (
                <small key={c.command}>
                  /{c.command} · {c.source}
                  {c.exposure === "indirect" ? " · indirect" : ""}
                </small>
              ))}
            </details>
          </div>
        )}
      </Group>
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** The bot's Activity: work under way, routines that will run, and recent finished work. */
function BotActivity({ state, bot, open, routines }: { state: State; bot: Bot; open: (chatId: string) => void; routines?: (target: { id?: string; botId?: string; create?: boolean }) => void }) {
  const rows = activityRows(bot.id, state.chats, state.runs);
  const icon = (kind: ActivityRow["kind"]) => (kind === "working" ? Zap : kind === "upcoming" ? CalendarClock : kind === "failed" ? CircleAlert : CircleCheck);
  return (
    <section className="page-section bot-activity" aria-labelledby="bot-activity-title">
      <div className="group-label">
        <h2 id="bot-activity-title">Activity</h2>
      </div>
      <div className="group">
        {rows.length ? (
          rows.map((row) => {
            const Icon = icon(row.kind);
            return (
              <button
                key={row.id}
                type="button"
                className={"group-row bot-activity-row " + row.kind}
                onClick={() => (row.chatId ? open(row.chatId) : row.routineId && routines?.({ id: row.routineId }))}
              >
                <span className="row-main">
                  <span className="row-title">{row.title}</span>
                  <span className="row-sub">
                    {row.kind === "working" ? "Working · " : row.kind === "upcoming" ? "Next run · " : ""}
                    {row.sub} · <time dateTime={new Date(row.time).toISOString()}>{activityWhen(row.time)}</time>
                  </span>
                </span>
                <span className={"bot-activity-icon " + row.kind} aria-hidden="true">
                  <Icon size={16} />
                </span>
              </button>
            );
          })
        ) : (
          <p className="bot-activity-none">Nothing yet. What {bot.name} does shows here.</p>
        )}
      </div>
    </section>
  );
}

/** The bot page: its live Botkin, editable profile, model default, capabilities, chats and actions. */
export default function BotProfile({
  state,
  bot,
  actions,
  back,
  proactiveSetup,
  target,
  routines,
}: {
  state: State;
  bot: Bot;
  actions: PageActions;
  back: () => void;
  /** Opens the setup steps of the bot's Proactive agent as the page appears (the shell's `actions.proactiveSetup`). */
  proactiveSetup?: boolean;
  /** Opens a specific bot-page detail (and optional focus target) when requested from outside. */
  target?: BotPageTarget & { n: number };
  /** Opens the Routines page on a routine, a bot's routines or a new routine. */
  routines?: (target: { id?: string; botId?: string; create?: boolean }) => void;
}) {
  const publishedChannels = (state.channels ?? []).filter(
    (c) => c.botId === bot.id && c.enabled && !c.paused,
  );
  const publishedKinds = Array.from(new Set(publishedChannels.map((c) => c.kind)));
  const publishedLabel = publishedKinds
    .map((k) => (k === "imessage" ? "iMessage" : k.charAt(0).toUpperCase() + k.slice(1)))
    .join(", ");
  const initial = {
    name: bot.name,
    role: bot.role,
    summary: bot.summary ?? "",
    instructions: bot.instructions,
    bubbleColor: bot.bubbleColor ?? "",
  };
  const [draft, setDraft] = useState(initial);
  const [customBubbleHex, setCustomBubbleHex] = useState(bot.bubbleColor || AGENT_BUBBLE_SWATCHES[1].hex);
  const [look, setLook] = useState<BotLook>(() => lookOf(bot));
  const [editAvatar, setEditAvatar] = useState(false);
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [templateNote, setTemplateNote] = useState("");
  const dialogs = useAsk();
  const owner = !memberTeam(state) && !state.remote?.using?.member && !bot.hostMember;
  const profileHost = remoteHostFor(state, bot);
  const hasPersonalities = profileHost === undefined || !!profileHost?.capabilities?.includes("personalities-v1");
  const canOpenLearning = owner && hasLearning(state, bot);
  const canOpenUpkeepLimit = canManageUpkeepLimit(state, bot);
  const targetDetail = target?.detail && (target.detail !== "learning" || canOpenLearning) ? target.detail : undefined;
  // The detail open in the Settings panel: an older "open Memory / Tools / Capabilities" lands on it, as does Proactive's setup.
  const [detail, setDetail] = useState<BotDetail | undefined>(() => targetDetail ?? detailForView(takeBotView()) ?? (proactiveSetup ? "proactive" : undefined));
  const [focusLimit, setFocusLimit] = useState(() => (target?.focus === "upkeepLimit" && canOpenUpkeepLimit ? 1 : 0));
  const handledTargetRef = useRef(target?.n ?? 0);
  useEffect(() => {
    if (!target) {
      handledTargetRef.current = 0;
      return;
    }
    if (target.n === handledTargetRef.current) return;
    handledTargetRef.current = target.n;
    if (targetDetail) setDetail(targetDetail);
    if (target.focus === "upkeepLimit" && canOpenUpkeepLimit) setFocusLimit((n) => n + 1);
  }, [target, targetDetail, canOpenUpkeepLimit]);
  const openDetail = (next: BotDetail | undefined) => {
    if (next !== "learning") setFocusLimit(0);
    setDetail(next);
  };
  const openUpkeepLimit = canOpenUpkeepLimit
    ? () => {
        setDetail("learning");
        setFocusLimit((n) => n + 1);
      }
    : undefined;
  const primary = state.bots[0]?.id === bot.id;
  const activity = botActivity(state, bot.id);
  const status = activityLabel(activity);
  const showRoutineChats = !!state.settings.showRoutineChats;
  const chats = state.chats.filter((c) => c.botId === bot.id && (showRoutineChats || !isRoutineChat(c))).sort((a, b) => b.time - a.time);
  const live = chats.filter((c) => !c.archived);
  const archived = chats.length - live.length;
  const panels = state.panels.filter((p) => p.botId === bot.id && !p.hidden).length;
  const own = lookOf(bot);
  const lookChanged = !sameLook(look, own);
  const bubbleColorChanged = draft.bubbleColor.trim().toLowerCase() !== initial.bubbleColor.trim().toLowerCase();
  const dirty =
    lookChanged ||
    bubbleColorChanged ||
    (["name", "role", "summary", "instructions"] as const).some((k) => draft[k].trim() !== initial[k].trim());
  const valid = draft.name.trim() && draft.role.trim() && draft.instructions.trim();
  const field = (k: keyof typeof draft) => ({
    value: draft[k],
    onChange: (e: { target: { value: string } }) => {
      setSaved(false);
      setDraft((d) => ({ ...d, [k]: e.target.value }));
    },
  });
  const act = (p: Promise<unknown>) => void p.catch(actions.fail);
  async function save() {
    setSaving(true);
    try {
      await window.botkins.updateBot(bot.id, {
        name: draft.name.trim(),
        role: draft.role.trim(),
        summary: draft.summary.trim(),
        instructions: draft.instructions.trim(),
        ...(lookChanged ? { look } : {}),
        ...(bubbleColorChanged ? { bubbleColor: draft.bubbleColor.trim() || null } : {}),
      });
      setSaved(true);
      setEditAvatar(false);
    } catch (e) {
      actions.fail(e);
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="page bot-profile">
      <button className="link-button profile-back" onClick={back}>
        <ArrowLeft size={15} />
        Back
      </button>
      {/* The bot as the phone shows it: its Botkin, its name and role, and the ways to talk to it. */}
      <section className="profile-hero">
        <span className="profile-portrait">
          <BotAvatar look={look} state={activity} size={112} animated />
        </span>
        <div className="profile-title">
          <h1>{bot.name}</h1>
          <p className="profile-role">{bot.role}</p>
          {(primary || bot.pinned || bot.hidden || status || publishedLabel) && (
            <span className="profile-badges">
              {status && (
                <small className={"botstatus " + activity}>
                  <i />
                  {status}
                </small>
              )}
              {primary && <span className="botbadge">Primary</span>}
              {publishedLabel && (
                <span className="botbadge" title={`Published to ${publishedLabel}`}>
                  <Radio size={12} /> Published to {publishedLabel}
                </span>
              )}
              {bot.pinned && !primary && <span className="botbadge plain"><Pin size={12} /> Pinned</span>}
              {bot.hidden && <span className="botbadge plain"><EyeOff size={12} /> Hidden</span>}
            </span>
          )}
          {bot.summary && <p className="profile-about">{bot.summary}</p>}
          {templateNote && (
            <p className="profile-note" role="status">
              {templateNote}
            </p>
          )}
          <div className="profile-actions">
            {keepsMainChats(state) ? (
              <button className="btn primary" onClick={() => actions.mainChat(bot.id)}>
                <MessageCircle size={15} />
                Main chat
              </button>
            ) : (
              <button className="btn primary" onClick={() => actions.botChat(bot)}>
                <MessageCircle size={15} />
                Chat
              </button>
            )}
            <button className="btn soft" onClick={() => actions.newChatWith(bot.id)}>
              <MessageSquarePlus size={15} />
              New chat
            </button>
          </div>
        </div>
      </section>

      <div className="page-columns profile-columns bot-panels">
        <div className="main-column profile-main bot-activity-panel">
          <BotActivity state={state} bot={bot} open={actions.open} routines={routines} />
          <section className="page-section profile-chats" aria-labelledby="bot-chats-title">
            <div className="group-label">
              <h2 id="bot-chats-title">Chats</h2>
              <span className="spacer" />
              <small>
                {live.length} {live.length === 1 ? "chat" : "chats"}
                {archived ? " · " + archived + " archived" : ""}
              </small>
            </div>
            {live.length ? (
              <div className="group">
                {live.map((c) => (
                  <ChatRow key={c.id} state={state} chat={c} open={actions.open} actions={actions} look="card" />
                ))}
              </div>
            ) : (
              <div className="group">
                <button className="group-row" onClick={() => actions.newChatWith(bot.id)}>
                  <span className="icon-tile">
                    <MessageSquarePlus size={16} />
                  </span>
                  <span className="row-main">
                    <span className="row-title">Start a chat with {bot.name}</span>
                  </span>
                  <ChevronRight size={16} className="row-chevron" />
                </button>
              </div>
            )}
          </section>
        </div>

        <div className="profile-side bot-settings-panel">
          {detail && (detail !== "learning" || canOpenLearning) ? (
            <section className="bot-detail" aria-labelledby="bot-detail-title">
              <button type="button" className="link-button bot-detail-back" onClick={() => openDetail(undefined)}>
                <ArrowLeft size={15} aria-hidden="true" />
                Settings
              </button>
              <h2 id="bot-detail-title" className="bot-detail-title">{DETAIL_TITLES[detail]}</h2>
              {detail === "model" && (
                <>
                  <section className="profile-card">
                    <p className="muted">The default for new chats with {bot.name}.</p>
                    <ModelPicker
                      key={bot.id}
                      scope="bot"
                      id={bot.id}
                      value={bot.model}
                      speedSettings={!state.remote?.using || state.remote.using.capabilities.includes("fast-mode-v1") ? { value: bot.fastMode, inherited: state.settings.fastMode } : undefined}
                      inherited={state.settings.model}
                      bot={bot}
                      hostId={listHost(state, bot.hostId)}
                      openProviders={openProviderSettings}
                    />
                  </section>
                  {(!state.remote?.using || state.remote.using.capabilities.includes("model-failover-v1")) && (
                    <section className="profile-card">
                      <h3>Backup model</h3>
                      <p className="muted">This bot&apos;s own backup, used before the Backup model in Settings › General when its model can&apos;t answer.</p>
                      <ModelPicker
                        key={bot.id + "-backup"}
                        scope="botBackup"
                        id={bot.id}
                        value={bot.backupModel}
                        inherited={state.settings.backupModel}
                        bot={bot}
                        hostId={listHost(state, bot.hostId)}
                        openProviders={openProviderSettings}
                      />
                    </section>
                  )}
                </>
              )}
              {detail === "voice" && (
                <BotVoiceCard
                  bot={bot}
                  showVoiceContext={!memberTeam(state) && !state.remote?.using?.member && (!state.remote?.using || state.remote.using.capabilities.includes("bot-voice-context-v1"))}
                />
              )}
              {(detail === "look" || detail === "instructions") && (
            <section className="profile-card profile-edit">
              <div className="sectionhead">
                <h2>Profile</h2>
                <button
                  type="button"
                  className="link-button"
                  aria-haspopup="dialog"
                  onClick={() => setEditAvatar(true)}
                >
                  <Pencil size={14} />
                  Bot Studio
                </button>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void save();
                }}
              >
                {editAvatar && (
                  // Bot Studio saves the look straight to the bot; the profile fields keep their own Save.
                  <BotStudio
                    generator={avatarHost(state.remote, bot.hostId)}
                    downloads={!state.remote?.using || state.remote?.using.capabilities.includes("downloadable-faces-v1")}
                    value={look}
                    characters={availableHeads(state.remote)}
                    saving={avatarSaving}
                    cancel={() => setEditAvatar(false)}
                    save={async (v) => {
                      setAvatarSaving(true);
                      try {
                        await window.botkins.updateBot(bot.id, { look: v });
                        setLook(v);
                        setEditAvatar(false);
                      } catch (e) {
                        actions.fail(e);
                      } finally {
                        setAvatarSaving(false);
                      }
                    }}
                  />
                )}
                <div className="profile-pair">
                  <label>
                    Name
                    <input required maxLength={48} {...field("name")} />
                  </label>
                  <label>
                    Role
                    <input required maxLength={90} {...field("role")} />
                  </label>
                </div>
                <label>
                  About
                  <textarea
                    rows={2}
                    maxLength={240}
                    placeholder="A line about what this bot is for"
                    {...field("summary")}
                  />
                </label>
                <label>
                  Instructions
                  <textarea rows={6} required maxLength={30000} {...field("instructions")} />
                </label>
                <div className="profile-bubble-field">
                  <div className="profile-bubble-head">
                    <span>Message bubble color</span>
                    <small>Used when Agent messages are set to Bubbles in Appearance.</small>
                  </div>
                  <div className="bubble-swatches">
                    <button
                      type="button"
                      className={"bubble-default-btn" + (!draft.bubbleColor ? " on" : "")}
                      aria-pressed={!draft.bubbleColor}
                      onClick={() => {
                        setSaved(false);
                        setDraft((d) => ({ ...d, bubbleColor: "" }));
                      }}
                    >
                      Default
                    </button>
                    {AGENT_BUBBLE_SWATCHES.map((swatch) => {
                      const on = draft.bubbleColor.toLowerCase() === swatch.hex.toLowerCase();
                      return (
                        <button
                          key={swatch.hex}
                          type="button"
                          className={"bubble-swatch" + (on ? " on" : "")}
                          title={swatch.name}
                          aria-label={swatch.name}
                          aria-pressed={on}
                          style={{ background: swatch.hex }}
                          onClick={() => {
                            setSaved(false);
                            setCustomBubbleHex(swatch.hex);
                            setDraft((d) => ({ ...d, bubbleColor: swatch.hex }));
                          }}
                        />
                      );
                    })}
                    <input
                      type="color"
                      aria-label="Custom message bubble color"
                      className="set-color"
                      value={draft.bubbleColor || customBubbleHex}
                      onChange={(e) => {
                        setSaved(false);
                        setCustomBubbleHex(e.target.value);
                        setDraft((d) => ({ ...d, bubbleColor: e.target.value }));
                      }}
                    />
                    {draft.bubbleColor && (
                      <span
                        className="profile-bubble-chip"
                        style={{ background: draft.bubbleColor, color: inkOn(draft.bubbleColor) }}
                      >
                        {draft.bubbleColor.toUpperCase()}
                      </span>
                    )}
                  </div>
                </div>
                <div className="profile-save">
                  <button className="btn primary" disabled={!dirty || !valid || saving}>
                    {saving ? "Saving…" : "Save"}
                  </button>
                  {dirty && (
                    <button
                      type="button"
                      className="btn soft"
                      onClick={() => {
                        setDraft(initial);
                        setCustomBubbleHex(bot.bubbleColor || AGENT_BUBBLE_SWATCHES[1].hex);
                        setLook(lookOf(bot));
                        setEditAvatar(false);
                      }}
                    >
                      Discard
                    </button>
                  )}
                  <small role="status">{saved && !dirty ? "Saved" : ""}</small>
                </div>
              </form>
            </section>
              )}
              {detail === "vault" && <BotCredentials bot={bot} />}
              {detail === "memory" && (
                <section className="profile-card">
                  <BotMemory bot={bot} state={state} />
                </section>
              )}
              {detail === "files" && (
                <section className="profile-card">
                  <BotProfileFiles key={bot.id} bot={bot} personalities={hasPersonalities} />
                </section>
              )}
              {detail === "apps" && <BotApps state={state} bot={bot} openTools={() => openDetail("tools")} />}
              {detail === "routines" && routines && <BotRoutines state={state} bot={bot} open={routines} />}
              {detail === "proactive" && <BotProactive state={state} bot={bot} setUpNow={proactiveSetup} openUpkeepLimit={openUpkeepLimit} />}
              {detail === "access" && <BotAccess state={state} bot={bot} />}
              {detail === "tools" && (
                <section className="profile-card">
                  <BotTools bot={bot} supported={!state.remote?.using || state.remote.using.capabilities.includes("tool-policy-v1")} />
                </section>
              )}
              {detail === "learning" && canOpenLearning && <BotLearning state={state} bot={bot} openChat={actions.open} focusUpkeepLimit={focusLimit} />}
            </section>
          ) : (
            <BotSettingsRows state={state} bot={bot} panels={panels} open={openDetail} />
          )}
          {/* The rest of what the bot's ⋯ menu does, as rows, as on the phone's bot page. */}
          <section className="page-section profile-manage" aria-labelledby="bot-manage-title">
            <h2 id="bot-manage-title" className="group-label">
              Manage
            </h2>
            <div className="group">
              <button className="group-row" onClick={() => act(window.botkins.setBotFlags(bot.id, { pinned: !bot.pinned }))}>
                {bot.pinned ? <PinOff size={16} /> : <Pin size={16} />}
                <span className="row-main">{bot.pinned ? "Unpin" : "Pin"}</span>
              </button>
              {!primary && (
                <button className="group-row" onClick={() => act(window.botkins.makePrimary(bot.id))}>
                  <Star size={16} />
                  <span className="row-main">Make primary</span>
                </button>
              )}
              <button
                className="group-row"
                onClick={() => act(window.botkins.duplicateBot(bot.id).then((id) => actions.botPage(id)))}
              >
                <Copy size={16} />
                <span className="row-main">Duplicate</span>
              </button>
              <button
                className="group-row"
                onClick={() =>
                  act(
                    window.botkins.saveTemplate(bot.id).then(() => setTemplateNote("Saved as a template. Find it in Create a bot.")),
                  )
                }
              >
                <BookmarkPlus size={16} />
                <span className="row-main">Save as template</span>
              </button>
              <button
                className="group-row"
                onClick={() =>
                  act(
                    window.botkins
                      .exportTemplate({ botId: bot.id })
                      .then((done) => done && setTemplateNote("Template exported. Anyone with Botkins can import it.")),
                  )
                }
              >
                <Download size={16} />
                <span className="row-main">Export template…</span>
              </button>
              <button
                className="group-row"
                disabled={primary && !bot.hidden}
                title={primary && !bot.hidden ? "The primary bot can't be hidden" : undefined}
                onClick={() => act(window.botkins.setBotFlags(bot.id, { hidden: !bot.hidden }))}
              >
                {bot.hidden ? <Eye size={16} /> : <EyeOff size={16} />}
                <span className="row-main">{bot.hidden ? "Show" : "Hide"}</span>
              </button>
              <button
                className="group-row danger"
                disabled={state.bots.length < 2}
                title={state.bots.length < 2 ? "Keep at least one bot" : undefined}
                onClick={() => act(deleteBot(bot, dialogs.ask))}
              >
                <Trash2 size={16} />
                <span className="row-main">Delete…</span>
              </button>
            </div>
          </section>
        </div>
      </div>
      {dialogs.node}
    </div>
  );
}
