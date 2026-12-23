import { useState } from "react";
import { Search } from "lucide-react";
import { Switch } from "glisse";
import type { Bot, State } from "./types";
import { EmptyRow, Group, errorText } from "./SettingsRows";
import { skillOrigin, useSkills } from "./SkillsSettings";
import { serverSummary } from "./McpSettings";
import { botSkillRows } from "../desktop/link/bot-skills.mjs";
import "./integrations.css";

const api = window.botkins;
/** Skills shown before Show all. */
const PEEK = 6;

/** Edit bot › Capabilities: the skills and MCP servers from Settings this bot leaves out. */
export default function BotIntegrations({ state, bot, go }: {
  state: State;
  bot: Bot;
  /** Opens a Settings page. */
  go: (page: "Skills" | "MCP servers") => void;
}) {
  const { list } = useSkills(JSON.stringify(state.skills ?? null));
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [all, setAll] = useState(false);
  const skillsOff = bot.skillsOff ?? [];
  const mcpOff = bot.mcpOff ?? [];
  // What was off when the page opened comes first. A switch flipped now leaves its row where it is.
  const [offFirst] = useState(() => new Set(skillsOff));
  const named = botSkillRows(list?.skills ?? [], bot);
  const originOf = (s: (typeof named)[number]) => (s.learned ? "Learned" : s.market ? "From Marketplace" : s.shared ? skillOrigin(s.shared, list) : "Bot template");
  const rank = (s: (typeof named)[number]) => (offFirst.has(s.name) ? 0 : originOf(s) === "Built in" ? 2 : 1);
  const skills = named.filter((s) => s.enabled).sort((a, b) => rank(a) - rank(b));
  const servers = (state.mcpServers ?? []).filter((s) => s.enabled);
  const hidden = named.length - skills.length + (state.mcpServers ?? []).length - servers.length;
  const q = query.trim().toLowerCase();
  const match = (text: string) => !q || text.toLowerCase().includes(q);
  const save = (patch: { skillsOff?: string[]; mcpOff?: string[] }) => {
    setError("");
    void api.setBotIntegrations(bot.id, patch).catch((e) => setError(errorText(e)));
  };
  const flip = (list: string[], item: string, on: boolean) => (on ? list.filter((x) => x !== item) : [...new Set([...list, item])]);
  const found = skills.filter((s) => match(s.name + " " + s.description));
  // One that is off is never behind Show all.
  const shownSkills = all || q ? found : found.filter((s, i) => i < PEEK || skillsOff.includes(s.name));
  const shownServers = servers.filter((s) => match(s.name + " " + serverSummary(s)));
  const manage = (page: "Skills" | "MCP servers", label: string) => <button type="button" className="set-link" aria-label={label} onClick={() => go(page)}>Manage</button>;
  return (
    <>
      {skills.length + servers.length > 8 && (
        <label className="int-filter">
          <Search size={15} aria-hidden="true" />
          <input type="search" aria-label="Filter skills and servers" placeholder="Filter" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      )}
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}
      {q && !found.length && !shownServers.length && <p className="set-foot" role="status">Nothing matches “{query.trim()}”.</p>}
      {(!q || found.length > 0) && (
        <Group title="Skills" aside={manage("Skills", "Manage skills")}>
          {!list ? (
            <EmptyRow>Loading…</EmptyRow>
          ) : !skills.length ? (
            <EmptyRow>No skills are on in Settings.</EmptyRow>
          ) : (
            shownSkills.map((s) => {
              const origin = originOf(s);
              return (
                <div className="set-row int-item compact" key={s.name}>
                  <div className="set-label">
                    <span className="int-title">
                      <span className="set-name">{s.name}</span>
                      {origin !== "Built in" && <span className="int-origin">{origin}</span>}
                    </span>
                    {s.description && <small className="int-line" title={s.description}>{s.description}</small>}
                  </div>
                  <div className="set-control">
                    <Switch
                      aria-label={"Skill " + s.name}
                      checked={!skillsOff.includes(s.name)}
                      onCheckedChange={(on) => save({ skillsOff: flip(skillsOff, s.name, on) })}
                    />
                  </div>
                </div>
              );
            })
          )}
          {shownSkills.length < found.length && (
            <button type="button" className="set-row set-row-link" onClick={() => setAll(true)}>
              <span className="set-label">Show all {found.length}</span>
            </button>
          )}
        </Group>
      )}
      {(!q || shownServers.length > 0) && (
        <Group title="MCP servers" aside={state.mcpServers?.length ? manage("MCP servers", "Manage MCP servers") : undefined}>
          {!servers.length ? (
            state.mcpServers?.length
              ? <EmptyRow>No MCP servers are on in Settings.</EmptyRow>
              : <EmptyRow action={<button type="button" className="set-button" aria-label="Add an MCP server" onClick={() => go("MCP servers")}>Add</button>}>No MCP servers yet.</EmptyRow>
          ) : (
            shownServers.map((s) => (
              <div className="set-row int-item compact" key={s.id}>
                <div className="set-label">
                  <span className="int-title">
                    <span className="set-name">{s.name}</span>
                    {s.backgroundSync === "deny" && <span className="int-origin">Interactive only</span>}
                  </span>
                  <small className="int-mono int-line" title={serverSummary(s)}>
                    {serverSummary(s)}
                  </small>
                </div>
                <div className="set-control">
                  <Switch
                    aria-label={"MCP server " + s.name}
                    checked={!mcpOff.includes(s.id)}
                    onCheckedChange={(on) => save({ mcpOff: flip(mcpOff, s.id, on) })}
                  />
                </div>
              </div>
            ))
          )}
        </Group>
      )}
      {hidden > 0 && (
        <p className="set-foot">
          {hidden === 1 ? "1 more is" : hidden + " more are"} switched off in Settings for every bot.
        </p>
      )}
    </>
  );
}
