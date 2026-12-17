import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CopilotSdkStore } from "../desktop/providers/copilot/sdk-store.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";

async function store(t, fetchImpl) {
  const dir = await mkdtemp(join(tmpdir(), "sdk-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return new CopilotSdkStore(dir, { fetchImpl });
}

test("invalid SDK selections fall back without importing arbitrary paths or downloading", async t => {
  const s = await store(t, () => assert.fail("unexpected fetch"));
  await mkdir(s.root);
  for (const version of ["../outside", "2.0.0", "2.99.0-beta.1", "3.0.0", "2.99.0+foo"]) {
    await writeFile(s.pointer, version);
    assert.equal(await s.current(), null);
    await assert.rejects(s.install(version), /compatible/);
  }
  await writeFile(s.pointer, "2.99.0");
  assert.equal(await s.current(), null);
  assert.deepEqual(await readdir(s.root), []);
});

test("a failed SDK download cannot overwrite the selected version and leaves no staging directory", async t => {
  const dist = { tarball: "https://registry.npmjs.org/example.tgz", integrity: "sha512-bad" };
  const s = await store(t, async url => typeof url === "string" ? Response.json({ name: "@microsoft/copilot-sdk", version: "2.99.0", dist }) : new Response("corrupt"));
  await mkdir(s.root);
  await writeFile(s.pointer, "2.98.0");
  await assert.rejects(s.install("2.99.0"), /Integrity/);
  dist.tarball = "https://example.org/other.tgz";
  await assert.rejects(s.install("2.99.0"), /metadata/);
  assert.equal(await readFile(s.pointer, "utf8"), "2.98.0");
  assert.deepEqual(await readdir(s.root), ["active"]);
});

test("a failed health check or activation keeps the running SDK and stops the candidate", async () => {
  for (const failure of ["ping", "activate"]) {
    const provider = new CopilotProvider();
    const events = [];
    const previous = { stop: async () => events.push("old stopped") };
    provider.connection = Promise.resolve(previous);
    provider.sdkStore = {
      current: async () => null,
      install: async () => ({ version: "2.99.0", sdk: {} }),
      activate: async () => { events.push("activate"); throw new Error("activate"); },
    };
    provider.startClient = async () => ({
      ping: async () => { if (failure === "ping") throw new Error("ping"); },
      stop: async () => events.push("candidate stopped"),
    });
    await assert.rejects(provider.cliInfo().install.update("2.99.0", async () => events.push("check idle")), new RegExp(failure));
    assert.equal(await provider.client(), previous);
    assert.deepEqual(events, failure === "ping" ? ["check idle", "candidate stopped"] : ["check idle", "check idle", "activate", "candidate stopped"]);
  }
});

test("a saved SDK that cannot start is deactivated and the bundled client starts", async () => {
  const provider = new CopilotProvider();
  const bundled = provider.sdk;
  let reset = false;
  provider.sdkStore = { current: async () => ({ version: "2.99.0", sdk: {} }), reset: async () => { reset = true; } };
  provider.startClient = async (_, sdk) => {
    if (sdk !== bundled) throw new Error("runtime unavailable");
    return { working: true };
  };
  assert.equal((await provider.client()).working, true);
  assert.equal(reset, true);
  assert.equal(provider.sdk, bundled);
  assert.notEqual(await provider.cliInfo().version(), "2.99.0");
});
