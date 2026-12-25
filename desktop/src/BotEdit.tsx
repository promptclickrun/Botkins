// Edit bot (Botkins Face spec page 34): character, name and role, personality, voice, instructions,
// intelligence, memory, capabilities and access, each one row deep. The groups and their order are in
// shared/botSpace.ts; who sees a row is decided here, by the same rules as the computer's.
import { useEffect, useState, type ReactNode } from "react";
import {
  AudioLines, Bell, BellOff, BookmarkPlus, Brain, BrainCircuit, CalendarClock, Copy, Download, Eye, EyeOff, FileText, FolderKanban, IdCard, KeyRound,
  Palette, Pin, PinOff, Puzzle, ScrollText, SlidersHorizontal, SmilePlus, Sparkles, Star, Trash2, TrendingUp, Users, type LucideIcon,
} from "lucide-react";
import { Switch } from "glisse";
import { BotAvatar } from "./Avatar";
import { BotStudio, StudioLeft } from "./BotStudio";
import type { Draft } from "./shared/botStudio";
import { avatarHost } from "./GenerateAvatar";
import { lookFor, lookOf } from "./botkins";
import { AGENT_BUBBLE_SWATCHES, inkOn } from "./themes";
import ModelPicker from "./ModelPicker";
import { listHost, modelName, openProviderSettings } from "./providers";
import { deleteBot, useAsk, type PageActions } from "./Pages";
import { BotRoutines, routineItems } from "./Routines";
import BotAccess from "./BotAccess";
import BotProactive, { proactiveWord, showsProactive } from "./BotProactive";
import BotLearning, { hasLearning, remoteHostFor } from "./BotLearning";
import BotVoiceCard from "./BotVoiceCard";
import BotCredentials from "./BotCredentials";
import BotIntegrations from "./BotIntegrations";
import BotMemory from "./BotMemory";
import BotProfileFiles from "./BotProfileFiles";
import BotTools from "./BotTools";
import { grantSummary } from "./access";
import { memberTeam, teamCan } from "./teamAccess";
import { counted, type BotDetail } from "./botPageModel";
import { botVoiceSummary } from "./botVoice";
import { EDIT_GROUPS, EDIT_MORE, EDIT_TITLES, type EditRow } from "./shared/botSpace";
import { FaceRow } from "./face/FaceRow";
import type { BotLook, Bot, Catalog, State } from "./types";
import { More, errorText } from "./SettingsRows";
import "./integrations.css";
import "./agents.css";
import "./botpage.css";

/** The detail each row opens. Teamwork and Notifications are switches on their own rows. */
const DETAIL_OF: Partial<Record<EditRow, BotDetail>> = {
  look: "look", identity: "identity", personality: "personality", voice: "voice", instructions: "instructions",
  intelligence: "model", memory: "memory", files: "files", learning: "learning",
  capabilities: "apps", flows: "routines", proactive: "proactive", loading: "tools",
  access: "access", vault: "vault",
};
const ICONS: Record<EditRow, LucideIcon> = {
  look: Palette, identity: IdCard, personality: SmilePlus, voice: AudioLines, instructions: ScrollText,
  intelligence: BrainCircuit, memory: Brain, files: FileText, learning: TrendingUp,
  capabilities: Puzzle, flows: CalendarClock, proactive: Sparkles, loading: SlidersHorizontal,
  access: FolderKanban, vault: KeyRound, teamwork: Users, notifications: Bell,
};
export const detailTitle = (detail: BotDetail) => EDIT_TITLES[(Object.keys(DETAIL_OF) as EditRow[]).find((row) => DETAIL_OF[row] === detail)!];

/** What this person may change on this bot, and what its computer can do. */
function editRights(state: State, bot: Bot) {
  const owner = !memberTeam(state) && !state.remote?.using?.member && !bot.hostMember;
  const using = state.remote?.using;
  const host = remoteHostFor(state, bot);
  const files = owner && (host === undefined || !!host?.capabilities?.includes("bot-profile-files-v1"));
  return {
    owner, manages: teamCan(state, "agents", "manage"), files,
    personalities: host === undefined || !!host?.capabilities?.includes("personalities-v1"),
    learning: owner && hasLearning(state, bot),
    toolPolicy: !using || using.capabilities.includes("tool-policy-v1"),
    failover: !using || using.capabilities.includes("model-failover-v1"),
    voiceContext: owner && (!using || using.capabilities.includes("bot-voice-context-v1")),
  };
}

/** Whether a detail asked for by a link or an older Settings name is this person's to open. */
export function canOpenDetail(state: State, bot: Bot, detail: BotDetail, routines = true): boolean {
  const may = editRights(state, bot);
  switch (detail) {
    case "look": case "identity": case "voice": case "instructions": return may.manages;
    case "personality": return may.files && may.personalities;
    case "files": return may.files;
    case "vault": case "apps": case "tools": return may.owner;
    case "learning": return may.learning;
    case "proactive": return showsProactive(state, bot);
    case "routines": return routines;
    default: return true;
  }
}

