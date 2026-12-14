import { CalendarDays, Layers, Sparkles } from "lucide-react";
import { useEffect, useEffectEvent } from "react";

export type Destination = "Briefing" | "Canvas" | "Studio";
const views = [
  { name: "Briefing", Icon: CalendarDays },
  { name: "Canvas", Icon: Layers },
  { name: "Studio", Icon: Sparkles },
] as const;

/** Only the visible workspace handles shortcuts. Leave text entry and modal navigation alone. */
export function ViewSwitch({ current, go, enabled = true }: {
  current: Destination;
  go: (view: Destination) => void;
  enabled?: boolean;
}) {
  const press = useEffectEvent((event: KeyboardEvent) => {
    if (!enabled || event.defaultPrevented || event.repeat || event.isComposing ||
      event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || !/^[123]$/.test(event.key)) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.isContentEditable ||
      target.closest('input,textarea,select,iframe,webview,[role=textbox],[role=slider],[role=grid],.code-editor') ||
      document.querySelector('dialog[open], [role=menu], [aria-modal=true], .settings-host')) return;
    // The switch lives in an inert tree when a sheet is covering it.
    const view = views[Number(event.key) - 1];
    if (view.name !== current) go(view.name);
  });
  useEffect(() => {
    const handler = (event: KeyboardEvent) => press(event);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
  return <div role="group" aria-label="Workspace" className="desk-switch blg-surface">
    {views.map(({ name, Icon }, index) => (
      <button key={name} type="button" aria-label={name} title={name + " (" + (index + 1) + ")"}
        aria-keyshortcuts={String(index + 1)} aria-pressed={current === name}
        onClick={() => { if (current !== name) go(name); }}>
        <Icon size={17} aria-hidden="true" /><span>{name}</span>
      </button>
    ))}
  </div>;
}

export function Wordmark() {
  return <span className="desk-brand"><img src="./trayTemplate@2x.png" width="34" alt="" />Botkins</span>;
}
