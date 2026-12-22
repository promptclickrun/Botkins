// The reasoning levels of one model, as the catalog lists them, and nothing else. No level reads as chosen
// when the one in force isn't among them, so an old level is never quietly swapped for another.
import { useRef, type KeyboardEvent } from "react";
import { effortLabel } from "./providers";

export function ReasoningChoice({ levels, value, defaultEffort, label = "Reasoning", describedBy, disabled = false, onChange }: {
  levels: readonly string[]; value: string; defaultEffort?: string; label?: string; describedBy?: string; disabled?: boolean; onChange: (level: string) => void;
}) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const at = levels.indexOf(value || defaultEffort || "");
  function keys(event: KeyboardEvent) {
    const last = levels.length - 1;
    const forward = at < 0 ? 0 : Math.min(last, at + 1), back = Math.max(0, at - 1);
    const next = { ArrowRight: forward, ArrowDown: forward, ArrowLeft: back, ArrowUp: back, Home: 0, End: last }[event.key];
    if (disabled || next === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    buttons.current[next]?.focus();
    if (next !== at) onChange(levels[next]!);
  }
  return (
    <div className="mp-levels" role="radiogroup" aria-label={label} aria-describedby={describedBy} onKeyDown={keys}>
      {levels.map((level, i) => (
        <button key={level} ref={(el) => { buttons.current[i] = el; }} type="button" role="radio" aria-checked={i === at} disabled={disabled}
          tabIndex={i === Math.max(0, at) ? 0 : -1} onClick={() => { if (i !== at || !value) onChange(level); }}>
          {effortLabel(level)}
        </button>
      ))}
    </div>
  );
}
