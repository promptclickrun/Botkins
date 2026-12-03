// Speech models on the iPhone (modules/botkins-speech, src/features/voice/phone/): the pinned phone
// catalog, the memory gate, where a bot's local model runs (kept on the phone by computer, bot and
// use), the fallback to the computer that says why, and the words on a model's page.
import assert from "node:assert/strict";
import test from "node:test";
import { SPEECH_CATALOG } from "../../desktop/desktop/speech/catalog.mjs";
import { fitsPhone, installPlan, PHONE_MODELS, phoneModel, phoneModelBytes, verifyPhoneCatalog } from "../src/features/voice/phone/catalog";
import { choiceFor, choiceKey, MAX_CHOICES, resolveRun, type RunChoices, runLabel, withChoice } from "../src/features/voice/phone/runRules";
import { phoneModelAction, phoneModelState } from "../src/features/voice/phone/view";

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
