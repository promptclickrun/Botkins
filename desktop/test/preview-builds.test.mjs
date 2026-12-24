// Preview builds (Settings › Updates): what is offered with the switch on and off, the copy of the
// data made before the first one, and going back to stable. Releases are made up here; nothing
// reaches GitHub, and no service or app is started.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { AppUpdates, goBackWarning, isPreview, latestRelease, previewRelease, releasePage, releaseUrl } from "../desktop/updates.mjs";
import { desktopUpdates } from "../desktop/mac-update.mjs";
import { linuxUpdates } from "../desktop/linux-update.mjs";
import { helperVersion, newestPreview, performUpdate, verifyRelease, wayBack } from "../desktop/linux-service/botkins-update-helper.mjs";
import { discardBeforePreview, previewBackupPath, saveBeforePreview } from "../desktop/preview-backup.mjs";
import { applyUpdate, assetName, folderName, readLastUpdate, requestedMode, writeLastUpdate } from "../desktop/terminal/update-install.mjs";
import { defaults, loadConfig, saveConfig, withSetting } from "../desktop/terminal/config.mjs";
import { terminalUpdates } from "../desktop/terminal/updates.mjs";

const skip = process.platform === "win32" && "These install tarballs on Linux and macOS.";
const repo = "https://github.com/promptclickrun/Botkins";
const tempDir = (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-preview-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const soon = () => new Promise((resolve) => setTimeout(resolve, 20));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * GitHub as far as discovery sees it: a release feed naming `releases`, and each one's files.
 * `releases` is { version: [file names] }; a version with null has a tag and no files.
 */
function github(releases, { feed = true, api } = {}) {
  const asked = [];
  const fetcher = async (url) => {
    asked.push(url);
    if (url === repo + "/releases.atom") {
      if (!feed) return new Response("unavailable", { status: 503 });
      return new Response('<?xml version="1.0"?><feed>' + Object.keys(releases).map((version) => '<entry><link rel="alternate" href="' + repo + "/releases/tag/v" + version + '"/></entry>').join("") + "</feed>");
    }
    if (url.startsWith("https://api.github.com/")) return api ? Response.json(api) : new Response("limit", { status: 403 });
    const [, version, name] = /releases\/download\/v([^/]+)\/(.+)$/.exec(url);
    const files = releases[version];
    if (!files?.includes(name)) return new Response("no", { status: 404 });
    if (name === "SHA256SUMS") return new Response(files.filter((file) => /\.(tar\.gz|AppImage)$/.test(file)).map((file) => "a".repeat(64) + "  " + file).join("\n"));
    return new Response(null, { status: 302 });
  };
  return { fetcher, asked };
}
const macFiles = (version) => ["SHA256SUMS", "Botkins-" + version + "-arm64-mac.zip", "latest-mac.yml"];
const macSets = (version) => [["Botkins-" + version + "-arm64-mac.zip", "latest-mac.yml"]];
const winSets = (version) => [["Botkins-" + version + "-win.zip"]];

test("a preview is X.Y.Z-preview.N, and nothing else is one", () => {
  for (const version of ["0.18.1-preview.1", "1.0.0-preview.12"]) assert.ok(isPreview(version), version);
  for (const version of ["0.18.1", "0.18.1-preview", "0.18.1-preview.0", "0.18.1-preview.01", "0.18.1-rc.1", "0.18.1-preview.1.2", "v0.18.1-preview.1", null, undefined]) assert.equal(isPreview(version), false, String(version));
  assert.equal(releaseUrl("0.18.0"), releasePage);
  assert.equal(releaseUrl(null), releasePage);
  assert.equal(releaseUrl("0.18.1-preview.2"), repo + "/releases/tag/v0.18.1-preview.2");
});

test("the newest preview by version order is found, with this computer's files", async () => {
  const releases = Object.fromEntries(["0.18.1-preview.2", "0.18.1-preview.10", "0.18.0", "0.19.0-rc.1", "0.18.1-preview.9"].map((version) => [version, macFiles(version)]));
  const { fetcher, asked } = github(releases);
  const found = await previewRelease({ fetcher, after: "0.18.0", files: macSets });
  assert.equal(found.version, "0.18.1-preview.10");
  assert.ok(found.assets.includes("Botkins-0.18.1-preview.10-arm64-mac.zip"));
  assert.ok(asked.every((url) => url.startsWith(repo + "/")), "the feed answered, so the rate-limited API was not asked");
  // A later stable release is past every preview of it.
  assert.deepEqual(await previewRelease({ fetcher, after: "0.18.1", files: macSets }), {});
});

test("a preview with no build for this computer is passed over, and said", async () => {
  const releases = { "0.18.1-preview.3": macFiles("0.18.1-preview.3"), "0.18.1-preview.2": [...macFiles("0.18.1-preview.2"), "Botkins-0.18.1-preview.2-win.zip"], "0.18.1-preview.4": null };
  assert.equal((await previewRelease({ fetcher: github(releases).fetcher, after: "0.18.0", files: winSets })).version, "0.18.1-preview.2", "the newest that has a Windows build; a bare tag is not a release");
  delete releases["0.18.1-preview.2"];
  assert.deepEqual(await previewRelease({ fetcher: github(releases).fetcher, after: "0.18.0", files: winSets }), { missing: "0.18.1-preview.3" });
});

test("GitHub's API is the second try for previews, and neither answering is an error", async () => {
  const api = [
    { tag_name: "v0.18.1-preview.3", prerelease: true, draft: true, assets: macFiles("0.18.1-preview.3").map((name) => ({ name })) },
    { tag_name: "v0.18.1-preview.2", prerelease: false, draft: false, assets: macFiles("0.18.1-preview.2").map((name) => ({ name })) },
    { tag_name: "v0.18.1-preview.1", prerelease: true, draft: false, assets: macFiles("0.18.1-preview.1").map((name) => ({ name })) },
  ];
  assert.equal((await previewRelease({ fetcher: github({}, { feed: false, api }).fetcher, after: "0.18.0", files: macSets })).version, "0.18.1-preview.1", "no draft, and no release GitHub doesn't call a prerelease");
  await assert.rejects(previewRelease({ fetcher: github({}, { feed: false }).fetcher, after: "0.18.0", files: macSets }), /did not say/);
});

test("a copy with the switch off, and any copy from before it, never takes a preview", async () => {
  // Both ways a release is named today refuse a prerelease.
  await assert.rejects(latestRelease({ fetcher: async (url) => (url === releasePage ? new Response(null, { status: 302, headers: { location: repo + "/releases/tag/v0.18.1-preview.1" } }) : new Response("limit", { status: 403 })) }), /did not lead to a stable release/);
  await assert.rejects(latestRelease({ token: "t", fetcher: async (url) => (url.includes("api.github.com") ? Response.json({ tag_name: "v0.18.1-preview.1", prerelease: true, assets: [] }) : new Response("no", { status: 404 })) }), /no stable desktop version/);
});

/** An AppUpdates on a Mac, with the switch, what it staged and what it saved. */
function mac({ current = "0.18.0", on = false, stable = "0.18.0", preview = "0.18.1-preview.1", previews, opensBackTo, ...rest } = {}) {
  const seen = { on, staged: [], restarts: [], saved: [], asked: 0, stable, preview };
  const updates = new AppUpdates({
    current, mac: true, arch: "arm64",
    latest: async () => ({ version: seen.stable, assets: macFiles(seen.stable) }),
    previews: previews ?? (async ({ after }) => {
      seen.asked++;
      const semver = (await import("semver")).default;
      return seen.preview && semver.gt(seen.preview, after) ? { version: seen.preview, assets: macFiles(seen.preview) } : {};
    }),
    preview: { get: () => seen.on, set: (value) => { seen.on = value; } },
    backup: (from, to) => (seen.saved.push([from, to]), "/data/before-preview/x"),
    backupPath: () => (seen.saved.length ? "/data/before-preview/x" : null),
    opensBackTo,
    stage: async (version, options) => void seen.staged.push([version, options.back]),
    restart: ({ version, back }) => void seen.restarts.push([version, back]),
    ...rest,
  });
  return { updates, seen };
}

test("off is today's behavior; turning it on looks at once and offers the preview", async () => {
  const { updates, seen } = mac();
  await updates.check();
  assert.deepEqual(updates.status(), { status: "current", current: "0.18.0", latest: "0.18.0", canInstall: false, preview: false });
  assert.equal(seen.asked, 0, "off, the previews are never asked about");
  assert.equal(updates.setPreview(true).status, "checking", "turning it on checks right away");
  await soon();
  assert.deepEqual(updates.status(), { status: "available", current: "0.18.0", latest: "0.18.1-preview.1", canInstall: true, preview: true });
  assert.equal(updates.setPreview(false).canInstall, false, "switched off, the preview is off the table at once");
  await soon();
  assert.deepEqual(updates.status(), { status: "current", current: "0.18.0", latest: "0.18.0", canInstall: false, preview: false });
  await updates.install();
  assert.deepEqual(seen.staged, []);
  assert.throws(() => updates.setPreview("yes"), /on or off/);
  const plain = new AppUpdates({ current: "0.18.0", latest: async () => ({ version: "0.18.0", assets: [] }) });
  assert.equal(plain.status().preview, undefined);
  assert.throws(() => plain.setPreview(true), /doesn't take preview builds/);
});

test("a later stable release replaces a preview, and a switch turned while looking is answered for", async () => {
  const { updates, seen } = mac({ current: "0.18.1-preview.1", on: true, stable: "0.18.1", preview: "0.18.1-preview.2" });
  await updates.check();
  assert.deepEqual([updates.status().status, updates.status().latest], ["available", "0.18.1"]);
  const gate = Promise.withResolvers();
  const slow = mac({ on: true, previews: async () => (await gate.promise, { version: "0.18.1-preview.1", assets: macFiles("0.18.1-preview.1") }) });
  const looking = slow.updates.check();
  slow.updates.setPreview(false);
  gate.resolve();
  await looking;
  assert.deepEqual([slow.updates.status().status, slow.updates.status().latest], ["current", "0.18.0"]);
  assert.equal(seen.staged.length, 0);
});

test("a preview that can't be read or has no build leaves stable on offer, with one quiet line", async () => {
  const missing = mac({ on: true, stable: "0.18.2", previews: async () => ({ missing: "0.18.3-preview.1" }) });
  await missing.updates.check();
  const state = missing.updates.status();
  assert.deepEqual([state.status, state.latest, state.canInstall, state.message], ["available", "0.18.2", true, undefined]);
  assert.equal(state.previewNote, "Preview 0.18.3-preview.1 has no build for this computer yet, so it stays on stable.");
  const down = mac({ on: true, previews: async () => { throw new Error("HTTP 503"); } });
  await down.updates.check();
  assert.deepEqual([down.updates.status().status, down.updates.status().previewNote], ["current", "Couldn't check for preview builds, so only stable releases are shown."]);
});

test("the data is copied before the first preview goes on, and with no copy there is no preview", async () => {
  const { updates, seen } = mac({ on: true });
  await updates.install();
  await soon();
  assert.deepEqual(seen.saved, [["0.18.0", "0.18.1-preview.1"]]);
  assert.deepEqual(seen.staged, [["0.18.1-preview.1", false]]);
  assert.deepEqual(seen.restarts, [["0.18.1-preview.1", false]]);
  assert.equal(updates.status().backup, "/data/before-preview/x", "and it is said where");
  const full = mac({ on: true, backup: () => { throw new Error("The disk is full."); } });
  await assert.rejects(full.updates.install(), /couldn't save a copy of your data first, so the preview wasn't installed: The disk is full/);
  assert.deepEqual(full.seen.staged, []);
  // From one preview to the next, the copy from before the first stays the one.
  const next = mac({ current: "0.18.1-preview.1", on: true, preview: "0.18.1-preview.2" });
  await next.updates.install();
  assert.deepEqual([next.seen.saved, next.seen.staged], [[], [["0.18.1-preview.2", false]]]);
});

test("installing by itself takes a preview only while the switch is on", async () => {
  const { updates, seen } = mac({ auto: { get: () => true, set: () => {} }, autoPollMs: 5, on: true });
  await updates.check();
  for (let tries = 0; tries < 100 && !seen.restarts.length; tries++) await soon();
  assert.deepEqual([seen.saved.length, seen.staged, seen.restarts], [1, [["0.18.1-preview.1", false]], [["0.18.1-preview.1", false]]]);
  updates.stopAuto();
});

test("an install that keeps failing leaves no copies behind, and the copy from before it is named again", { skip }, async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "settings.json"), "{}");
  const copies = () => readdirSync(join(dir, "before-preview")).filter((name) => name !== "latest.json");
  const earlier = saveBeforePreview({ dataDir: dir, from: "0.17.99", to: "0.18.0-preview.1" });
  const { updates } = mac({ on: true });
  updates.backup = (from, to) => saveBeforePreview({ dataDir: dir, from, to });
  let seen;
  updates.stage = async () => {
    seen = copies().length;
    throw new Error("The download broke off.");
  };
  for (let tries = 0; tries < 3; tries++) {
    await updates.check();
    await assert.rejects(updates.install());
    assert.equal(seen, 2, "the copy is there while the preview goes on");
    assert.equal(copies().length, 1);
    assert.equal(previewBackupPath(dir), earlier);
  }
  // Opening the download page again and again keeps one copy, the newest.
  await updates.check();
  for (let tries = 0; tries < 3; tries++) await updates.openRelease(async () => {});
  assert.equal(copies().length, 2);
  // A folder this process didn't make is never removed.
  const other = join(dir, "before-preview", "0.17.98-by-another-process");
  mkdirSync(other);
  discardBeforePreview(other);
  assert.ok(existsSync(other));
});

