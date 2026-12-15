import { useId, type ReactNode } from "react";
import { Group } from "./SettingsRows";
import { type SourceTrust, TRUST_OPTIONS, trustHint } from "./shared/sourceTrust";

export default function SourceTrustField({ value, onChange, actions }: { value: SourceTrust; onChange: (next: SourceTrust) => void; actions?: ReactNode }) {
  const hint = useId();
  return (
    <Group title="Proactive source guidance" actions={actions}>
      <div className="set-row stacked">
        <div className="segmented" role="radiogroup" aria-label="Proactive source guidance" aria-describedby={hint}>
          {TRUST_OPTIONS.map(({ value: mode, label }) => (
            <button key={mode} type="button" role="radio" aria-checked={value.mode === mode} onClick={() => onChange({ ...value, mode })}>
              {label}
            </button>
          ))}
        </div>
        <small id={hint}>{trustHint(value)}</small>
      </div>
      {value.mode === "guide" && <label className="set-row stacked">Source hints
        <input aria-describedby={hint} value={value.types.join(",")} onChange={e => onChange({ ...value, types: e.target.value.split(",") })} />
      </label>}
    </Group>
  );
}
