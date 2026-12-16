// The computer's voice surfaces in the shared phase words (src/shared/voicePhase.ts, shared with the
// phone): a live call's state and dictation map to one phase each, line 1 is the phone's for the same
// state, and a failure is one of five plain messages with no IPC prefix or DOMException name.
import assert from "node:assert/strict";
import { test } from "node:test";

const { desktopLiveLines, desktopLivePhase, dictationPhase, livePhase, phaseLine, problemLine, problemWords, secondLine, talkPhase, VOICE_PROBLEMS, voiceProblem } = await import("../src/shared/voicePhase.ts");

const live = (status, speaking = null, working = false) => ({ status, speaking, working });

test("every live state maps to one phase", () => {
  assert.equal(desktopLivePhase(null), "offline");
  assert.equal(desktopLivePhase(live("starting")), "starting");
  assert.equal(desktopLivePhase(live("live")), "listening");
  assert.equal(desktopLivePhase(live("live", "you")), "listening");
  assert.equal(desktopLivePhase(live("live", null, true)), "thinking");
  assert.equal(desktopLivePhase(live("live", "bot", true)), "speaking");
  assert.equal(desktopLivePhase(live("ended")), "offline");
  assert.equal(desktopLivePhase(live("error", "bot")), "offline");
});

test("dictation maps to starting, listening, sending and offline", () => {
  assert.equal(dictationPhase({ recording: false, busy: false, starting: true }), "starting");
  assert.equal(dictationPhase({ recording: true, busy: false }), "listening");
  assert.equal(dictationPhase({ recording: false, busy: true }), "sending");
  assert.equal(dictationPhase({ recording: false, busy: false }), "offline");
});

test("the computer and the phone say the same line for the same state", () => {
  assert.equal(phaseLine(desktopLivePhase(live("live", "bot")), "Mira"), phaseLine(livePhase("speaking"), "Mira"));
  assert.equal(phaseLine(desktopLivePhase(live("live", null, true)), "Mira"), phaseLine(talkPhase("thinking"), "Mira"));
  assert.equal(phaseLine(desktopLivePhase(live("starting")), "Mira"), "Mira is starting");
  assert.equal(phaseLine(dictationPhase({ recording: false, busy: true }), "Mira"), "Sending to Mira");
  assert.equal(phaseLine("listening", ""), "Your bot is listening");
  const captions = [{ role: "assistant", text: "On it." }];
  assert.equal(secondLine({ phase: desktopLivePhase(live("live", "bot")), bot: "Mira", captions }), "On it.");
  assert.equal(secondLine({ phase: "listening", bot: "Mira", asking: true, captions }), "Mira needs you");
});

test("a realtime model refusal reaches the person instead of a microphone error", () => {
  const where = { micSettings: "Settings" };
  for (const message of [
    "OpenAI returned 404: The model voice-next is not available.",
    "OpenAI returned 403: Permission denied for this project.",
    "OpenAI returned 404: Model lookup failed for voice-next.",
    "Azure couldn't find the deployment “failed-preview” on this resource. Check its name in Microsoft Foundry.",
    "Azure can't use deployment “permission-denied”. Check that it exists on this resource and supports realtime voice.",
    "Azure returned 403: Error checking deployment access. Permission denied.",
    "Gemini refused the call: Permission denied for this project.",
    "Azure couldn't find the deployment “voice-NotFound” on this resource. Check its name in Microsoft Foundry.",
    "Gemini refused the call: models/next is not found for API version v1alpha, or is not supported for bidiGenerateContent. Call ListModels to see the list of available models and their supported methods.",
  ]) assert.equal(problemLine(new Error(message), where), message);
  for (const message of [
    "OpenAI returned 404: <html>model</html>",
    "Azure returned 400: TypeError: model is undefined",
    "Gemini refused the call: Error invoking remote method 'live:start'",
    "Gemini refused the call: Permission denied.\n    at call (voice.ts:22)",
    "OpenAI returned 403: " + "x".repeat(260),
  ]) assert.equal(problemLine(new Error(message), where), problemWords("start-failed", where));
});