test("off on a preview keeps it and offers the latest stable release, warned unless it is known to open the data", async () => {
  const { updates, seen } = mac({ current: "0.18.1-preview.1" });
  await updates.check();
  let state = updates.status();
  assert.deepEqual([state.status, state.canInstall], ["current", false], "nothing goes back by itself");
  assert.deepEqual([state.back.version, state.back.canInstall], ["0.18.0", true]);
  assert.match(state.back.warning, /can't promise that 0\.18\.0 opens everything 0\.18\.1-preview\.1 saved.*not restored/);
  await updates.install();
  assert.deepEqual(seen.staged, [], "an install is not a way back");
  updates.setPreview(true);
  await soon();
  assert.equal(updates.status().back, undefined, "on, there is nothing to go back from");
  updates.setPreview(false);
  await soon();
  await updates.goBack();
  await soon();
  assert.deepEqual([seen.staged, seen.restarts, seen.saved], [[["0.18.0", true]], [["0.18.0", true]], []]);
  const known = mac({ current: "0.18.1-preview.1", opensBackTo: "0.18.0" });
  await known.updates.check();
  assert.equal(known.updates.status().back.warning, undefined);
  assert.equal(goBackWarning("0.19.0-preview.1", "0.18.0", { opensBackTo: "0.18.0" }), undefined);
  assert.match(goBackWarning("0.19.0-preview.1", "0.17.99", { opensBackTo: "0.18.0", backup: "/copy" }), /That copy is in \/copy\./);
  const stable = mac();
  await stable.updates.check();
  await assert.rejects(stable.updates.goBack(), /no stable release to go back to/);
});

test("a copy that installs by hand gets the data copied when its preview page is opened", async () => {
  const { updates, seen } = mac({ on: true, installBlocker: async () => "Move Botkins.app to Applications." });
  await updates.check();
  const opened = [];
  await updates.openRelease((url) => opened.push(url));
  assert.deepEqual([opened, seen.saved.length], [[repo + "/releases/tag/v0.18.1-preview.1"], 1]);
});

test("Windows takes a preview only when it has a Windows build", async () => {
  let held = ["SHA256SUMS", "Botkins-0.18.1-preview.1-win.zip"];
  const updates = desktopUpdates({
    app: { isPackaged: true, getVersion: () => "0.18.0" }, native: new EventEmitter(), mac: false, platform: "win32",
    preview: { get: () => true, set: () => {} },
    latest: async () => ({ version: "0.18.0", assets: ["Botkins-0.18.0-win.zip"] }),
    previews: async ({ files }) => (files("0.18.1-preview.1").some((set) => set.every((name) => held.includes(name))) ? { version: "0.18.1-preview.1", assets: held } : { missing: "0.18.1-preview.1" }),
  });
  await updates.check();
  assert.deepEqual([updates.status().status, updates.status().latest, updates.status().canInstall], ["available", "0.18.1-preview.1", false]);
  held = macFiles("0.18.1-preview.1");
  await updates.check();
  assert.deepEqual([updates.status().status, updates.status().latest], ["current", "0.18.0"]);
  assert.match(updates.status().previewNote, /no build for this computer/);
});

test("the Mac's updater is told a preview is a prerelease, and may go lower only to go back", async () => {
  const driver = Object.assign(new EventEmitter(), {
    setFeedURL(feed) { this.feed = feed.url; },
    async checkForUpdates() { return { isUpdateAvailable: true, updateInfo: { version: /\/v([^/]+)\/$/.exec(this.feed)[1] } }; },
    async downloadUpdate() { this.downloads = [...(this.downloads ?? []), [this.feed, this.allowPrerelease, this.allowDowngrade]]; },
    quitAndInstall() {},
  });
  const on = { value: true };
  const run = async (current, goBack) => {
    const updates = desktopUpdates({
      app: { isPackaged: true, getVersion: () => current }, native: new EventEmitter(), mac: true, platform: "darwin", diagnose: () => null,
      getDriver: async () => driver, preview: { get: () => on.value, set: () => {} }, backup: () => "/copy", backupPath: () => null,
      latest: async () => ({ version: "0.18.0", assets: macFiles("0.18.0").map((name) => name.replace("arm64", process.arch)) }),
      previews: async () => ({ version: "0.18.1-preview.1", assets: ["Botkins-0.18.1-preview.1-" + process.arch + "-mac.zip", "latest-mac.yml"] }),
    });
    await (goBack ? updates.goBack() : updates.install());
  };
  await run("0.18.0", false);
  on.value = false;
  await run("0.18.1-preview.1", true);
  await run("0.17.99", false);
  assert.deepEqual(driver.downloads, [
    [repo + "/releases/download/v0.18.1-preview.1/", true, false],
    [repo + "/releases/download/v0.18.0/", false, true],
    [repo + "/releases/download/v0.18.0/", false, false],
  ]);
});

test("a Linux app uses the newer updater's units for a preview and for going back", { skip: process.platform !== "linux" && "Linux only." }, async (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "v"));
  symlinkSync("v", join(dir, "current"));
  const on = { value: true };
  let template = false;
  const calls = [];
  const suffix = process.arch === "arm64" ? "-arm64" : "";
  const files = (version) => ["SHA256SUMS", "SHA256SUMS.asc", "botkins-desktop-" + version + suffix + ".tar.gz"];
  const make = (current) => linuxUpdates({
    app: { isPackaged: true, getVersion: () => current }, executable: join(dir, "current", "botkins-desktop"), log: () => {},
    preview: { get: () => on.value, set: () => {} }, backup: () => "/copy", backupPath: () => null,
    latest: async () => ({ version: "0.18.0", assets: files("0.18.0") }),
    previews: async () => ({ version: "0.18.1-preview.1", assets: files("0.18.1-preview.1") }),
    run: async (_file, args) => {
      calls.push(args.join(" "));
      return { stdout: args[1].includes("@") && !template ? "not-found" : "loaded" };
    },
  });
  const old = make("0.18.0");
  await old.check();
  assert.deepEqual([old.status().latest, old.status().canInstall], ["0.18.1-preview.1", false]);
  assert.match(old.status().message, /newer updater/);
  template = true;
  await old.install();
  await soon();
  assert.equal(calls.at(-1), "--no-ask-password start botkins-update@preview.service");
  on.value = false;
  const back = make("0.18.1-preview.1");
  await back.goBack();
  await soon();
  assert.equal(calls.at(-1), "--no-ask-password start botkins-update@back.service");
});

