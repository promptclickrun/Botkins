import { useState } from "react";
import type { LiveProvider } from "@/link/types";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Field, space } from "@/ui";
import { liveModelLabel } from "../engines";
import { useHost } from "../phone/hooks";
import { resolveVoiceHost } from "../state";

type Props = {
  provider: LiveProvider | null;
  model?: string;
  example?: string;
  placeholder?: string;
  onSave?: (model: string) => Promise<void>;
};

/** Return no element for a provider-managed session so Group doesn't add an empty divider. */
export function liveModelRow(props: Props) {
  const label = liveModelLabel(props.provider);
  return label && <LiveModelField {...props} label={label} />;
}

function LiveModelField(props: Props & { label: string }) {
  const host = useHost();
  return <Draft key={`${host.id}:${props.provider}:${props.model ?? ""}`} {...props} hostId={host.id} />;
}

const saveShared = (model: string) => api["link.voice.set"]({ live: { model } });

function Draft({ hostId, label, provider, model = "", example, placeholder = "Default", onSave = saveShared }: Props & { label: string; hostId: string | null }) {
  const [text, setText] = useState(model);
  const [saving, setSaving] = useState(false);
  const synced = useApp((state) => state.synced);
  const hint = provider === "azure" ? "Use your Azure deployment name." : example ? `Example: ${example}.` : "Enter a realtime model ID.";
  const clear = placeholder === "Same as Settings" ? "Leave blank to use Settings." : "Leave blank for the default.";
  return (
    <Field
      containerStyle={{ paddingHorizontal: space.lg, paddingVertical: space.md }}
      label={label}
      hint={`${hint} ${clear}`}
      value={text}
      placeholder={placeholder}
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      editable={!!hostId && synced && !saving}
      returnKeyType="done"
      submitBehavior="blurAndSubmit"
      onChangeText={setText}
      onEndEditing={async ({ nativeEvent }) => {
        if (!hostId || resolveVoiceHost() !== hostId || !useApp.getState().synced) return;
        const next = nativeEvent.text.trim();
        setText(next);
        if (saving || next === model) return;
        setSaving(true);
        if (!(await attempt(onSave(next).then(() => true)))) setText(model);
        setSaving(false);
      }}
    />
  );
}
