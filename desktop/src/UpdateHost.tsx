import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { errorText } from "./SettingsRows";

const api = window.botkins;

/** The words of an error that means the computer in use is older than this call (desktop/owner-calls.mjs updateHost). */
export const needsUpdate = (message: string) => /^Update .+ to do this from here\.$/.test(message.trim());

/**
 * One line and an Update button, for a page whose calls the computer in use doesn't know yet. The
 * button installs that computer's update over the Link (Settings › Computers' own call), so the person
 * never has to go to it.
 */
export function UpdateHost({ name, what, hostId }: { name: string; what: string; hostId?: string }) {
  const [state, setState] = useState<"" | "working" | "done">("");
  const [problem, setProblem] = useState("");
  async function update() {
    setState("working");
    setProblem("");
    try {
      const id = hostId ?? (await api.remoteHosts()).hosts.find((h) => h.current)?.id;
      if (!id) throw new Error("Choose the computer again and try once more.");
      const view = await api.fleetInstall([id]);
      if (view.errors[id]) throw new Error(view.errors[id]);
      const update = view.updates[id];
      if (update?.status === "current") throw new Error(name + " is already on its newest version. Its next release adds this.");
      setState("done");
    } catch (e) {
      setProblem(errorText(e));
      setState("");
    }
  }
  return (
    <div className="set-row update-host" role="status">
      <div className="set-label">
        <span className="set-name">Update {name}</span>
        <small>{problem || (state === "done" ? name + " is updating. This page works once it is back." : "Update " + name + " to " + what + ".")}</small>
      </div>
      <div className="set-control">
        <button type="button" className="set-button primary" disabled={state !== ""} onClick={() => void update()}>
          <RefreshCw size={14} aria-hidden="true" className={state === "working" ? "spin" : undefined} />
          {state === "working" ? "Updating…" : "Update"}
        </button>
      </div>
    </div>
  );
}
