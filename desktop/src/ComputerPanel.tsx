// The side pane's Computer tab: the computer the bots work on, opened by the card's Computer control
// button (ChatSide.tsx). From another computer it is that computer's screen, live, with Control. On
// the computer itself there is no second screen to show, so it says what a phone may see or use, and
// what bots may do here. Those are set in Settings, where each has its one home.
import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import ComputerScreen, { ComputerScreenGate } from "./ComputerScreen";
import { ScreenPanel } from "./ScreenSettings";
import { computerUseMode, MODE_LABELS } from "./shared/computerUseMode";
import type { State } from "./types";

const openSettings = (page: string) => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: page }));

/** Computer use is on, but macOS still has to allow part of it. Looked at again when the person comes back to the window. */
function usePermissionMissing(on: boolean) {
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (!on || !window.botkins?.computerUseStatus) return setMissing(false);
    let live = true;
    const read = () => void window.botkins.computerUseStatus!()
      .then(({ platform, permissions }) => live && setMissing(platform === "darwin" && !(permissions.accessibility && permissions.screenRecording)))
      .catch(() => {});
    read();
    window.addEventListener("focus", read);
    return () => {
      live = false;
      window.removeEventListener("focus", read);
    };
  }, [on]);
  return missing;
}

function AllowedRow({ name, value, warn, page }: { name: string; value: string; warn?: boolean; page: string }) {
  return (
    <button type="button" className="group-row" aria-label={name + ": " + value + ". Open in Settings"} onClick={() => openSettings(page)}>
      <span className="row-main"><span className="row-title">{name}</span></span>
      <span className={"row-value" + (warn ? " high" : "")}>{value}</span>
      <ChevronRight size={16} className="row-chevron" aria-hidden="true" />
    </button>
  );
}

export default function ComputerPanel({
  state,
  full,
  watching,
}: {
  state: State;
  /** Opens the screen as a dialog over the chat. */
  full: () => void;
  /** That dialog is open: the pane leaves the screen to it, so it is not streamed twice. */
  watching: boolean;
}) {
  const host = state.remote?.using;
  // The stream stops while the window is hidden and starts again when the person is back.
  const [away, setAway] = useState(false);
  useEffect(() => {
    const seen = () => {
      if (!document.hidden) setAway(false);
    };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);
  const missing = usePermissionMissing(!host && state.settings.computerUse === true);
  if (host) {
    if (host.member || host.state !== "online") return <ComputerScreenGate host={host} open={full} />;
    if (watching) return <p className="pane-empty">Shown full size.</p>;
    if (away) return <p className="pane-empty" role="status">Connecting to the screen…</p>;
    return <ComputerScreen key={host.id} inline host={host} close={() => setAway(true)} full={full} />;
  }
  return (
    <div className="computer-here">
      <h3 className="group-label">From your phone</h3>
      <ScreenPanel state={state} note="" />
      <h3 className="group-label">What bots may do</h3>
      <div className="group">
        <AllowedRow name="Computer use" value={missing ? "Needs permission" : MODE_LABELS[computerUseMode(state.settings)]} warn={missing} page="access:computer" />
        <AllowedRow name="Built-in browser" value={state.settings.nativeBrowser === true ? "On" : "Off"} page="harness" />
        <AllowedRow name="Device simulators" value={state.settings.deviceSimulators === true ? "On" : "Off"} page="access:computer" />
      </div>
    </div>
  );
}
