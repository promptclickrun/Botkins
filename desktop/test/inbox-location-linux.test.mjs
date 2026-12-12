// The Linux weather area must stay coarse and fail closed: no fix, no permission, no portal or
// an abort all resolve null. Uses a fake spawn, so no real location is ever read.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { linuxWeatherArea, parseAreaOutput } from "../desktop/inbox-location-linux.mjs";

function fakeSpawn({ stdout, hang = false, error } = {}) {
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.exitCode = null;
    child.killed = false;
    child.kill = () => { child.killed = true; };
    queueMicrotask(() => {
      if (error) return child.emit("error", error);
      if (hang) return;
      if (stdout !== undefined) child.stdout.emit("data", stdout);
      child.exitCode = 0;
      child.emit("close", 0);
    });
    return child;
  };
  return { spawn, calls };
}

test("returns a city-level area rounded to one decimal", async () => {
  const { spawn, calls } = fakeSpawn({ stdout: '{"lat":47.6062,"lon":-122.3321}\n' });
  assert.deepEqual(await linuxWeatherArea({ spawn, platform: "linux" }), { latitude: 47.6, longitude: -122.3 });
  assert.equal(calls[0].cmd, "/usr/bin/python3");
  assert.deepEqual(calls[0].args.slice(0, 2), ["-I", "-c"]);
  assert.match(calls[0].args[2], /"accuracy": GLib\.Variant\("u", 2\)/);
});

test("denied, unsupported, malformed and out-of-range output all resolve null", async () => {
  for (const stdout of ['{"error":"denied"}', '{"error":"unsupported"}', "garbage", '{"lat":91,"lon":0}', ""]) {
    assert.equal(await linuxWeatherArea({ spawn: fakeSpawn({ stdout }).spawn, platform: "linux" }), null, stdout);
  }
  assert.equal(await linuxWeatherArea({ spawn: fakeSpawn({ error: new Error("ENOENT") }).spawn, platform: "linux" }), null);
});

test("never spawns off Linux or when already aborted", async () => {
  const { spawn, calls } = fakeSpawn({ stdout: '{"lat":1,"lon":1}' });
  assert.equal(await linuxWeatherArea({ spawn, platform: "darwin" }), null);
  assert.equal(await linuxWeatherArea({ spawn, platform: "linux", signal: AbortSignal.abort() }), null);
  assert.equal(calls.length, 0);
});

test("abort and timeout resolve null and stop the helper", async () => {
  const controller = new AbortController();
  let child;
  const hanging = fakeSpawn({ hang: true });
  const spawn = (...args) => (child = hanging.spawn(...args));
  const pending = linuxWeatherArea({ spawn, platform: "linux", signal: controller.signal });
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(child.killed, true);

  assert.equal(await linuxWeatherArea({ spawn: fakeSpawn({ hang: true }).spawn, platform: "linux", timeoutMs: 5 }), null);
});

test("parseAreaOutput rejects non-numeric coordinates", () => {
  assert.equal(parseAreaOutput('{"lat":"47","lon":1}'), null);
  assert.deepEqual(parseAreaOutput('{"lat":-33.86,"lon":151.21}'), { latitude: -33.9, longitude: 151.2 });
});
