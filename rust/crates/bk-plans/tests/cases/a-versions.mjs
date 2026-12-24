import { load, run, write } from "../lib.mjs";

const runtime = await load("providers/runtime-versions.mjs");
const updates = await load("providers/cli-updates.mjs");

const versions = ["1.0.0", "1.2.3", "2.0.0", "1.0.0-beta.1", "1.0.0-beta.2", "1.0.0-rc.1", "0.0.1", "10.20.30", "1.0", "v1.0.0", "1.0.0+build", "", "x", "01.0.0", "1.0.0-alpha", "2.0.0-alpha.1", "1.10.0", "1.9.0", "1.0.0-0", "1.0.0-1"];
const channels = ["stable", "prerelease", "other", undefined];
const valid = [];
for (const v of [...versions, 7, null]) for (const c of channels) valid.push({ i: { v, c }, o: run(() => runtime.validRuntime(v, c)) });
write("versions-valid", valid);

const compared = [];
const real = versions.filter((v) => runtime.validRuntime(v, "prerelease"));
for (const a of real) for (const b of real) for (const c of ["stable", "prerelease"]) compared.push({ i: { a, b, c }, o: run(() => runtime.compareRuntimes(a, b, c)) });
write("versions-compare", compared);

const floors = [undefined, null, "", "1.0.0", "1.5.0", "2.0.0", "1.0.0-beta.1", "2.1.0-rc.1"];
const meets = [];
for (const v of real) for (const f of floors) for (const c of ["stable", "prerelease"]) meets.push({ i: { v, f, c }, o: run(() => runtime.meetsRuntimeFloor(v, f, c)) });
write("versions-floor", meets);

const raws = ["1.2.3", "v1.2.3", "codex-cli 0.177.1", "Claude Code 2.1.5 (build x)", "2.0.0-beta.3", "1.0", "1", "", "   ", "no digits", "version 3.4.5+meta", "v10.0.0-rc.1+abc", "1.2.3.4", "GitHub Copilot CLI 0.0.400.", "opencode 1.4.0\n", "0.0.0", "v01.2.3", undefined, null, 5];
write("versions-parse", raws.map((raw) => ({ i: raw ?? { undefined: true }, o: run(() => updates.parseVersion(raw)) })));
const pairs = [];
for (const a of raws) for (const b of ["1.2.3", "v1.2.4", "1.2.3-beta.1", "2.0.0", "", "x", "0.177.2", "1.2.3"]) pairs.push({ i: { a: a ?? { undefined: true }, b }, o: run(() => updates.compareCliVersions(a, b)) });
write("versions-cli", pairs);
write("versions-line", pairs.slice(0, 60).map(({ i }) => ({ i, o: run(() => updates.formatCliUpdateLine(updates.parseVersion(i.a ?? ""), updates.parseVersion(i.b))) })));
