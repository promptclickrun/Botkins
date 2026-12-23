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
 * Only while there is a choice: with one computer there is none, and with all of them in one view the
 * select at the top of each page picks whose settings change.
 */
export default function ComputerSwitch({ state: { remote } }: { state: State }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const hosts = remote?.hosts ?? [];
  if (!hosts.length || remote?.unified) return null;
  const using = remote?.using;
  const row = (id: string, name: string, words: string, tone: Link, Icon: typeof Monitor, on: boolean, pick: () => Promise<unknown>, disabled = false) => (
    <button key={id} type="button" role="radio" aria-checked={on} className="set-row set-row-link computer-row" disabled={!!busy || disabled} onClick={() => {
      if (on) return;
      setBusy(id); setError("");
      void pick().catch((e) => setError(errorText(e))).finally(() => setBusy(""));
    }}>
      <span className="set-line-icon"><Icon size={18} aria-hidden="true" /></span>
      <span className="set-label"><span>{name}</span><small data-link={tone}><i aria-hidden="true" />{busy === id ? "Switching…" : words}</small></span>
      {on && <Check size={18} aria-hidden="true" className="computer-check" />}
    </button>
  );
  return <Group title="Computer in use">
    <div role="radiogroup" aria-label="Computer in use">
      {row("local", remote?.localName || "This computer", "This computer", "online", Monitor, !using, () => api.useRemoteHost(null))}
      {hosts.map((host) => {
        const link = ((using?.id === host.id ? using.state : host.state) ?? "idle") as Link;
        return row(host.id, host.name, WORDS[link], link, MonitorSmartphone, using?.id === host.id, () => api.useRemoteHost(host.id), link === "locked");
      })}
      {row("all", "All computers", "Every bot in one view", "online", Layers, false, () => api.setUnifiedHosts(true))}
    </div>
    {error && <p className="set-row error-text" role="alert">{error}</p>}
  </Group>;
}
