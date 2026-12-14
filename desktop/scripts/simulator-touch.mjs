import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// The arm64 N-API helper links LiveKit relative to itself. Preserve that layout without installing npm dependencies.
const url = "https://registry.npmjs.org/expo-device-hub/-/expo-device-hub-0.26.1.tgz";
const integrity = "TpGCGXt8iOpAI0JJ1kiMGiYjy9pc06LrytZDJx+toQF7qy/utTGUblCUgr5wLr8PN11fQ7c9ZSQzMqP5Ff7OOg==";

export async function stageSimulatorTouch(destDir, fetchImpl = fetch) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(90_000) });
  if (!response.ok) throw new Error(`Simulator helper download failed: HTTP ${response.status}`);
  const input = Buffer.from(await response.arrayBuffer());
  if (createHash("sha512").update(input).digest("base64") !== integrity) throw new Error("Simulator helper checksum mismatch");
  mkdirSync(destDir, { recursive: true });
  const dist = "package/vendor/serve-sim/dist";
  execFileSync("tar", ["-xzf", "-", "-C", destDir, "--strip-components=4", `${dist}/native/serve-sim-native.node`, `${dist}/bin/LiveKitWebRTC.framework`], { input });
  for (const [name, entry] of Object.entries({
    "LICENSE-serve-sim": "vendor/serve-sim/LICENSE",
    "LICENSE-expo-device-hub": "LICENSE",
  })) {
    const data = execFileSync("tar", ["-xzOf", "-", `package/${entry}`], { input, maxBuffer: 4 * 1024 * 1024 });
    writeFileSync(join(destDir, name), data);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await stageSimulatorTouch(process.argv[2]);
