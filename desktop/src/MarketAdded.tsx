import { useEffect, useMemo, useRef, useState } from "react";
import { AppWindow, Bot as BotIcon, BookOpen, ChevronDown, Loader2, Puzzle, Workflow as FlowIcon, type LucideIcon } from "lucide-react";
import { Switch } from "glisse";
import { openBotPage } from "./access";
import { parseScopedBotId } from "./botRowOrder";
import { InstallBotsPicker, resolveInstallTarget, validInstallBots, type InstallBotsSelection } from "./InstallBotsPicker";
import { useAsk } from "./Pages";
import { ADDON_KINDS, addonsOf, needsPerson, type Addon, type AddonCheck, type AddonKind } from "./shared/addons";
import { errorText, Group, Sheet } from "./SettingsRows";
import { memberTeam, teamCan } from "./teamAccess";
import type { InstallBotsScope, InstalledPlugin, SkillInfo, State } from "./types";

const api = window.botkins;
const ICONS: Record<AddonKind, LucideIcon> = { bot: BotIcon, skill: BookOpen, app: AppWindow, plugin: Puzzle, flow: FlowIcon };
const openSettings = (tab: string) => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: tab }));
/** Opens a flow on the Flows page (app.tsx). */
export const openFlow = (id: string) => window.dispatchEvent(new CustomEvent("botkins-open-flow", { detail: id }));

/** What the plugin page does for a plugin: its review and questions are the same from here. */
export type PluginActions = {
  open: (plugin: InstalledPlugin) => void;
  enable: (plugin: InstalledPlugin, on: boolean) => Promise<void>;
  bots: (plugin: InstalledPlugin, bots: InstallBotsScope) => Promise<void>;
  remove: (plugin: InstalledPlugin) => Promise<void>;
};

const bare = (id: string) => parseScopedBotId(id)?.rawId ?? id;

