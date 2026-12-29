// Run the Worker and publisher tests in the usual phone CI shards as well as in release CI.
import "../ota/ota.test.mjs";
import "../ota/apple.test.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

function config(channel = "", runtime = "") {
  const script = "import('./app.config.ts').then(m => process.stdout.write(JSON.stringify(m.default.default ?? m.default)))";
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "-e", script], {
    cwd: join(__dirname, ".."), encoding: "utf8", stdio: "pipe",
    env: { ...process.env, BOTKINS_OTA_CHANNEL: channel, BOTKINS_OTA_RUNTIME: runtime },
  }));
}

test("ordinary builds have no OTA server, and incomplete or mixed opt-ins fail", () => {
  assert.deepEqual(config().updates, { enabled: false });
  assert.throws(() => config("beta"));
  assert.throws(() => config("production", "botkins-ios-beta-" + "a".repeat(64)));
});

test("offline launch uses Expo's built-in or cached bundle without waiting for a network check", () => {
  for (const [platform, channel] of [["ios", "beta"], ["ios", "production"], ["android", "beta"], ["android", "production"]]) {
    const runtime = `botkins-${platform}-${channel}-${"a".repeat(64)}`;
    const app = config(channel, runtime);
    assert.equal(app.runtimeVersion, runtime);
    assert.deepEqual(app.updates, {
      enabled: true, url: "https://updates.botkins.app/manifest",
      requestHeaders: { "expo-channel-name": channel }, checkAutomatically: "ON_LOAD",
      fallbackToCacheTimeout: 0, useEmbeddedUpdate: true,
      codeSigningCertificate: "./ota/certificate.crt",
      codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
    });
  }
});
