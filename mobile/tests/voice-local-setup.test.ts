import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { act, createElement } from "react";
import { create } from "zustand";
import type { AsrRequest, Bridge } from "../../desktop/src/shared/tinyAsr";
import { mount, phoneModule } from "./render-phone";

function phone(os: "ios" | "android" = "ios", sample?: { name: string; pcm: Buffer }) {
  const uri = "file:///cache/" + (sample?.name ?? "synthetic.wav");
  const calls: string[] = [];
  const downloads: AsrRequest[] = [];
  const transcribed: Buffer[] = [];
  const prefs = create(() => ({ tiny: "", synthetic: {} as Record<string, string> }));
  const status = { ready: false, clone: false, japanese: false, voices: [] as { id: string; name: string; language: string }[] };
  const flags = { installed: false, fail: false, paused: false, cancelPicker: false, size: 0 };
  let resume = () => {};
  let state = (_state: string) => {};
  let confirm = () => {};
  const rn = {
    Platform: { OS: os },
    AppState: { currentState: "active", addEventListener(_: string, cb: typeof state) { state = cb; return { remove() {} }; } },
    Alert: { alert(title: string, _: string, buttons: { onPress(): void }[]) { calls.push(title); confirm = buttons[1].onPress; } },
  };
  const bridge: Bridge = async request => {
    calls.push(request.op);
    switch (request.op) {
      case "neuInfo": return { bytes: 79000000 };
      case "neuDownload":
        downloads.push(request);
        if (flags.paused) await new Promise<void>(resolve => { resume = resolve; });
        if (flags.fail) return { error: true };
        Object.assign(status, { ready: true, clone: request.encoder, japanese: request.japanese });
        break;
      case "open": return { error: !flags.installed };
      case "push":
        if (sample) transcribed.push(Buffer.from(request.pcm!, "base64"));
        break;
      case "finish": return { text: "Synthetic sample" };
      case "check": return { installed: flags.installed };
      case "install":
        if (flags.paused) await new Promise<void>(resolve => { resume = resolve; });
        flags.installed = !flags.fail;
        return { error: flags.fail };
    }
    return {};
  };
  const mic = {
    start() { calls.push("mic"); }, stop() {}, addListener: () => ({ remove() {} }),
    available: true, request: async (json: string) => JSON.stringify(await bridge(JSON.parse(json))),
  };
  const native = {
    audioModule: () => ({ getRecordingPermissionsAsync: () => ({ granted: false }),
      requestRecordingPermissionsAsync() { calls.push("permission"); return { granted: false }; } }),
    duplexAudio: () => mic,
    fileSystemModule: () => ({ File: class { constructor(private uri: string) {} delete() { calls.push("delete " + this.uri); } } }),
  };
  const tiny = phoneModule("../src/features/voice/tinyAsr", {
    "react-native": rn, "./native": native, "@/state/store": {}, "expo-modules-core": { requireOptionalNativeModule: () => mic },
    "expo-router": { router: { push: (path: string) => calls.push(path) } },
  }, os);
  const imports = {
    "react-native": rn, "@/ui": { Group: "Group", More: "More", Row: "Row", Field: "Field" }, "./shared": { Choice: "Choice" },
    "../native": native, "../tts": { stopSpeech() {} }, "../tinyAsr": tiny,
    "../prefs": { usePhoneVoice: prefs, setPhoneVoice: prefs.setState },
    "../neu": {
      neuModule: () => ({ stop() {} }),
      neuRequest: async (request: { op: string; uri?: string; pcm?: string; transcript?: string; consent?: string; language?: string }) => {
        const { op } = request;
        calls.push(op);
        if (op === "status") return { ...status };
        if (op === "decode") {
          assert.equal(request.uri, uri);
          if (!sample) return { frames: ["AAAA"] };
          const frames = [];
          for (let i = 0; i < sample.pcm.length; i += 16000) frames.push(sample.pcm.subarray(i, i + 16000).toString("base64"));
          return { frames };
        }
        if (op === "preview" && sample) {
          assert.deepEqual(Buffer.concat(transcribed), sample.pcm);
          assert.equal(request.consent, "yes");
          assert.equal(request.language, "en");
          assert.equal(request.transcript, "Reviewed words");
          assert.deepEqual(Buffer.concat(request.pcm!.split(",").map(data => Buffer.from(data, "base64"))), sample.pcm);
        }
        if (op === "save") {
          status.voices.push({ id: "saved", name: "Test", language: "en" });
          return { id: "saved" };
        }
      },
    },
    "expo-document-picker": { getDocumentAsync: async (options: object) => {
      assert.deepEqual(options, { type: ["audio/wav", "audio/x-wav", "audio/mp4", "audio/x-m4a", "audio/mpeg"], copyToCacheDirectory: true });
      calls.push("Files");
      state("background"); state("active");
      if (flags.paused) await new Promise<void>(resolve => { resume = resolve; });
      return flags.cancelPicker ? { canceled: true } : { assets: [{ uri, size: flags.size }] };
    } },
  };
  async function screen(dictation = false) {
    const path = "../src/features/voice/settings/";
    const hooks = { useBots: () => [{ id: "a", name: "First" }, { id: "b", name: "Second" }], usePart: () => null, useOnline: () => false };
    const setup = dictation ? phoneModule(path + "TinySettings", imports, os) : phoneModule(path + "NeuModel", {
      ...imports, "@/state/hooks": hooks, "./NeuPicker": phoneModule(path + "NeuPicker", imports, os),
    }, os);
    const page = phoneModule(path + (dictation ? "Dictation" : "Reading"), {
      ...imports, "./TinySettings": setup, "./NeuModel": setup, "@/state/hooks": hooks,
      "@/ui": { ...imports["@/ui"], Page: "Page" }, "react-native": { ...rn, View: "View" },
      "../choices": { providerName: () => "This phone" }, "../options": { useVoiceOptions: () => null },
      "../state": { useVoiceSupported: () => true, useVoiceSettings: () => null },
      "./shared": { Choice: "Choice", SetupRow: "SetupRow", useProviderSheet: () => [null, null] },
    }, os);
    const { root, unmount } = await mount(createElement(page.default));
    const row = (title: string) => root.root.findByProps({ title }).props;
    const tap = (title: string, value?: string) => act(async () => {
      const control = row(title);
      assert.ok(!control.disabled, title);
      if (value === undefined) control.onPress();
      else control.onChange(value);
    });
    return { row, tap, unmount, field: (label: string) => root.root.findByProps({ label }).props };
  }
  return { calls, downloads, screen, status, flags, prefs, tiny, imports, confirm: () => act(async () => confirm()), resume: () => act(async () => resume()) };
}