type Routines = (target: { id?: string; botId?: string; create?: boolean }) => void;

/** Edit bot's rows, then what can be done with the bot as a whole. */
export function BotEdit({ state, bot, actions, open, removed }: {
  state: State;
  bot: Bot;
  actions: PageActions;
  open: (detail: BotDetail) => void;
  /** After Delete. */
  removed: () => void;
}) {
  const dialogs = useAsk();
  const [note, setNote] = useState("");
  const may = editRights(state, bot);
  const primary = state.bots[0]?.id === bot.id;
  const muted = state.settings.notifications?.mutedBots?.includes(bot.id) ?? false;
  const off = (bot.skillsOff?.length ?? 0) + (bot.mcpOff?.length ?? 0);
  const flows = routineItems(state, bot.id).length;
  const values: Partial<Record<EditRow, string>> = {
    identity: bot.role,
    instructions: bot.instructions.split("\n").find((line) => line.trim())?.trim() || "None yet",
    voice: botVoiceSummary(bot.voice, undefined),
    intelligence: bot.model ? modelName(bot.model) : "Global default",
    capabilities: off ? off + " off" : "All on",
    flows: flows ? counted(flows, "flow") : "None",
    proactive: proactiveWord(state, bot),
    loading: may.toolPolicy ? undefined : "Update the computer",
    learning: bot.learning?.on === false ? "Off" : "On",
    access: grantSummary(state, bot),
  };
  const act = (work: Promise<unknown>) => void work.catch(actions.fail);
  const flags = (next: Parameters<typeof window.botkins.setBotFlags>[1]) => act(window.botkins.setBotFlags(bot.id, next));
  const manage: ReactNode[] = [
    <FaceRow key="pin" icon={bot.pinned ? <PinOff size={20} /> : <Pin size={20} />} title={bot.pinned ? "Unpin" : "Pin"} onClick={() => flags({ pinned: !bot.pinned })} />,
    !primary && may.manages && <FaceRow key="primary" icon={<Star size={20} />} title="Make primary" sub="First on Home" onClick={() => act(window.botkins.makePrimary(bot.id))} />,
    <FaceRow key="hide" icon={bot.hidden ? <Eye size={20} /> : <EyeOff size={20} />} title={bot.hidden ? "Show" : "Hide"} sub={primary && !bot.hidden ? "The primary bot can’t be hidden" : undefined} disabled={primary && !bot.hidden} onClick={() => flags({ hidden: !bot.hidden })} />,
    teamCan(state, "agents", "create") && <FaceRow key="copy" icon={<Copy size={20} />} title="Duplicate" onClick={() => act(window.botkins.duplicateBot(bot.id).then((id) => actions.botPage(id)))} />,
    may.owner && <FaceRow key="template" icon={<BookmarkPlus size={20} />} title="Save as template" onClick={() => act(window.botkins.saveTemplate(bot.id).then(() => setNote("Saved as a template. Find it in Create a bot.")))} />,
    may.owner && <FaceRow key="export" icon={<Download size={20} />} title="Export template…" onClick={() => act(window.botkins.exportTemplate({ botId: bot.id }).then((done) => done && setNote("Template exported. Anyone with Botkins can import it.")))} />,
    teamCan(state, "agents", "delete") && <FaceRow key="delete" danger icon={<Trash2 size={20} />} title="Delete…" sub={state.bots.length < 2 ? "Keep at least one bot" : undefined} disabled={state.bots.length < 2} onClick={() => act(deleteBot(bot, dialogs.ask, state).then((gone) => gone && removed()))} />,
  ];
  const draw = (row: EditRow): ReactNode[] => {
    const Icon = ICONS[row];
    if (row === "notifications") return [
      <label key={row} className="face-row bot-row-switch">
        <span className="face-row-icon" aria-hidden="true">{muted ? <BellOff size={20} /> : <Bell size={20} />}</span>
        <span className="face-row-main"><strong>Notifications</strong><small>{muted ? "Replies and flows are quiet" : "Approvals and @mentions always come through"}</small></span>
        <Switch
          aria-label={"Notifications from " + bot.name}
          checked={!muted}
          onCheckedChange={(on) => {
            const list = new Set(state.settings.notifications?.mutedBots ?? []);
            if (on) list.delete(bot.id);
            else list.add(bot.id);
            act(window.botkins.setPreferences({ notifications: { ...state.settings.notifications, mutedBots: [...list] } }));
          }}
        />
      </label>,
    ];
    if (row === "teamwork") {
      if (!may.owner) return [];
      // Off for every bot is changed in one place, so the row goes there.
      if (state.settings.teamwork === false) return [<FaceRow key={row} icon={<Icon size={20} />} title={EDIT_TITLES[row]} sub="Off for every bot in Settings › Teamwork" onClick={() => openSettings("Teamwork")} chevron />];
      return [
        <label key={row} className="face-row bot-row-switch">
          <span className="face-row-icon" aria-hidden="true"><Icon size={20} /></span>
          <span className="face-row-main"><strong>{EDIT_TITLES[row]}</strong><small>Can ask other bots for help, and be asked</small></span>
          <Switch aria-label={"Teamwork for " + bot.name} checked={bot.teamwork !== false} onCheckedChange={(teamwork) => flags({ teamwork })} />
        </label>,
      ];
    }
    const detail = DETAIL_OF[row];
    if (!detail || !canOpenDetail(state, bot, detail)) return [];
    return [<FaceRow key={row} icon={<Icon size={20} />} title={EDIT_TITLES[row]} value={values[row]} onClick={() => open(detail)} chevron />];
  };
  const more = EDIT_MORE.flatMap(draw);
  return (
    <div className="bot-edit">
      {EDIT_GROUPS.map((group) => {
        const rows = group.rows.flatMap(draw);
        return rows.length > 0 && (
          <section key={group.title} className="bot-space-group" aria-label={group.title}>
            <h2>{group.title}</h2>
            {rows}
          </section>
        );
      })}
      <section className="bot-space-group" aria-label="This bot">
        <h2>This bot</h2>
        {manage}
        {note && <p className="bot-space-quiet" role="status">{note}</p>}
      </section>
      {more.length > 0 && <More><div className="bot-space-group">{more}</div></More>}
      {dialogs.node}
    </div>
  );
}

