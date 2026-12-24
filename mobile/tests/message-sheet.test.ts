// The Messages sheet (modules/botkins-messages): the adapter against a fake native half whose sheet
// the test finishes like the delegate would, and, on a Mac, the Swift rules, staging and settle.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMessageSheet, MESSAGE_REQUEST_MS, MESSAGE_STAGED_MS, type NativeMessages } from "../modules/botkins-messages/sheet";
import { attachmentNameProblem, describeOutcome, MESSAGE_LIMITS, type MessageCapabilities, type MessageOutcome, normalizeNumber, outcomeOf, recipientNumbers } from "../modules/botkins-messages/rules";

const ALL_TYPES = ["image/jpeg", "image/png", "image/heic", "image/gif", "video/mp4", "video/quicktime", "audio/mp4", "audio/mpeg", "application/pdf", "text/plain", "text/vcard"];

/** A native half like BotkinsMessagesModule: staged files by id, used once, and a sheet the test ends. */
function fakeNative(over: Partial<MessageCapabilities> = {}) {
  const files = new Map<string, { name: string; type: string; size: number }>();
  const caps: MessageCapabilities = { text: true, attachments: true, types: ALL_TYPES as MessageCapabilities["types"], protectedData: true, active: true, busy: false, ...over };
  const composed: { recipients: string[]; body: string; attachments: string[] }[] = [];
  const discarded: string[][] = [];
  let finish: ((value: unknown) => void) | undefined;
  let fail: ((error: unknown) => void) | undefined;
  let next = 0;
  const native: NativeMessages = {
    capabilities: async () => ({ ...caps, busy: caps.busy || finish !== undefined }),
    stageData: async (data, name, type) => {
      const id = "staged-" + ++next;
      files.set(id, { name, type, size: data.byteLength });
      return { ok: true, id, name, type, size: data.byteLength };
    },
    discard: async (ids) => {
      discarded.push([...ids]);
      for (const id of ids) files.delete(id);
    },
    compose: (request) => {
      composed.push(request);
      // As the native half: the named files are read and removed before the sheet shows.
      for (const [index, id] of request.attachments.entries()) {
        if (!files.delete(id)) return Promise.resolve({ status: "invalid", reason: "attachment-missing", index });
      }
      return new Promise((resolve, reject) => {
        finish = (value) => { finish = undefined; resolve(value); };
        fail = (error) => { finish = undefined; reject(error); };
      });
    },
  };
  return {
    native, caps, files, composed, discarded,
    get open() { return finish !== undefined; },
    /** The delegate's result, delivered once the sheet is gone. */
    end: (value: unknown) => finish!(value),
    crash: (error: unknown) => fail!(error),
  };
}

function sheetWith(fake: ReturnType<typeof fakeNative> | null, options: { platform?: string; active?: () => boolean; now?: () => number } = {}) {
  return createMessageSheet({ native: fake?.native ?? null, platform: options.platform ?? "ios", isActive: options.active ?? (() => true), now: options.now });
}

const text = (value: string) => new TextEncoder().encode(value);
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("numbers are normalized and anything that isn't a phone number is refused", () => {
  assert.equal(normalizeNumber("+1 (555) 123-4567"), "+15551234567");
  assert.equal(normalizeNumber("555.123.4567"), "5551234567");
  assert.equal(normalizeNumber("911"), "911");
  for (const bad of ["", "12", "+", "1+555", "5551234567890123", "me@example.com", "555-CALL", "tel:5551234", "*67 5551234", " ", null, 5551234]) {
    assert.equal(normalizeNumber(bad), null, String(bad));
  }
  assert.deepEqual(recipientNumbers([
    { kind: "number", number: "+1 555 123 4567" },
    { kind: "contact", contactId: "ABC:ABPerson", number: "+15551234567" },
    { kind: "number", number: "5550100" },
  ]), ["+15551234567", "5550100"]);
  assert.equal(recipientNumbers([{ kind: "contact", contactId: "", number: "5550100" }]), null);
  assert.equal(recipientNumbers([{ kind: "inbox", number: "5550100" } as never]), null);
  assert.equal(recipientNumbers(Array.from({ length: MESSAGE_LIMITS.recipients + 1 }, (_, i) => ({ kind: "number" as const, number: "55501" + String(i).padStart(2, "0") }))), null);
});

