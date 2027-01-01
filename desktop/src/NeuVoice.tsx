import { useEffect, useRef, useState } from "react";
import { neuLanguages, presets, sample } from "./shared/neuVoices";
import { Capture, asrId, checked, neuBytes, requiredVoicePack, downloadNeu } from "./shared/tinyAsr";
import { neuKey, previewNeu, stopReading, type NeuStatus } from "./voice";

// Decode only the beginning. A small compressed file can contain hours of audio.
async function referencePcm(file: Blob, active: () => boolean) {
  if (file.size > 128 << 20) throw new Error("Choose a smaller recording.");
  const { Input, BlobSource, AudioBufferSink, WAVE, MP3, MP4, WEBM, ADTS, OGG, FLAC } = await import("mediabunny");
  const input = new Input({ source: new BlobSource(file), formats: [WAVE, MP3, MP4, WEBM, ADTS, OGG, FLAC] });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) throw new Error("Missing audio.");
    const rate = await track.getSampleRate();
    const channels = await track.getNumberOfChannels();
    if (rate < 8000 || rate > 96000 || channels < 1 || channels > 2) throw new Error("Unsupported recording.");
    const mono = new Float32Array(rate * 20);
    let count = 0;
    for await (const { buffer } of new AudioBufferSink(track).buffers()) {
      if (!active() || buffer.sampleRate !== rate || buffer.numberOfChannels !== channels) throw new Error("Invalid audio.");
      const left = buffer.getChannelData(0);
      const right = channels === 2 ? buffer.getChannelData(1) : left;
      const n = Math.min(buffer.length, mono.length - count);
      for (let i = 0; i < n; i++) mono[count++] = (left[i] + right[i]) / 2;
      if (count === mono.length) break;
    }
    if (count < rate * 2 || !active()) throw new Error("Choose at least 2 seconds of clear speech.");
    const ctx = new OfflineAudioContext(1, Math.floor(count * 16000 / rate), 16000);
    const source = ctx.createBufferSource();
    source.buffer = ctx.createBuffer(1, count, rate);
    source.buffer.copyToChannel(mono.subarray(0, count), 0);
    source.connect(ctx.destination);
    source.start();
    const audio = await ctx.startRendering();
    return new Uint8Array(Int16Array.from(audio.getChannelData(0), x => Math.max(-32768, Math.min(32767, Math.round(x * 32767)))).buffer);
  } finally { input.dispose(); }
}

type Bot = { id: string; name: string };

export function NeuModel({ bots }: { bots: Bot[] }) {
  const [id, select] = useState("");
  const bot = bots.find(b => b.id === id) ?? bots[0];
  if (!bot) return null;
  return <NeuVoice key={bot.id} botId={bot.id} bots={bots} changeBot={select} open={!!id} />;
}

