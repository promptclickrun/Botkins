// The side pane's Computer tab: the computer the bots work on, opened by the card's Computer control
// button (ChatSide.tsx). From another computer it is that computer's screen, live, with Control. On
// the computer itself there is no second screen to show, so it holds what decides computer control
// here: whether bots may use the computer, and whether a phone may see or use its screen.
import { useEffect, useState } from "react";
import { Monitor } from "lucide-react";
import ComputerScreen, { ComputerScreenGate } from "./ComputerScreen";
import { ComputerUseSection, NativeBrowserSection } from "./AccessSettings";
import { ComputerUseModes, openSettingsPage } from "./ComputerUseModes";
import { DeviceSimulatorsSection } from "./SimulatorSettings";
import { ScreenPanel } from "./ScreenSettings";
import type { State } from "./types";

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
  if (host) {
    if (host.member || host.state !== "online") return <ComputerScreenGate host={host} open={full} />;
    if (watching) return <p className="pane-empty">Shown full size.</p>;
    if (away) return <p className="pane-empty" role="status">Connecting to the screen…</p>;
    return <ComputerScreen key={host.id} inline host={host} close={() => setAway(true)} full={full} />;
  }
  return (
    <div className="computer-here">
      <div className="computer-here-head">
        <span className="computer-here-glyph" aria-hidden="true">
          <Monitor size={20} />
        </span>
        <span>
          <strong>This computer</strong>
          <small>Where your bots work.</small>
        </span>
      </div>
      <h3 className="group-label">What bots may do</h3>
      <ComputerUseSection enabled={state.settings.computerUse === true} modes={
        <ComputerUseModes settings={state.settings} host={null} openDefaults={openSettingsPage("Default models")} openDecision={openSettingsPage("Decision")} />
      } />
      <NativeBrowserSection
        enabled={state.settings.nativeBrowser === true}
        displayMode={state.settings.nativeBrowserDisplay ?? "auto"}
        persist={state.settings.nativeBrowserPersist !== false}
      />
      <DeviceSimulatorsSection
        enabled={state.settings.deviceSimulators === true}
        agentControl={state.settings.deviceSimulatorAgentControl === true}
      />
      <h3 className="group-label">From your phone</h3>
      <ScreenPanel state={state} note="Choose whether a paired phone can see or use this screen." />
    </div>
  );
}