test("a preset asks once, preserves the prior choice on failure, retries and adds only requested components", async () => {
  const f = phone();
  const { tap, row, unmount } = await f.screen();
  assert.throws(() => row("Import model"));
  assert.equal(f.downloads.length, 0);
  f.flags.fail = true;
  await tap("Download 79 MB");
  assert.equal(f.prefs.getState().synthetic.a, undefined);
  f.flags.fail = false;
  await tap("Download 79 MB");
  await tap("Built-in voices", "preset:arthur");
  assert.equal(f.prefs.getState().synthetic.a, undefined);
  await tap("Save");
  assert.equal(f.prefs.getState().synthetic.a, "preset:arthur");
  await tap("Built-in voices", "preset:nora");
  await tap("Preview synthetic voice");
  assert.ok(f.calls.includes("speak"));
  await tap("Language", "ja");
  await tap("Download 79 MB");
  await tap("Built-in voices", "preset:haruka");
  await tap("Create a synthetic voice");
  await f.confirm();
  await tap("Download 79 MB");
  assert.deepEqual(f.downloads.map(d => [d.japanese, d.encoder]), [[false, false], [false, false], [true, false], [true, true]]);
  assert.ok(row("Import audio from Files"));
  await unmount();
});

test("a late download result cannot change the bot after cancellation", async () => {
  const f = phone();
  const { tap, unmount } = await f.screen();
  f.flags.paused = true;
  await tap("Download 79 MB");
  await tap("Cancel download");
  await f.resume();
  assert.ok(f.calls.includes("abort"));
  assert.equal(f.prefs.getState().synthetic.a, undefined);
  await unmount();
});

