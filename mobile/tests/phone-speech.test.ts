// Speech models on the iPhone (modules/botkins-speech, src/features/voice/phone/): the pinned phone
// catalog, the memory gate, where a bot's local model runs (kept on the phone by computer, bot and
// use), the fallback to the computer that says why, and the words on a model's page.
import assert from "node:assert/strict";
import test from "node:test";
import { SPEECH_CATALOG } from "../../desktop/desktop/speech/catalog.mjs";
import { fitsPhone, installPlan, PHONE_MODELS, phoneModel, phoneModelBytes, verifyPhoneCatalog } from "../src/features/voice/phone/catalog";
import { choiceFor, choiceKey, MAX_CHOICES, resolveRun, type RunChoices, runLabel, withChoice } from "../src/features/voice/phone/runRules";
import { phoneModelAction, phoneModelState } from "../src/features/voice/phone/view";
import { applyBotPick, applyPick, HOST_ONLY, localPicks, pickedForBot, pickedLocal } from "../src/features/voice/phone/pick";

test("a bot's own Local models pick: Same as Settings, a phone model, or a computer model", () => {
  const picks = [
    { value: "phone:phonon-31m-en", label: "Phonon", subtitle: "This phone" },
    { value: "host:kokoro-82m-fast", label: "Kokoro Fast", subtitle: "Mac Studio" },
  ];
  const onlyPhonon = (id: string) => id === "phonon-31m-en";
  assert.equal(pickedForBot(undefined, onlyPhonon, undefined, picks), "", "no choice of its own follows Settings");
  assert.equal(pickedForBot({ where: "phone", model: "phonon-31m-en" }, onlyPhonon, undefined, picks), "phone:phonon-31m-en");
  assert.equal(pickedForBot({ where: "phone", model: "phonon-31m-en" }, () => false, undefined, picks), "", "a removed phone model shows Settings, which is what runs");
  assert.equal(pickedForBot({ where: "host", model: "" }, onlyPhonon, "kokoro-82m-fast", picks), "host:kokoro-82m-fast");
  assert.equal(pickedForBot({ where: "host", model: "" }, onlyPhonon, undefined, picks), HOST_ONLY);

  assert.deepEqual(applyBotPick(""), { run: null, hostModel: "" });
  assert.deepEqual(applyBotPick("phone:phonon-31m-en"), { run: { where: "phone", model: "phonon-31m-en" }, hostModel: "" });
  // The bot's computer pick wins over Settings' phone choice for every bot.
  assert.deepEqual(applyBotPick("host:kokoro-82m-fast"), { run: { where: "host", model: "" }, hostModel: "kokoro-82m-fast" });
  assert.deepEqual(applyBotPick(HOST_ONLY), { run: { where: "host", model: "" }, hostModel: "" });
});

