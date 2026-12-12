import { useEffect, useState } from "react";
import { ArrowLeft, Check, ChevronDown, ChevronRight, Cpu, ExternalLink, Mic, Play, RefreshCw, ShieldAlert, Square, Volume2 } from "lucide-react";
import { Slider } from "glisse";
import type { DeskVoiceSettings, HoldDictateStatus, LiveProvider, LocalVoiceModel, Preferences, SttProvider, State, TtsProvider, VoiceKeyProvider, VoiceOptions, VoicePatch } from "./types";
import { Group, Row, SwitchRow, ValueRow, errorText } from "./SettingsRows";
import { BotAvatar } from "./Avatar";
import { settingsHostId } from "./settingsHost";
import { stopCancel } from "./SkillsSettings";
import { DEFAULT_WORKING_LEVEL, WORKING_LEVEL_NAMES, WORKING_LEVELS, type WorkingLevel } from "./shared/workingSound";
import { VOICE_ENGINES, buildEnginePatch, describeCustomMix, engineReadiness, resolveVoiceEngine, type CuratedVoiceEngineId } from "./shared/voiceEngines";
import { Choices } from "./Preferences";
import { canPreviewLiveProvider, playClip, previewLiveVoice, previewSystemVoice, readAloud, stopReading, systemVoices, useReading } from "./voice";
import { botVoiceSummary, providerLack } from "./botVoice";
import { LocalVoiceModels } from "./LocalVoiceModels";
import BotVoiceCard from "./BotVoiceCard";
import VibeShortlist from "./VibeShortlist";
import "./voice.css";

const api = window.botkins;

const STT: { id: SttProvider; name: string }[] = [
  { id: "device", name: "This computer" },
  { id: "openai", name: "OpenAI" },
  { id: "azure", name: "Azure" },
  { id: "elevenlabs", name: "ElevenLabs" },
  { id: "custom", name: "Your own server" },
  { id: "local", name: "This computer's own models" },
];
const TTS: { id: TtsProvider; name: string }[] = [
  { id: "device", name: "This computer" },
  { id: "openai", name: "OpenAI" },
  { id: "azure", name: "Azure" },
  { id: "elevenlabs", name: "ElevenLabs" },
  { id: "gemini", name: "Gemini" },
  { id: "custom", name: "Your own server" },
  { id: "local", name: "This computer's own models" },
];
const LIVE: { id: LiveProvider | ""; name: string }[] = [
  { id: "", name: "None chosen yet" },
  { id: "codex", name: "ChatGPT sign-in" },
  { id: "openai", name: "OpenAI key" },
  { id: "azure", name: "Azure key" },
  { id: "gemini", name: "Gemini key" },
  { id: "elevenlabs", name: "ElevenLabs key" },
];
const NAMES: Record<VoiceKeyProvider, string> = { openai: "OpenAI", azure: "Azure", elevenlabs: "ElevenLabs", gemini: "Gemini", custom: "Your own server" };
const HOLD_KEY_OPTIONS = [
  { id: "right-option", name: "Right Option" },
  { id: "left-option", name: "Left Option" },
  { id: "fn", name: "Fn / Globe" },
  { id: "right-command", name: "Right Command" },
  { id: "right-control", name: "Right Control" },
  { id: "f5", name: "F5" },
  { id: "option-space", name: "Option+Space" },
];
const SAMPLE = "Hello. This is how Botkins reads replies aloud.";
const LOCAL_NOTE = "Runs on this computer with no key, and nothing leaves it. Install a model under Local models.";

function localOption<T extends { id: string; name: string }>(list: T[], s: DeskVoiceSettings, kind: "stt" | "tts") {
  const ready = s.providers.local.models.some((m) => m.kind === kind && m.installed);
  return list.map((p) => (p.id === "local" && !ready ? { ...p, name: p.name + " (install a model first)" } : p));
}

type LiveInput = "live" | "ptt";
const LIVE_INPUT_KEY = "botkins.liveInput";
const LIVE_INPUTS: { id: LiveInput; name: string }[] = [
  { id: "live", name: "Live conversation" },
  { id: "ptt", name: "Push to talk" },
];

function readLiveInput(): LiveInput {
  try {
    return localStorage.getItem(LIVE_INPUT_KEY) === "ptt" ? "ptt" : "live";
  } catch {
    return "live";
  }
}

function saveLiveInput(value: LiveInput) {
  try {
    localStorage.setItem(LIVE_INPUT_KEY, value);
  } catch {
    // Private browsing profiles can refuse localStorage.
  }
}

function SetupButton({ provider, onClick }: { provider: string; onClick: () => void }) {
  return <button type="button" className="set-link voice-setup" onClick={onClick}>Set up {provider}</button>;
}

/** Which key a provider needs, and whether it is saved. */
function keyNote(s: DeskVoiceSettings, provider: string, kind?: "stt" | "tts" | "live") {
  if (provider === "device" || provider === "local" || provider === "codex") return "";
  const p = s.providers[provider as VoiceKeyProvider] as { hasKey: boolean } | undefined;
  if (provider === "custom") return s.providers.custom.baseUrl ? "" : "Add your server's address under Keys and servers.";
  if (!p?.hasKey) return "Add " + (provider === "gemini" ? "a" : "an") + " " + NAMES[provider as VoiceKeyProvider] + " key under Keys and servers.";
  if (provider === "azure" && kind === "live" && !s.providers.azure.endpoint) return "Add your Azure resource endpoint under Keys and servers.";
  return "";
}

/** The models and voices a provider offers, read when the choice changes. */
export function useOptions(kind: "stt" | "tts" | "live", provider: string | null, stamp: string, model?: string) {
  const [options, setOptions] = useState<VoiceOptions>({ models: [], voices: [] });
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setOptions({ models: [], voices: [] });
    setError("");
    if (!provider || provider === "device" || (provider === "codex" && kind !== "live")) return;
    (provider === "azure" && kind !== "stt" && model !== undefined ? api.voiceOptions(kind, provider, model) : api.voiceOptions(kind, provider))
      .then((o) => live && setOptions(o))
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [kind, provider, stamp, provider === "azure" && kind !== "stt" ? model : undefined]);
  return { options, error };
}

