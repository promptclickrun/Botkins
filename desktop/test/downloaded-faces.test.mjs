import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { downloadedFaces } from "../desktop/downloaded-faces.mjs";
import { cleanLook } from "../desktop/looks.mjs";
import { MARKET, faceId } from "../desktop/link/face-market.mjs";

test("download, restart offline, remove, purge and handle a corrupt download", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "botkins-faces-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Map();
  function publish(name, value, folder = "assets") {
    const bytes = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const url = "/" + folder + "/" + sha256 + "/" + name;
    files.set(url, bytes);
    return { url, bytes: bytes.length, sha256 };
  }
  const vector = publish("head.svg", "<svg><title>Manta</title></svg>");
  const preview = publish("manta.webp", "preview");
  const pack = publish("manta.zip", "package", "downloads");
  const key = faceId(pack.sha256);
  const doc = {
    schemaVersion: 1,
    renderer: "botkins-head-v1",
    id: "manta",
    name: "Manta",
    vector: "head.svg",
    original: "original.webp",
    layers: { shell: "layers/shell.webp" },
    geometry: { tx: 0, ty: 0, scale: 1, left: 90, right: 130, y: 120 },
    colors: { shell: "#777777", ink: "#111111", own: ["#111111", "#222222", "#333333", "#444444"] },
    files: { "head.svg": vector },
    package: pack,
  };
  const manifest = publish("manta.json", doc);
  const collection = publish("bloubs.json", {
    schemaVersion: 1,
    id: "bloubs",
    version: 1,
    heads: [{ ...doc, download: pack, manifest, preview }],
  });
  files.set(
    "/v1/catalog.json",
    Buffer.from(JSON.stringify({ schemaVersion: 1, collections: [{ id: "bloubs", version: 1, name: "Bloubs", manifest: collection }] })),
  );
  let online = true;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.ok(online, "reading installed faces must work offline");
    assert.equal(new URL(url).origin, MARKET);
    const path = new URL(url).pathname;
    requests.push(path);
    return new Response(files.get(path), { status: files.has(path) ? 200 : 404 });
  });
  const store = downloadedFaces(root);
  assert.deepEqual(await store.browse().then((rows) => rows.map((row) => row.key)), [key]);
  assert.ok(!requests.includes(vector.url), "browsing does not install artwork");
  const [face] = await store.install(key);
  assert.equal(face.id, key);
  assert.equal(face.source, files.get(vector.url).toString());
  const look = { head: key, palette: "original" };
  assert.deepEqual(cleanLook(look), look);
  assert.equal(cleanLook({ head: "face-invalid", palette: "original" }), null);
  online = false;
  const reopened = downloadedFaces(root);
  assert.deepEqual(reopened.installed(), [face]);
  assert.equal(reopened.source(key), face.source);
  assert.deepEqual(await reopened.remove(key), []);
  assert.equal(reopened.source(key), null);
  online = true;
  files.set(vector.url, Buffer.alloc(vector.bytes, 0));
  await assert.rejects(store.install(key), /verified/);
  assert.deepEqual(store.installed(), []);
  files.set(vector.url, Buffer.from(face.source));
  const [installed, purged] = await Promise.all([store.install(key), store.purge()]);
  assert.equal(installed.length, 1);
  assert.deepEqual(purged, []);
  assert.deepEqual(downloadedFaces(root).installed(), []);
});
