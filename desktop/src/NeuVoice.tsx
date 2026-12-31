import { useEffect, useRef, useState } from "react";
import { neuLanguages, presets, sample } from "./shared/neuVoices";
import { Capture, neuBytes, neuPacks, downloadNeu } from "./shared/tinyAsr";
import { neuKey, previewNeu, stopReading, type NeuStatus } from "./voice";
import { More } from "./SettingsRows";

async function mono(file: Blob) {
  if (file.size > 8 << 20) throw new Error("Choose a smaller recording.");
  const ctx = new AudioContext({ sampleRate: 16000 });
  try {
    const audio = await ctx.decodeAudioData(await file.arrayBuffer());
    if (audio.duration < 2 || audio.duration > 12) throw new Error("Choose 2 to 12 seconds of clear speech.");
    const data = Int16Array.from(audio.getChannelData(0), x => Math.max(-32768, Math.min(32767, Math.round(x * 32767))));
    return new Uint8Array(data.buffer);
  } finally { await ctx.close(); }
}

export function NeuVoice({ botId }: { botId: string }) {
  const [pack, selectPack] = useState("base");
  const [size, setSize] = useState(0);
  const [status, update] = useState<NeuStatus>();
  const [selected, setSelected] = useState(() => localStorage.getItem(neuKey(botId)) || "");
  const [lang, setLang] = useState("en");
  const [digest, setDigest] = useState("");
  const [consent, agree] = useState(false);
  const [text, edit] = useState("");
  const [name, rename] = useState("");
  const [ready, reviewed] = useState(false);
  const [message, note] = useState("");
  const [busy, working] = useState(false);
  const [recording, setRecording] = useState(false);
  const audio = useRef<Uint8Array | undefined>(undefined);
  const stop = useRef<(() => void) | undefined>(undefined);
  const sequence = useRef(0);
  const neu = window.neu;
  const refresh = () => neu?.({ op: "status" }).then(update);
  function reset() {
    sequence.current++;
    stop.current?.();
    stop.current = undefined;
    audio.current = undefined;
    void neu?.({ op: "discard" });
    setRecording(false);
    edit("");
    rename("");
    reviewed(false);
    note("");
    working(false);
  }
  useEffect(() => {
    void refresh()?.catch(() => {});
    function hide() { if (document.hidden) reset(); }
    document.addEventListener("visibilitychange", hide);
    return () => { document.removeEventListener("visibilitychange", hide); reset(); };
  }, [botId]);
  const transfer = window.tinyAsr;
  useEffect(() => {
    let live = true;
    setSize(0);
    if (transfer && status) void neuBytes(transfer, pack).then(bytes => { if (live) setSize(bytes); }).catch(() => {});
    return () => { live = false; };
  }, [transfer, pack, !!status]);
  async function download(valid: () => boolean) {
    if (!transfer || !size) return;
    const job = downloadNeu(transfer, pack, size, note);
    stop.current = job.cancel;
    try {
      await job.done;
      if (valid()) await refresh();
    } catch {
      if (valid()) note("Download failed. Check your connection and storage, then retry.");
    }
  }
  const label = "Download " + Math.ceil(size / 1000000) + " MB";
  const terms = "From Bighelp on GitHub under the NeuTTS Open License 1.1. Review the commercial limits. Replaces the installed pack with the selected components.";
  function choose(id: string) {
    stopReading();
    if (id) localStorage.setItem(neuKey(botId), id);
    else localStorage.removeItem(neuKey(botId));
    setSelected(id);
  }
  if (!neu || !status?.available) return selected ? <button type="button" onClick={() => choose("")}>Turn off unavailable NeuTTS voice</button> : null;
  const invoke = neu;
  function run(action: (active: () => boolean) => Promise<void>) {
    const id = ++sequence.current;
    const active = () => sequence.current === id;
    note("");
    working(true);
    void action(active).catch(() => {
      if (active()) note("Couldn’t complete this step. Check the model files, language and recording permissions.");
    }).finally(() => {
      if (active()) { working(false); stop.current = undefined; }
    });
  }
  async function transcribe(file: Blob, active: () => boolean) {
    const data = await mono(file);
    if (!active()) return;
    audio.current = data;
    reviewed(false);
    edit("");
    const capture = new Capture(window.tinyAsr!, () => {}, () => {});
    stop.current = () => void capture.cancel();
    try {
      await capture.open(lang);
      for (let i = 0; i < data.length && active(); i += 16000)
        capture.push(btoa(String.fromCharCode(...data.subarray(i, i + 16000))));
      const words = await capture.finish();
      if (active()) edit(words);
    } catch {
      await capture.cancel();
      if (active()) note("Install this language in TinyASR or type the exact reference words.");
    }
  }
  async function record(active: () => boolean) {
    stopReading();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const close = () => stream.getTracks().forEach(track => track.stop());
    try {
      if (!active()) return;
      const recorder = new MediaRecorder(stream);
      setRecording(true);
      const file = await new Promise<Blob>((resolve, reject) => {
        const end = () => { if (recorder.state !== "inactive") recorder.stop(); close(); };
        stop.current = end;
        const timer = setTimeout(end, 8000);
        recorder.ondataavailable = event => { clearTimeout(timer); resolve(event.data); };
        recorder.onerror = () => { clearTimeout(timer); reject(); };
        recorder.start();
      });
      if (active()) { setRecording(false); await transcribe(file, active); }
    } finally { close(); if (active()) setRecording(false); }
  }
  const voices = status.voices ?? [];
  const options = presets.filter(v => v.language === lang);
  const voice = voices.find(v => v.id === selected);
  const current = voice?.name ?? (selected && !selected.startsWith("preset:") ? "Voice unavailable" : selected.replace("preset:", ""));
  return <More label="NeuTTS Mini 1 · synthetic voice" value={current || "Off"}>
    <small>Only on this computer. Overrides reading for this bot. Never use synthetic voices to impersonate someone or mislead others.</small>
    {size > 0 && <>
      <small>{terms}</small>
      <label>Download options<select value={pack} disabled={busy} onChange={event => selectPack(event.target.value)}>
        {neuPacks.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
      </select></label>
      <button type="button" disabled={busy} onClick={() => run(download)}>{label}</button>
    </>}
    <p>For manual import, obtain your own licensed files from neuphonic/neutts-mini-1 on Hugging Face. Review Open License 1.1 and its commercial limits. Choose the folder with SHA256SUMS and the GGUF files. Include the encoder only to create voices and the dictionary for Japanese.</p>
    <label>Trusted SHA-256 of the official SHA256SUMS file
      <input value={digest} onChange={e => setDigest(e.target.value.trim())} />
    </label>
    <button type="button" disabled={busy || !/^[a-fA-F0-9]{64}$/.test(digest)} onClick={() => run(async () => {
      await invoke({ op: "import", digest });
      await refresh();
    })}>Import model</button>
    {selected && <button type="button" onClick={() => choose("")}>Use configured provider</button>}
    {status.ready && <>
      <button type="button" disabled={busy} onClick={() => {
        if (window.confirm("Remove the model from this computer? Saved voices will be unavailable.")) run(async () => {
          await invoke({ op: "removeModel" }); await refresh();
        });
      }}>Remove model</button>
      <label>Language<select value={lang} disabled={busy} onChange={e => { reset(); setLang(e.target.value); }}>
        {neuLanguages.map(id => <option key={id} value={id}>{new Intl.DisplayNames(["en"], { type: "language" }).of(id)}</option>)}
      </select></label>
      <label>Built-in voices<select disabled={busy} value={selected.startsWith("preset:") ? selected : ""} onChange={e => choose(e.target.value)}>
        <option value="">Choose a preset</option>
        {options.map(v => <option key={v.id} value={"preset:" + v.id}>{v.id[0].toUpperCase() + v.id.slice(1)}{v.replacement ? " (legacy)" : ""}</option>)}
      </select></label>
      <label>My voices<select disabled={busy} value={voice?.id ?? ""} onChange={e => choose(e.target.value)}>
        <option value="">Choose a saved voice</option>
        {voices.map(v => <option key={v.id} value={v.id}>{v.name} ({v.language})</option>)}
      </select></label>
      {selected && <button type="button" disabled={busy} onClick={() => run(async () => {
        stop.current = stopReading;
        const language = voice?.language ?? presets.find(v => "preset:" + v.id === selected)?.language ?? lang;
        await previewNeu(sample[language], selected);
      })}>Preview synthetic voice</button>}
      {voice && <>
        <button type="button" disabled={busy} onClick={() => {
          const next = window.prompt("Voice name", voice.name);
          if (next?.trim()) run(async () => { await invoke({ op: "rename", id: voice.id, name: next }); await refresh(); });
        }}>Rename</button>
        <button type="button" disabled={busy} onClick={() => {
          if (window.confirm("Delete this voice for every bot on this computer?")) run(async () => {
            await invoke({ op: "delete", id: voice.id }); await refresh();
          });
        }}>Delete</button>
      </>}
      {status.clone ? <>
        <label><input type="checkbox" checked={consent} onChange={e => { reset(); agree(e.target.checked); }} /> I am the speaker or have their explicit consent to create and use this synthetic voice.</label>
        {consent && <>
          <small>Use 5–8 seconds of clean speech. Audio stays here. Check every word before previewing.</small>
          <input aria-label="Import voice recording" type="file" accept="audio/*" disabled={busy} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) { reset(); run(active => transcribe(file, active)); }
          }} />
          <button type="button" disabled={busy && !recording} onClick={() => { if (recording) stop.current?.(); else { reset(); run(record); } }}>{recording ? "Stop recording" : "Record"}</button>
          {audio.current && <>
            <label>Voice name<input maxLength={64} value={name} onChange={e => rename(e.target.value)} /></label>
            <label>Exact reference words<textarea disabled={busy} maxLength={800} value={text} onChange={e => { reviewed(false); edit(e.target.value); }} /></label>
            <button type="button" disabled={busy || !text.trim()} onClick={() => run(async active => {
              reviewed(false);
              const id = crypto.randomUUID();
              stop.current = () => void invoke({ op: "stop", id });
              await invoke({ op: "create", id, pcm: audio.current, language: lang, transcript: text, consent });
              if (!active()) return;
              stop.current = stopReading;
              if (await previewNeu(sample[lang], "draft") && active()) reviewed(true);
            })}>Preview new synthetic voice</button>
            <button type="button" disabled={!ready || busy || !name.trim()} onClick={() => run(async () => {
              const id = await invoke({ op: "save", name, consent });
              choose(id); reset(); agree(false); await refresh();
            })}>Save and select</button>
          </>}
        </>}
      </> : <small>Creating a voice requires the encoder and protected device storage. Presets need neither.</small>}
      {(busy || consent) && <button type="button" onClick={() => { reset(); agree(false); }}>Cancel and start over</button>}
    </>}
    <small role="status">{message}</small>
  </More>;
}