export function NeuVoice({ botId, bots, changeBot, open }: { botId: string; bots?: Bot[]; changeBot?: (id: string) => void; open?: boolean }) {
  const [missing, offerPack] = useState(false);
  const [estimate, setSize] = useState({ pack: "", bytes: 0 });
  const [status, update] = useState<NeuStatus>();
  const [selected, setSelected] = useState(() => localStorage.getItem(neuKey(botId)) || "");
  const [saved, savedVoice] = useState(selected);
  const [lang, setLang] = useState(() => presets.find(v => "preset:" + v.id === selected)?.language ?? "en");
  const [digest, setDigest] = useState("");
  const [consent, agree] = useState(false);
  const [attested, attest] = useState(false);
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
    audio.current = undefined; offerPack(false);
    void neu?.({ op: "discard" });
    setRecording(false);
    edit("");
    rename("");
    reviewed(false);
    note("");
    working(false);
  }
  useEffect(() => {
    void neu?.({ op: "status" }).then(info => {
      update(info);
      const voice = info.voices?.find(v => v.id === saved);
      if (voice) setLang(voice.language);
    }).catch(() => {});
    function hide() { if (document.hidden) reset(); }
    document.addEventListener("visibilitychange", hide);
    return () => { document.removeEventListener("visibilitychange", hide); reset(); };
  }, [botId]);
  const transfer = window.tinyAsr;
  const pack = status ? requiredVoicePack(status, lang, consent) : "";
  useEffect(() => {
    let live = true;
    if (transfer && pack) void neuBytes(transfer, pack).then(bytes => {
      if (live) setSize({ pack, bytes });
    }).catch(() => { if (live) note("Couldn’t check download size. Reopen this model to retry."); });
    return () => { live = false; };
  }, [transfer, pack, !!status]);
  const size = estimate.pack === pack ? estimate.bytes : 0;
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
  const terms = "From Bighelp on GitHub under the NeuTTS Open License 1.1. Download if eligible. Commercial use has a $1M annual group revenue limit.";
  function choose(id: string) {
    stopReading();
    if (id) localStorage.setItem(neuKey(botId), id);
    else localStorage.removeItem(neuKey(botId));
    savedVoice(id); setSelected(id);
  }
  if (!neu || !transfer || !status?.available) return selected ? <button type="button" onClick={() => choose("")}>Turn off unavailable NeuTTS voice</button> : null;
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
    try {
      const data = await referencePcm(file, active);
      if (active()) await transcript(data, active);
    } catch {
      if (active()) note("Choose a playable mono or stereo recording, at least 2 seconds and up to 128 MB.");
    }
  }
  async function transcript(data: Uint8Array, active: () => boolean) {
    offerPack(false);
    if (!active()) return;
    audio.current = data;
    reviewed(false);
    edit("");
    const capture = new Capture(window.tinyAsr!, () => {}, () => {});
    stop.current = () => void capture.cancel();
    try {
      await capture.open(lang);
      for (let i = 0; i < data.length && active(); i += 16000) {
        capture.push(btoa(String.fromCharCode(...data.subarray(i, i + 16000))));
        await capture.drain();
      }
      if (!active()) return;
      const words = await capture.finish();
      if (active()) edit(words);
    } catch {
      await capture.cancel();
      if (active()) { offerPack(true); note("Download TinyASR or type the exact words."); }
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
        const timer = setTimeout(end, 20000);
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
  const visible = voice ?? options.find(v => "preset:" + v.id === selected);
  const current = voices.find(v => v.id === saved)?.name ?? (saved && !saved.startsWith("preset:") ? "Voice unavailable" : saved.replace("preset:", ""));
  return <details className="set-more" open={open} onToggle={e => {
    if (!e.currentTarget.open) { reset(); agree(false); attest(false); }
  }}>
    <summary>Text to speech · NeuTTS Mini 1 <small>{current || "Off"}</small></summary>
    <div className="set-more-body">
    {bots && <label>Bot<select value={botId} disabled={busy} onChange={e => changeBot?.(e.target.value)}>
      {bots.map(b => <option value={b.id} key={b.id}>{b.name}</option>)}
    </select></label>}
    <small>Synthetic voice. Only on this computer. Overrides reading for this bot. Never use synthetic voices to impersonate someone or mislead others.</small>
    <label>Language<select value={lang} disabled={busy} onChange={e => { reset(); agree(false); attest(false); setLang(e.target.value); setSelected(""); }}>
      {neuLanguages.map(id => <option key={id} value={id}>{new Intl.DisplayNames(["en"], { type: "language" }).of(id)}</option>)}
    </select></label>
    {pack && size > 0 && <>
      <small>{terms}</small>
      <button type="button" disabled={busy} onClick={() => run(download)}>{label}</button>
    </>}
    <details><summary>Advanced model options</summary>
    <p>For manual import, obtain your own licensed files from neuphonic/neutts-mini-1 on Hugging Face. Review Open License 1.1 and its commercial limits. Choose the folder with SHA256SUMS and the GGUF files. Include the encoder only to create voices and the dictionary for Japanese.</p>
    <label>Trusted SHA-256 of the official SHA256SUMS file
      <input value={digest} onChange={e => setDigest(e.target.value.trim())} />
    </label>
    <button type="button" disabled={busy || !/^[a-fA-F0-9]{64}$/.test(digest)} onClick={() => run(async () => {
      await invoke({ op: "import", digest });
      await refresh();
    })}>Import model</button>
    </details>
    {saved && <button type="button" disabled={busy} onClick={() => choose("")}>Use configured provider</button>}
    {status.ready && <>
      <button type="button" disabled={busy} onClick={() => {
        if (window.confirm("Remove the model from this computer? Saved voices will be unavailable.")) run(async () => {
          await invoke({ op: "removeModel" }); await refresh();
        });
      }}>Remove model</button>
      {!pack && !consent && <>
      <label>Built-in voices<select disabled={busy} value={selected.startsWith("preset:") ? selected : ""} onChange={e => { note(""); setSelected(e.target.value); }}>
        <option value="">Choose a preset</option>
        {options.map(v => <option key={v.id} value={"preset:" + v.id}>{v.id[0].toUpperCase() + v.id.slice(1)}{v.replacement ? " (legacy)" : ""}</option>)}
      </select></label>
      <label>My voices<select disabled={busy} value={voice?.id ?? ""} onChange={e => {
        const next = voices.find(v => v.id === e.target.value);
        setSelected(e.target.value); note("");
        if (next) setLang(next.language);
      }}>
        <option value="">Choose a saved voice</option>
        {voices.map(v => <option key={v.id} value={v.id}>{v.name} ({v.language})</option>)}
      </select></label>
      {visible && <button type="button" disabled={busy} onClick={() => run(async () => {
        stop.current = stopReading;
        const language = voice?.language ?? presets.find(v => "preset:" + v.id === selected)?.language ?? lang;
        await previewNeu(sample[language], selected);
      })}>Preview synthetic voice</button>}
      {visible && <button type="button" disabled={busy} onClick={() => { choose(selected); note("Voice saved."); }}>Save</button>}
      </>}
      {voice && !consent && <>
        <button type="button" disabled={busy} onClick={() => {
          const next = window.prompt("Voice name", voice.name);
          if (next?.trim()) run(async () => { await invoke({ op: "rename", id: voice.id, name: next }); await refresh(); });
        }}>Rename</button>
        <button type="button" disabled={busy} onClick={() => {
          if (window.confirm("Delete this voice for every bot on this computer?")) run(async () => {
            await invoke({ op: "delete", id: voice.id }); setSelected(""); await refresh();
          });
        }}>Delete</button>
      </>}
      {status.canCreate && !consent && <button type="button" disabled={busy} onClick={() => { reset(); agree(true); }}>Create a synthetic voice</button>}
      {status.canCreate && consent && !pack && <>
        <label><input type="checkbox" checked={attested} disabled={busy} onChange={e => { reset(); attest(e.target.checked); }} /> I am the speaker or have their explicit consent to create and use this synthetic voice.</label>
        {attested && <>
          <small>Aim for 5–8 seconds of clean speech. Only the first 20 seconds are used. Audio stays here. Check the words before previewing.</small>
          <input aria-label="Import voice recording" type="file" accept="audio/*" disabled={busy} onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) { reset(); run(active => transcribe(file, active)); }
          }} />
          <button type="button" disabled={busy && !recording} onClick={() => { if (recording) stop.current?.(); else { reset(); run(record); } }}>{recording ? "Stop recording" : "Record"}</button>
          {audio.current && <>
            {missing && <button type="button" disabled={busy} onClick={() => run(async active => {
              const id = asrId();
              stop.current = () => void transfer?.({ op: "abort", id });
              note("Downloading and verifying TinyASR…");
              await checked(transfer!, { op: "install", lang, id });
              if (active()) { note(""); await transcript(audio.current!, active); }
            })}>Download TinyASR and transcribe (up to 42 MB)</button>}
            <label>Voice name<input maxLength={64} value={name} onChange={e => rename(e.target.value)} /></label>
            <label>Exact reference words<textarea disabled={busy} maxLength={800} value={text} onChange={e => { reviewed(false); edit(e.target.value); }} /></label>
            <button type="button" disabled={busy || !text.trim()} onClick={() => run(async active => {
              reviewed(false);
              const id = crypto.randomUUID();
              stop.current = () => void invoke({ op: "stop", id });
              await invoke({ op: "create", id, pcm: audio.current, language: lang, transcript: text, consent: attested });
              if (!active()) return;
              stop.current = stopReading;
              if (await previewNeu(sample[lang], "draft") && active()) reviewed(true);
            })}>Preview new synthetic voice</button>
            <button type="button" disabled={!ready || busy || !name.trim()} onClick={() => run(async () => {
              const id = await invoke({ op: "save", name, consent: attested });
              choose(id); reset(); agree(false); attest(false); await refresh();
            })}>Save and select</button>
          </>}
        </>}
      </>}
    </>}
    {(busy || consent) && <button type="button" onClick={() => { reset(); agree(false); attest(false); }}>Cancel and start over</button>}
    <small role="status">{message}</small>
    </div>
  </details>;
}
