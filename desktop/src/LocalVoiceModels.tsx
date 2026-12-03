// Settings › Voice › Local models: speech models that run on this computer, with no key or account.
// A short list (one row each, with a chevron) and a detail page one click deeper, as in Channels.
// Each model shows its size and license, a Preview, Install with live progress, and Remove behind a
// confirmation. The list comes from desktop/desktop/speech/ and moves with each push of the voice settings.
import { useEffect, useState } from "react";
import { ArrowLeft, Download, Mic, Play, Square, Trash2, Volume2, X } from "lucide-react";
import type { LocalVoiceModel } from "./types";
import { Group, ValueRow, errorText } from "./SettingsRows";
import { playClip, useReading } from "./voice";

const api = window.botkins;

export const megabytes = (model: LocalVoiceModel) => (model.sizeMB ?? Math.round((model.sizeBytes ?? 0) / 1e6)) + " MB";
export function modelState(model: LocalVoiceModel) {
  if (model.installed) return "Installed";
  if (model.job?.state === "downloading") return "Downloading " + Math.floor((100 * model.job.received) / Math.max(1, model.job.total)) + "%";
  if (model.job?.state === "failed") return "Didn't install";
  if (model.supported === false) return "Not on this computer yet";
  return "Not installed";
}

export function LocalVoiceModels({ models, back, refresh }: { models: LocalVoiceModel[]; back: () => void; refresh: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  const model = models.find((item) => item.id === open);
  if (model) return <ModelDetail model={model} back={() => setOpen(null)} refresh={refresh} />;
  const groups = [
    { kind: "tts" as const, title: "Reading aloud", icon: Volume2 },
    { kind: "stt" as const, title: "Dictation", icon: Mic },
  ];
  return (
    <div className="int-section voice-settings">
      <div className="voice-detail-head">
        <button type="button" className="set-link voice-back" onClick={back}><ArrowLeft size={15} aria-hidden="true" /> Voice</button>
        <h2>Local models</h2>
      </div>
      {groups.map(({ kind, title, icon: Icon }) => (
        <Group key={kind} title={title}>
          {models.filter((item) => item.kind === kind).map((item) => (
            <button key={item.id} type="button" className="voice-feature-row" onClick={() => setOpen(item.id)} aria-label={item.name + ", " + modelState(item)}>
              <span className="voice-feature-icon" aria-hidden="true"><Icon size={17} /></span>
              <span className="voice-feature-copy"><strong>{item.name}</strong><small>{[item.detail, megabytes(item)].filter(Boolean).join(" · ")}</small></span>
              <span className="voice-feature-value">{modelState(item)}</span>
              <span className="voice-feature-chevron" aria-hidden="true">›</span>
            </button>
          ))}
        </Group>
      ))}
      <p className="set-foot voice-note">Models run on this computer, with no key or account, and nothing you say leaves it. They're downloaded only when you install one.</p>
    </div>
  );
}

function ModelDetail({ model, back, refresh }: { model: LocalVoiceModel; back: () => void; refresh: () => void }) {
  const reading = useReading();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [voice, setVoice] = useState(model.voices?.[0]?.id ?? "");
  const downloading = model.job?.state === "downloading";
  // While a download runs, the list is read again now and then, in case a push is missed.
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(refresh, 1000);
    return () => clearInterval(timer);
  }, [downloading]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = () => {
    if (!window.confirm("Remove " + model.name + "? Its files (" + megabytes(model) + ") are deleted from this computer. Bots that read with it go back to the computer's own voice until you choose another.")) return;
    void act(() => api.removeLocalVoiceModel(model.id));
  };
  const previewKey = "local-model-" + model.id;
  const pct = model.job ? Math.floor((100 * model.job.received) / Math.max(1, model.job.total)) : 0;
  return (
    <div className="int-section voice-settings">
      <div className="voice-detail-head">
        <button type="button" className="set-link voice-back" onClick={back}><ArrowLeft size={15} aria-hidden="true" /> Local models</button>
        <h2>{model.name}</h2>
      </div>
      {error && <p className="set-status error-text" role="alert">{error}</p>}
      <Group
        title={model.detail}
        actions={
          <>
            {model.preview && (
              <button type="button" className="set-button" onClick={() => void playClip(previewKey, () => api.previewLocalVoiceModel(model.id, model.installed && voice ? { voice } : undefined))}>
                {reading.key === previewKey ? <Square size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                {reading.key === previewKey ? "Stop" : "Preview"}
              </button>
            )}
            {model.installed ? (
              <button type="button" className="set-button danger" disabled={busy} onClick={remove}>
                <Trash2 size={13} aria-hidden="true" /> Remove
              </button>
            ) : downloading ? (
              <button type="button" className="set-button" disabled={busy} onClick={() => void act(() => api.cancelLocalVoiceModel(model.id))}>
                <X size={13} aria-hidden="true" /> Cancel
              </button>
            ) : (
              <button type="button" className="set-button primary" disabled={busy || model.supported === false} onClick={() => void act(() => api.installLocalVoiceModel(model.id))}>
                <Download size={13} aria-hidden="true" /> {model.job?.state === "failed" ? "Try again" : "Install"}
              </button>
            )}
          </>
        }
        footer={reading.error && reading.errorKey === previewKey ? <span className="error-text" role="alert">{reading.error}</span> : undefined}
      >
        <ValueRow label="Status" value={modelState(model)} />
        {downloading && (
          <div className="set-row voice-model-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={"Downloading " + model.name}>
            <span className="voice-model-track"><span className="voice-model-fill" style={{ width: pct + "%" }} /></span>
            <small>{Math.round((model.job?.received ?? 0) / 1e6)} of {Math.round((model.job?.total ?? 0) / 1e6)} MB</small>
          </div>
        )}
        {model.job?.state === "failed" && model.job.error && <ValueRow label="Problem" value={<span className="error-text">{model.job.error}</span>} />}
        <ValueRow label="Download" value={megabytes(model)} />
        <ValueRow label="License" value={model.licenseUrl ? <a href={model.licenseUrl} target="_blank" rel="noreferrer">{model.license}</a> : model.license} />
        {model.languages?.length ? <ValueRow label="Languages" value={model.languages.length > 4 ? model.languages.length + " languages" : model.languages.join(", ")} /> : null}
        {model.installed && (model.voices?.length ?? 0) > 1 && (
          <div className="set-row">
            <div className="set-label"><label htmlFor={"voice-" + model.id}>Voice to preview</label></div>
            <div className="set-control">
              <select id={"voice-" + model.id} value={voice} onChange={(event) => setVoice(event.target.value)}>
                {model.voices!.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </div>
          </div>
        )}
      </Group>
      <p className="set-foot voice-note">
        {model.supported === false
          ? "This computer can't run " + model.name + " yet. You can still hear the sample."
          : model.installed
            ? "Choose it under Reading aloud, or as a bot's own reading voice."
            : "Every file is checked before the model is put in place. A download that stops picks up where it left off."}
        {model.attribution ? " " + model.attribution : ""}
      </p>
    </div>
  );
}
