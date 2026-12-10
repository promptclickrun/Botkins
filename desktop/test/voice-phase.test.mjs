// The computer's voice surfaces in the shared phase words (src/shared/voicePhase.ts, shared with the
// phone): a live call's state and dictation map to one phase each, line 1 is the phone's for the same
// state, and a failure is one of five plain messages with no IPC prefix or DOMException name.
import assert from "node:assert/strict";
import { test } from "node:test";

const { desktopLivePhase, dictationPhase, livePhase, phaseLine, problemLine, problemWords, secondLine, talkPhase, VOICE_PROBLEMS, voiceProblem } = await import("../src/shared/voicePhase.ts");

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
  for (const problem of VOICE_PROBLEMS) assert.equal(problemLine(new Error(problemWords(problem, where)), where), problemWords(problem, where), problem);
});