test("the Linux helper installs a preview and goes back, over the copy kept from before", { skip }, async (t) => {
  const root = tempDir(t);
  const current = join(root, "current");
  const folder = (version) => "botkins-desktop-" + version + "-arm64";
  const source = join(root, "source");
  const fixture = (version) => {
    const top = folder(version);
    mkdirSync(join(source, top), { recursive: true });
    writeFileSync(join(source, top, "botkins-desktop"), version);
    writeFileSync(join(source, top, "chrome-sandbox"), "sandbox");
    const archive = join(root, top + ".tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", source, top]);
    return { version, archive, installRoot: root, currentLink: current, service: "botkins.service", arch: "arm64", verifyOwnership: false, healthWindowMs: 0 };
  };
  const invoke = (file, args, options) => (file === "systemctl" ? "healthy" : execFileSync(file, args, options));
  mkdirSync(join(root, folder("0.18.0")));
  symlinkSync(folder("0.18.0"), current);
  writeFileSync(join(current, "botkins-desktop"), "0.18.0 as it was");
  const active = () => readFileSync(join(current, "botkins-desktop"), "utf8");
  performUpdate({ ...fixture("0.18.1-preview.2"), execFile: invoke });
  assert.throws(() => performUpdate({ ...fixture("0.18.1-preview.1"), execFile: invoke }), /must be newer/);
  performUpdate({ ...fixture("0.18.1-preview.10"), execFile: invoke });
  assert.equal(active(), "0.18.1-preview.10");
  const stable = fixture("0.18.0");
  assert.throws(() => performUpdate({ ...stable, execFile: invoke }), /must be newer/, "the plain job never goes back");
  performUpdate({ ...stable, back: true, execFile: invoke });
  assert.equal(active(), "0.18.0");
  assert.throws(() => performUpdate({ ...stable, back: true, execFile: invoke }), /older than the installed one/);
  // The preview again, over its kept folder; and when that doesn't stay up, stable and the kept copy are as they were.
  const again = { ...stable, version: "0.18.1-preview.10", archive: join(root, folder("0.18.1-preview.10") + ".tar.gz") };
  assert.throws(() => performUpdate({ ...again, execFile: (file, args, options) => { if (file === "systemctl" && args[0] === "is-active") throw new Error("unit failed"); return invoke(file, args, options); } }), /unit failed/);
  assert.equal(active(), "0.18.0");
  assert.equal(readFileSync(join(root, folder("0.18.1-preview.10"), "botkins-desktop"), "utf8"), "0.18.1-preview.10");
  performUpdate({ ...again, execFile: invoke });
  performUpdate({ ...fixture("0.18.1"), execFile: invoke });
  assert.equal(active(), "0.18.1", "the release itself replaces its previews");
  // Plain names: 0.18.3 as a preview, back to the last release before it, and 0.18.3 again over its kept folder.
  performUpdate({ ...fixture("0.18.2"), execFile: invoke });
  const next = fixture("0.18.3");
  performUpdate({ ...next, execFile: invoke });
  performUpdate({ ...fixture("0.18.2"), back: true, execFile: invoke });
  assert.equal(active(), "0.18.2");
  writeFileSync(join(root, folder("0.18.3"), "botkins-desktop"), "0.18.3 as it was left");
  performUpdate({ ...next, execFile: invoke });
  assert.equal(active(), "0.18.3", "what was verified just now, not what was kept");
  assert.throws(() => performUpdate({ ...next, execFile: invoke }), /must be newer/, "a preview that became the latest release is not installed again");
});