test("attachment names must be plain and match their type", () => {
  assert.equal(attachmentNameProblem("photo.JPG", "image/jpeg"), null);
  assert.equal(attachmentNameProblem("report.pdf", "application/pdf"), null);
  assert.equal(attachmentNameProblem("photo.png", "image/jpeg"), "type");
  assert.equal(attachmentNameProblem("setup.exe", "application/octet-stream"), "type");
  assert.equal(attachmentNameProblem("noext", "text/plain"), "type");
  for (const name of ["../etc/passwd.txt", "a/b.txt", "a\\b.txt", "c:d.txt", ".hidden.txt", " lead.txt", "trail.txt ", "evil\u202etxt.exe.txt", "nul\u0000.txt", "x".repeat(97) + ".txt", ""]) {
    assert.equal(attachmentNameProblem(name, "text/plain"), "name", JSON.stringify(name));
  }
});

test("the native answer is checked: nothing unexpected becomes a send, and no outcome claims delivery", () => {
  assert.deepEqual(outcomeOf({ status: "submitted", reason: "x" }), { status: "submitted" });
  assert.deepEqual(outcomeOf({ status: "delivered" }), { status: "failed", reason: "native-error" });
  assert.deepEqual(outcomeOf({ status: "sent" }), { status: "failed", reason: "native-error" });
  assert.deepEqual(outcomeOf(null), { status: "failed", reason: "native-error" });
  assert.deepEqual(outcomeOf({ status: "unavailable", reason: "made-up" }), { status: "failed", reason: "native-error" });
  assert.deepEqual(outcomeOf({ status: "invalid", reason: "attachment-missing", index: 1 }), { status: "invalid", reason: "attachment-missing", index: 1 });
  assert.deepEqual(outcomeOf({ status: "cancelled", reason: "interrupted" }), { status: "cancelled", reason: "interrupted" });
  const outcomes: MessageOutcome[] = [
    { status: "submitted" }, { status: "cancelled" }, { status: "cancelled", reason: "interrupted" },
    { status: "failed", reason: "compose-failed" }, { status: "busy", reason: "in-progress" }, { status: "busy", reason: "presenter" },
    { status: "unavailable", reason: "locked" }, { status: "invalid", reason: "attachment-missing", index: 0 },
  ];
  for (const outcome of outcomes) assert.doesNotMatch(describeOutcome(outcome), /\bdelivered\b/i);
  assert.match(describeOutcome({ status: "submitted" }), /Delivery isn't confirmed/);
});

test("a busy phone names what is in the way, in words for a bot", () => {
  const said = (raw: unknown) => {
    const outcome = outcomeOf(raw);
    return [outcome, describeOutcome(outcome)] as const;
  };
  for (const [reason, detail, words] of [
    ["in-progress", undefined, /earlier text draft is still open/],
    ["moving", "RNSScreen", /kept changing.*\(RNSScreen\)/],
    ["alert", "UIAlertController", /An alert is open.*\(UIAlertController\)/],
    ["system-sheet", "PHPickerViewController", /Another sheet is open.*\(PHPickerViewController\)/],
    ["window", "UIViewController", /open over Botkins/],
    ["no-screen", undefined, /no screen ready/],
    ["presenter", undefined, /showing something else/],
  ] as const) {
    const [outcome, text] = said({ status: "busy", reason, detail });
    assert.deepEqual(outcome, { status: "busy", reason, ...(detail && { detail }) });
    assert.match(text, words);
  }
  // Only a class name passes as the detail, and a reason this build doesn't know isn't passed on.
  assert.deepEqual(outcomeOf({ status: "busy", reason: "alert", detail: "Delete “Mom”?" }), { status: "busy", reason: "alert" });
  assert.deepEqual(outcomeOf({ status: "busy", reason: "made-up" }), { status: "busy", reason: "presenter" });
  const [late, text] = said({ status: "failed", reason: "not-shown" });
  assert.deepEqual(late, { status: "failed", reason: "not-shown" });
  assert.match(text, /didn't open.*Nothing was sent/);
});

test("the bot gets the whole answer to its draft: status, reason and what was in the way", async (t) => {
  const load = createRequire(__filename);
  const replace = (path: string, exports: unknown) => {
    const id = load.resolve(path);
    const replacement = new Module(id);
    replacement.exports = exports;
    replacement.loaded = true;
    load.cache[id] = replacement;
  };
  const fake = fakeNative();
  t.after(() => { for (const path of ["react-native", "../modules/botkins-messages", "../src/device/messages"]) delete load.cache[load.resolve(path)]; });
  replace("react-native", { Alert: {}, AppState: { currentState: "active" } });
  replace("../src/state/link", { callHost: async () => { throw new Error("not used"); } });
  replace("../src/device/contacts", { contactCandidates: async () => [] });
  replace("../modules/botkins-messages", { ...load("../modules/botkins-messages/rules"), messageSheet: sheetWith(fake) });
  const { composeMessage } = load("../src/device/messages") as typeof import("../src/device/messages");
  const context = { askId: "ask", deviceId: "phone", host: "one", agent: "bot", attended: true, isCurrent: () => true };
  const answer = async (native: unknown) => {
    const waiting = composeMessage({ body: "On my way", to: ["+1 555 0100"] }, context);
    await flush();
    await flush();
    fake.end(native);
    return waiting;
  };
  assert.deepEqual(await answer({ status: "busy", reason: "alert", detail: "UIAlertController" }), {
    status: "busy", reason: "alert", detail: "UIAlertController",
    message: "An alert is open on the phone. The person needs to answer it first. (UIAlertController)",
  });
  assert.deepEqual(await answer({ status: "submitted" }), { status: "submitted", message: "The person sent the message from the Messages sheet. Delivery isn't confirmed." });
  assert.deepEqual(await answer({ status: "cancelled" }), { status: "cancelled", message: "The person closed the Messages sheet without sending." });
  assert.equal(fake.composed.length, 3);
});

test("each delegate result settles its request once, and the sheet is the real compose call with the draft", async () => {
  const fake = fakeNative();
  const sheet = sheetWith(fake);
  for (const [result, expected] of [
    [{ status: "submitted" }, { status: "submitted" }],
    [{ status: "cancelled" }, { status: "cancelled" }],
    [{ status: "cancelled", reason: "interrupted" }, { status: "cancelled", reason: "interrupted" }],
    [{ status: "failed", reason: "compose-failed" }, { status: "failed", reason: "compose-failed" }],
    [{ status: "busy", reason: "presenter" }, { status: "busy", reason: "presenter" }],
    [{ status: "unavailable", reason: "locked" }, { status: "unavailable", reason: "locked" }],
    [{ status: "weird" }, { status: "failed", reason: "native-error" }],
  ] as const) {
    const pending = sheet.compose(sheet.personRequest(), { recipients: [{ kind: "number", number: "+1 555 0100" }], body: "On my way" });
    await flush();
    assert.ok(fake.open);
    fake.end(result);
    assert.deepEqual(await pending, expected);
  }
  assert.deepEqual(fake.composed[0], { recipients: ["+15550100"], body: "On my way", attachments: [] });
  assert.equal(fake.composed.length, 7);

  // A native error is a failure, never a success, and the next request still works.
  const crashed = sheet.compose(sheet.personRequest(), { body: "x" });
  await flush();
  fake.crash(new Error("boom"));
  assert.deepEqual(await crashed, { status: "failed", reason: "native-error" });
  const after = sheet.compose(sheet.personRequest(), { body: "again" });
  await flush();
  fake.end({ status: "cancelled" });
  assert.deepEqual(await after, { status: "cancelled" });
});

test("the sheet opens only from a fresh request of the person's, used once", async () => {
  let clock = 1_000_000;
  const fake = fakeNative();
  const sheet = sheetWith(fake, { now: () => clock });
  const draft = { recipients: [{ kind: "number" as const, number: "5550100" }], body: "hi" };
  assert.deepEqual(await sheet.compose({ kind: "message-request" }, draft), { status: "unavailable", reason: "not-requested" });
  assert.deepEqual(await sheet.compose(undefined as never, draft), { status: "unavailable", reason: "not-requested" });
  const stale = sheet.personRequest();
  clock += MESSAGE_REQUEST_MS + 1;
  assert.deepEqual(await sheet.compose(stale, draft), { status: "unavailable", reason: "not-requested" });
  const request = sheet.personRequest();
  const first = sheet.compose(request, draft);
  await flush();
  fake.end({ status: "cancelled" });
  await first;
  assert.deepEqual(await sheet.compose(request, draft), { status: "unavailable", reason: "not-requested" });
  assert.equal(fake.composed.length, 1);
});

test("unsafe or unable states fail without presenting and release the staged files", async () => {
  const cases: [Partial<MessageCapabilities>, boolean, MessageOutcome][] = [
    [{}, false, { status: "unavailable", reason: "inactive" }],
    [{ active: false }, true, { status: "unavailable", reason: "inactive" }],
    [{ protectedData: false }, true, { status: "unavailable", reason: "locked" }],
    [{ text: false }, true, { status: "unavailable", reason: "cannot-send-text" }],
    [{ attachments: false }, true, { status: "unavailable", reason: "attachments-unsupported" }],
    [{ types: ["image/jpeg"] }, true, { status: "invalid", reason: "attachment-unsupported", index: 0 }],
    [{ busy: true }, true, { status: "busy", reason: "in-progress" }],
  ];
  for (const [caps, active, expected] of cases) {
    const fake = fakeNative(caps);
    const sheet = sheetWith(fake, { active: () => active });
    const staged = await sheet.stage({ data: text("notes"), name: "notes.txt", type: "text/plain" });
    assert.ok(staged.ok);
    const outcome = await sheet.compose(sheet.personRequest(), { body: "hi", attachments: [staged.attachment] });
    assert.deepEqual(outcome, expected, JSON.stringify(caps));
    assert.equal(fake.composed.length, 0, "never presented");
    assert.equal(fake.files.size, 0, "staged file released");
  }

  // The app went to the background between the native check and the sheet.
  const fake = fakeNative();
  let active = true;
  fake.native.capabilities = async () => { active = false; return { ...fake.caps }; };
  const sheet = sheetWith(fake, { active: () => active });
  assert.deepEqual(await sheet.compose(sheet.personRequest(), { body: "hi" }), { status: "unavailable", reason: "inactive" });
  assert.equal(fake.composed.length, 0);
});

test("a second request while a sheet is open is refused, and the next one after it settles works", async () => {
  const fake = fakeNative();
  const sheet = sheetWith(fake);
  const staged = await sheet.stage({ data: text("a"), name: "a.txt", type: "text/plain" });
  assert.ok(staged.ok);
  const first = sheet.compose(sheet.personRequest(), { body: "first" });
  const second = await sheet.compose(sheet.personRequest(), { body: "second", attachments: [staged.attachment] });
  assert.deepEqual(second, { status: "busy", reason: "in-progress" });
  assert.equal(fake.files.size, 0, "the refused request's file is released");
  assert.equal((await sheet.capabilities())?.busy, true);
  await flush();
  fake.end({ status: "submitted" });
  assert.deepEqual(await first, { status: "submitted" });
  assert.equal((await sheet.capabilities())?.busy, false);
  const third = sheet.compose(sheet.personRequest(), { body: "third" });
  await flush();
  fake.end({ status: "cancelled" });
  assert.deepEqual(await third, { status: "cancelled" });
  assert.deepEqual(fake.composed.map((request) => request.body), ["first", "third"]);
});

test("reject malformed attachments and a request expiring during native lookup", async () => {
  let clock = 100;
  const fake = fakeNative();
  const sheet = sheetWith(fake, { now: () => clock });
  assert.deepEqual(await sheet.compose(sheet.personRequest(), {body: "hi", attachments: {} as never}), {status: "invalid", reason: "attachments"});
  const staged = await sheet.stage({ data: text("hi"), name: "note.txt", type: "text/plain" });
  assert.ok(staged.ok);
  const caps = fake.native.capabilities;
  fake.native.capabilities = async () => { clock += MESSAGE_REQUEST_MS + 1; return caps(); };
  const draft = {body: "hi", attachments: [staged.attachment]};
  const request = sheet.compose(sheet.personRequest(), draft);
  await sheet.discard(draft.attachments);
  assert.deepEqual(await request, {status: "unavailable", reason: "not-requested"});
  assert.equal(fake.files.size, 0);
  assert.equal(fake.composed.length, 0);
});

test("attachments come only from staging, are checked, used once, and any missing one fails the whole request", async () => {
  let clock = 5_000_000;
  const fake = fakeNative();
  const sheet = sheetWith(fake, { now: () => clock });

  assert.deepEqual(await sheet.stage({ data: text("x"), name: "x.exe", type: "application/octet-stream" }), { ok: false, reason: "type" });
  assert.deepEqual(await sheet.stage({ data: text("x"), name: "../x.txt", type: "text/plain" }), { ok: false, reason: "name" });
  assert.deepEqual(await sheet.stage({ data: new Uint8Array(), name: "x.txt", type: "text/plain" }), { ok: false, reason: "empty" });
  assert.deepEqual(await sheet.stage({ data: { byteLength: MESSAGE_LIMITS.attachmentBytes + 1 } as Uint8Array, name: "x.txt", type: "text/plain" }), { ok: false, reason: "io" });
  assert.deepEqual(await sheet.stage({ data: new Uint8Array(MESSAGE_LIMITS.attachmentBytes + 1), name: "x.txt", type: "text/plain" }), { ok: false, reason: "too-large" });
  assert.equal(fake.files.size, 0);

  const photo = await sheet.stage({ data: new Uint8Array([0xff, 0xd8, 0xff]), name: "photo.jpg", type: "image/jpeg" });
  const note = await sheet.stage({ data: text("note"), name: "note.txt", type: "text/plain" });
  assert.ok(photo.ok && note.ok);
  assert.deepEqual(photo.attachment, { id: "staged-1", name: "photo.jpg", type: "image/jpeg", size: 3 });

  // A path, a made-up id or a changed size or name is never opened: the request fails before the
  // sheet, and every file it named is released.
  for (const forge of [
    () => ({ id: "/var/mobile/Containers/Data/secret.jpg", name: "secret.jpg", type: "image/jpeg" as const, size: 3 }),
    (real: { id: string; name: string; type: "text/plain"; size: number }) => ({ ...real, size: 999 }),
    (real: { id: string; name: string; type: "text/plain"; size: number }) => ({ ...real, name: "other.txt" }),
  ]) {
    const again = await sheet.stage({ data: text("note"), name: "note.txt", type: "text/plain" });
    const keep = await sheet.stage({ data: new Uint8Array([1, 2, 3]), name: "photo.jpg", type: "image/jpeg" });
    assert.ok(again.ok && keep.ok);
    const forged = forge(again.attachment as never);
    const outcome = await sheet.compose(sheet.personRequest(), { body: "x", attachments: [keep.attachment, forged] });
    assert.deepEqual(outcome, { status: "invalid", reason: "attachment-missing", index: 1 });
    assert.equal(fake.composed.length, 0);
    assert.ok(!fake.files.has(keep.attachment.id));
    await sheet.discard([again.attachment]);
  }
  assert.equal(fake.files.size, 2, "only the first two staged files are left");

  // Both go to the sheet in order; afterwards neither id can be used again.
  const sent = sheet.compose(sheet.personRequest(), { recipients: [{ kind: "number", number: "5550100" }, { kind: "number", number: "5550101" }], body: "", attachments: [photo.attachment, note.attachment] });
  await flush();
  assert.deepEqual(fake.composed.at(-1)?.attachments, ["staged-1", "staged-2"]);
  assert.deepEqual(fake.composed.at(-1)?.recipients, ["5550100", "5550101"]);
  fake.end({ status: "submitted" });
  assert.deepEqual(await sent, { status: "submitted" });
  assert.equal(fake.files.size, 0);
  assert.deepEqual(await sheet.compose(sheet.personRequest(), { body: "x", attachments: [photo.attachment] }), { status: "invalid", reason: "attachment-missing", index: 0 });

  // The native half lost one of the files after the adapter's checks: the whole request fails.
  const kept = await sheet.stage({ data: text("k"), name: "k.txt", type: "text/plain" });
  const lost = await sheet.stage({ data: text("l"), name: "l.txt", type: "text/plain" });
  assert.ok(kept.ok && lost.ok);
  fake.files.delete(lost.attachment.id);
  assert.deepEqual(await sheet.compose(sheet.personRequest(), { body: "x", attachments: [kept.attachment, lost.attachment] }), { status: "invalid", reason: "attachment-missing", index: 1 });

  // A staged file expires.
  const old = await sheet.stage({ data: text("o"), name: "o.txt", type: "text/plain" });
  assert.ok(old.ok);
  clock += MESSAGE_STAGED_MS + 1;
  assert.deepEqual(await sheet.compose(sheet.personRequest(), { body: "x", attachments: [old.attachment] }), { status: "invalid", reason: "attachment-missing", index: 0 });

  // Too many, or too large together.
  const many = Array.from({ length: MESSAGE_LIMITS.attachments + 1 }, (_, i) => ({ id: "m" + i, name: "m.txt", type: "text/plain" as const, size: 1 }));
  assert.deepEqual(await sheet.compose(sheet.personRequest(), { attachments: many }), { status: "invalid", reason: "attachments" });
  const huge = [0, 1, 2].map((i) => ({ id: "h" + i, name: "h.mp4", type: "video/mp4" as const, size: MESSAGE_LIMITS.attachmentBytes }));
  assert.deepEqual(await sheet.compose(sheet.personRequest(), { attachments: huge }), { status: "invalid", reason: "attachments" });

  // A native staging answer that doesn't match what was sent is dropped, not trusted.
  fake.native.stageData = async () => ({ ok: true, id: "odd", name: "other.txt", type: "text/plain", size: 1 });
  assert.deepEqual(await sheet.stage({ data: text("z"), name: "z.txt", type: "text/plain" }), { ok: false, reason: "io" });
  assert.deepEqual(fake.discarded.at(-1), ["odd"]);
});

test("recipients and text are checked before the native half sees them", async () => {
  const fake = fakeNative();
  const sheet = sheetWith(fake);
  assert.deepEqual(await sheet.compose(sheet.personRequest(), { recipients: [{ kind: "number", number: "me@example.com" }], body: "x" }), { status: "invalid", reason: "recipient" });
  assert.deepEqual(await sheet.compose(sheet.personRequest(), { body: "x".repeat(MESSAGE_LIMITS.body + 1) }), { status: "invalid", reason: "body" });
  assert.deepEqual(await sheet.compose(sheet.personRequest(), {}), { status: "invalid", reason: "empty" });
  assert.equal(fake.composed.length, 0);
  // Recipients alone, or text alone, open an editable sheet.
  const onlyTo = sheet.compose(sheet.personRequest(), { recipients: [{ kind: "number", number: "5550100" }] });
  await flush();
  fake.end({ status: "cancelled" });
  await onlyTo;
  assert.deepEqual(fake.composed[0], { recipients: ["5550100"], body: "", attachments: [] });
});

test("Android and a build without the native half change nothing and say so", async () => {
  const fake = fakeNative();
  const android = sheetWith(fake, { platform: "android" });
  assert.equal(await android.capabilities(), null);
  assert.deepEqual(await android.stage({ data: text("a"), name: "a.txt", type: "text/plain" }), { ok: false, reason: "unavailable" });
  assert.deepEqual(await android.compose(android.personRequest(), { body: "x" }), { status: "unavailable", reason: "platform" });
  assert.equal(fake.composed.length, 0);
  const older = sheetWith(null);
  assert.equal(await older.capabilities(), null);
  assert.deepEqual(await older.compose(older.personRequest(), { body: "x" }), { status: "unavailable", reason: "update" });

  // index.ts never looks for the native module off iPhone.
  const load = createRequire(__filename);
  const looked: string[] = [];
  const replace = (path: string, exports: unknown) => {
    const id = load.resolve(path);
    const replacement = new Module(id);
    replacement.exports = exports;
    replacement.loaded = true;
    load.cache[id] = replacement;
  };
  replace("expo-modules-core", { requireOptionalNativeModule: (name: string) => { looked.push(name); return null; } });
  replace("react-native", { Platform: { OS: "android" }, AppState: { currentState: "active" } });
  const entry = load("../modules/botkins-messages/index.ts") as typeof import("../modules/botkins-messages");
  assert.equal(entry.hasMessageSheet, false);
  assert.deepEqual(looked, []);
  assert.deepEqual(await entry.messageSheet.compose(entry.messageSheet.personRequest(), { body: "x" }), { status: "unavailable", reason: "platform" });
});

const swiftReady = process.platform === "darwin" && (() => {
  try { execFileSync("swiftc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
})();

test("MessageStaging.swift: rules, staging and one settle per sheet", { skip: !swiftReady && "needs swiftc on a Mac" }, () => {
  const out = mkdtempSync(join(tmpdir(), "botkins-messages-swift-"));
  try {
    const binary = join(out, "check");
    // Swift 5 mode, as the podspec builds the module.
    execFileSync("swiftc", ["-swift-version", "5", "-o", binary, join(__dirname, "../modules/botkins-messages/ios/MessageStaging.swift"), join(__dirname, "fixtures/message-sheet/main.swift")]);
    const seen = JSON.parse(execFileSync(binary, { encoding: "utf8", maxBuffer: 1024 * 1024 }));
    assert.deepEqual(seen.numbers, [true, true, false, false, false, false, false]);
    assert.deepEqual(seen.names, ["ok", "ok", "type", "name", "name", "name", "ok", "type", "type", "name", "name"]);
    assert.deepEqual(seen.requests, ["ok", "recipient", "recipient", "recipient", "body"]);
    assert.deepEqual(seen.stageRefusals, ["empty", "too-large", "type", "name"]);
    assert.equal(seen.stagedInsideRoot, true);
    assert.equal(seen.stagedRecord, true);
    assert.deepEqual(seen.taken, [5, 2]);
    assert.deepEqual(seen.takenUtis, ["public.plain-text", "public.jpeg"]);
    assert.equal(seen.filesAfterTake, 0);
    assert.deepEqual(seen.reuse, { status: "invalid", reason: "attachment-missing", index: 0 });
    assert.deepEqual(seen.missingSecond, { status: "invalid", reason: "attachment-missing", index: 1 });
    assert.equal(seen.missingCleans, 0);
    assert.deepEqual(seen.duplicate, { status: "invalid", reason: "attachments" });
    assert.deepEqual(seen.arbitraryPath, { status: "invalid", reason: "attachment-missing", index: 0 });
    assert.deepEqual(seen.expired, { status: "invalid", reason: "attachment-missing", index: 0 });
    assert.deepEqual(seen.overTotal, { status: "invalid", reason: "attachments" });
    assert.deepEqual(seen.purged, [0, 0]);
    assert.deepEqual(seen.settled, [
      { status: "submitted" },
      { status: "cancelled" },
      { status: "failed", reason: "compose-failed" },
      { status: "cancelled", reason: "interrupted" },
      { status: "cancelled" },
    ]);
    assert.equal(seen.raced, 1);
    assert.deepEqual(seen.stories, {
      // iOS holds the sheet back at first. That is never an answer, or the sheet loses its X (iOS 27).
      held: ["wait", "wait", "wait", "wait", "wait", "wait"],
      heldThenX: ["wait", "wait", "wait", "close", "done", "cancelled"],
      sent: ["wait", "close", "done", "submitted"],
      dropped: ["wait", "wait", "close", "close now", "close now", "done", "cancelled"],
      swiped: ["wait", "done", "cancelled:interrupted"],
      gaveUp: ["wait", "wait", "failed:not-shown"],
      silent: ["wait", "wait", "wait", "done", "failed:not-shown"],
      tooLate: ["wait", "wait", "close", "close now", "done", "failed:not-shown"],
      abandonedHeld: ["wait", "wait", "close now", "done", "cancelled:interrupted"],
    });
    assert.deepEqual(seen.ways, {
      chat: "free",
      systemRoot: "free",
      ownSheet: "free",
      ownSheetComing: "moving RNSScreen passing",
      systemSheet: "system-sheet PHPickerViewController stays",
      alert: "alert UIAlertController stays",
      alertComing: "alert UIAlertController stays",
      alertLeaving: "moving UIAlertController passing",
      alertWindow: "alert UIAlertController stays",
      alertWindowLeaving: "window UIAlertController passing",
      emptyWindow: "window Root passing",
      noScreen: "no-screen  passing",
    });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
