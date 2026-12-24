// One voice vocabulary on the phone (features/voice/phase.ts, shared with the desktop app): Talk and Live
// map to the same phases and the same two lines, failures are five plain messages, and the Watch and the
// PiP window still get the older words they compare.
import assert from "node:assert/strict";
import test from "node:test";
import {
  liveCaption,
  livePhase,
  liveWireStatus,
  type LiveStatus,
  phaseLine,
  phoneCallProblem,
  phoneProblem,
  phoneProblemOf,
  secondLine,
  talkPhase,
  type TalkPhase,
  VOICE_PHASES,
  VOICE_PROBLEMS,
  type VoicePhase,
  voiceProblem,
  wireStatus,
} from "../src/features/voice/phase";

test("every Talk and Live state maps to a phase, and the same state gives the same line", () => {
  const talk: Record<TalkPhase, VoicePhase> = { off: "offline", listening: "listening", sending: "sending", thinking: "thinking", speaking: "speaking" };
  const live: Record<LiveStatus, VoicePhase> = { starting: "starting", listening: "listening", thinking: "thinking", speaking: "speaking", ended: "offline" };
  for (const [state, phase] of Object.entries(talk)) assert.equal(talkPhase(state as TalkPhase), phase, state);
  for (const [state, phase] of Object.entries(live)) assert.equal(livePhase(state as LiveStatus), phase, state);
  for (const state of ["listening", "thinking", "speaking"] as const) assert.equal(phaseLine(talkPhase(state), "Mira"), phaseLine(livePhase(state), "Mira"));
  assert.equal(phaseLine(talkPhase("off"), "Mira"), phaseLine(livePhase("ended"), "Mira"));
  assert.deepEqual(
    VOICE_PHASES.map((phase) => phaseLine(phase, "Mira")),
    ["Mira is starting", "Mira is listening", "Sending to Mira", "Mira is thinking", "Mira is speaking", "Mira is offline"],
  );
});

test("line 2 is the error, then an open ask, then the live caption of whoever has the turn", () => {
  const captions = [{ role: "user" as const, text: "What's on today?" }, { role: "assistant" as const, text: "Two meetings." }];
  assert.equal(secondLine({ phase: "speaking", bot: "Mira", error: "Microphone is blocked.", asking: true, captions }), "Microphone is blocked.");
  assert.equal(secondLine({ phase: "speaking", bot: "Mira", asking: true, captions }), "Mira needs you");
  assert.equal(secondLine({ phase: "speaking", bot: "Mira", captions }), "Two meetings.");
  assert.equal(secondLine({ phase: "listening", bot: "Mira", captions }), "What's on today?");
  assert.equal(secondLine({ phase: "thinking", bot: "Mira", captions }), "");
  assert.equal(liveCaption("listening", [{ role: "user", text: "  " }]), "");
});

test("five plain messages; a blocked microphone reads the same in Talk, Live and dictation", () => {
  const words = VOICE_PROBLEMS.map(phoneProblem);
  assert.equal(new Set(words).size, 5);
  assert.equal(phoneProblem("mic-blocked"), "Microphone is blocked. Allow it in the phone's Settings.");
  // What each path sees when the microphone is refused: dictation's recognizer, the native audio module, a WebRTC track.
  const refusals = [{ message: "not-allowed" }, new Error("Microphone permission was denied."), Object.assign(new Error("Permission denied"), { name: "NotAllowedError" })];
  for (const refusal of refusals) assert.equal(phoneProblemOf(refusal), phoneProblem("mic-blocked"));
  assert.equal(voiceProblem({ name: "NotFoundError", message: "Requested device not found" }), "no-mic");
  assert.equal(voiceProblem({ name: "NotReadableError", message: "Could not start audio source" }), "mic-unavailable");
  assert.equal(voiceProblem(new Error("Transcription failed (500)")), "transcribe-failed");
  assert.equal(voiceProblem(new Error("socket closed")), "start-failed");
  // No IPC prefix, error name or stack reaches the screen; a plain setup step from the computer stays.
  assert.equal(phoneProblemOf(new Error("Error invoking remote method 'x': TypeError: y is undefined")), phoneProblem("start-failed"));
  assert.equal(phoneProblemOf(new Error("Live voice by OpenAI needs an OpenAI key. Add it in Settings › Voice.")), "Live voice by OpenAI needs an OpenAI key. Add it in Settings › Voice.");
  // Actionable host setup sentences also survive transcribe-failed; technical/transcription failures collapse.
  const setup = "Add an OpenAI key in Settings › Voice first.";
  const moved = "Speech to text changed in Settings › Voice while you spoke, so the recording wasn't sent. Try again.";
  assert.equal(phoneProblemOf(Object.assign(new Error(setup), { code: "remote" }), "transcribe-failed"), setup);
  assert.equal(phoneProblemOf(new Error(moved), "transcribe-failed"), moved);
  assert.equal(phoneProblemOf(new Error("No speech was recognized."), "transcribe-failed"), phoneProblem("transcribe-failed"));
  assert.equal(phoneProblemOf(new Error("Transcription failed (500)"), "transcribe-failed"), phoneProblem("transcribe-failed"));
  assert.equal(phoneProblemOf(new Error("Error invoking remote method 'voice:transcribe': Error: socket hang up"), "transcribe-failed"), phoneProblem("transcribe-failed"));
  for (const problem of VOICE_PROBLEMS) assert.equal(phoneProblemOf(new Error(phoneProblem(problem))), phoneProblem(problem), problem);
});

