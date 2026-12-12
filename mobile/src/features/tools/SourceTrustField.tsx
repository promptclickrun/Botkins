import { View } from "react-native";
import { Group, Label, Row, Segmented, space, T } from "@/ui";
import { primaryChoices, type SourceTrust, toggleRecordType, TRUST_OPTIONS, trustHint } from "./shared";

export default function SourceTrustField({ value, onChange }: { value: SourceTrust; onChange: (next: SourceTrust) => void }) {
  return (
    <View style={{ gap: space.sm }}>
      <Label>Proactive source trust</Label>
      <Segmented options={TRUST_OPTIONS} value={value.mode} onChange={(mode) => onChange({ ...value, mode })} />
      <T variant="footnote" color="muted">{trustHint(value)}</T>
      {value.mode === "primary" && (
        <Group>
          {primaryChoices(value.types).map(({ id, label, checked }) => (
            <Row key={id} title={label} toggled={checked} onToggle={(on) => onChange({ ...value, types: toggleRecordType(value.types, id, on) })} />
          ))}
        </Group>
      )}
    </View>
  );
}
