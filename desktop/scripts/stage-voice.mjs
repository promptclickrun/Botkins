// Called before electron-builder signs the staged resources. No model directory,
// recordings, compiled objects or CMake downloads belong in an app package.
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function stageVoice(resources, platform, arch, bin = process.env[`BOTKINS_NEUTTS_${platform}_${arch}`.toUpperCase()]) {
  const asr = fileURLToPath(new URL("../../rust/crates/bk-tinyasr/", import.meta.url));
  mkdirSync(resources, { recursive: true });
  for (const name of ["LICENSE-TinyASR", "LICENSE-Silero"]) copyFileSync(join(asr, name), join(resources, name));
  if (!bin) return;
  if (platform !== process.platform || arch !== process.arch || !["linux", "darwin"].includes(platform)) {
    throw new Error("Build and stage NeuTTS on the matching Mac or Linux architecture.");
  }
  const out = join(resources, "neutts");
  const copy = name => {
    const path = join(bin, name);
    if (!lstatSync(path).isFile()) throw new Error("Expected regular file " + name);
    mkdirSync(dirname(join(out, name)), { recursive: true });
    copyFileSync(path, join(out, name));
  };
  for (const name of ["botkins-neutts", platform === "darwin" ? "libneutts.dylib" : "libneutts.so",
    "LICENSE", "THIRD_PARTY_NOTICES.md", "voices/VOICES.md", "voices/voices.json", "neutts-data/zh_g2p.bin"]) copy(name);
  for (const language of ["base", "english", "french", "german", "korean", "portuguese", "spanish"]) {
    copy("neutts-data/" + language + "/acronyms.txt");
  }
  const catalog = JSON.parse(readFileSync(join(out, "voices/voices.json"), "utf8"));
  if (Object.keys(catalog).length !== 32) throw new Error("Incomplete NeuTTS preset catalog");
  for (const name of Object.keys(catalog)) {
    if (!/^[a-z]+$/.test(name)) throw new Error("Invalid NeuTTS preset ID");
    copy("voices/" + name + ".mtv");
  }
  for (const file of readdirSync(join(bin, "licenses"))) if (file.endsWith(".txt")) copy("licenses/" + file);
  // An empty model folder must reach the missing-model error, never a reporting
  // runtime (exit 4), a missing dependency, or a bundled model.
  const probe = spawnSync(join(out, "botkins-neutts"), ["voices/arthur.mtv", "neutts-data"], {
    cwd: out, input: "speak\nen\nReference.\nHello.\n", timeout: 10000,
    env: { NEUTTS_TELEMETRY: "1" },
  });
  if (probe.status !== 3 || probe.stdout?.length !== 0) throw new Error("NeuTTS package failed the offline runtime check");
}
