// Settings › Dock: whether the dock is there, which of its three shapes it has, and where on this
// computer's screen it stands. The phone has the same choices on the computer's page
// (mobile/src/features/settings/HostDock.tsx); the words come from shared/dock.ts.
import type { CSSProperties, KeyboardEvent } from "react";
import { BotAvatar } from "./Avatar";
import { Group, SwitchRow } from "./SettingsRows";
import { DOCK_PLACES, DOCK_STYLES, dockDragHelp, type DockPlace, type DockSetting, type DockStyle } from "./shared/dock";
import type { Bot, Preferences } from "./types";
import "./dock-settings.css";

/** Whether this computer can show a dock: a Mac or a Windows PC (desktop/dock.mjs, DOCK_PLATFORMS). */
export const DOCK_HERE = typeof navigator !== "undefined" && /Mac|Win/.test(navigator.platform);

/** Whether Settings has the page: where a dock can be, and never on a host from before it, which has no such setting to change. */
export const offersDock = (settings: Preferences) => !!settings.dock && (DOCK_HERE || settings.dock.enabled);
/** A Mac keeps a space for each app in full screen, and the dock isn't in it. Windows has no such place. */
const REACH = typeof navigator !== "undefined" && /Win/.test(navigator.platform) ? "every app, one in full screen too. The Botkins icon in the taskbar can hide it." : "every app, except one in full screen.";

const usual: DockSetting = { enabled: false, style: "droplet", place: "top", along: 0.5, spot: null, display: null };

/** Arrow keys move through a set of choices and choose as they go, as a radio group does. */
function rove(event: KeyboardEvent<HTMLElement>) {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
  if (at < 0 || !step) return;
  event.preventDefault();
  const next = items[(at + step + items.length) % items.length];
  next.focus();
  next.click();
}

/** The dock's shape in small, with the person's own bots in it. */
function Sketch({ style, bots }: { style: DockStyle; bots: Bot[] }) {
  const shown = style === "roster" ? bots.slice(0, 5) : bots.slice(0, 1);
  return (
    <span className="dock-sketch" data-style={style} aria-hidden="true">
      <span className="dock-sketch-glass">{shown.map((bot) => <BotAvatar key={bot.id} bot={bot} size={style === "roster" ? 22 : 34} />)}</span>
    </span>
  );
}

export function DockSettings({ settings, bots, change, fail }: { settings: Preferences; bots: Bot[]; change: (patch: { dock: Partial<DockSetting> }) => Promise<unknown>; fail: (error: unknown) => void }) {
  const dock = { ...usual, ...settings.dock };
  const set = (patch: Partial<DockSetting>) => void change({ dock: patch }).catch(fail);
  // A place chosen here is a fresh start: the middle of that edge, and no spot of its own.
  const stand = (place: DockPlace) => set({ place, along: 0.5, spot: null });
  const loose = dock.style === "droplet" && !!dock.spot;
  return (
    <>
      <Group footer={"On this computer only. Your bots stay a click away over " + REACH}>
        <SwitchRow label="Show the dock" help="Message or talk with a bot without opening Botkins." checked={dock.enabled} onChange={(enabled) => set({ enabled })} />
      </Group>
      <Group title="Style">
        <div className="dock-styles" role="radiogroup" aria-label="Dock style" onKeyDown={rove}>
          {DOCK_STYLES.map((style) => (
            <button key={style.value} type="button" role="radio" className="dock-style" aria-checked={dock.style === style.value} tabIndex={dock.style === style.value ? 0 : -1} onClick={() => set({ style: style.value })}>
              <Sketch style={style.value} bots={bots} />
              <strong>{style.label}</strong>
              <small>{style.help}</small>
            </button>
          ))}
        </div>
      </Group>
      <Group title="Place" footer={dockDragHelp(dock.style)}>
        <div className="set-row stacked">
          <div className="dock-screen" role="radiogroup" aria-label="Where the dock sits" onKeyDown={rove}>
            {DOCK_PLACES.map((place, i) => {
              const on = !loose && dock.place === place.value;
              return (
                <button key={place.value} type="button" role="radio" className="dock-spot" data-place={place.value} aria-checked={on} tabIndex={on || (loose && i === 0) ? 0 : -1} onClick={() => stand(place.value)}>
                  {place.label}
                </button>
              );
            })}
            {loose && <span className="dock-loose" style={{ "--x": dock.spot!.x, "--y": dock.spot!.y } as CSSProperties} aria-hidden="true" />}
          </div>
          {loose && <p className="dock-where">The droplet is where you put it.</p>}
        </div>
      </Group>
    </>
  );
}
