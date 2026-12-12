import { useId, type ReactNode } from "react";
import { Group, SwitchRow } from "./SettingsRows";
import { primaryChoices, type SourceTrust, toggleRecordType, TRUST_OPTIONS, trustHint } from "./shared/sourceTrust";

export default function SourceTrustField({ value, onChange, actions }: { value: SourceTrust; onChange: (next: SourceTrust) => void; actions?: ReactNode }) {
  const hint = useId();
  return (
    <Group title="Proactive source trust" actions={actions}>
      <div className="set-row stacked">
        <div className="segmented" role="radiogroup" aria-label="Proactive source trust" aria-describedby={hint}>
          {TRUST_OPTIONS.map(({ value: mode, label }) => (
            <button key={mode} type="button" role="radio" aria-checked={value.mode === mode} onClick={() => onChange({ ...value, mode })}>
              {label}
            </button>
          ))}
        </div>
        <small id={hint}>{trustHint(value)}</small>
      </div>
      {value.mode === "primary" && primaryChoices(value.types).map(({ id, label, checked }) => (
        <SwitchRow key={id} label={label} checked={checked} onChange={(on) => onChange({ ...value, types: toggleRecordType(value.types, id, on) })} />
      ))}
    </Group>
  );
}