test("the Linux helper goes back to the latest release, or to the last one with the JavaScript host", () => {
  assert.equal(helperVersion, 2);
  assert.equal(wayBack("0.18.3", "0.18.2"), "0.18.2", "before 0.18.3 is promoted");
  assert.equal(wayBack("0.18.3", "0.18.3"), "0.18.2", "and after");
  assert.equal(wayBack("0.18.4", "0.18.3"), "0.18.3");
  assert.equal(wayBack("0.18.2-preview.1", "0.18.1"), "0.18.1");
  for (const installed of ["0.18.2", "0.18.1", "0.18.2-preview.1"]) assert.throws(() => wayBack(installed, "0.18.2"), /no earlier release/);
});

test("the Linux helper picks the newest preview whose checksum list names its tarball", async () => {
  const releases = {
    "0.18.1-preview.2": ["SHA256SUMS", "botkins-desktop-0.18.1-preview.2.tar.gz"],
    "0.18.1-preview.10": ["SHA256SUMS", "botkins-desktop-0.18.1-preview.10-arm64.tar.gz"],
    "0.18.1-preview.3": ["SHA256SUMS", "botkins-desktop-0.18.1-preview.3.tar.gz"],
  };
  const { fetcher } = github(releases);
  assert.equal(await newestPreview({ after: "0.18.0", arch: "x64", fetcher }), "0.18.1-preview.3");
  assert.equal(await newestPreview({ after: "0.18.0", arch: "arm64", fetcher }), "0.18.1-preview.10");
  assert.equal(await newestPreview({ after: "0.18.1", arch: "arm64", fetcher }), undefined);
  // A plain release that is ahead of the latest one is a preview. The latest one itself is not.
  const plain = github({ "0.18.3": ["SHA256SUMS", "botkins-desktop-0.18.3.tar.gz"], "0.18.2": ["SHA256SUMS", "botkins-desktop-0.18.2.tar.gz"] }).fetcher;
  assert.equal(await newestPreview({ after: "0.18.2", arch: "x64", fetcher: plain }), "0.18.3");
  assert.equal(await newestPreview({ after: "0.18.3", arch: "x64", fetcher: plain }), undefined);
});