test("remote model failures and Gemini permission refusals stay distinct from phone microphone failures", () => {
  const refusal = "Gemini refused the call: Permission denied for this project.";
  assert.equal(phoneProblemOf(new Error(refusal)), refusal);
  const deployment = "Azure couldn't find the deployment “failed-preview” on this resource. Check its name in Microsoft Foundry.";
  assert.equal(phoneProblemOf(Object.assign(new Error(deployment), { code: "remote" })), deployment);
  assert.equal(phoneProblemOf(new Error("Microphone permission denied")), phoneProblem("mic-blocked"));
});

test("only this phone's own sound can say that the microphone is blocked", () => {
  // The provider's and the computer's own permissions and blocks, in the words they use.
  for (const said of [
    "ElevenLabs refused the call: Override for field 'first_message' is not allowed by config.",
    "ElevenLabs ended the call: This agent is blocked.",
    "Gemini ended the call: Permission denied on resource project.",
    "OpenAI ended the call: Access denied.",
  ]) {
    assert.equal(phoneCallProblem(new Error(said)), said);
    assert.equal(phoneCallProblem(said), said);
  }
  const remote = "Your ChatGPT plan is not allowed to use live voice.";
  assert.equal(phoneCallProblem(Object.assign(new Error(remote), { code: "remote" })), remote);
  assert.equal(phoneProblemOf(Object.assign(new Error("OpenAI returned 403: You don't have permission to transcribe."), { code: "remote" }), "transcribe-failed"), phoneProblem("transcribe-failed"));
  // A programming error still never reaches the screen.
  assert.equal(phoneCallProblem(new TypeError("Cannot read property 'sdp' of undefined")), phoneProblem("start-failed"));
  // What the phone's own microphone failed with keeps its words, whatever else was said.
  const off = Object.assign(new Error("Microphone access is off. Turn it on for Botkins in Settings."), { code: "E_MICROPHONE" });
  assert.equal(phoneCallProblem(off.message, off), phoneProblem("mic-blocked"));
  const held = Object.assign(new Error("The microphone could not be started."), { code: "E_AUDIO" });
  assert.equal(phoneCallProblem(held.message, held), phoneProblem("mic-unavailable"));
});

test("the Watch and the PiP window get their older words for every phase", () => {
  const wire: Record<VoicePhase, string> = { starting: "connecting", listening: "listening", sending: "thinking", thinking: "thinking", speaking: "talking", offline: "ended" };
  for (const phase of VOICE_PHASES) assert.equal(wireStatus(phase), wire[phase], phase);
  assert.equal(wireStatus("offline", { idle: true }), "idle");
  assert.equal(wireStatus("listening", { error: true }), "error");
  const live: Record<LiveStatus, string> = { starting: "connecting", listening: "listening", thinking: "thinking", speaking: "talking", ended: "ended" };
  for (const [status, word] of Object.entries(live)) assert.equal(liveWireStatus(status as LiveStatus), word, status);
});
