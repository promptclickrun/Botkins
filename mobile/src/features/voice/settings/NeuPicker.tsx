import { Alert, AppState, Platform } from "react-native";
import { useEffect, useRef, useState } from "react";
import { Field, Group, More, Row } from "@/ui";
import { neuLanguages, presets, sample } from "../../../../../desktop/src/shared/neuVoices";
import { Capture, neuBytes, neuPacks, downloadNeu } from "../../../../../desktop/src/shared/tinyAsr";
import { Choice } from "./shared";
import { setPhoneVoice, usePhoneVoice } from "../prefs";
import { audioModule, duplexAudio, fileSystemModule } from "../native";
import { bridge, tinyModule, tinyRecording } from "../tinyAsr";
import { neuModule, neuRequest, type Status } from "../neu";
import { stopSpeech } from "../tts";

export function NeuPicker({ bot }: { bot: string }) {
  const selected = usePhoneVoice(s => s.synthetic?.[bot] ?? "");
  const [lang, language] = useState("en");
  const [pack, selectPack] = useState("base");
  const [size, setSize] = useState(0);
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
    note(""); working(false); mic(false); edit(""); rename(""); review(false); attest(false);
  }
  useEffect(() => {
    if (!native) return;
    void refresh().catch(() => note("Check protected storage."));
    const sub = AppState.addEventListener("change", state => { if (state === "background") cancel(); });
    return () => { sub.remove(); cancel(); };
  }, [!!native]);
  const transfer = tinyModule() ? bridge : undefined;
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
    stopSpeech();
    setPhoneVoice({ synthetic: { ...usePhoneVoice.getState().synthetic, [bot]: id } });
  }
  if (!native) return selected ? <Group><Row title="Turn off unavailable NeuTTS voice" onPress={() => choose("")} /></Group> : null;
  const local = native;
  function run(task: (valid: () => boolean) => Promise<void>) {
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
    review(false); edit("");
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
      if (valid()) note("Type the exact words or install the matching TinyASR pack.");
    }
  }
  async function record(valid: () => boolean) {
    stopSpeech();
    const android = Platform.OS === "android" ? tinyModule() : null;
    const ios = Platform.OS === "ios" ? duplexAudio() : null;
    const input = android ?? ios;
    if (!input || tinyRecording() || !(await audioModule()?.requestRecordingPermissionsAsync())?.granted || !valid()) throw new Error();
    const frames: string[] = [];
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const sub = input.addListener("frame", event => { if (frames.length < 600) frames.push(event.data); else finish(); });
    const interrupt = input.addListener("interrupted", event => { if (event.began) cancel(); });
    stop.current = finish;
    const timer = setTimeout(finish, 8000);
    try {
      await (android ? android.start() : ios!.start({ inputRate: 16000, outputRate: 24000, turns: true, foregroundOnly: true }));
      if (valid()) { mic(true); await done; }
    } finally {
      sub.remove(); interrupt.remove(); clearTimeout(timer);
      await input.stop();
      mic(false);
    }
    if (valid()) await transcribe(frames, valid);
  }
  const own = status?.voices.find(v => v.id === selected);
  const stock = presets.find(v => "preset:" + v.id === selected);
  return <More title="NeuTTS Mini 1 · synthetic voice">
    <Group>
      <Row title={selected ? own?.name ?? stock?.id ?? "Voice unavailable" : "Off"} subtitle={message || "Only on this phone. Overrides reading for this bot. Never impersonate anyone or mislead listeners."} />
      {!!selected && <Row title="Use configured provider" disabled={busy} onPress={() => choose("")} />}
      {size > 0 && <>
        <Choice title="Download options" subtitle={terms} value={pack} disabled={busy} options={neuPacks} onChange={selectPack} />
        <Row title={label} disabled={busy} onPress={() => run(download)} />
      </>}
      <Row title="Manual import" subtitle="Review Open License 1.1 and its commercial limits. Get your own neuphonic/neutts-mini-1 files on Hugging Face. Include SHA256SUMS, both base files, the dictionary for Japanese and the encoder only for creating voices." />
      <Field label="Trusted SHA-256 of SHA256SUMS" value={digest} onChangeText={hash} autoCapitalize="none" autoCorrect={false} />
      <Row title="Import model" disabled={busy || !/^[a-f0-9]{64}$/i.test(digest)} onPress={() => run(async valid => {
        const folder = await fileSystemModule()!.Directory.pickDirectoryAsync();
        if (valid()) { await neuRequest({ op: "import", uri: folder.uri, digest }); await refresh(); }
      })} />
      {status?.ready && <>
        <Choice title="Language" value={lang} disabled={busy} options={neuLanguages.map(value => ({ value, label: value.toUpperCase() }))} onChange={id => { cancel(); language(id); }} />
        <Choice title="Built-in voices" value={stock?.language === lang ? selected : ""} disabled={busy}
          options={[{ value: "", label: "Choose" }, ...presets.filter(v => v.language === lang).map(v => ({ value: "preset:" + v.id, label: v.id[0].toUpperCase() + v.id.slice(1) + (v.replacement ? " (legacy)" : "") }))]}
          onChange={choose} />
        <Choice title="My voices" value={own?.id ?? ""} disabled={busy} options={[{ value: "", label: "Choose" }, ...status.voices.map(v => ({ value: v.id, label: v.name + " (" + v.language + ")" }))]} onChange={choose} />
        {(own || stock) && <Row title="Preview synthetic voice" disabled={busy} onPress={() => run(async () => {
          stopSpeech(); await neuRequest({ op: "speak", id: selected, text: sample[own?.language ?? stock!.language] });
        })} />}
        {own && <>
          <Field label="New voice name" value={nextName} maxLength={64} onChangeText={setNextName} />
          <Row title="Rename voice" disabled={busy || !nextName.trim()} onPress={() => run(async () => {
            await neuRequest({ op: "rename", id: selected, name: nextName }); setNextName(""); await refresh();
          })} />
          <Row title="Delete voice" disabled={busy} onPress={() => Alert.alert("Delete for every bot on this phone?", undefined, [{ text: "Cancel" }, { text: "Delete", style: "destructive", onPress: () => run(async () => {
            await neuRequest({ op: "delete", id: selected }); await refresh();
          }) }])} />
        </>}
        {status.clone && !consent && <Row title="Create a synthetic voice" disabled={busy} onPress={() => Alert.alert("Permission to use this voice", "I am the speaker or have explicit consent to create and use this synthetic voice.", [{ text: "Cancel" }, { text: "I confirm", onPress: () => attest(true) }])} />}
        {status.clone && consent && <>
          <Row title="Import recording" subtitle={Platform.OS === "android" ? "Use 5–8 seconds of clear speech in a 16 kHz mono PCM16 WAV. Check every word." : "Use 5–8 seconds of clean speech. Check every word before previewing."} disabled={busy} onPress={() => run(async valid => {
            const picker = require("expo-document-picker") as typeof import("expo-document-picker");
            const result = await picker.getDocumentAsync({ type: "audio/*", copyToCacheDirectory: true });
            if (result.canceled) return;
            const { uri } = result.assets[0];
            try {
              if (!valid()) return;
              const { frames } = await neuRequest<{ frames: string[] }>({ op: "decode", uri });
              await transcribe(frames, valid);
            } finally { new (fileSystemModule()!.File)(uri).delete(); }
          })} />
          <Row title={recording ? "Stop recording" : "Record"} disabled={(busy && !recording) || (Platform.OS === "android" && !tinyModule())} onPress={() => recording ? stop.current?.() : run(record)} />
          {audio.current.length > 0 && <>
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
        <Row title="Remove model" disabled={busy} onPress={() => Alert.alert("Remove the model from this phone?", "Saved voices will be unavailable.", [{ text: "Cancel" }, { text: "Remove", style: "destructive", onPress: () => run(async () => {
          await neuRequest({ op: "remove" }); cancel(); await refresh();
        }) }])} />
      </>}
      {(busy || consent) && <Row title="Cancel and start over" onPress={cancel} />}
    </Group>
  </More>;
}
