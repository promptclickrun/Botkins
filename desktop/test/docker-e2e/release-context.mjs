#!/usr/bin/env node
// The image's build context `botkins-release` from the two Linux terminal tarballs that CI built, which no release key
// signed. It signs their checksums with a key made for this run and gives that key's fingerprint to unpackForImage, so
// the context is made the way a release makes it, with the signature and both checksums checked.
//
//   node test/docker-e2e/release-context.mjs --from <folder with both tarballs> --out <folder>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { unpackForImage } from "../../scripts/image-release.mjs";

const { values } = parseArgs({ options: { from: { type: "string" }, out: { type: "string" } } });
if (!values.from || !values.out) throw new Error("Usage: node test/docker-e2e/release-context.mjs --from <folder> --out <folder>");
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const names = ["x64", "arm64"].map((arch) => `botkins-terminal-${version}-linux-${arch}.tar.gz`);
writeFileSync(join(values.from, "SHA256SUMS"), names.map((name) => createHash("sha256").update(readFileSync(join(values.from, name))).digest("hex") + "  " + name + "\n").join(""));

const home = mkdtempSync(join(tmpdir(), "bk-release-context-"));
const gpg = (...args) => execFileSync("gpg", ["--batch", "--yes", "--homedir", home, "--pinentry-mode", "loopback", "--passphrase", "", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
try {
  gpg("--quick-generate-key", "Botkins image test <test@example.invalid>", "ed25519", "sign", "1d");
  const fingerprint = /^fpr:+([0-9A-F]{40}):/m.exec(gpg("--list-keys", "--with-colons"))[1];
  gpg("--armor", "--detach-sign", "--output", join(values.from, "SHA256SUMS.asc"), join(values.from, "SHA256SUMS"));
  gpg("--armor", "--output", join(values.from, "botkins-release.asc"), "--export", fingerprint);
  console.log("Unpacked " + unpackForImage({ version, from: values.from, out: values.out, fingerprint }).join(" and ") + " into " + values.out);
} finally {
  try {
    execFileSync("gpgconf", ["--homedir", home, "--kill", "all"], { stdio: "ignore" });
  } catch {
    // No agent was started.
  }
  rmSync(home, { recursive: true, force: true });
}
