import { useId, useState } from "react";
import { Row } from "./SettingsRows";
import { liveModelLabel } from "./shared/voiceEngines";
import type { LiveProvider, VoiceOptions } from "./types";

type Props = {
  provider: LiveProvider | null;
  model?: string;
  suggestions: VoiceOptions["models"];
  botPlaceholder?: string;
  save: (model: string) => Promise<boolean>;
};

/** Changing the provider or the saved value starts a fresh draft. Loading hints never does. */
export function LiveModelField(props: Props) {
  const label = liveModelLabel(props.provider);
  return label && <Editor key={`${props.provider}:${props.model ?? ""}`} {...props} label={label} />;
}

function Editor({ label, provider, model = "", suggestions, botPlaceholder, save }: Props & { label: string }) {
  const [text, setText] = useState(model);
  const [saving, setSaving] = useState(false);
  const listId = useId();
  const commit = async () => {
    const next = text.trim();
    setText(next);
    if (saving || next === model) return;
    setSaving(true);
    if (!(await save(next))) setText(model);
    setSaving(false);
  };
  const field = (id?: string, describedBy?: string) => (
    <>
      <input
        id={id}
        aria-describedby={describedBy}
        list={suggestions.length ? listId : undefined}
        value={text}
        placeholder={botPlaceholder ?? "Default"}
        spellCheck={false}
        autoComplete="off"
        readOnly={saving}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
      <datalist id={listId}>
        {suggestions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </datalist>
    </>
  );
  if (botPlaceholder) return <label>{label}{field()}</label>;
  const help = provider === "azure" ? "Use your Azure deployment name. Leave blank for the default." : "Enter a realtime model ID or leave blank for the default.";
  return <Row label={label} help={help}>{field}</Row>;
}