test("the copy holds the database as it stands, the settings and the config, and fails whole", { skip }, (t) => {
  const root = tempDir(t);
  const dataDir = join(root, "data");
  mkdirSync(join(dataDir, "link"), { recursive: true });
  const db = new DatabaseSync(join(dataDir, "workspace.db"));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1), (2)");
  writeFileSync(join(dataDir, "window.json"), "{}");
  writeFileSync(join(dataDir, "link", "link.json"), "{\"enabled\":true}");
  writeFileSync(join(root, "config.json"), "{\"name\":\"Studio\"}");
  assert.equal(previewBackupPath(dataDir), null);
  const path = saveBeforePreview({ dataDir, files: [join(root, "config.json")], from: "0.18.0", to: "0.18.1-preview.1" });
  assert.deepEqual(readdirSync(path).sort(), ["config.json", "link.json", "window.json", "workspace.db"]);
  assert.equal(statSync(join(path, "workspace.db")).mode & 0o777, 0o600);
  const copy = new DatabaseSync(join(path, "workspace.db"), { readOnly: true });
  assert.equal(copy.prepare("SELECT count(*) AS n FROM t").get().n, 2, "what was still in the write-ahead log too");
  copy.close();
  db.close();
  assert.equal(previewBackupPath(dataDir), path);
  writeFileSync(join(dataDir, "broken.db"), "not a database");
  assert.throws(() => saveBeforePreview({ dataDir, from: "0.18.0", to: "0.18.1-preview.2", now: () => new Date(0) }));
  assert.equal(existsSync(join(dataDir, "before-preview", "0.18.0-1970-01-01T00-00-00-000Z")), false);
  assert.equal(previewBackupPath(dataDir), path);
});