for (const os of ["ios", "android"] as const) test(os + " Files never requests the mic, cleans up before ASR and recovers a missing pack", async () => {
  const f = phone(os);
  f.status.ready = f.status.clone = true;
  const { tap, field, row, unmount } = await f.screen();
  await tap("Create a synthetic voice");
  await f.confirm();
  f.flags.cancelPicker = true;
  await tap("Import audio from Files");
  assert.ok(!f.calls.includes("decode"));
  f.flags.cancelPicker = false;
  f.flags.size = (128 << 20) + 1;
  await tap("Import audio from Files");
  assert.deepEqual(f.calls.slice(-2), ["Files", "delete file:///cache/synthetic.wav"]);
  assert.ok(!f.calls.includes("decode"));
  f.flags.size = 12 << 20;
  await tap("Import audio from Files");
  assert.deepEqual(f.calls.slice(-5), ["Files", "decode", "delete file:///cache/synthetic.wav", "open", "cancel"]);
  await tap("Download TinyASR and transcribe");
  assert.equal(field("Exact reference words").value, "Synthetic sample");
  assert.equal(f.prefs.getState().tiny, "");
  assert.ok(!f.calls.includes("permission") && !f.calls.includes("mic"));
  await act(async () => field("Voice name").onChangeText("Test"));
  await tap("Preview new synthetic voice");
  await tap("Save and select");
  assert.equal(f.prefs.getState().synthetic.a, "saved");
  await tap("Bot", "b");
  assert.ok(row("My voices").options.some((o: { value: string }) => o.value === "saved"));
  await tap("My voices", "saved");
  assert.equal(f.prefs.getState().synthetic.b, undefined);
  await tap("Save");
  assert.equal(f.prefs.getState().synthetic.b, "saved");
  await tap("Create a synthetic voice");
  await f.confirm();
  await tap("Record");
  assert.equal(f.calls.at(-1), "permission");
  assert.ok(!f.calls.includes("mic"));
  f.flags.paused = true;
  await tap("Import audio from Files");
  await unmount();
  await f.resume();
  assert.deepEqual(f.calls.slice(-2), ["Files", "delete file:///cache/synthetic.wav"]);
});

test("missing dictation pack offers repair before mic permission and only enables verified installs", async () => {
  const f = phone();
  assert.equal(await f.tiny.tinyListen("en", { ended() {}, quiet() {}, failed() {} }), null);
  assert.ok(!f.calls.includes("permission"));
  await f.confirm();
  assert.equal(f.calls.at(-1), "/settings/voice/dictation");
  const { tap, unmount } = await f.screen(true);
  f.flags.paused = true;
  await tap("Download");
  await tap("Cancel");
  await f.resume();
  assert.ok(f.calls.includes("abort"));
  assert.equal(f.prefs.getState().tiny, "");
  f.flags.paused = false;
  f.flags.fail = true;
  await tap("Download");
  assert.equal(f.prefs.getState().tiny, "");
  f.flags.fail = false;
  await tap("Download");
  assert.equal(f.prefs.getState().tiny, "");
  await tap("Save");
  assert.equal(f.prefs.getState().tiny, "en");
  await unmount();
});