function TextRow({ label, help, value, placeholder, save, wide }: { label: string; help?: string; value: string; placeholder?: string; save: (value: string) => Promise<void>; wide?: boolean }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    if (text.trim() !== value) void save(text.trim()).catch(() => setText(value));
  };
  return (
    <Row label={label} help={help}>
      {(id, describedBy) => (
        <input
          id={id}
          className={wide ? "voice-wide" : undefined}
          aria-describedby={describedBy}
          value={text}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
          }}
        />
      )}
    </Row>
  );
}

const KEYED: VoiceKeyProvider[] = ["openai", "azure", "elevenlabs", "gemini", "custom"];

function KeyRow({ provider, has, busy, save, optional, dropped }: { provider: VoiceKeyProvider; has: boolean; busy: boolean; save: (key: string | null) => Promise<boolean>; optional?: boolean; dropped?: boolean }) {
  const name = provider === "custom" ? "Server key" : NAMES[provider] + " key";
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const submit = async () => {
    if (!text.trim()) return;
    if (await save(text)) {
      setText("");
      setEditing(false);
    }
  };
  if (has && !editing)
    return (
      <div className="set-row" data-voice-provider={provider}>
        <div className="set-label">
          <span className="set-name">{name}</span>
          <small>Kept on this computer. Botkins never shows it again.</small>
        </div>
        <div className="set-control">
          <span className="voice-saved" role="status" aria-label={name + " is saved"}>
            <Check size={14} aria-hidden="true" />
            Saved
          </span>
          <button type="button" className="set-button" disabled={busy} aria-label={"Replace " + name} onClick={() => setEditing(true)}>
            Replace
          </button>
          <button type="button" className="set-button danger" disabled={busy} aria-label={"Remove " + name} onClick={() => void save(null)}>
            Remove
          </button>
        </div>
      </div>
    );
  return (
    <div data-voice-provider={provider}>
      <Row
        label={name}
        help={dropped ? "The saved key was removed because the address changed. Enter the key for the new address." : optional ? "Only if your server asks for one." : undefined}
      >
        {(id, describedBy) => (
          <form
            className="voice-key"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <input id={id} type="password" aria-describedby={describedBy} value={text} autoComplete="off" spellCheck={false} placeholder="Paste the key" onChange={(e) => setText(e.target.value)} />
            <button type="submit" className="set-button" disabled={busy || !text.trim()} aria-label={"Save " + name}>
              Save
            </button>
            {editing && (
              <button
                type="button"
                className="set-button"
                onClick={() => {
                  setText("");
                  setEditing(false);
                }}
              >
                Cancel
              </button>
            )}
          </form>
        )}
      </Row>
    </div>
  );
}

function Pick({ label, help, value, options, change, empty = "Default", disabledIds = [] }: { label: string; help?: string; value: string; options: { id: string; name: string }[]; change: (id: string) => void; empty?: string | null; disabledIds?: string[] }) {
  return (
    <Row label={label} help={help}>
      {(id, describedBy) => (
        <select id={id} aria-describedby={describedBy} value={value} onChange={(e) => change(e.target.value)}>
          {empty !== null && <option value="">{empty}</option>}
          {value && !options.some((o) => o.id === value) && <option value={value}>{value}</option>}
          {options.map((o) => (
            <option key={o.id} value={o.id} disabled={disabledIds.includes(o.id)}>
              {o.name}
            </option>
          ))}
        </select>
      )}
    </Row>
  );
}

const OTHER = "__other__";
const OTHER_MODEL = { choice: "Other model…", title: "Other model", message: "Type the model's name, such as MAI-Transcribe-2. For Azure OpenAI audio, type the deployment's name." };
const OTHER_VOICE = { choice: "Other voice…", title: "Other voice", message: "Type the voice's name, such as en-US-Harper:MAI-Voice-2.1." };
const OTHER_LIVE_VOICE = { choice: "Other voice…", title: "Other voice", message: "Type the voice's name as your Azure deployment takes it, such as marin." };

function TypedPick({ label, help, value, options, change, typing }: { label: string; help?: string; value: string; options: { id: string; name: string }[]; change: (id: string) => Promise<void>; typing: { choice: string; title: string; message: string } }) {
  const [typed, setTyped] = useState(false);
  return (
    <>
      <Pick
        label={label}
        help={help}
        value={value}
        options={[...options, { id: OTHER, name: typing.choice }]}
        empty={options.some((o) => !o.id) ? null : "Default"}
        change={(id) => {
          if (id === OTHER) setTyped(true);
          else {
            setTyped(false);
            void change(id).catch(() => {});
          }
        }}
      />
      {typed && <TextRow label={typing.title} help={typing.message} value="" wide save={(text) => (text ? change(text).then(() => setTyped(false)) : Promise.resolve())} />}
    </>
  );
}

const WORKING_CHOICES = WORKING_LEVELS.map((id) => ({ id, name: WORKING_LEVEL_NAMES[id] }));

function WorkingRow({ level, change }: { level: WorkingLevel; change: (level: WorkingLevel) => void }) {
  return (
    <div className="set-row">
      <div className="set-label">
        <span className="set-name">Working sound</span>
        <small>{level === "off" ? "Silence while the bot works." : "A soft chime, then a quiet tick, while the bot works on a spoken reply. A quick reply skips it."}</small>
      </div>
      <div className="set-control">
        <Choices label="Working sound" value={level} options={WORKING_CHOICES} onChange={change} />
      </div>
    </div>
  );
}