/** Marketplace › Added: what was added, who gets it, how it stands, and the one step that fixes it. */
export default function MarketAdded({ state, plugins, pluginActions, openSkill, refreshed, browse }: {
  state: State; plugins: InstalledPlugin[]; pluginActions: PluginActions; openSkill: (name: string) => void; refreshed: number; browse: () => void;
}) {
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [checks, setChecks] = useState<Record<string, AddonCheck | undefined>>({});
  const [kind, setKind] = useState<AddonKind>();
  const [open, setOpen] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState<Addon>();
  // The newest sign-in for each server. An older one that ends late says nothing.
  const attempts = useRef<Record<string, number>>({});
  const dialogs = useAsk();
  const canSkills = teamCan(state, "skills", "read");
  const host = state.remote?.unified ? state.remote.settingsHost ?? "local" : undefined;
  useEffect(() => {
    if (!canSkills) return setSkills([]);
    let live = true;
    void api.skills().then((answer) => { if (live) setSkills(answer.skills); }, (e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [canSkills, host, refreshed, state.skills]);
  const flows = useMemo(() => (state.workflows ?? []).filter((flow) => !host || ((flow as { hostId?: string }).hostId ?? "local") === host), [state.workflows, host]);
  const items = useMemo(() => addonsOf({
    bots: state.bots.map((bot) => ({ ...bot, rawId: bare(bot.id) })), servers: state.mcpServers, plugins, flows, checks,
    // Botkins' own skills were not added by anyone. Settings › Skills lists them.
    skills: skills.filter((skill) => skill.origin !== "built-in"),
  }), [state.bots, state.mcpServers, plugins, flows, skills, checks]);
  const shown = items.filter((item) => !kind || item.kind === kind);
  const waiting = shown.filter(needsPerson);
  const rest = shown.filter((item) => !needsPerson(item));

  async function act(item: Addon, work: () => Promise<unknown>, done?: string) {
    setBusy(item.key); setError(""); setNote("");
    try {
      await work();
      if (done) setNote(done);
    } catch (e) {
      setError(item.name + ": " + errorText(e));
    } finally {
      setBusy(undefined);
    }
  }
  async function signIn(item: Addon, serverId: string) {
    const attempt = attempts.current[serverId] = (attempts.current[serverId] ?? 0) + 1;
    const newest = () => attempts.current[serverId] === attempt;
    setChecks((all) => ({ ...all, [serverId]: undefined }));
    setError(""); setNote("");
    // A sign-in page that was closed still counts as waiting: end it, then open a new one.
    if (item.fix?.kind === "waiting") await api.cancelMcpSignIn(serverId).catch(() => false);
    try {
      await api.signInMcpServer(serverId);
      if (newest()) setNote("Signed in to " + item.name + ".");
    } catch (e) {
      if (!newest()) return;
      const text = errorText(e);
      if (item.kind === "plugin") setError(item.name + ": " + text);
      else setChecks((all) => ({ ...all, [serverId]: { error: text, signIn: true } }));
    }
  }
  async function check(item: Addon) {
    await act(item, async () => {
      const answer = await api.testMcpServer(item.id).then(
        (result): AddonCheck => (result.status === "connected" ? { tools: result.tools.length } : { error: result.status }),
        (e): AddonCheck => ({ error: errorText(e) }),
      );
      setChecks((all) => ({ ...all, [item.id]: answer }));
    });
  }
  const plugin = (item: Addon) => plugins.find((entry) => entry.id === item.id)!;
  function change(item: Addon) {
    if (item.kind === "bot") openBotPage(item.id);
    else if (item.kind === "skill") openSkill(item.id);
    else if (item.kind === "app") openSettings("MCP servers");
    else if (item.kind === "plugin") pluginActions.open(plugin(item));
    else openFlow(item.id);
  }
  function fix(item: Addon) {
    const step = item.fix!;
    if ((step.kind === "sign-in" || step.kind === "waiting") && step.serverId) return void signIn(item, step.serverId);
    if (step.kind === "check") return void check(item);
    change(item);
  }
  function toggle(item: Addon, on: boolean) {
    if (item.kind === "plugin") return void act(item, () => pluginActions.enable(plugin(item), on));
    void act(item, async () => {
      if (item.kind === "skill") {
        await api.setSkillEnabled(item.id, on);
        setSkills((all) => all.map((skill) => (skill.name === item.id ? { ...skill, enabled: on } : skill)));
      } else if (item.kind === "app") await api.setMcpServerEnabled(item.id, on);
      else await (on ? api.workflowResume(item.id) : api.workflowPause(item.id));
    }, item.name + (on ? " is on." : " is off."));
  }
  async function remove(item: Addon) {
    if (item.kind === "plugin") return pluginActions.remove(plugin(item));
    if (!(await dialogs.ask({ title: "Remove " + item.name + "?", body: item.remove + " This can't be undone.", confirm: "Remove", danger: true }))) return;
    await act(item, async () => {
      if (item.kind === "skill") {
        await api.removeSkill(item.id);
        setSkills((all) => all.filter((skill) => skill.name !== item.id));
      } else if (item.kind === "app") await api.removeMcpServer(item.id);
      else await api.workflowDelete(item.id);
      setOpen(undefined);
    }, "Removed " + item.name + ".");
  }
  /** The same switches the bot's own page has. */
  async function give(item: Addon, scope: InstallBotsScope) {
    setChoosing(undefined);
    if (item.kind === "plugin") return pluginActions.bots(plugin(item), scope);
    const key = item.kind === "skill" ? "skillsOff" : "mcpOff";
    await act(item, async () => {
      for (const bot of state.bots) {
        const off = bot[key] ?? [];
        const wanted = scope === "all" || scope.includes(bare(bot.id));
        if (wanted === !off.includes(item.id)) continue;
        await api.updateBot(bot.id, { [key]: wanted ? off.filter((id) => id !== item.id) : [...off, item.id] });
      }
    }, "Changed which bots get " + item.name + ".");
  }
  const allowed = (item: Addon) => {
    const area = ({ bot: "agents", skill: "skills", app: "mcp", plugin: "plugins", flow: "workflows" } as const)[item.kind];
    return { manage: teamCan(state, area, "manage"), remove: teamCan(state, area, "delete") };
  };
  const row = (item: Addon) => {
    const Icon = ICONS[item.kind];
    const can = allowed(item);
    const shut = open !== item.key;
    return <div className="addon" key={item.key} data-tone={item.tone}>
      <div className="addon-line">
        <button type="button" className="addon-main" aria-expanded={!shut} onClick={() => setOpen(shut ? item.key : undefined)}>
          <span className="addon-icon" aria-hidden="true"><Icon size={18} /></span>
          <span className="addon-copy"><strong>{item.name}</strong><small className="addon-state" role={item.tone === "wait" ? "status" : undefined}>
            {item.tone === "wait" ? <Loader2 size={12} className="spin" aria-hidden="true" /> : <i aria-hidden="true" />}{item.state}</small></span>
          <span className="addon-who">{item.who}</span>
          <ChevronDown size={16} aria-hidden="true" className="addon-chevron" />
        </button>
        {item.fix && can.manage && <button type="button" className="set-button primary" disabled={busy === item.key} aria-label={item.fix.label + ": " + item.name} onClick={() => fix(item)}>{item.fix.label}</button>}
      </div>
      {!shut && <div className="addon-more">
        <dl>
          <div><dt>Adds</dt><dd>{item.adds}</dd></div>
          <div><dt>For</dt><dd>{item.who}</dd></div>
          <div><dt>Now</dt><dd>{item.state}</dd></div>
        </dl>
        <div className="addon-actions">
          {item.on !== undefined && can.manage && <label className="addon-switch"><Switch checked={item.on} disabled={busy === item.key} aria-label={item.name} onCheckedChange={(on) => toggle(item, on)} />{item.on ? "On" : "Off"}</label>}
          {item.fix?.kind === "waiting" && item.fix.serverId && <button type="button" className="set-button" onClick={() => void act(item, () => api.cancelMcpSignIn(item.fix!.serverId!))}>Stop waiting</button>}
          {item.kind === "app" && item.on && !item.fix && <button type="button" className="set-button" disabled={busy === item.key} onClick={() => void check(item)}>Check connection</button>}
          {item.kind !== "bot" && item.kind !== "flow" && can.manage && <button type="button" className="set-button" onClick={() => setChoosing(item)}>Choose bots</button>}
          <button type="button" className="set-button" onClick={() => change(item)}>{item.kind === "bot" ? "Open bot" : item.kind === "flow" ? "Open flow" : "Settings"}</button>
          {item.remove && can.remove && <button type="button" className="set-button danger" disabled={busy === item.key} onClick={() => void remove(item)}>Remove</button>}
        </div>
        {item.keep && <p className="set-foot">{item.keep}</p>}
      </div>}
    </div>;
  };
  const kinds = ADDON_KINDS.filter((entry) => items.some((item) => item.kind === entry.id));
  return <div className="market-added">
    {error && <p className="set-status error-text" role="alert">{error}</p>}
    {note && <p className="set-status" role="status">{note}</p>}
    {kinds.length > 1 && <div className="plugin-market-chips" role="group" aria-label="Show">
      <button type="button" className={kind ? "" : "selected"} aria-pressed={!kind} onClick={() => setKind(undefined)}>All</button>
      {kinds.map((entry) => <button type="button" key={entry.id} className={kind === entry.id ? "selected" : ""} aria-pressed={kind === entry.id} onClick={() => setKind(entry.id)}>{entry.label}</button>)}
    </div>}
    {!!waiting.length && <Group title="Needs you">{waiting.map(row)}</Group>}
    {!!rest.length && <Group title={waiting.length ? "Working" : "Added"}>{rest.map(row)}</Group>}
    {!shown.length && <Group><div className="int-empty"><strong>Nothing added yet</strong><p>Bots, skills, apps, plugins and flows you add are listed here.</p><button type="button" className="set-button primary" onClick={browse}>Browse the Marketplace</button></div></Group>}
    {dialogs.node}
    {choosing && <ChooseBots item={choosing} state={state} plugin={choosing.kind === "plugin" ? plugin(choosing) : undefined} close={() => setChoosing(undefined)} save={(scope) => void give(choosing, scope)} />}
  </div>;
}

function ChooseBots({ item, state, plugin, close, save }: { item: Addon; state: State; plugin?: InstalledPlugin; close: () => void; save: (scope: InstallBotsScope) => void }) {
  const target = useMemo(() => {
    const found = resolveInstallTarget(state);
    // Changing an item that is already there needs no newer computer.
    return { ...found, needsUpdate: false, supported: !found.offline };
  }, [state]);
  const [value, setValue] = useState<InstallBotsSelection>(() => {
    if (plugin) return plugin.bots === "all" ? "all" : [...plugin.bots];
    const key = item.kind === "skill" ? "skillsOff" : "mcpOff";
    const given = state.bots.filter((bot) => !bot[key]?.includes(item.id));
    return given.length === state.bots.length && target.allowAll ? "all" : given.map((bot) => bare(bot.id));
  });
  const chosen = validInstallBots(value, target);
  return <Sheet title={"Who gets " + item.name} close={close} submit={() => chosen && save(chosen)} footer={<>
    <button type="button" className="set-button" onClick={close}>Cancel</button><button type="submit" className="set-button primary" disabled={!chosen}>Save</button>
  </>}>
    <InstallBotsPicker target={target} value={value} onChange={setValue} />
    <p className="set-foot">To stop every bot using it, turn it off instead.</p>
  </Sheet>;
}

/** Whether this person may see the list at all: a member sees only what their role opens. */
export const addedAllowed = (state: State) => !memberTeam(state) || (["agents", "skills", "mcp", "plugins", "workflows"] as const).some((area) => teamCan(state, area));
