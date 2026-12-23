// The signed release that takes the app's place (desktop/shell/updates.mjs), with a stand-in for the updater.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createUpdates } from "../desktop/shell/updates.mjs";

function updater({ offers = "1.2.3", broken } = {}) {
  const did = [];
  const driver = Object.assign(new EventEmitter(), {
    setFeedURL: (feed) => did.push(["feed", feed.url]),
    checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: offers } }),
    downloadUpdate: async () => {
      if (broken) throw broken;
      did.push(["download"]);
    },
    quitAndInstall: () => did.push(["install"]),
  });
  const native = new EventEmitter();
  const failures = [];
  const { update } = createUpdates({ getDriver: async () => driver, native, failed: (error) => failures.push(error.message) });
  return { did, driver, native, failures, update };
}
const soon = () => new Promise((done) => setImmediate(done));

test("the release that the host chose is fetched, and installed after the answer", async () => {
  const { did, driver, update } = updater();
  await update({ op: "stage", version: "1.2.3" });
  assert.deepEqual(did, [["feed", "https://github.com/promptclickrun/Botkins/releases/download/v1.2.3/"], ["download"]]);
  assert.equal(driver.autoDownload, false);
  assert.equal(driver.autoInstallOnAppQuit, false);
  assert.deepEqual(update({ op: "restart" }), {});
  assert.equal(did.length, 2, "not before the answer is on its way");
  await soon();
  assert.deepEqual(did.at(-1), ["install"]);
});

test("another release than the chosen one, or a download that fails, is refused with its code", async () => {
  await assert.rejects(updater({ offers: "1.2.4" }).update({ op: "stage", version: "1.2.3" }), { code: "RELEASE_CHANGED" });
  await assert.rejects(updater({ broken: Object.assign(new Error("read-only"), { code: "EROFS" }) }).update({ op: "stage", version: "1.2.3" }), { code: "EROFS", message: "read-only" });
  await assert.rejects(updater().update({ op: "stage", version: "../evil" }), { code: "INVALID" });
  assert.throws(() => updater().update({ op: "restart" }), { code: "NOT_READY" });
  assert.throws(() => updater().update({ op: "other" }), { code: "UNKNOWN_METHOD" });
});

test("an install that fails after the answer is told once, and only then", async () => {
  const { driver, native, failures, update } = updater();
  await update({ op: "stage", version: "1.2.3" });
  native.emit("error", new Error("before"));
  assert.deepEqual(failures, []);
  update({ op: "restart" });
  native.emit("error", new Error("no signature"));
  driver.emit("error", new Error("again"));
  assert.deepEqual(failures, ["no signature"]);
});

test("a preview is a prerelease to the updater, and only going back may take a lower version", async () => {
  const { did, driver, update } = updater({ offers: "0.18.1-preview.2" });
  await update({ op: "stage", version: "0.18.1-preview.2" });
  assert.deepEqual(did[0], ["feed", "https://github.com/promptclickrun/Botkins/releases/download/v0.18.1-preview.2/"]);
  assert.deepEqual([driver.allowPrerelease, driver.allowDowngrade], [true, false]);
  driver.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: "0.18.0" } });
  await update({ op: "stage", version: "0.18.0", back: true });
  assert.deepEqual([driver.allowPrerelease, driver.allowDowngrade], [false, true]);
  await update({ op: "stage", version: "0.18.0" });
  assert.deepEqual([driver.allowPrerelease, driver.allowDowngrade], [false, false], "the next update may not go down again");
  for (const version of ["0.18.1-beta.1", "0.18.1-preview", "0.18.1-preview.1/../x"]) await assert.rejects(update({ op: "stage", version }), { code: "INVALID" });
});