function permissionStateLabel(status: string): string {
  if (status === "granted") return "Granted";
  if (status === "denied" || status === "restricted") return "Denied";
  return "Needed";
}

type VoiceSettingsProps = {
  state: State;
  preferences?: Preferences;
  changePreferences?: (patch: Parameters<typeof window.botkins.setPreferences>[0]) => Promise<void>;
};

export default function VoiceSettings({ state, preferences, changePreferences }: VoiceSettingsProps) {
  const [s, setS] = useState<DeskVoiceSettings>();
  const [showLocalModels, setShowLocalModels] = useState(false);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [keysFocus, setKeysFocus] = useState<VoiceKeyProvider | null>(null);
  const [engineNotice, setEngineNotice] = useState("");
  const [liveInput, setLiveInput] = useState<LiveInput>(readLiveInput);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [platform, setPlatform] = useState("");
  const [deviceVoices, setDeviceVoices] = useState<{ id: string; name: string }[]>([]);
  const [holdStatus, setHoldStatus] = useState<HoldDictateStatus | null>(null);
  const [holdBusy, setHoldBusy] = useState(false);
  const [holdError, setHoldError] = useState("");
  const reading = useReading();

  useEffect(() => () => stopReading(), [showLocalModels, editingBotId]);

  const [localModels, setLocalModels] = useState<LocalVoiceModel[]>();
  const refreshLocal = () => {
    void api.localVoiceModels().then(setLocalModels, () => {});
    void api.voiceSettings().then(setS, () => {});
  };
  useEffect(() => {
    if (showLocalModels) refreshLocal();
  }, [showLocalModels]);

  const load = () =>
    api
      .voiceSettings()
      .then((next) => {
        setS(next);
        setError("");
      })
      .catch((e) => setError(errorText(e)));

  useEffect(() => {
    void load();
    void api.appInfo().then((info) => setPlatform(info.platform), () => {});
    void systemVoices().then((list) => setDeviceVoices(list.map((v) => ({ id: v.voiceURI, name: v.name + (v.lang ? " (" + v.lang + ")" : "") }))));
    void api.holdDictateStatus?.().then(setHoldStatus, () => {});
    const stopHold = api.onHoldDictateStatus?.((next) => setHoldStatus(next));
    return () => stopHold?.();
  }, []);

  const stamp = JSON.stringify(s?.providers ?? null);
  const stt = useOptions("stt", s?.stt.provider ?? null, stamp);
  const tts = useOptions("tts", s?.tts.provider ?? null, stamp, s?.tts.model ?? "");
  const liveOptions = useOptions("live", s?.live.provider ?? null, stamp, s?.live.model ?? "");
  const [dropped, setDropped] = useState<VoiceKeyProvider[]>([]);

  async function run(fn: () => Promise<DeskVoiceSettings>, saved?: VoiceKeyProvider) {
    setBusy(true);
    setError("");
    try {
      const next = await fn();
      const before = s;
      const gone = KEYED.filter((p) => before?.providers[p].hasKey && !next.providers[p].hasKey && p !== saved);
      setDropped((list) => [...new Set([...list, ...gone])].filter((p) => !next.providers[p].hasKey && p !== saved));
      setS(next);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const saveKey = (provider: VoiceKeyProvider) => (key: string | null) => run(() => api.setVoiceKey(provider, key), provider);
  const change = (patch: VoicePatch) => run(() => api.setVoice(patch)).then((ok) => (ok ? undefined : Promise.reject(new Error("not saved"))));

  const [speed, setSpeed] = useState(1);
  useEffect(() => setSpeed(s?.tts.speed ?? 1), [s?.tts.speed]);
  useEffect(() => {
    if (!s || speed === (s.tts.speed ?? 1)) return;
    const timer = setTimeout(() => void change({ tts: { speed } }).catch(() => {}), 350);
    return () => clearTimeout(timer);
  }, [speed]);

  useEffect(() => {
    if (!advancedOpen || !keysFocus) return;
    const timer = setTimeout(() => {
      document.querySelector<HTMLElement>(`[data-voice-provider="${keysFocus}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 60);
    return () => clearTimeout(timer);
  }, [advancedOpen, keysFocus]);

  const openAdvancedKey = (provider: VoiceKeyProvider) => {
    setAdvancedOpen(true);
    setKeysFocus(provider);
  };

  if (!s)
    return error ? (
      <p className="set-status error-text" role="alert">
        Couldn't read the voice settings. {error}{" "}
        <button type="button" className="set-link" onClick={() => void load()}>
          Try again
        </button>
      </p>
    ) : (
      <p className="set-status" role="status">
        Reading the voice settings…
      </p>
    );

  if (showLocalModels) {
    return <LocalVoiceModels models={localModels ?? s.providers.local.models} back={() => setShowLocalModels(false)} refresh={refreshLocal} />;
  }

  const editingBot = editingBotId ? state.bots.find((b) => b.id === editingBotId) : null;
  if (editingBot) {
    return (
      <div className="int-section voice-settings" {...stopCancel}>
        <div className="voice-detail-head">
          <button type="button" className="set-link voice-back" onClick={() => setEditingBotId(null)}>
            <ArrowLeft size={15} aria-hidden="true" /> Voice
          </button>
          <h2>{editingBot.name}</h2>
        </div>
        <BotVoiceCard bot={editingBot} />
      </div>
    );
  }

  const mac = platform === "darwin" || (holdStatus?.supported ?? false);
  const activeEngine = resolveVoiceEngine(s);
  const installedLocalStt = s.providers.local.models.find((m) => m.kind === "stt" && m.installed);
  const installedLocalTts = s.providers.local.models.find((m) => m.kind === "tts" && m.installed);
  const previewLocalTts = installedLocalTts ?? s.providers.local.models.find((m) => m.kind === "tts" && m.preview);
  const localCount = s.providers.local.models.filter((m) => m.installed).length;
  const keyCount = KEYED.filter((provider) => s.providers[provider].hasKey).length;

  const holdPref = preferences?.holdDictate ?? state.settings.holdDictate ?? { enabled: false, key: "right-option" };
  const saveHoldDictate = async (next: { enabled: boolean; key: string }) => {
    setHoldBusy(true);
    setHoldError("");
    try {
      if (changePreferences) await changePreferences({ holdDictate: next });
      else await api.setPreferences({ holdDictate: next });
      const fresh = await api.holdDictateStatus?.().catch(() => null);
      if (fresh) setHoldStatus(fresh);
    } catch (e) {
      setHoldError(errorText(e));
    } finally {
      setHoldBusy(false);
    }
  };

  const requestHoldPermission = async (kind: "accessibility" | "microphone") => {
    setHoldBusy(true);
    setHoldError("");
    try {
      const result = await api.holdDictateRequestPermission(kind);
      if (result?.status) setHoldStatus(result.status);
    } catch (e) {
      setHoldError(errorText(e));
    } finally {
      setHoldBusy(false);
    }
  };

  const openHoldPrivacy = async (kind: "accessibility" | "microphone") => {
    setHoldError("");
    try {
      await api.holdDictateOpenPermissionSettings(kind);
    } catch (e) {
      setHoldError(errorText(e));
    }
  };

  const refreshHoldStatus = async () => {
    setHoldBusy(true);
    setHoldError("");
    try {
      const fresh = await api.holdDictateStatus();
      setHoldStatus(fresh);
    } catch (e) {
      setHoldError(errorText(e));
    } finally {
      setHoldBusy(false);
    }
  };

  const selectEngine = async (engineId: CuratedVoiceEngineId) => {
    setEngineNotice("");
    const engine = VOICE_ENGINES.find((item) => item.id === engineId);
    if (!engine) return;
    const readiness = engineReadiness(engineId, s);
    const patch = buildEnginePatch(engineId, s, {
      localSttId: installedLocalStt?.id,
      localTtsId: installedLocalTts?.id,
    });
    const ok = await run(() => api.setVoice(patch));
    if (!ok) return;
    if (engineId === "local" && !readiness.ready) {
      setEngineNotice(readiness.setupHint || "Local offline models need a quick download before they can speak or transcribe.");
    } else if (!readiness.ready && engine.keyProvider) {
      setEngineNotice(readiness.setupHint || `Add your ${engine.name} key in Advanced to use this engine.`);
      openAdvancedKey(engine.keyProvider);
    }
  };

  const sampleTarget = { hostId: settingsHostId(state), settings: s };
  const previewEngine = (engineId: CuratedVoiceEngineId) => {
    setEngineNotice("");
    const previewKey = `engine-preview-${engineId}`;
    if (reading.key === previewKey) {
      stopReading();
      return;
    }
    const engine = VOICE_ENGINES.find((item) => item.id === engineId);
    if (!engine) return;
    if (engineId === "device") {
      previewSystemVoice(previewKey, engine.sampleLine, s.tts.provider === "device" ? s.tts.voice : undefined, s.tts.speed);
      return;
    }
    if (engineId === "local") {
      if (previewLocalTts) {
        void playClip(previewKey, () => api.previewLocalVoiceModel(previewLocalTts.id));
      } else {
        setEngineNotice("Open Local models to preview or install an offline voice.");
      }
      return;
    }
    const readiness = engineReadiness(engineId, s);
    if (!readiness.ready) {
      setEngineNotice(readiness.setupHint || `Add your ${engine.name} key in Advanced to preview this engine.`);
      if (engine.keyProvider) openAdvancedKey(engine.keyProvider);
      return;
    }
    if (engineId === "openai" || engineId === "gemini" || engineId === "elevenlabs") {
      void previewLiveVoice(previewKey, { provider: engineId, voice: engine.defaultPreviewVoice });
      return;
    }
    if (engineId === "azure") {
      if (s.tts.provider === "azure") {
        void readAloud(previewKey, engine.sampleLine, sampleTarget);
      } else {
        setEngineNotice("Select Azure first, then tap Play a sample to hear your Azure voice.");
      }
    }
  };

  const dictationHelp =
    s.stt.provider === "device"
      ? s.device.stt
        ? "Uses the Mac's own dictation. If nothing happens, switch Dictation on in System Settings › Keyboard."
        : s.providers.local.models.some((m) => m.kind === "stt" && m.installed)
          ? "This computer has no dictation Botkins can start, so the speech model installed here writes it out."
          : platform === "win32"
            ? "Botkins can't start Windows dictation. Install a speech model under Local models to dictate in Botkins, or press Windows key + H."
            : "This computer has no built-in dictation. Install a speech model under Local models, or choose a speech service here."
      : s.stt.provider === "local"
        ? LOCAL_NOTE
        : keyNote(s, s.stt.provider, "stt") || "Your recording goes to " + (STT.find((p) => p.id === s.stt.provider)?.name ?? "it") + " to be written out.";

  const readingHelp =
    s.tts.provider === "device"
      ? "Uses the voices that come with this computer."
      : s.tts.provider === "local"
        ? LOCAL_NOTE
        : keyNote(s, s.tts.provider, "tts") || "The text goes to " + (TTS.find((p) => p.id === s.tts.provider)?.name ?? "it") + " to be read.";

  const codex = s.providers.codex;
  const liveHelp = !s.live.provider
    ? "Choose who talks. Live voice answers out loud while your bot does the work."
    : s.live.provider === "codex"
      ? !codex.available
        ? "ChatGPT isn't one of this app's model providers right now."
        : codex.signedIn
          ? "Uses your ChatGPT plan through the Codex app. Early Codex feature; a Codex update may break it."
          : "Sign in with ChatGPT in Settings › Model providers first."
      : keyNote(s, s.live.provider, "live") || "Your voice goes straight to " + (LIVE.find((p) => p.id === s.live.provider)?.name.replace(/ key$/, "") ?? "it") + " while live voice is on.";
  const azure = s.providers.azure;
  const activeVoiceList = s.tts.provider === "device" ? deviceVoices : tts.options.voices;
  const sampleBot = state.bots.find((bot) => !bot.hidden);
  const sampling = reading.key === "voice-sample";

  const accPerm = holdStatus?.permissions.accessibility ?? "not-determined";
  const micPerm = holdStatus?.permissions.microphone ?? "not-determined";
  const missingMacPerms = mac && (accPerm !== "granted" || micPerm !== "granted");

  return (
    <div className="int-section voice-settings" {...stopCancel}>
      {!s.ready && (
        <p className="set-status error-text" role="alert">
          {s.problem || "Voice settings can't be changed right now."}
        </p>
      )}
      {error && (
        <p className="set-status error-text" role="alert">
          {error}
        </p>
      )}

      <Group footer={reading.error && reading.errorKey === "voice-sample" ? <span className="error-text" role="alert">{reading.error}</span> : undefined}>
        <div className="set-row set-voice-sample">
          {sampleBot && <BotAvatar bot={sampleBot} size={48} state={sampling ? "working" : "idle"} />}
          <div className="set-voice-wave" aria-hidden="true">
            {Array.from({ length: 50 }, (_, i) => <i key={i} style={{ height: 5 + 36 * Math.abs(Math.sin(i * .93) * Math.sin(i * .063)) }} />)}
          </div>
          <button type="button" className="set-button" aria-label={sampling ? "Stop the sample" : "Play a sample"} onClick={() => sampling ? stopReading() : void readAloud("voice-sample", SAMPLE, sampleTarget)}>
            {sampling ? <Square size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
          </button>
        </div>
        {activeVoiceList.length > 0 && s.tts.provider !== "azure" ? (
          <Pick label="Voice" value={s.tts.voice ?? ""} options={activeVoiceList} change={(voice) => void change({ tts: { voice } }).catch(() => {})} />
        ) : <ValueRow label="Voice" value={s.tts.voice || TTS.find((item) => item.id === s.tts.provider)?.name} />}
      </Group>
      <Group title="In chat">
        <SwitchRow label="Read replies aloud" help="Reads each new reply in the open chat when it finishes."
          checked={!!(preferences?.readAloud ?? state.settings.readAloud)}
          onChange={(on) => void (changePreferences ? changePreferences({ readAloud: on }) : api.setPreferences({ readAloud: on })).catch((e) => setError(errorText(e)))} />
        <WorkingRow level={s.working?.level ?? DEFAULT_WORKING_LEVEL} change={(level) => void change({ working: { level } }).catch(() => {})} />
      </Group>
      <Group title="Engine" footer="Pick one everyday voice engine for dictation, reading aloud, and live calls. Your keys stay on the selected computer.">
        {activeEngine === "custom" && (
          <div className="voice-custom-banner" role="status">
            <div className="voice-custom-copy">
              <strong>Custom mix active</strong>
              <small>{describeCustomMix(s)}. Your setup stays unchanged unless you pick an engine below.</small>
            </div>
            <button type="button" className="set-button" onClick={() => setAdvancedOpen(true)}>
              Edit in Advanced
            </button>
          </div>
        )}
        <div className="voice-engine-list" role="list" aria-label="Voice engines">
          {VOICE_ENGINES.map((engine) => {
            const selected = activeEngine === engine.id;
            const readiness = engineReadiness(engine.id, s);
            const previewKey = `engine-preview-${engine.id}`;
            const playing = reading.key === previewKey;
            const disabledLocal = engine.id === "local" && !s.providers.local.available;
            return (
              <div key={engine.id} className={"voice-engine-card" + (selected ? " selected" : "")} role="listitem">
                <div className="voice-engine-copy">
                  <div className="voice-engine-title">
                    <strong>{engine.name}</strong>
                    <span className={"voice-badge" + (readiness.ready ? " ready" : " setup")}>{readiness.badge}</span>
                  </div>
                  <small>{engine.tagline}</small>
                </div>
                <div className="voice-engine-actions">
                  <button
                    type="button"
                    className="set-button"
                    disabled={disabledLocal}
                    aria-label={playing ? `Stop ${engine.name} preview` : `Preview ${engine.name}`}
                    onClick={() => previewEngine(engine.id)}
                  >
                    {playing ? <Square size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
                    {playing ? "Stop" : "Preview"}
                  </button>
                  <button
                    type="button"
                    className={"set-button" + (selected ? " primary" : "")}
                    disabled={busy || disabledLocal}
                    aria-pressed={selected}
                    onClick={() => void selectEngine(engine.id)}
                  >
                    {selected && <Check size={12} aria-hidden="true" />}
                    {selected ? "Selected" : "Use"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        {engineNotice && (
          <div className="voice-engine-notice" role="status">
            <span>{engineNotice}</span>
            {s.providers.local.available && activeEngine === "local" && !installedLocalTts && (
              <button type="button" className="set-link" onClick={() => setShowLocalModels(true)}>
                Open Local models
              </button>
            )}
          </div>
        )}
        {reading.error && reading.errorKey?.startsWith("engine-preview-") && (
          <p className="set-status error-text voice-inline" role="alert">
            {reading.error}
          </p>
        )}
      </Group>

      <Group
        title="Hold to dictate"
        footer={
          mac
            ? "Saved on this Mac only. Uses your active dictation engine from above and inserts the words into whichever app has focus."
            : "Global hold-to-dictate into other apps is macOS only right now."
        }
      >
        {mac ? (
          <>
            <SwitchRow
              label="Hold key to dictate anywhere"
              help="Off by default. Hold your chosen key in any app to speak, then release to transcribe and paste."
              checked={holdPref.enabled}
              onChange={(enabled) => void saveHoldDictate({ enabled, key: holdPref.key })}
            />
            <Row label="Hold key" help="Pick a single modifier key you can hold comfortably while speaking.">
              {(id, describedBy) => (
                <select
                  id={id}
                  aria-describedby={describedBy}
                  disabled={holdBusy}
                  value={holdPref.key}
                  onChange={(e) => void saveHoldDictate({ enabled: holdPref.enabled, key: e.target.value })}
                >
                  {HOLD_KEY_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.name}
                    </option>
                  ))}
                </select>
              )}
            </Row>
            {(holdPref.enabled || missingMacPerms) && holdStatus && (
              <div className="voice-hold-permissions">
                <div className="voice-hold-status-bar">
                  <span className="voice-hold-status-text">
                    {holdStatus.armed
                      ? `Armed: hold ${HOLD_KEY_OPTIONS.find((k) => k.id === holdPref.key)?.name ?? holdPref.key} in any app.`
                      : holdPref.enabled
                        ? "Needs macOS permissions before the hold key can listen."
                        : "Turn on the switch above when ready. macOS permissions are checked below."}
                  </span>
                  <button type="button" className="set-button" disabled={holdBusy} onClick={() => void refreshHoldStatus()}>
                    <RefreshCw size={12} aria-hidden="true" />
                    Refresh
                  </button>
                </div>

                <div className="voice-perm-card">
                  <div className="voice-perm-copy">
                    <div className="voice-perm-head">
                      <strong>{holdStatus.prompts.accessibility.title}</strong>
                      <span className={"voice-badge " + (accPerm === "granted" ? "ready" : "setup")}>
                        {permissionStateLabel(accPerm)}
                      </span>
                    </div>
                    <small>{holdStatus.prompts.accessibility.body}</small>
                  </div>
                  <div className="voice-perm-actions">
                    {accPerm !== "granted" && (
                      <button type="button" className="set-button" disabled={holdBusy} onClick={() => void requestHoldPermission("accessibility")}>
                        Prompt macOS
                      </button>
                    )}
                    <button type="button" className="set-button" onClick={() => void openHoldPrivacy("accessibility")}>
                      <ExternalLink size={12} aria-hidden="true" />
                      {holdStatus.prompts.accessibility.settingsLabel}
                    </button>
                  </div>
                </div>

                <div className="voice-perm-card">
                  <div className="voice-perm-copy">
                    <div className="voice-perm-head">
                      <strong>{holdStatus.prompts.microphone.title}</strong>
                      <span className={"voice-badge " + (micPerm === "granted" ? "ready" : "setup")}>
                        {permissionStateLabel(micPerm)}
                      </span>
                    </div>
                    <small>{holdStatus.prompts.microphone.body}</small>
                  </div>
                  <div className="voice-perm-actions">
                    {micPerm !== "granted" && micPerm !== "denied" && micPerm !== "restricted" && (
                      <button type="button" className="set-button" disabled={holdBusy} onClick={() => void requestHoldPermission("microphone")}>
                        Allow microphone
                      </button>
                    )}
                    <button type="button" className="set-button" onClick={() => void openHoldPrivacy("microphone")}>
                      <ExternalLink size={12} aria-hidden="true" />
                      {holdStatus.prompts.microphone.settingsLabel}
                    </button>
                  </div>
                </div>
              </div>
            )}
            {(holdError || holdStatus?.error) && (
              <p className="set-status error-text voice-inline" role="alert">
                <ShieldAlert size={14} aria-hidden="true" /> {holdError || holdStatus?.error}
              </p>
            )}
          </>
        ) : (
          <ValueRow
            label="Hold key to dictate anywhere"
            help="Global dictation into other apps is available on macOS first. You can still use the microphone button in any Botkins chat here."
            value="macOS only"
          />
        )}
      </Group>

      <Group title="Voice and playback">
        <div className="voice-vibe-wrap">
          <VibeShortlist
            provider={s.tts.provider}
            sampleHostId={sampleTarget.hostId}
            activeVoice={s.tts.voice}
            availableVoices={activeVoiceList}
            settings={s}
            onPick={(suggestion) => {
              const patch: VoicePatch = {
                tts: {
                  ...(suggestion.provider !== s.tts.provider && !providerLack("tts", suggestion.provider, s)
                    ? { provider: suggestion.provider as TtsProvider }
                    : {}),
                  voice: suggestion.id,
                },
              };
              if (s.live.provider && s.live.provider === suggestion.provider) {
                patch.live = { voice: suggestion.id };
              }
              void change(patch).catch(() => {});
            }}
          />
        </div>
        <Row label="Speed" help={s.tts.provider === "gemini" ? "Gemini reads at its own speed." : undefined}>
          {(id, describedBy) => (
            <span className="voice-speed">
              <Slider id={id} min={0.5} max={2} step={0.05} value={speed} aria-describedby={describedBy} aria-valuetext={speed.toFixed(2) + " times"} onValueChange={setSpeed} />
              <output htmlFor={id}>{speed.toFixed(2).replace(/0$/, "")}×</output>
            </span>
          )}
        </Row>
        <div className="set-row">
          <div className="set-label">
            <span className="set-name">How you talk in live voice</span>
            <small>{liveInput === "ptt" ? "Hold the key while you talk. Let go and it answers." : "Talk freely. It listens while you speak and answers when you pause."}</small>
          </div>
          <div className="set-control">
            <Choices label="How you talk" value={liveInput} options={LIVE_INPUTS} onChange={(next) => { setLiveInput(next); saveLiveInput(next); }} />
          </div>
        </div>
      </Group>

      {state.bots.length > 0 && (
        <Group title="Per-bot voices" footer="Give any bot its own reading voice, live voice, or working sound.">
          {state.bots.map((bot) => (
            <button key={bot.id} type="button" className="voice-feature-row" onClick={() => setEditingBotId(bot.id)}>
              <span className="voice-feature-icon" aria-hidden="true"><Volume2 size={17} /></span>
              <span className="voice-feature-copy">
                <strong>{bot.name}</strong>
                <small>{botVoiceSummary(bot.voice, s)}</small>
              </span>
              <span className="voice-feature-value">{bot.voice ? "Custom" : "Default"}</span>
              <span className="voice-feature-chevron" aria-hidden="true">›</span>
            </button>
          ))}
        </Group>
      )}

      <section className="set-group voice-advanced-section">
        <div className="set-card">
          <button
            type="button"
            className="voice-advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((open) => !open)}
          >
            <span className="voice-advanced-copy">
              <strong>Advanced</strong>
              <small>
                {describeCustomMix(s)} · {keyCount === 0 ? "No API keys saved" : keyCount + (keyCount === 1 ? " API key saved" : " API keys saved")}
              </small>
            </span>
            <span className="voice-advanced-icon" aria-hidden="true">
              {advancedOpen ? <ChevronDown size={17} /> : <ChevronRight size={17} />}
            </span>
          </button>
        </div>
      </section>

      {advancedOpen && (
        <div className="voice-advanced-body">
          <Group title="Dictation" footer="The microphone beside the message box types what you say. Nothing sends until you send it.">
            <Pick
              label="Speech to text"
              help={dictationHelp}
              value={s.stt.provider}
              options={localOption(STT, s, "stt")}
              disabledIds={s.providers.local.models.some((m) => m.kind === "stt" && m.installed) ? [] : ["local"]}
              empty={null}
              change={(provider) => void change({ stt: { provider: provider as SttProvider } }).catch(() => {})}
            />
            {keyNote(s, s.stt.provider, "stt") && KEYED.includes(s.stt.provider as VoiceKeyProvider) && (
              <SetupButton provider={NAMES[s.stt.provider as VoiceKeyProvider]} onClick={() => openAdvancedKey(s.stt.provider as VoiceKeyProvider)} />
            )}
            {s.stt.provider === "azure" ? (
              <TypedPick label="Model" value={s.stt.model ?? ""} options={stt.options.models} typing={OTHER_MODEL} change={(model) => change({ stt: { model } })} />
            ) : (
              stt.options.models.length > 0 && <Pick label="Model" value={s.stt.model ?? ""} options={stt.options.models} change={(model) => void change({ stt: { model } }).catch(() => {})} />
            )}
            {s.stt.provider !== "device" && (
              <TextRow label="Language" help="Such as en or en-US. Leave it empty to let the service tell." value={s.stt.language ?? ""} placeholder="Automatic" save={(language) => change({ stt: { language } })} />
            )}
            {stt.error && <p className="set-status error-text voice-inline">{stt.error}</p>}
          </Group>

          <Group title="Reading aloud">
            <Pick
              label="Text to speech"
              help={readingHelp}
              value={s.tts.provider}
              options={localOption(TTS, s, "tts")}
              disabledIds={s.providers.local.models.some((m) => m.kind === "tts" && m.installed) ? [] : ["local"]}
              empty={null}
              change={(provider) => void change({ tts: { provider: provider as TtsProvider } }).catch(() => {})}
            />
            {keyNote(s, s.tts.provider, "tts") && KEYED.includes(s.tts.provider as VoiceKeyProvider) && (
              <SetupButton provider={NAMES[s.tts.provider as VoiceKeyProvider]} onClick={() => openAdvancedKey(s.tts.provider as VoiceKeyProvider)} />
            )}
            {s.tts.provider === "azure" ? (
              <>
                <TypedPick label="Model" value={s.tts.model ?? ""} options={tts.options.models} typing={OTHER_MODEL} change={(model) => change({ tts: { model, voice: "" } })} />
                <TypedPick label="Voice" value={s.tts.voice ?? ""} options={tts.options.voices} typing={OTHER_VOICE} change={(voice) => change({ tts: { voice } })} />
              </>
            ) : (
              <>
                {tts.options.models.length > 0 && <Pick label="Model" value={s.tts.model ?? ""} options={tts.options.models} change={(model) => void change({ tts: { model } }).catch(() => {})} />}
                {activeVoiceList.length > 0 && (
                  <Pick label="Voice" value={s.tts.voice ?? ""} options={activeVoiceList} change={(voice) => void change({ tts: { voice } }).catch(() => {})} />
                )}
              </>
            )}
            {tts.error && <p className="set-status error-text voice-inline">{tts.error}</p>}
          </Group>

          <Group
            title="Live voice"
            actions={
              canPreviewLiveProvider(s.live.provider) && !providerLack("live", s.live.provider, s) ? (
                <button
                  type="button"
                  className="set-button"
                  aria-label={reading.key === "voice-live-sample" ? "Stop the live voice sample" : "Play a live voice sample"}
                  onClick={() => void previewLiveVoice("voice-live-sample", { provider: s.live.provider!, ...(s.live.voice && { voice: s.live.voice }) })}
                >
                  {reading.key === "voice-live-sample" ? <Square size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                  {reading.key === "voice-live-sample" ? "Stop" : "Play a sample"}
                </button>
              ) : undefined
            }
            footer={
              reading.error && reading.errorKey === "voice-live-sample" ? (
                <span className="error-text" role="alert">{reading.error}</span>
              ) : (
                "With the message box empty, Send becomes Live Voice. Press it and talk."
              )
            }
          >
            <Pick
              label="Live voice by"
              help={liveHelp}
              value={s.live.provider ?? ""}
              options={LIVE.filter((p) => p.id)}
              empty="None chosen yet"
              disabledIds={codex.available ? [] : ["codex"]}
              change={(provider) => {
                if (reading.key === "voice-live-sample") stopReading();
                void change({ live: { provider: (provider || null) as LiveProvider | null } }).catch(() => {});
              }}
            />
            {!!s.live.provider && keyNote(s, s.live.provider, "live") && KEYED.includes(s.live.provider as VoiceKeyProvider) && (
              <SetupButton provider={NAMES[s.live.provider as VoiceKeyProvider]} onClick={() => openAdvancedKey(s.live.provider as VoiceKeyProvider)} />
            )}
            {s.live.provider === "azure" ? (
              <TypedPick label="Model" value={s.live.model ?? ""} options={liveOptions.options.models} typing={OTHER_MODEL} change={(model) => change({ live: { model } })} />
            ) : (
              liveOptions.options.models.length > 0 && <Pick label="Model" value={s.live.model ?? ""} options={liveOptions.options.models} change={(model) => void change({ live: { model } }).catch(() => {})} />
            )}
            {s.live.provider === "azure" ? (
              <TypedPick
                label="Voice"
                value={s.live.voice ?? ""}
                options={liveOptions.options.voices}
                typing={OTHER_LIVE_VOICE}
                change={(voice) => {
                  if (reading.key === "voice-live-sample") stopReading();
                  return change({ live: { voice } });
                }}
              />
            ) : liveOptions.options.voices.length > 0 && (
              <Pick
                label="Voice"
                value={s.live.voice ?? ""}
                options={liveOptions.options.voices}
                change={(voice) => {
                  if (reading.key === "voice-live-sample") stopReading();
                  void change({ live: { voice } }).catch(() => {});
                }}
              />
            )}
            {liveOptions.error && <p className="set-status error-text voice-inline">{liveOptions.error}</p>}
          </Group>

          {s.providers.local.available && (
            <Group title="Local models">
              <button type="button" className="voice-feature-row" onClick={() => setShowLocalModels(true)}>
                <span className="voice-feature-icon" aria-hidden="true"><Cpu size={17} /></span>
                <span className="voice-feature-copy">
                  <strong>Manage local voice models</strong>
                  <small>Speech models that run offline on this computer</small>
                </span>
                <span className="voice-feature-value">{localCount === 0 ? "None" : localCount + " installed"}</span>
                <span className="voice-feature-chevron" aria-hidden="true">›</span>
              </button>
            </Group>
          )}

          <Group title="Keys and servers" footer="Stored in the system keychain and never shown again.">
            <div className="voice-sub">OpenAI</div>
            <TextRow label="Address" help="Change it only for a service that works like OpenAI's. A saved key is removed when the address changes." value={s.providers.openai.baseUrl} wide save={(baseUrl) => change({ providers: { openai: { baseUrl } } })} />
            <KeyRow provider="openai" has={s.providers.openai.hasKey} busy={busy} dropped={dropped.includes("openai")} save={saveKey("openai")} />

            <div className="voice-sub">Azure</div>
            <div className="set-row">
              <div className="set-label">
                <span className="set-name">Service</span>
              </div>
              <div className="set-control">
                <Choices
                  label="Azure service"
                  value={azure.kind}
                  options={[
                    { id: "openai", name: "Azure OpenAI" },
                    { id: "speech", name: "Azure Speech" },
                  ]}
                  onChange={(kind) => void change({ providers: { azure: { kind } } }).catch(() => {})}
                />
              </div>
            </div>
            <TextRow label="Endpoint" help={azure.kind === "speech" ? "Your resource's address, or leave it empty and give the region. Live voice needs the address." : "Such as https://your-name.openai.azure.com"} value={azure.endpoint ?? ""} wide save={(endpoint) => change({ providers: { azure: { endpoint } } })} />
            {azure.kind === "speech" && <TextRow label="Region" help="Such as eastus." value={azure.region ?? ""} save={(region) => change({ providers: { azure: { region } } })} />}
            {azure.kind === "openai" && (
              <>
                <TextRow label="Dictation deployment" help="The name of your speech-to-text deployment." value={azure.sttDeployment ?? ""} save={(sttDeployment) => change({ providers: { azure: { sttDeployment } } })} />
                <TextRow label="Reading deployment" help="The name of your text-to-speech deployment." value={azure.ttsDeployment ?? ""} save={(ttsDeployment) => change({ providers: { azure: { ttsDeployment } } })} />
              </>
            )}
            <KeyRow provider="azure" has={azure.hasKey} busy={busy} dropped={dropped.includes("azure")} save={saveKey("azure")} />

            <div className="voice-sub">ElevenLabs</div>
            <KeyRow provider="elevenlabs" has={s.providers.elevenlabs.hasKey} busy={busy} dropped={dropped.includes("elevenlabs")} save={saveKey("elevenlabs")} />
            <TextRow label="Agent ID" help="For live voice. Leave it empty and Botkins makes an agent for you." value={s.providers.elevenlabs.agentId ?? ""} save={(agentId) => change({ providers: { elevenlabs: { agentId } } })} />

            <div className="voice-sub">Gemini</div>
            <KeyRow provider="gemini" has={s.providers.gemini.hasKey} busy={busy} dropped={dropped.includes("gemini")} save={saveKey("gemini")} />

            <div className="voice-sub">Your own server</div>
            <TextRow
              label="Address"
              help="Any OpenAI-compatible speech server."
              value={s.providers.custom.baseUrl ?? ""}
              placeholder="http://localhost:8000/v1"
              wide
              save={(baseUrl) => change({ providers: { custom: { baseUrl } } })}
            />
            <KeyRow provider="custom" has={s.providers.custom.hasKey} busy={busy} optional dropped={dropped.includes("custom")} save={saveKey("custom")} />
          </Group>
        </div>
      )}

      <p className="set-foot voice-note">
        {mac ? "Saved on this computer, for every phone. macOS asks for microphone access the first time you dictate or start live voice." : "Saved on this computer, for every phone. Botkins uses the microphone only while you dictate or live voice is on."}
      </p>
    </div>
  );
}