test("the Local models Model row lists installed models on this phone and the computer, and picking one saves it in the right place", () => {
  const hostModels = [
    { id: "kokoro-82m-fast", name: "Kokoro Fast", kind: "tts" as const, installed: true },
    { id: "kitten-tts-2-nano-en", name: "Kitten nano", kind: "tts" as const, installed: false },
    { id: "parakeet-tdt-0.6b-v3", name: "Parakeet", kind: "stt" as const, installed: true },
  ];
  const onlyPhonon = (id: string) => id === "phonon-31m-en";
  const reading = localPicks("reading", { name: "Mac Studio", models: hostModels }, { models: PHONE_MODELS, installed: onlyPhonon });
  assert.deepEqual(reading, [
    { value: "phone:phonon-31m-en", label: "Phonon", subtitle: "This phone" },
    { value: "host:kokoro-82m-fast", label: "Kokoro Fast", subtitle: "Mac Studio" },
  ]);
  // Phonon on the phone alone is enough to pick, with nothing installed on the computer.
  assert.deepEqual(localPicks("reading", { name: "Mac Studio", models: [] }, { models: PHONE_MODELS, installed: onlyPhonon }).map((p) => p.value), ["phone:phonon-31m-en"]);
  assert.deepEqual(localPicks("dictation", { name: "Mac Studio", models: hostModels }, { models: PHONE_MODELS, installed: onlyPhonon }).map((p) => p.value), ["host:parakeet-tdt-0.6b-v3"]);

  assert.equal(pickedLocal({ where: "phone", model: "phonon-31m-en" }, onlyPhonon, "kokoro-82m-fast", reading), "phone:phonon-31m-en");
  assert.equal(pickedLocal({ where: "phone", model: "phonon-31m-en" }, () => false, "kokoro-82m-fast", reading), "host:kokoro-82m-fast", "a phone choice whose model was removed falls back to the computer's");
  assert.equal(pickedLocal(undefined, onlyPhonon, undefined, reading), "host:kokoro-82m-fast");
  assert.equal(pickedLocal(undefined, onlyPhonon, undefined, reading.slice(0, 1)), "phone:phonon-31m-en");

  assert.deepEqual(applyPick("phone:phonon-31m-en"), { run: { where: "phone", model: "phonon-31m-en" } });
  assert.deepEqual(applyPick("host:kokoro-82m-fast"), { run: null, hostModel: "kokoro-82m-fast" });
});

test("the phone catalog pins every download and names the computer's model for each", () => {
  assert.equal(verifyPhoneCatalog(), true);
  assert.deepEqual(PHONE_MODELS.map((model) => model.id), ["phonon-31m-en", "parakeet-tdt-0.6b-v3"]);
  for (const model of PHONE_MODELS) {
    const host = SPEECH_CATALOG.find((item: { id: string }) => item.id === model.hostId);
    assert.ok(host, model.id + " has a model on the computer");
    assert.equal(host.kind, model.kind);
  }
  const parakeet = phoneModel("parakeet-tdt-0.6b-v3")!;
  assert.equal(parakeet.minPhoneRamMB, 6144);
  assert.equal(phoneModelBytes(parakeet), 335745501);
  assert.ok(parakeet.files!.some((file) => file.path === "EncoderInt4.mlmodelc/weights/weight.bin"));
  assert.deepEqual(Object.keys(installPlan(phoneModel("phonon-31m-en")!)).sort(), ["archive", "id"]);
});

test("the phone catalog check refuses an unpinned or unsafe entry", () => {
  const phonon = phoneModel("phonon-31m-en")!;
  const parakeet = phoneModel("parakeet-tdt-0.6b-v3")!;
  assert.throws(() => verifyPhoneCatalog([{ ...phonon, archive: { ...phonon.archive!, url: "https://example.com/a.zip" } }]), /pinned host/);
  assert.throws(() => verifyPhoneCatalog([{ ...parakeet, files: [{ ...parakeet.files![0]!, url: "https://huggingface.co/x/resolve/main/a" }] }]), /pinned to a commit/);
  assert.throws(() => verifyPhoneCatalog([{ ...parakeet, files: [{ ...parakeet.files![0]!, path: "../escape" }] }]), /bad file path/);
  assert.throws(() => verifyPhoneCatalog([{ ...parakeet, files: [{ ...parakeet.files![0]!, sha256: "abc" }] }]), /bad file/);
  assert.throws(() => verifyPhoneCatalog([{ ...phonon, files: parakeet.files }]), /files or one archive/);
});

test("Parakeet is hidden on a phone under 6 GB; a phone reporting a little less than it is sold with still counts", () => {
  const parakeet = phoneModel("parakeet-tdt-0.6b-v3")!;
  const phonon = phoneModel("phonon-31m-en")!;
  assert.equal(fitsPhone(parakeet, 5_734), true); // a 6 GB iPhone
  assert.equal(fitsPhone(parakeet, 7_680), true);
  assert.equal(fitsPhone(parakeet, 3_662), false); // a 4 GB iPhone
  assert.equal(fitsPhone(phonon, 3_662), true);
  assert.equal(fitsPhone(phonon, null), false);
});