// Feed the PCM produced on each native runner through the rendered settings.
// The document chooser, transcript and synthesis endpoints remain test doubles.
const dir = process.env.BOTKINS_SAMPLE_DIR;
if (dir) {
  const os = process.env.BOTKINS_SAMPLE_PLATFORM;
  assert.ok(os === "ios" || os === "android");
  for (const name of ["stereo44100.wav", "stereo48000.wav", "stereo.m4a"]) {
    test(os + " Files → review → preview → save with mic denied, " + name, async () => {
      const pcm = readFileSync(dir + "/" + name + ".pcm");
      assert.equal(pcm.length, 32000 * (name === "stereo44100.wav" ? 16 : 20));
      let peak = 0;
      for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
      assert.ok(peak > 4000 && peak < 13000, "downmixed peak " + peak);
      const f = phone(os, { name, pcm });
      f.status.ready = f.status.clone = f.flags.installed = true;
      const { tap, field, row, unmount } = await f.screen();
      await tap("Create a synthetic voice");
      await f.confirm();
      await tap("Import audio from Files");
      assert.ok(f.calls.includes("delete file:///cache/" + name));
      await act(async () => field("Voice name").onChangeText("Test"));
      await act(async () => field("Exact reference words").onChangeText("Reviewed words"));
      assert.ok(row("Save and select").disabled);
      await tap("Preview new synthetic voice");
      assert.equal(f.prefs.getState().synthetic.a, undefined);
      await tap("Save and select");
      assert.equal(f.prefs.getState().synthetic.a, "saved");
      assert.ok(!f.calls.includes("permission") && !f.calls.includes("mic"));
      await unmount();
    });
  }
}

