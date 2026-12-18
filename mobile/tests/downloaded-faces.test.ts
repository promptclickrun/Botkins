import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { phoneModule } from "./render-phone";
import { getFaces, setFaces } from "../src/data/downloadedFaces";
import { execFileSync } from "node:child_process";

test("iOS mirrors both face libraries for Live Activities and widgets", { skip: process.platform !== "darwin" }, t => {
  const dir = mkdtempSync(join(tmpdir(), "widget-faces-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = join(dir, "check");
  execFileSync("xcrun", ["swiftc", "modules/botkins-activity/ios/WidgetFaces.swift", "tests/fixtures/WidgetFacesTest.swift", "-o", executable]);
  execFileSync(executable);
});

test("native face files survive relaunch, clean up interrupted installs, and purge offline", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "botkins-mobile-faces-"));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    setFaces([]);
  });
  class Path {
    uri: string;
    constructor(dir: string | Path, name: string) {
      this.uri = join(typeof dir === "string" ? dir : dir.uri, name);
    }
    get name() {
      return basename(this.uri);
    }
    get exists() {
      return existsSync(this.uri);
    }
    delete() {
      rmSync(this.uri, { recursive: true, force: true });
    }
  }
  class Directory extends Path {
    create() {
      mkdirSync(this.uri, { recursive: true });
    }
    list() {
      return readdirSync(this.uri).map((name) => new Directory(this, name));
    }
    async move(dest: Directory) {
      await Promise.resolve();
      renameSync(this.uri, dest.uri);
      this.uri = dest.uri;
    }
  }
  class File extends Path {
    create() {
      writeFileSync(this.uri, "");
    }
    async write(bytes: string | Uint8Array) {
      await new Promise((done) => setTimeout(done, 1));
      writeFileSync(this.uri, bytes);
    }
    textSync() {
      return readFileSync(this.uri, "utf8");
    }
  }
  const item = { key: "face-" + "f".repeat(64) };
  let requests = 0,
    fail = true;
  const fileApi = {
    isFaceId: (key: string) => /^face-[0-9a-f]{64}$/.test(key),
    readFace: async () => ({
      name: "Manta",
      geometry: { tx: 0, ty: 0, scale: 1, left: 90, right: 140, y: 120 },
      colors: { ink: "#111111", shell: "#555555", own: Array(4).fill("#555555") },
      original: "original.webp",
      layers: { shell: "layers/shell.webp" },
    }),
    faceFile: async (_: unknown, name: string) => {
      requests++;
      if (fail && name.includes("shell")) throw Error("bad digest");
      return new Uint8Array([1, 2, 3]);
    },
  };
  const boot = () =>
    phoneModule("../src/state/faceFiles", {
      "expo-file-system": { Directory, File, Paths: { document: home } },
      "expo-crypto": {},
      "../../link-host/face-market.mjs": fileApi,
      "@/data/downloadedFaces": { setFaces },
    });
  const store = boot();
  await assert.rejects(store.installFace(item), /bad digest/);
  assert.deepEqual(readdirSync(join(home, "downloaded-faces")), []);
  fail = false;
  await store.installFace(item);
  const before = requests;
  setFaces([]);
  const second = boot();
  second.loadFaces();
  assert.equal(getFaces().get(item.key)?.head.name, "Manta");
  assert.equal(requests, before);
  await second.removeFace(item.key);
  assert.equal(getFaces().size, 0);
  await Promise.all([second.installFace(item), second.purgeFaces()]);
  assert.equal(getFaces().size, 0);
  assert.ok(!existsSync(join(home, "downloaded-faces")));
});
