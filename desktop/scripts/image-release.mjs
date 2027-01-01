// What a release's Docker image is made of: the release's own signed terminal tarballs for Linux,
// unpacked into <out>/amd64 and <out>/arm64, as the image's build context `botkins-release` takes
// them (desktop/Dockerfile). So the image holds the programs that were built and signed for the
// release, and nothing is compiled again. Nothing is unpacked unless SHA256SUMS carries the release
// key's signature and both tarballs match it.
//
//   node scripts/image-release.mjs <version> --from <folder> --out <folder>
//
// <folder> after --from holds the release's files: the two tarballs, SHA256SUMS, SHA256SUMS.asc and
// botkins-release.asc.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { checkSignature, FINGERPRINT, parseSums } from "./check-release.mjs";

/** Docker's name of a processor, and the release's. */
const ARCHES = { amd64: "x64", arm64: "arm64" };

/**
 * Checks the files in `from` and unpacks them into `out`.
 * @param options.fingerprint  The key that must have signed: a test gives its own.
 * @returns the names of the tarballs it unpacked.
 */
export function unpackForImage({ version, from, out, fingerprint = FINGERPRINT }) {
  const sumsFile = join(from, "SHA256SUMS");
  const signed = checkSignature({ sums: sumsFile, signature: sumsFile + ".asc", key: join(from, "botkins-release.asc") }, fingerprint);
  if (signed.length) throw new Error(signed.join(" "));
  const { sums, problems } = parseSums(readFileSync(sumsFile, "utf8"));
  if (problems.length) throw new Error(problems.join(" "));
  const tarballs = Object.entries(ARCHES).map(([docker, arch]) => {
    const name = `botkins-terminal-${version}-linux-${arch}.tar.gz`;
    const listed = sums.get(name);
    if (!listed) throw new Error(`SHA256SUMS does not list ${name}.`);
    if (createHash("sha256").update(readFileSync(join(from, name))).digest("hex") !== listed) throw new Error(`${name} does not match its checksum in SHA256SUMS.`);
    return { docker, name };
  });
  for (const { docker, name } of tarballs) {
    const folder = join(out, docker);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    execFileSync("tar", ["-xzf", join(from, name), "-C", folder, "--strip-components=1"]);
    // Docker copies these files as root. Older tarballs can have owner-only directories
    // that the image's service user cannot traverse, even when the launcher is executable.
    execFileSync("chmod", ["-R", "a+rX,go-w", folder]);
  }
  return tarballs.map(({ name }) => name);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { from: { type: "string" }, out: { type: "string" } } });
  if (positionals.length !== 1 || !values.from || !values.out) throw new Error("Usage: node scripts/image-release.mjs <version> --from <folder> --out <folder>");
  const names = unpackForImage({ version: positionals[0].replace(/^v/, ""), from: values.from, out: values.out });
  console.log("Unpacked " + names.join(" and ") + " into " + values.out);
}
