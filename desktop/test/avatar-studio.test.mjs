import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { avatarStudio, renderGeneratedFace } from "../desktop/avatar-studio.mjs";
import { downloadedFaces } from "../desktop/downloaded-faces.mjs";
import { botkinRenderer } from "../desktop/link/botkin-svg.mjs";
import { remoteWindow } from "../desktop/remote-window.mjs";

const drawing = {
  name: "Berry",
  parts: [
    { role: "shell", fill: "#5168bc", d: "M 28 124 C 28 16 228 16 228 124 C 228 238 28 238 28 124 Z" },
    { role: "accent", fill: "#fc8151", d: "M 112 52 Q 126 14 148 16 L 136 52 Z" },
    { role: "paper", fill: "#fff0cd", d: "M 57 136 C 57 48 199 48 199 136 C 199 220 57 220 57 136 Z" },
  ],
  eyes: { left: 101, right: 155, y: 137 },
};

test("a drawing request stays on the selected computer even when its description looks like a scoped ID", async () => {
  const sent = [];
  let unified = true;
  const remote = {
    inUse: () => unified ? null : { id: "other" }, isUnified: () => unified,
    bindHost: id => ({ capabilities: ["generated-avatars-v1"], call: (name, args) => sent.push({ id, name, args }) }),
  };
  const view = remoteWindow({ remote, host: {}, local: () => assert.fail("wrong computer") });
  const draw = () => view.call("avatars.generate", [{ hostId: "art", description: "rh~other~cloud" }], "other");
  await draw();
  await assert.rejects(view.call("avatars.generate", [{ hostId: "art", refine: "a".repeat(48) }], "other"), /update/i);
  unified = false;
  await assert.rejects(draw(), /computer changed/);
  assert.deepEqual(sent, [{ id: "art", name: "avatars.generate", args: [{ description: "rh~other~cloud" }] }]);
});

test("only a saved preview becomes a private, recolorable face after restart", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "avatar-studio-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const host = avatarStudio({ dataDir, draw: ({ compile }) => compile(drawing) });
  t.after(() => host.close());
  const job = host.generate({ description: "A little blueberry" });
  let result = await host.result({ ...job, stage: 0 });
  if (result.pending) result = await host.result({ ...job, stage: result.stage });
  assert.match(result.preview, /^data:image\/png;base64,iVBOR/);
  assert.deepEqual(host.list(), []);
  const entry = host.save(job);
  assert.deepEqual(host.save(job), entry);
  assert.equal(entry.id, result.id);
  host.close();
  const reopened = avatarStudio({ dataDir });
  assert.deepEqual(reopened.list(), [entry]);
  const phone = reopened.read({ id: entry.id, format: "layers" });
  assert.equal(phone.geometry.left, drawing.eyes.left);
  for (const image of [phone.original, phone.layers.shell, phone.layers.accent, phone.layers.paper]) {
    assert.equal(Buffer.from(image, "base64").toString("ascii", 8, 12), "WEBP");
  }
  assert.ok(!JSON.stringify(phone).includes("<svg"));
  const desktop = downloadedFaces(dataDir);
  await desktop.purge();
  const copy = await renderGeneratedFace(entry.id, reopened.read({ id: entry.id, format: "drawing" }));
  assert.deepEqual(desktop.installed(), [copy]);
  assert.equal(desktop.source(entry.id), copy.source);
  const render = botkinRenderer(undefined, desktop.source);
  assert.match(render.svg({ head: entry.id, palette: "original" }, "ready"), /5168bc/i);
  await assert.rejects(renderGeneratedFace(entry.id, { ...drawing, name: "Other" }), /did not match/);
});

test("only a completed local token can be refined; Stop and failure leave the source saveable", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "avatar-refine-"));
  const source = { ...drawing, name: "Plum" };
  let calls = 0;
  const studio = avatarStudio({ dataDir, draw: async ({ description, compile, refine, signal }) => {
    assert.equal(description, "Plum");
    if (!refine) return compile(source);
    assert.equal(refine.drawing.name, "Plum");
    calls++;
    if (calls === 1) return new Promise(resolve => signal.addEventListener("abort", () => resolve(refine)));
    if (calls === 2) throw new Error("Refine failed");
    return compile(drawing);
  }});
  t.after(() => { studio.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const original = studio.generate({ description: "Plum" });
  const request = { refine: original.token };
  const finished = async job => {
    let result = await studio.result(job);
    while (result.pending) result = await studio.result({ ...job, stage: result.stage });
    return result;
  };
  assert.throws(() => studio.generate(request), /Wait/);
  assert.throws(() => studio.generate({ ...request, description: "secret" }), /preview/);
  assert.throws(() => studio.generate({ ...request, drawing }), /preview/);
  const initial = await finished(original);
  const pending = studio.generate(request);
  await new Promise(resolve => setImmediate(resolve));
  studio.cancel(pending);
  await assert.rejects(finished(pending), /expired/);
  await assert.rejects(finished(studio.generate(request)), /Refine failed/);
  const better = studio.generate(request);
  assert.notEqual(better.token, original.token);
  assert.notEqual((await finished(better)).id, initial.id);
  assert.equal(studio.save(original).id, initial.id);
  assert.equal(studio.save(better).name, "Berry");
  studio.cancel(original);
  assert.throws(() => studio.generate(request), /expired/);
});

test("a damaged private face falls back in the renderer without suppressing other lookups", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "avatar-damaged-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const broken = "face-" + "f".repeat(64);
  mkdirSync(join(dataDir, "generated-avatars"));
  writeFileSync(join(dataDir, "generated-avatars", broken + ".json"), "{");
  const warn = t.mock.method(console, "warn", () => {});
  const desktop = downloadedFaces(dataDir);
  const renderer = botkinRenderer(undefined, desktop.source);
  assert.equal(renderer.lookId({ head: broken }), renderer.lookId({ head: "beacon" }));
  assert.ok(warn.mock.callCount());
  assert.throws(() => avatarStudio({ dataDir }).read({ id: broken, format: "drawing" }), SyntaxError);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ schemaVersion: 1, collections: [] })));
  await desktop.ensure([broken]);
  assert.equal(fetch.mock.callCount(), 0, "a damaged private file is not a catalog miss");
  await desktop.ensure([broken, "face-" + "d".repeat(64)]);
  assert.equal(fetch.mock.callCount(), 1);
});

test("canceling a pending drawing cannot install a late response", async () => {
  const started = Promise.withResolvers();
  const drawing = Promise.withResolvers();
  const host = avatarStudio({ draw: ({ signal }) => { started.resolve(signal); return drawing.promise; } });
  const job = host.generate({ description: "Comet" });
  const signal = await started.promise;
  const result = host.result(job);
  host.cancel(job);
  assert.ok(signal.aborted);
  drawing.resolve({});
  await assert.rejects(result, /expired/);
  assert.throws(() => host.save(job), /expired/);
});