const openSettings = (page: string) => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: page }));

/** One row of Edit bot, open. */
export function BotEditDetail({ state, bot, actions, detail, proactiveSetup, routines }: {
  state: State;
  bot: Bot;
  actions: PageActions;
  detail: BotDetail;
  proactiveSetup?: boolean;
  routines?: Routines;
}) {
  const may = editRights(state, bot);
  const using = state.remote?.using;
  return (
    <div className="bot-profile bot-edit-detail face-parts" data-detail={detail}>
      {detail === "model" && (
        <>
          <section className="profile-card">
            <ModelPicker
              key={bot.id}
              scope="bot"
              id={bot.id}
              value={bot.model}
              speedSettings={!using || using.capabilities.includes("fast-mode-v1") ? { value: bot.fastMode, inherited: state.settings.fastMode } : undefined}
              inherited={state.settings.model}
              bot={bot}
              hostId={listHost(state, bot.hostId)}
              openProviders={openProviderSettings}
            />
          </section>
          {may.failover && (
            <More label="Backup model" value={bot.backupModel ? modelName(bot.backupModel) : "Same as Settings"}>
              <p className="muted">Used when this bot’s model can’t answer.</p>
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
            </More>
          )}
        </>
      )}
      {detail === "voice" && <BotVoiceCard bot={bot} showVoiceContext={may.voiceContext} />}
      {(detail === "look" || detail === "identity" || detail === "instructions") && <BotFields key={bot.id + detail} state={state} bot={bot} part={detail} fail={actions.fail} />}
      {detail === "vault" && <BotCredentials bot={bot} />}
      {detail === "memory" && <section className="profile-card"><BotMemory bot={bot} state={state} /></section>}
      {(detail === "files" || detail === "personality") && (
        <section className="profile-card">
          <BotProfileFiles key={bot.id + detail} bot={bot} personality={detail === "personality"} />
        </section>
      )}
      {detail === "apps" && <BotApps key={bot.id} state={state} bot={bot} />}
      {detail === "routines" && routines && <BotRoutines state={state} bot={bot} open={routines} />}
      {detail === "proactive" && <BotProactive state={state} bot={bot} setUpNow={proactiveSetup} />}
      {detail === "access" && <BotAccess state={state} bot={bot} />}
      {detail === "tools" && <section className="profile-card"><BotTools bot={bot} supported={may.toolPolicy} /></section>}
      {detail === "learning" && <BotLearning state={state} bot={bot} openChat={actions.open} />}
    </div>
  );
}

const FIELDS = { look: ["bubbleColor"], identity: ["name", "role", "summary"], instructions: ["instructions"] } as const;
type Field = (typeof FIELDS)[keyof typeof FIELDS][number];