test("the terminal host's setting is off by default, written only while on, and switches from a phone", { skip }, async (t) => {
  const dir = tempDir(t);
  const file = join(dir, "config.json");
  assert.equal(saveConfig(file, defaults()).updates.preview, false);
  assert.equal("preview" in JSON.parse(readFileSync(file, "utf8")).updates, false, "an older host refuses a setting it doesn't know");
  saveConfig(file, withSetting(loadConfig(file), "updates.preview", true));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).updates.preview, true);
  assert.equal(loadConfig(file).updates.preview, true);
});

/** A terminal release, small, its checksums signed with `key`. */
function release(dir, version, key) {
  const name = folderName(version, "linux", "arm64");
  const stage = join(dir, "stage");
  for (const [file, text] of Object.entries({ "bin/botkins": "#!/bin/sh\n", "cli/botkins.mjs": "// " + version + "\n", "package.json": JSON.stringify({ version }), "desktop/linux-service/botkins-release.asc": key.public })) {
    mkdirSync(join(stage, name, file, ".."), { recursive: true });
    writeFileSync(join(stage, name, file), text);
  }
  const out = join(dir, "v" + version);
  mkdirSync(out);
  execFileSync("tar", ["-czf", join(out, name + ".tar.gz"), "-C", stage, name]);
  writeFileSync(join(out, "SHA256SUMS"), sha(readFileSync(join(out, name + ".tar.gz"))) + "  " + name + ".tar.gz\n");
  execFileSync("gpg", ["--batch", "--yes", "--homedir", key.home, "--armor", "--output", join(out, "SHA256SUMS.asc"), "--detach-sign", join(out, "SHA256SUMS")], { stdio: "ignore" });
  return { name, assets: [name + ".tar.gz", "SHA256SUMS", "SHA256SUMS.asc"], stage: join(stage, name), tarball: join(out, name + ".tar.gz") };
}
/** A signing key of the test's own. */
function signingKey(t, dir) {
  const home = join(dir, "gpg");
  mkdirSync(home, { mode: 0o700 });
  t.after(() => { try { execFileSync("gpgconf", ["--homedir", home, "--kill", "all"], { stdio: "ignore" }); } catch {} });
  execFileSync("gpg", ["--batch", "--homedir", home, "--passphrase", "", "--quick-gen-key", "test@botkins.invalid", "ed25519", "sign", "never"], { stdio: "ignore" });
  const listed = execFileSync("gpg", ["--homedir", home, "--with-colons", "--list-keys"], { encoding: "utf8" });
  return { home, fingerprint: /^fpr:+([0-9A-F]{40}):/m.exec(listed)[1], public: execFileSync("gpg", ["--homedir", home, "--armor", "--export"], { encoding: "utf8" }) };
}

