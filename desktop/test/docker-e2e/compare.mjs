#!/usr/bin/env node
// What the earlier release's image has, and the image under test lacks: programs on the PATH, Debian packages, how the
// image starts (user, entry point, environment, ports, volumes, health check) and the sizes of both.
//
//   node test/docker-e2e/compare.mjs <earlier image> <image under test>
//
// It ends with 1 when the image under test lacks a program, a package or a setting that the earlier one had.
import { isDeepStrictEqual } from "node:util";
import { command } from "./lib.mjs";

const [before, after] = process.argv.slice(2);
if (!before || !after) throw new Error("Usage: node test/docker-e2e/compare.mjs <earlier image> <image under test>");

const INSIDE = `
echo "#programs"; for d in $(printf %s "$PATH" | tr : ' '); do ls -1 "$d" 2>/dev/null; done | sort -u
echo "#packages"; dpkg-query -W -f '\${Package}\\n' | sort -u
echo "#versions"
echo "node $(node --version)"; echo "npm $(npm --version)"; echo "botkins $(botkins --version)"
dpkg-query -W -f '\${Package} \${Version}\\n' git chromium firefox-esr xvfb ffmpeg openbox xdotool xterm pcmanfm tini
echo "#node modules installed for all"; ls -1 /usr/local/lib/node_modules
echo "#/opt/botkins, what is over 4 MiB (KiB)"; cd /opt/botkins && du -a -k -d 3 . | awk '$1 > 4096' | sort -k 2
echo "#KiB"; du -sxk / 2>/dev/null | cut -f 1
`;

async function look(image) {
  const [meta] = JSON.parse(await command("docker", ["image", "inspect", image]));
  const sections = {};
  let name;
  for (const line of (await command("docker", ["run", "--rm", "--entrypoint", "sh", image, "-c", INSIDE])).split("\n")) {
    if (line.startsWith("#")) sections[(name = line.slice(1))] = [];
    else if (line) sections[name].push(line);
  }
  const packed = (await command("sh", ["-c", `docker save "$1" | gzip -1 | wc -c`, "sh", image])).trim();
  // Measured inside: what `docker image inspect` calls the size depends on how this Docker stores images.
  return { config: meta.Config, size: Number(sections.KiB[0]) * 1024, packed: Number(packed), arch: meta.Architecture, sections };
}

const old = await look(before);
const now = await look(after);
const lost = [];
const mib = (bytes) => (bytes / 1048576).toFixed(0) + " MiB";
console.log(`Earlier: ${before} (${old.arch}), ${mib(old.size)} unpacked, ${mib(old.packed)} compressed`);
console.log(`Now:     ${after} (${now.arch}), ${mib(now.size)} unpacked, ${mib(now.packed)} compressed`);

console.log("\n## How they start");
for (const key of ["User", "Entrypoint", "Cmd", "WorkingDir", "ExposedPorts", "Volumes", "Healthcheck", "StopSignal", "Shell"]) {
  const [a, b] = [old.config[key] ?? null, now.config[key] ?? null];
  console.log(`${key}: ${JSON.stringify(a)}${isDeepStrictEqual(a, b) ? "  (the same)" : "  →  " + JSON.stringify(b)}`);
  if (!isDeepStrictEqual(a, b)) lost.push(key + " differs");
}
const env = (config) => new Map((config.Env ?? []).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
const [a, b] = [env(old.config), env(now.config)];
for (const name of new Set([...a.keys(), ...b.keys()])) {
  // The patch version of the Node.js base image is whatever was current when each was built.
  const same = a.get(name) === b.get(name) || /^(NODE|YARN)_VERSION$/.test(name);
  console.log(`env ${name}: ${a.get(name) ?? "(unset)"}${a.get(name) === b.get(name) ? "  (the same)" : "  →  " + (b.get(name) ?? "(unset)")}`);
  if (!same) lost.push("environment variable " + name + " differs");
}

for (const [what, key] of [["program", "programs"], ["package", "packages"]]) {
  const [had, has] = [new Set(old.sections[key]), new Set(now.sections[key])];
  const gone = [...had].filter((one) => !has.has(one));
  const added = [...has].filter((one) => !had.has(one));
  console.log(`\n## ${key}: ${had.size} → ${has.size}`);
  console.log("gone: " + (gone.join(" ") || "none"));
  console.log("new: " + (added.join(" ") || "none"));
  for (const one of gone) lost.push(`the ${what} ${one}`);
}

for (const key of ["versions", "node modules installed for all", "/opt/botkins, what is over 4 MiB (KiB)"]) {
  console.log(`\n## ${key}\n--- earlier\n${old.sections[key].join("\n")}\n--- now\n${now.sections[key].join("\n")}`);
}

if (lost.length) {
  console.log("\nIMAGE COMPARISON: what differs or is gone\n  " + lost.join("\n  "));
  process.exit(1);
}
console.log("\nIMAGE COMPARISON: nothing of the earlier image is gone");