test("a choice is kept per computer, bot and use; a bot's own wins over the computer's default", () => {
  let choices: RunChoices = {};
  choices = withChoice(choices, "mac", "", "reading", { where: "phone", model: "phonon-31m-en" });
  assert.deepEqual(choiceFor(choices, "mac", "bot-a", "reading"), { where: "phone", model: "phonon-31m-en" });
  assert.equal(choiceFor(choices, "mac", "bot-a", "dictation"), undefined);
  assert.equal(choiceFor(choices, "other-mac", "bot-a", "reading"), undefined);
  assert.equal(choiceFor(choices, null, "bot-a", "reading"), undefined);
  choices = withChoice(choices, "mac", "bot-b", "reading", { where: "host", model: "" });
  assert.equal(choiceFor(choices, "mac", "bot-b", "reading")?.where, "host");
  choices = withChoice(choices, "mac", "bot-b", "reading", null);
  assert.equal(choiceFor(choices, "mac", "bot-b", "reading")?.where, "phone");
  // A computer id can't be made to read as another's bot.
  assert.notEqual(choiceKey("ab", "c", "reading"), choiceKey("a", "bc", "reading"));
});

test("the kept choices stay bounded", () => {
  let choices: RunChoices = {};
  for (let i = 0; i < MAX_CHOICES + 10; i++) choices = withChoice(choices, "mac", "bot-" + String(i).padStart(3, "0"), "reading", { where: "phone", model: "phonon-31m-en" });
  assert.equal(Object.keys(choices).length, MAX_CHOICES);
  assert.ok(choiceFor(choices, "mac", "bot-" + String(MAX_CHOICES + 9).padStart(3, "0"), "reading"));
});

test("only an installed model on a phone that can run it runs here; otherwise the computer, and the person is told why", () => {
  const phone = { available: true, installed: (id: string) => id === "phonon-31m-en", name: () => "Parakeet" };
  assert.deepEqual(resolveRun(undefined, phone, "Mac Studio"), { where: "host" });
  assert.deepEqual(resolveRun({ where: "host", model: "" }, phone, "Mac Studio"), { where: "host" });
  assert.deepEqual(resolveRun({ where: "phone", model: "phonon-31m-en", voice: "Maeve" }, phone, "Mac Studio"), { where: "phone", model: "phonon-31m-en", voice: "Maeve" });
  assert.deepEqual(resolveRun({ where: "phone", model: "parakeet-tdt-0.6b-v3" }, phone, "Mac Studio"), { where: "host", fallback: "Parakeet isn't on this phone yet. Using Mac Studio." });
  assert.deepEqual(resolveRun({ where: "phone", model: "phonon-31m-en" }, { ...phone, available: false }, "Mac Studio"), { where: "host", fallback: "This phone can't run local models. Using Mac Studio." });
  assert.equal(runLabel("phone", "Mac Studio"), "This phone");
  assert.equal(runLabel("host", "Mac Studio"), "Mac Studio");
});

test("a model on this phone reads and acts like the computer's on its page", () => {
  assert.equal(phoneModelState({ installed: false }), "Not installed");
  assert.equal(phoneModelAction({ installed: false }), "install");
  const going = { installed: false, job: { state: "downloading" as const, received: 47_000_000, total: 94_000_000 } };
  assert.equal(phoneModelState(going), "Downloading 50%");
  assert.equal(phoneModelAction(going), "cancel");
  const failed = { installed: false, job: { state: "failed" as const, received: 0, total: 1, error: "The download was damaged. Try again." } };
  assert.equal(phoneModelState(failed), "Didn't install");
  assert.equal(phoneModelAction(failed), "retry");
  assert.equal(phoneModelAction({ installed: true }), "remove");
});