test("the terminal host takes a signed preview only with the switch on, refuses a tampered one, and goes back", { skip }, async (t) => {
  try {
    execFileSync("gpg", ["--version"], { stdio: "ignore" });
  } catch {
    return t.skip("GnuPG is not installed here.");
  }
  const dir = tempDir(t);
  const key = signingKey(t, dir);
  const releases = Object.fromEntries(["1.2.3", "1.3.0-preview.1"].map((version) => [version, release(dir, version, key)]));
  const installRoot = join(dir, "opt");
  mkdirSync(installRoot);
  execFileSync("cp", ["-R", releases["1.2.3"].stage, join(installRoot, releases["1.2.3"].name)]);
  symlinkSync(releases["1.2.3"].name, join(installRoot, "current"));
  const entry = join(installRoot, "current", "cli", "botkins.mjs");
  const inUse = () => readlinkSync(join(installRoot, "current")).split("/").at(-1);
  const saved = [];
  const preview = { on: false, save: (from, to) => (saved.push([from, to]), "/copy") };
  let tampered = false;
  const reports = [];
  const options = {
    entry, platform: "linux", arch: "arm64", checkOwner: false, preview,
    latest: async () => ({ version: "1.2.3", assets: releases["1.2.3"].assets }),
    previews: async () => ({ version: "1.3.0-preview.1", assets: releases["1.3.0-preview.1"].assets }),
    fetcher: async (url) => {
      const [version, name] = url.split("/releases/download/v")[1].split("/");
      const bytes = readFileSync(join(dir, "v" + version, name));
      return new Response(tampered && name.endsWith(".tar.gz") ? Buffer.concat([bytes, Buffer.from("x")]) : bytes);
    },
    verifier: (folder, name, keyring) => verifyRelease(folder, name, keyring, key.fingerprint),
    report: (record) => (reports.push(record), writeLastUpdate(installRoot, record)),
  };
  assert.deepEqual(await applyUpdate({ ...options, previews: assert.fail }), { status: "current", current: "1.2.3" });
  preview.on = true;
  tampered = true;
  await assert.rejects(applyUpdate(options), /does not match its signed checksum/);
  assert.deepEqual([inUse(), saved], [releases["1.2.3"].name, []]);
  tampered = false;
  await assert.rejects(applyUpdate({ ...options, verifier: undefined }), /Unknown Botkins release signing key/, "a preview needs the release key's signature, as stable does");
  await assert.rejects(applyUpdate({ ...options, preview: { on: true, save: () => { throw new Error("The disk is full."); } } }), /couldn't save a copy of your data first/);
  assert.equal(inUse(), releases["1.2.3"].name);
  // One that fails before it runs takes its copy with it; one that ran and was put back leaves it.
  const dropped = [];
  const target = join(installRoot, releases["1.3.0-preview.1"].name);
  const failing = { ...options, preview: { on: true, save: () => "/copy", discard: (path) => dropped.push(path) } };
  writeFileSync(target, "in the way");
  await assert.rejects(applyUpdate(failing), /already unpacked/);
  assert.deepEqual(dropped, ["/copy"]);
  rmSync(target);
  let restarts = 0;
  const manager = { restart: async () => { if (!restarts++) throw new Error("It didn't start."); }, state: async () => ({}), installed: () => null };
  await assert.rejects(applyUpdate({ ...failing, manager, refresh: async () => [] }), /was put back/);
  assert.deepEqual(dropped, ["/copy"], "the preview ran on the data, so the copy stays");
  assert.equal(inUse(), releases["1.2.3"].name);
  const installed = await applyUpdate(options);
  assert.deepEqual([installed.current, installed.note], ["1.3.0-preview.1", "A copy of your data from before the preview is in /copy."]);
  assert.deepEqual([inUse(), saved], [releases["1.3.0-preview.1"].name, [["1.2.3", "1.3.0-preview.1"]]]);
  assert.equal(readLastUpdate(installRoot).to, "1.3.0-preview.1", "the record of a preview is one the service shows");
  // Off again: an update leaves the preview where it is, and going back is its own request.
  preview.on = false;
  assert.equal((await applyUpdate(options)).status, "current");
  const back = await applyUpdate({ ...options, back: true });
  assert.deepEqual([back.current, back.previous, inUse()], ["1.2.3", "1.3.0-preview.1", releases["1.2.3"].name]);
  await assert.rejects(applyUpdate({ ...options, back: true }), { code: "NO_WAY_BACK" });
});

test("the running terminal host asks its root job to go back, and says so in the request", { skip }, async (t) => {
  const dir = tempDir(t);
  const installRoot = join(dir, "opt");
  const version = "1.3.0-preview.1";
  const name = folderName(version, "linux", "arm64");
  mkdirSync(join(installRoot, name, "cli"), { recursive: true });
  writeFileSync(join(installRoot, name, "cli", "botkins.mjs"), "");
  symlinkSync(name, join(installRoot, "current"));
  const runDir = join(dir, "run");
  mkdirSync(runDir);
  let config = defaults();
  const service = { version, paths: { runDir, root: dir, dataDir: join(dir, "data") }, log: { info() {}, error() {} }, config: () => config, setConfig: async (next) => void (config = next) };
  const assets = [assetName("1.2.3", "linux", "arm64"), "SHA256SUMS", "SHA256SUMS.asc"];
  const updates = terminalUpdates(service, { entry: join(installRoot, "current", "cli", "botkins.mjs"), platform: "linux", arch: "arm64", latest: async () => ({ version: "1.2.3", assets }), manager: { installed: () => ({ scope: "system" }) }, folder: () => null, launch: assert.fail });
  await updates.check();
  assert.deepEqual([updates.status().preview, updates.status().back.version, updates.status().back.canInstall], [false, "1.2.3", true]);
  await updates.goBack();
  await soon();
  assert.equal(requestedMode(dir), "back");
});
