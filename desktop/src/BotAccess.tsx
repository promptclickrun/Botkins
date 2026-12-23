import { useId, useState } from "react";
import { Search } from "lucide-react";
import { Switch } from "glisse";
import { globalAccess, grantOf } from "./access";
import type { Bot, BotAccessGrant, State } from "./types";
import "./records.css";
import "./access.css";

const openAccess = () => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: "access" }));

/** Edit bot › Channel access: all projects, or chosen ones. */
export default function BotAccess({ state, bot }: { state: State; bot: Bot }) {
  const allId = useId();
  const grant = grantOf(bot);
  const everyone = globalAccess(state);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const projects = [...(state.projects ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const q = query.trim().toLowerCase();
  const many = projects.length > 8;
  const set = (next: Partial<BotAccessGrant>) => {
    setError("");
    void window.botkins.setBotAccess(bot.id, { ...grant, ...next }).catch((e) => setError(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")));
  };
  const toggle = (id: string, on: boolean) => set({ projects: on ? [...new Set([...grant.projects, id])] : grant.projects.filter((x) => x !== id) });
  return (
    <section className="profile-card bot-access" aria-label="Channel access">
      {everyone && (
        <p className="muted">
          Every bot can use every project now. These choices apply when you turn that off in{" "}
          <button type="button" className="set-link" onClick={openAccess}>Settings › Bot access</button>.
        </p>
      )}
      <div className="switch-row compact">
        <label htmlFor={allId}>
          <strong>All projects</strong>
          <small>And ones you add later</small>
        </label>
        <Switch
          id={allId}
          aria-label="All projects"
          checked={grant.all}
          onCheckedChange={(on) => set({ all: on })}
        />
      </div>
      {!grant.all && (
        <>
          {many && (
            <label className="record-search access-search">
              <Search size={14} />
              <input type="search" aria-label="Filter projects" placeholder="Filter" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
          )}
          <fieldset className="checklist">
            <legend className="visually-hidden">Projects {bot.name} can use</legend>
            {!projects.length && <small>No projects yet.</small>}
            {projects
              .filter((p) => !q || p.name.toLowerCase().includes(q))
              .map((p) => (
                <label key={p.id}>
                  <input type="checkbox" aria-label={p.name} checked={grant.projects.includes(p.id)} onChange={(e) => toggle(p.id, e.target.checked)} />
                  <span>{p.name}</span>
                </label>
              ))}
          </fieldset>
        </>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
