// The dock's page (desktop/dock-window.mjs opens it over other apps): it waits for the workspace, says
// how many bots there are so the window gets its size, and draws the style the person chose.
import { useEffect, useState } from "react";
import { applyAppearance } from "../appearance";
import { AvatarAnimations } from "../Avatar";
import { useWindowStore, useWorkspace } from "../miniChat";
import type { DockState, State } from "../types";
import type { WindowState } from "../hotState";
import Composer from "./Composer";
import Droplet from "./Droplet";
import { type At, rosterOf, useDock } from "./model";
import { useEscape, useHits, useRing } from "./parts";
import Roster from "./Roster";
import "./dock.css";

const api = window.botkins;

export default function Dock() {
  const store = useWindowStore();
  const state = useWorkspace(store);
  const [at, setAt] = useState<DockState | null>(null);
  useRing();
  useEffect(() => {
    void api.dockState().then(setAt).catch(() => {});
    return api.onDockState(setAt);
  }, []);
  const appearance = state?.settings.appearance;
  useEffect(() => {
    if (appearance) applyAppearance(appearance);
  }, [appearance]);
  const bots = state ? rosterOf(state).length : -1;
  useEffect(() => {
    if (bots >= 0 && at?.supported) void api.dockFit(Math.max(1, bots));
  }, [bots, at?.supported]);
  if (!state || !at?.supported) return null;
  if (!bots) return <Empty at={at} />;
  return (
    <AvatarAnimations enabled={appearance?.avatarAnimations !== false}>
      <Shown store={store} state={state} at={at} />
    </AvatarAnimations>
  );
}

function Shown({ store, state, at }: { store: WindowState; state: State; at: At }) {
  const dock = useDock(store, state, at);
  useEscape(dock);
  useHits(at);
  const Style = at.style === "composer" ? Composer : at.style === "roster" ? Roster : Droplet;
  // Another style, or a bar that turned, starts from its own resting shape. The chat, the draft and the call go on in it.
  return <main className="dock" aria-label="Botkins dock"><Style key={at.style + at.vertical + at.rest.bar.width} dock={dock} /></main>;
}

/** No bots yet: the way to make the first one. */
function Empty({ at }: { at: At }) {
  useHits(at);
  const { bar } = at.rest;
  return (
    <main className="dock" aria-label="Botkins dock">
      <button type="button" className="dock-empty" data-hit="" style={{ left: bar.x + bar.width / 2 - 40, top: bar.y + bar.height / 2 - 40 }} aria-label="Open Botkins to make your first bot" title="Make your first bot" onClick={() => void api.dockOpenInBotkins()}>
        <img src="./icon.png" alt="" width={56} height={56} />
      </button>
    </main>
  );
}
