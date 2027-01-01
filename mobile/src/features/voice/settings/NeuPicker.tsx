import { Alert, AppState, Platform } from "react-native";
import { useEffect, useRef, useState } from "react";
import { Field, Group, More, Row } from "@/ui";
import { neuLanguages, presets, sample } from "../../../../../desktop/src/shared/neuVoices";
import { Capture, asrId, checked, neuBytes, requiredVoicePack, downloadNeu, languageName } from "../../../../../desktop/src/shared/tinyAsr";
import { Choice } from "./shared";
import { setPhoneVoice, usePhoneVoice } from "../prefs";
import { audioModule, duplexAudio, fileSystemModule } from "../native";
import { bridge, tinyModule, tinyRecording } from "../tinyAsr";
import { neuModule, neuRequest, type Status } from "../neu";
import { stopSpeech } from "../tts";

export function NeuPicker({ bot }: { bot: string }) {
  const selected = usePhoneVoice(s => s.synthetic?.[bot] ?? "");
  if (!neuModule() || !tinyModule()) return selected ? <Group><Row title="Turn off unavailable NeuTTS voice" onPress={() => {
    setPhoneVoice({ synthetic: { ...usePhoneVoice.getState().synthetic, [bot]: "" } });
  }} /></Group> : null;
  return <More title="Text to speech · NeuTTS Mini 1"><VoiceSetup bot={bot} saved={selected} /></More>;
}