test("failures are five plain messages; Electron's and the browser's words never show", () => {
  const where = { micSettings: "System Settings › Privacy & Security › Microphone" };
  assert.equal(new Set(VOICE_PROBLEMS.map((problem) => problemWords(problem, where))).size, 5);
  const blocked = problemWords("mic-blocked", where);
  // Dictation's recorder and the live call both open the microphone with getUserMedia.
  assert.equal(problemLine({ name: "NotAllowedError", message: "Permission denied" }, where), blocked);
  assert.equal(problemLine({ name: "SecurityError", message: "" }, where), blocked);
  assert.equal(voiceProblem({ name: "NotFoundError", message: "Requested device not found" }), "no-mic");
  assert.equal(voiceProblem({ name: "NotReadableError", message: "Could not start audio source" }), "mic-unavailable");
  assert.equal(problemLine(new Error("Error invoking remote method 'voice:transcribe': Error: socket hang up"), where, "transcribe-failed"), problemWords("transcribe-failed", where));
  assert.equal(problemLine(new Error("Error invoking remote method 'live:start': TypeError: x is undefined"), where), problemWords("start-failed", where));
  assert.equal(problemLine({ name: "AbortError", message: "The operation was aborted." }, where), problemWords("start-failed", where));
  assert.equal(problemLine(new Error("Sign in to ChatGPT in Settings › Model providers to use its live voice."), where), "Sign in to ChatGPT in Settings › Model providers to use its live voice.");
  // Actionable host setup sentences survive transcribe-failed; technical and transcription failures still collapse.
  const setup = "Add an OpenAI key in Settings › Voice first.";
  const moved = "Speech to text changed in Settings › Voice while you spoke, so the recording wasn't sent. Try again.";
  const rejected = "OpenAI returned 401: Incorrect API key provided.";
  assert.equal(problemLine(new Error(setup), where, "transcribe-failed"), setup);
  assert.equal(problemLine(new Error(moved), where, "transcribe-failed"), moved);
  assert.equal(problemLine(new Error(rejected), where, "transcribe-failed"), rejected);
  assert.equal(problemLine(new Error("No speech was recognized."), where, "transcribe-failed"), problemWords("transcribe-failed", where));
  assert.equal(problemLine(new Error("Transcription failed (500)"), where, "transcribe-failed"), problemWords("transcribe-failed", where));
  assert.equal(problemLine(new Error("Error invoking remote method 'voice:run': Error: socket hang up"), where, "transcribe-failed"), problemWords("transcribe-failed", where));
  for (const problem of VOICE_PROBLEMS) assert.equal(problemLine(new Error(problemWords(problem, where)), where), problemWords(problem, where), problem);
});

test("desktop LiveVoice names the active call's bot when viewed from another chat", () => {
  const active = { status: "live", speaking: null, working: false, botName: "Mira", captions: [{ role: "user", text: "Hello" }] };
  assert.deepEqual(desktopLiveLines(active, "Gordie", { elsewhere: true }), {
    name: "Mira",
    phase: "listening",
    first: "Mira is listening",
    second: "Live voice is on in another chat",
  });
  const broken = { status: "error", speaking: null, working: false, botName: "Mira", error: "Couldn't start voice. Try again." };
  assert.deepEqual(desktopLiveLines(broken, "Gordie", { elsewhere: true }), {
    name: "Mira",
    phase: "offline",
    first: "Mira is offline",
    second: "Couldn't start voice. Try again.",
  });
  const unnamed = { status: "live", speaking: "bot", working: false };
  assert.equal(desktopLiveLines(unnamed, "Gordie", { elsewhere: true }).first, "Your bot is speaking");
  assert.deepEqual(desktopLiveLines(active, "Gordie", { elsewhere: false }), {
    name: "Gordie",
    phase: "listening",
    first: "Gordie is listening",
    second: "Hello",
  });
});