/** The bot's own words and colors. Each part saves only its own fields, so two parts never overwrite each other. */
function BotFields({ state, bot, part, fail }: { state: State; bot: Bot; part: keyof typeof FIELDS; fail: (e: unknown) => void }) {
  const initial: Record<Field, string> = { name: bot.name, role: bot.role, summary: bot.summary ?? "", instructions: bot.instructions, bubbleColor: bot.bubbleColor ?? "" };
  const [draft, setDraft] = useState(initial);
  const [customBubbleHex, setCustomBubbleHex] = useState(bot.bubbleColor || AGENT_BUBBLE_SWATCHES[1].hex);
  const [studio, setStudio] = useState(false);
  // A look left in Bot Studio without Save.
  const [left, setLeft] = useState<Draft<BotLook>>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const bubbles = document.documentElement.dataset.agentMessages === "bubbles";
  const changed = (FIELDS[part] as readonly Field[]).filter((k) => draft[k].trim() !== initial[k].trim());
  const dirty = changed.length > 0;
  const valid = changed.every((k) => k === "summary" || k === "bubbleColor" || draft[k].trim());
  const field = (k: Field) => ({
    value: draft[k],
    onChange: (e: { target: { value: string } }) => {
      setSaved(false);
      setDraft((d) => ({ ...d, [k]: e.target.value }));
    },
  });
  // A change made on the phone shows here, except in a field being edited.
  useEffect(() => {
    if (!dirty) setDraft(initial);
  }, [bot.name, bot.role, bot.summary, bot.instructions, bot.bubbleColor]);
  async function update(data: Parameters<typeof window.botkins.updateBot>[1]) {
    setSaving(true);
    try {
      await window.botkins.updateBot(bot.id, data);
      setSaved(true);
      return true;
    } catch (e) {
      fail(e);
      return false;
    } finally {
      setSaving(false);
    }
  }
  return (
    <form
      className="profile-card profile-edit"
      onSubmit={(e) => {
        e.preventDefault();
        void update(Object.fromEntries(changed.map((k) => [k, draft[k].trim() || (k === "bubbleColor" ? null : "")])));
      }}
    >
      {part === "look" && (
        <>
          <button type="button" className="bot-look" aria-haspopup="dialog" aria-label="Change character and palette" onClick={() => { setLeft(undefined); setStudio(true); }}>
            <BotAvatar look={lookOf(bot)} size={132} />
            <span>Change</span>
          </button>
          {studio && (
            <BotStudio
              generator={avatarHost(state.remote, bot.hostId)}
              downloads={!state.remote?.using || state.remote.using.capabilities.includes("downloadable-faces-v1")}
              value={lookOf(bot)}
              restored={left}
              saving={saving}
              cancel={(draft) => { setLeft(draft); setStudio(false); }}
              save={(look) => void update({ look: lookFor((state.remote?.unified ? state.remote.unifiedHosts?.find((h) => h.id === bot.hostId) : state.remote?.using)?.capabilities, look) }).then((done) => { if (done) { setLeft(undefined); setStudio(false); } })}
            />
          )}
          {left && !studio && <StudioLeft undo={() => setStudio(true)} />}
          <div className="profile-bubble-field">
            <div className="profile-bubble-head">
              <span>Message bubble color</span>
              {!bubbles && <small>Shows when Bot replies is Bubbles, in Settings › Appearance.</small>}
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
        </>
      )}
      {part === "identity" && (
        <>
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
            <textarea rows={2} maxLength={240} placeholder="A line about what this bot is for" {...field("summary")} />
          </label>
        </>
      )}
      {part === "instructions" && (
        <label>
          What {bot.name} should do, and how
          <textarea rows={16} required maxLength={30000} {...field("instructions")} />
        </label>
      )}
      <div className="profile-save">
        {(dirty || saving) && <button className="btn primary" disabled={!valid || saving}>{saving ? "Saving…" : "Save"}</button>}
        {dirty && !saving && <button type="button" className="btn soft" onClick={() => setDraft(initial)}>Discard</button>}
        <small role="status">{saved && !dirty ? "Saved" : ""}</small>
      </div>
    </form>
  );
}

/** The skills and MCP servers this bot leaves out, and what its harness sees of them. */
function BotApps({ state, bot }: { state: State; bot: Bot }) {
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
      <BotIntegrations state={state} bot={bot} go={openSettings} />
      <section className="set-group">
        <div className="set-card">
          <div className="set-row">
            <div className="set-label">
              <span className="set-name">What {bot.name} can use now</span>
              <small>Plugins, MCP servers, skills, commands and tools.</small>
            </div>
            <div className="set-control">
              <button type="button" className="set-button" aria-label={"Show what " + bot.name + " can use now"} disabled={busy} onClick={() => void inspect()}>
                {busy ? "Working…" : "Show"}
              </button>
            </div>
          </div>
          {catalog && (
            <div className="set-row stacked inventory">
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
        </div>
        {error && (
          <p className="set-status error-text" role="alert">
            {error}
          </p>
        )}
      </section>
    </section>
  );
}