// Collapsing the panel unmounts the session and releases capture and playback.
export function VoiceSetup({ bot, saved }: { bot: string; saved: string }) {
  const [selected, select] = useState(saved);
  const [lang, language] = useState(() => presets.find(v => "preset:" + v.id === saved)?.language ?? "en");
  const [estimate, setSize] = useState({ pack: "", bytes: 0 });
  const [manual, toggleManual] = useState(false);
  const [missing, offerPack] = useState(false);
  const picking = useRef(false);
  const [status, update] = useState<Status>();
  const [message, note] = useState("");
  const [digest, hash] = useState("");
  const [consent, attest] = useState(false);
  const [reference, edit] = useState("");
  const [nextName, setNextName] = useState("");
  const [name, rename] = useState("");
  const [reviewed, review] = useState(false);
  const [busy, working] = useState(false);
  const [recording, mic] = useState(false);
  const audio = useRef<string[]>([]);
  const stop = useRef<(() => void) | undefined>(undefined);
  const sequence = useRef(0);
  const native = neuModule();
  const refresh = async () => update(await neuRequest<Status>({ op: "status" }));
  function cancel() {
    sequence.current++;
    stop.current?.();
    stop.current = undefined;
    audio.current = [];
    offerPack(false); hash("");
    note(""); working(false); mic(false); edit(""); rename(""); review(false); attest(false);
  }
  useEffect(() => {
    if (!native) return;
    void neuRequest<Status>({ op: "status" }).then(info => {
      update(info);
      const voice = info.voices.find(v => v.id === saved);
      if (voice) language(voice.language);
    }).catch(() => note("Check protected storage."));
    const sub = AppState.addEventListener("change", state => { if (state === "background" && !picking.current) cancel(); });
    return () => { sub.remove(); cancel(); };
  }, [!!native]);
  const transfer = tinyModule() ? bridge : undefined;
  const pack = status ? requiredVoicePack(status, lang, consent) : "";
  const size = estimate.pack === pack ? estimate.bytes : 0;
  useEffect(() => {
    let live = true;
    if (transfer && pack) void neuBytes(transfer, pack).then(bytes => {
      if (live) setSize({ pack, bytes });
    }).catch(() => { if (live) note("Couldn’t check download size. Reopen this model to retry."); });
    return () => { live = false; };
  }, [transfer, pack]);
  function selectVoice(id: string) {
    cancel();
    const voice = status?.voices.find(v => v.id === id);
    if (voice) language(voice.language);
    select(id);
  }
  async function download(valid: () => boolean) {
    if (!transfer || !pack || !size) return;
    const job = downloadNeu(transfer, pack, size, note);
    stop.current = job.cancel;
    try {
      await job.done;
      if (!valid()) return;
      const next = await neuRequest<Status>({ op: "status" });
      if (!valid()) return;
      update(next);
      if (requiredVoicePack(next, lang, consent)) throw new Error();
    } catch {
      if (valid()) note("Download failed. Check your connection and storage, then retry.");
    }
  }
  function choose(id: string) {
    stopSpeech(); select(id);
    setPhoneVoice({ synthetic: { ...usePhoneVoice.getState().synthetic, [bot]: id } });
  }
  if (!native) return null;
  const local = native;
  function run(task: (valid: () => boolean) => Promise<void>) {
    if (picking.current) return;
    const epoch = ++sequence.current;
    const valid = () => sequence.current === epoch;
    working(true); note("");
    stop.current = () => local.stop();
    void task(valid).catch(() => {
      if (valid()) note("Check the licensed model, language, recording and permissions.");
    }).finally(() => { if (valid()) { working(false); mic(false); } });
  }
  async function transcribe(frames: string[], valid: () => boolean) {
    if (!valid()) return;
    audio.current = frames;
    review(false); edit(""); offerPack(false);
    const capture = new Capture(bridge, () => {}, () => {});
    try {
      if (!tinyModule()) throw new Error();
      stop.current = () => void capture.cancel();
      await capture.open(lang);
      for (const frame of frames) {
        if (!valid()) return;
        capture.push(frame);
        await capture.drain();
      }
      const words = await capture.finish();
      if (valid()) edit(words);
    } catch {
      if (tinyModule()) await capture.cancel();
      if (valid()) {
        note("Type the exact words or download TinyASR to transcribe on this phone.");
        offerPack(!!tinyModule());
      }
    }
  }
  async function retryTranscript(valid: () => boolean) {
    const id = asrId();
    stop.current = () => void bridge({ op: "abort", id }).catch(() => {});
    note("Downloading and verifying TinyASR…");
    try {
      await checked(bridge, { op: "install", id, lang });
      if (valid()) { note(""); await transcribe(audio.current, valid); }
    } catch {
      if (valid()) note("Check your connection or remove a different language pack in Dictation. You can also type the words.");
    }
  }
  async function importAudio(valid: () => boolean) {
    const picker = require("expo-document-picker") as typeof import("expo-document-picker");
    // Android's system chooser backgrounds the activity. Never keep a previous
    // recording or a live capture while waiting for a file.
    audio.current = []; edit(""); review(false); offerPack(false);
    local.stop();
    const pick = async () => {
      picking.current = true;
      try { return await picker.getDocumentAsync({ type: ["audio/wav", "audio/x-wav", "audio/mp4", "audio/x-m4a", "audio/mpeg"], copyToCacheDirectory: true }); }
      finally { picking.current = false; }
    };
    try {
      const result = await pick();
      if (result.canceled) return;
      const { uri } = result.assets[0];
      let frames: string[];
      try {
        if (!valid()) return;
        if ((result.assets[0].size ?? 0) > 128 * 1024 * 1024) throw new Error();
        ({ frames } = await neuRequest<{ frames: string[] }>({ op: "decode", uri }));
      } finally { new (fileSystemModule()!.File)(uri).delete(); }
      if (valid()) await transcribe(frames, valid);
    } catch {
      if (valid()) note("Choose a playable WAV, AAC M4A or MP3, at least 2 seconds, mono or stereo, up to 128 MB.");
    }
  }
  async function record(valid: () => boolean) {
    stopSpeech();
    const android = Platform.OS === "android" ? tinyModule() : null;
    const ios = Platform.OS === "ios" ? duplexAudio() : null;
    const input = android ?? ios;
    if (!input || tinyRecording() || !(await audioModule()?.requestRecordingPermissionsAsync())?.granted || !valid()) throw new Error();
    audio.current = []; edit(""); review(false); offerPack(false);
    const frames: string[] = [];
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    let remaining = 640000; // 20 seconds of mono PCM16 at 16 kHz
    const sub = input.addListener("frame", event => {
      if (!valid() || !remaining) return;
      const bytes = atob(event.data);
      frames.push(bytes.length <= remaining ? event.data : btoa(bytes.slice(0, remaining)));
      remaining -= Math.min(bytes.length, remaining);
      if (!remaining) finish();
    });
    const interrupt = input.addListener("interrupted", event => { if (event.began) cancel(); });
    stop.current = finish;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await (android ? android.start() : ios!.start({ inputRate: 16000, outputRate: 24000, turns: true, foregroundOnly: true }));
      if (valid()) { mic(true); timer = setTimeout(finish, 20000); await done; }
    } finally {
      sub.remove(); interrupt.remove(); clearTimeout(timer);
      await input.stop();
      mic(false);
    }
    if (valid() && remaining > 576000) note("Record at least 2 seconds of speech.");
    else if (valid()) await transcribe(frames, valid);
  }
  const own = status?.voices.find(v => v.id === selected);
  const stock = presets.find(v => "preset:" + v.id === selected);
  const current = own ?? stock;
  const ready = status?.ready && (current?.language !== "ja" || status.japanese);
  return (
    <Group>
      <Row title={selected ? own?.name ?? stock?.id ?? "Voice unavailable" : "Off"} subtitle={message || "Synthetic voice on this phone. Overrides reading for this bot. Never impersonate anyone or mislead listeners."} />
      {!!saved && <Row title="Use configured provider" disabled={busy} onPress={() => { cancel(); choose(""); }} />}
      {status && <>
        <Choice title="Language" value={lang} disabled={busy} options={neuLanguages.map(value => ({ value, label: languageName(value) }))} onChange={id => { cancel(); language(id); select(""); }} />
        {!!pack && size > 0 && <Row title={"Download " + Math.ceil(size / 1000000) + " MB"}
          subtitle="From Bighelp on GitHub under the NeuTTS Open License 1.1. Download if eligible. Commercial use has a $1M annual group revenue limit."
          disabled={busy} onPress={() => run(download)} />}
        {!pack && !consent && <>
        <Choice title="Built-in voices" value={stock?.language === lang ? selected : ""} disabled={busy}
          options={[{ value: "", label: "Choose" }, ...presets.filter(v => v.language === lang).map(v => ({ value: "preset:" + v.id, label: v.id[0].toUpperCase() + v.id.slice(1) + (v.replacement ? " (legacy)" : "") }))]}
          onChange={selectVoice} />
        <Choice title="My voices" value={own?.id ?? ""} disabled={busy} options={[{ value: "", label: "Choose" }, ...status.voices.map(v => ({ value: v.id, label: v.name + " (" + v.language + ")" }))]} onChange={selectVoice} />
        {current && ready && <Row title="Preview synthetic voice" disabled={busy} onPress={() => run(async () => {
          stopSpeech(); await neuRequest({ op: "speak", id: selected, text: sample[own?.language ?? stock!.language] });
        })} />}
        {current && ready && <Row title="Save" disabled={busy} onPress={() => { choose(selected); note("Voice saved."); }} />}
        </>}
        {own && !consent && <>
          <Field label="New voice name" value={nextName} maxLength={64} onChangeText={setNextName} />
          <Row title="Rename voice" disabled={busy || !nextName.trim()} onPress={() => run(async () => {
            await neuRequest({ op: "rename", id: selected, name: nextName }); setNextName(""); await refresh();
          })} />
          <Row title="Delete voice" disabled={busy} onPress={() => Alert.alert("Delete for every bot on this phone?", undefined, [{ text: "Cancel" }, { text: "Delete", style: "destructive", onPress: () => run(async () => {
            await neuRequest({ op: "delete", id: selected }); await refresh();
          }) }])} />
        </>}
        {status.ready && !consent && <Row title="Create a synthetic voice" disabled={busy} onPress={() => Alert.alert("Permission to use this voice", "I am the speaker or have explicit consent to create and use this synthetic voice.", [{ text: "Cancel" }, { text: "I confirm", onPress: () => { cancel(); attest(true); } }])} />}
        {!pack && consent && <>
          <Row title="Import audio from Files" subtitle="Choose a WAV, AAC M4A or MP3, at least 2 seconds, up to 128 MB. Only the first 20 seconds are used. Aim for 5–8 seconds of clean speech." disabled={busy} onPress={() => run(importAudio)} />
          <Row title={recording ? "Stop recording" : "Record"} disabled={(busy && !recording) || (Platform.OS === "android" && !tinyModule())} onPress={() => recording ? stop.current?.() : run(record)} />
          {audio.current.length > 0 && <>
            {missing && <Row title="Download TinyASR and transcribe" subtitle="Up to 42 MB. Replaces the words below. Your recording stays on this phone." disabled={busy} onPress={() => run(retryTranscript)} />}
            <Field label="Voice name" maxLength={64} value={name} onChangeText={rename} />
            <Field label="Exact reference words" area editable={!busy} value={reference} maxLength={800} onChangeText={words => { edit(words); review(false); }} />
            <Row title="Preview new synthetic voice" disabled={busy || !reference.trim()} onPress={() => run(async valid => {
              stopSpeech(); review(false);
              await neuRequest({ op: "preview", consent: "yes", language: lang, transcript: reference, pcm: audio.current.join(","), text: sample[lang] });
              if (valid()) review(true);
            })} />
            <Row title="Save and select" disabled={busy || !reviewed || !name.trim()} onPress={() => run(async valid => {
              const { id } = await neuRequest<{ id: string }>({ op: "save", consent: "yes", name });
              if (valid()) { choose(id); cancel(); await refresh(); }
            })} />
          </>}
        </>}
        {status.ready && !consent && <Row title="Remove model" disabled={busy} onPress={() => Alert.alert("Remove the model from this phone?", "Saved voices will be unavailable.", [{ text: "Cancel" }, { text: "Remove", style: "destructive", onPress: () => run(async () => {
          await neuRequest({ op: "remove" }); cancel(); await refresh();
        }) }])} />}
      </>}
      {(busy || consent) && <Row title={pack && busy ? "Cancel download" : "Cancel and start over"} onPress={cancel} />}
      {!busy && !consent && <Row title="Advanced model options" expanded={manual} onPress={() => toggleManual(!manual)} />}
      {manual && !consent && <>
        <Row title="Manual import" subtitle="Review Open License 1.1 and its commercial limits. Get your own neuphonic/neutts-mini-1 files on Hugging Face. Include SHA256SUMS, both base files, the dictionary for Japanese and the encoder only for creating voices." />
        <Field label="Trusted SHA-256 of SHA256SUMS" value={digest} onChangeText={hash} autoCapitalize="none" autoCorrect={false} />
        <Row title="Import model" disabled={busy || !/^[a-f0-9]{64}$/i.test(digest)} onPress={() => run(async valid => {
          const folder = await fileSystemModule()!.Directory.pickDirectoryAsync();
          if (valid()) { await neuRequest({ op: "import", uri: folder.uri, digest }); await refresh(); }
        })} />
      </>}
    </Group>
  );
}
