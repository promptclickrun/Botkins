import { useState } from "react";
import { Check, Layers, Monitor, MonitorSmartphone } from "lucide-react";
import { errorText, Group } from "./SettingsRows";
import type { State } from "./types";

const api = window.botkins;
type Link = "online" | "connecting" | "offline" | "revoked" | "idle" | "locked";
const WORDS: Record<Link, string> = { online: "Connected", connecting: "Connecting…", offline: "Can't be reached", revoked: "No longer paired", idle: "Not connected", locked: "Locked" };

/** The computer Settings applies to, and whether it can be reached now. */
export function settingsComputer({ remote }: State): { id: string; name: string; state: Link; words: string } {
  const local = { id: "local", name: remote?.localName || "This computer", state: "online" as Link };
  const id = remote?.unified ? remote.settingsHost ?? "local" : remote?.using?.id ?? "local";
  const host = id === "local" ? undefined : remote?.unified ? remote.unifiedHosts?.find((item) => item.id === id) : remote?.using;
  const found = id === "local" ? local : { id, name: host?.name ?? remote?.hosts.find((item) => item.id === id)?.name ?? "Computer", state: (host?.state ?? "offline") as Link };
  return { ...found, words: found.id === "local" ? "This computer" : WORDS[found.state] };
}

/**
 * Settings › Devices › Computer in use: every connected computer with its state, and a way to switch.
 * With all computers in one view, a row picks the computer Settings changes instead.
 */
export default function ComputerSwitch({ state, connect }: { state: State; connect?: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const { remote } = state;
  const hosts = remote?.hosts ?? [];
  const unified = remote?.unified === true;
  const current = settingsComputer(state);
  const run = (id: string, work: () => Promise<unknown>) => {
    setBusy(id); setError("");
    void work().catch((e) => setError(errorText(e))).finally(() => setBusy(""));
  };
  const stateOf = (id: string): Link => (remote?.unifiedHosts?.find((host) => host.id === id)?.state ?? (remote?.using?.id === id ? remote.using.state : hosts.find((host) => host.id === id)?.state) ?? "idle") as Link;
  const row = (id: string, name: string, words: string, tone: Link, Icon: typeof Monitor, on: boolean, pick: () => Promise<unknown>, blocked = false) => (
    <button key={id} type="button" role="radio" aria-checked={on} className="set-row set-row-link computer-row" disabled={!!busy || blocked} onClick={() => { if (!on) run(id, pick); }}>
      <span className="set-line-icon"><Icon size={18} aria-hidden="true" /></span>
      <span className="set-label"><span>{name}</span><small data-link={tone}><i aria-hidden="true" />{busy === id ? "Switching…" : words}</small></span>
      {on && <Check size={18} aria-hidden="true" className="computer-check" />}
    </button>
  );
  return <Group title={unified ? "Settings change" : "Computer in use"} footer={unified ? "All computers are in one view. This only picks whose settings you change." : undefined}>
    <div role="radiogroup" aria-label={unified ? "Settings change" : "Computer in use"}>
      {row("local", remote?.localName || "This computer", "This computer", "online", Monitor, current.id === "local", () => unified ? api.setSettingsHost("local") : api.useRemoteHost(null))}
      {hosts.filter((host) => !unified || host.included !== false).map((host) => {
        const link = stateOf(host.id);
        return row(host.id, host.name, WORDS[link], link, MonitorSmartphone, current.id === host.id, () => unified ? api.setSettingsHost(host.id) : api.useRemoteHost(host.id), link === "locked" || unified && link !== "online" && current.id !== host.id);
      })}
      {!unified && hosts.length > 0 && row("all", "All computers", "Every bot in one view", "online", Layers, false, () => api.setUnifiedHosts(true))}
    </div>
    {error && <p className="set-row error-text" role="alert">{error}</p>}
    {connect && <button type="button" className="set-row set-row-link" onClick={connect}><span className="set-label"><span>{hosts.length ? "Manage computers" : "Connect another computer"}</span></span></button>}
  </Group>;
}
