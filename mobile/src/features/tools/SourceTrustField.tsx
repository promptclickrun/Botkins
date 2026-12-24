import { View } from "react-native";
import { Field, Label, Segmented, space, T } from "@/ui";
import { type SourceTrust, TRUST_OPTIONS, trustHint } from "./shared";

export default function SourceTrustField({ value, onChange }: { value: SourceTrust; onChange: (next: SourceTrust) => void }) {
  return (
    <View style={{ gap: space.sm }}>
      <Label>How bots treat this source</Label>
      <Segmented options={TRUST_OPTIONS} value={value.mode} onChange={(mode) => onChange({ ...value, mode })} />
      <T variant="footnote" color="muted">{trustHint(value)}</T>
      {value.mode === "guide" && (
        <Field label="Source hints" value={value.types.join(",")} onChangeText={text => onChange({ ...value, types: text.split(",") })} />
      )}
    </View>
  );
}