test("bot Reading aloud selects local presets, clones and Phonon over a hosted default, then restores inheritance", async t => {
  const { imports, prefs, status } = phone();
  status.ready = true;
  status.voices.push({ id: "saved", name: "My recording", language: "en" });
  const host = { tts: { provider: "openai", model: "shared", voice: "shared-voice" }, stt: { language: "en" },
    providers: { openai: { hasKey: true }, azure: {}, custom: {}, elevenlabs: {}, gemini: {}, local: { models: [], available: false } } };
  let rejectSave = false, rejected = 0;
  const useBot = create(() => ({ id: "a", voice: null as unknown }));
  const model = "phonon-31m-en";
  const engine = {
    usePhoneModels: create(() => ({ installed: { [model]: true } })), phoneModelHere: () => true,
    phoneModelsHere: () => [{ id: model, name: "Phonon", use: "reading" }], phoneModelVoices: async () => ["Sunny"],
  };
  const run = phoneModule("../src/features/voice/phone/runLocation", { "@/state/keep": { readKept: async () => null, keep: async () => {} } });
  const hooks = phoneModule("../src/features/voice/phone/hooks", {
    "@/state/link": {}, "@/state/store": { useApp: create(() => ({ pairing: { serverId: "host" }, parts: {} })) },
    "./engine": engine, "./runLocation": run,
  });
  const { Reading } = phoneModule("../src/features/bots/BotVoice", {
    "expo-router": {}, "lucide-react-native": {}, "react-native": { View: "View" }, "@/state/hooks": {}, "@/state/store": {},
    "@/state/link": {
      api: { updateBot: async (id: string, patch: object) => {
        assert.equal(id, "a");
        if (rejectSave) throw new Error("offline");
        useBot.setState(patch);
      } },
      attempt: (work: Promise<void>) => work.catch(() => rejected++),
    },
    "@/ui": { ...imports["@/ui"], space: {}, Label: "Label", Button: "Button", Slider: "Slider", T: "T" },
    "@/features/voice/settings/shared": { Choice: "Choice", Note: "Note", useSpeed: () => [1], speedLabel: String },
    "@/features/voice/settings/NeuPicker": phoneModule("../src/features/voice/settings/NeuPicker", imports),
    "@/features/voice/neu": imports["../neu"], "@/features/voice/tinyAsr": imports["../tinyAsr"], "@/features/voice/prefs": imports["../prefs"],
    "@/features/voice/workingSound": {}, "@/features/voice/preview": {}, "@/features/voice/settings/LocalModels": {}, "@/features/voice/settings/LiveVoice": {}, "@/features/voice/settings/LiveModelField": {},
    "@/features/voice/options": { useVoiceOptions: () => ({ voices: [], models: [] }) }, "@/features/voice/state": { useLiveVoicePreviewSupported: () => false },
    "@/features/voice/tts": { stopSpeech() {}, useSpeakingNow: () => null }, "@/features/voice/phone/hooks": hooks,
    "@/features/voice/phone/engine": engine, "@/features/voice/VibeShortlist": { VibeShortlist: "VibeShortlist" },
  });
  function BotPage() { return createElement(Reading, { bot: useBot(), voice: host }); }
  const screen = await mount(createElement(BotPage));
  t.after(screen.unmount);
  const row = (title: string) => screen.root.root.findByProps({ title }).props;
  const pick = (title: string, id: string) => act(async () => {
    assert.ok(row(title).options.some((o: {value: string}) => o.value === id), title + "/" + id);
    row(title).onChange(id);
  });
  const save = () => act(async () => row("Save").onPress());
  await pick("Provider", "local");
  await pick("Model", "neu");
  await pick("Built-in voices", "preset:nora");
  assert.equal(prefs.getState().synthetic.a, undefined);
  await save();
  assert.equal(prefs.getState().synthetic.a, "preset:nora");
  await pick("My voices", "saved");
  await save();
  assert.equal(prefs.getState().synthetic.a, "saved");
  assert.equal(useBot.getState().voice, null);
  rejectSave = true;
  await pick("Model", "phone:" + model);
  await pick("Provider", "");
  assert.equal(rejected, 2);
  assert.equal(row("Model").value, "neu");
  assert.equal(prefs.getState().synthetic.a, "saved");
  assert.deepEqual(run.useRunChoices.getState(), {});
  rejectSave = false;
  await pick("Model", "phone:" + model);
  await pick("Voice", "Sunny");
  assert.equal(prefs.getState().synthetic.a, "");
  assert.deepEqual(useBot.getState().voice, { tts: { provider: "local" } });
  await pick("Model", "neu");
  await pick("Built-in voices", "preset:arthur");
  await save();
  await act(async () => row("Use configured provider").onPress());
  assert.equal(row("Voice").value, "Sunny");
  await pick("Model", "neu");
  await pick("Built-in voices", "preset:arthur");
  await save();
  assert.equal(prefs.getState().synthetic.a, "preset:arthur");
  assert.deepEqual(run.choiceFor(run.useRunChoices.getState(), "host", "a", "reading"), { where: "phone", model, voice: "Sunny" });
  await pick("Provider", "");
  assert.equal(useBot.getState().voice, null);
  assert.deepEqual(run.useRunChoices.getState(), {});
  assert.equal(prefs.getState().synthetic.a, "");
  assert.equal(row("Provider").value, "");
  assert.deepEqual(host.tts, { provider: "openai", model: "shared", voice: "shared-voice" });
});

test("Stop invalidates speech and previews still waiting for Expo dispatch, then allows restart", async () => {
  let epoch = 0;
  const played: string[] = [];
  const native = {
    available: true, playbackEpoch: () => String(epoch), stop() { epoch++; },
    async request(payload: string) {
      await Promise.resolve();
      const job = JSON.parse(payload);
      if (job.playbackEpoch !== String(epoch)) throw new Error("cancelled");
      played.push(job.text);
      return "{}";
    },
  };
  const { neuRequest, neuModule } = phoneModule("../src/features/voice/neu", {
    "expo-modules-core": { requireOptionalNativeModule: () => native },
  });
  for (const op of ["speak", "preview"]) {
    const pending = neuRequest({ op, text: "Old" });
    neuModule().stop();
    await assert.rejects(pending, /cancelled/);
  }
  await neuRequest({ op: "speak", text: "New" });
  assert.deepEqual(played, ["New"]);
});
