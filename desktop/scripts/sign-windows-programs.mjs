// Signs the programs that the Windows app carries beside itself: the Botkins host and its helper,
// and the speech programs, in resources/. electron-builder signs what is at the top of the app and in
// app.asar.unpacked, and nothing else, so scripts/after-pack.mjs calls this before the zip is made.
// A program that somebody else has signed already is left as it is.
import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";

/** Whether a Windows program carries a signature: its certificate table (PE data directory 4) is not empty. */
export function isSigned(path) {
  const file = openSync(path, "r");
  try {
    const at = (position, length) => {
      const bytes = Buffer.alloc(length);
      return readSync(file, bytes, 0, length, position) === length ? bytes : undefined;
    };
    const header = at(0x3c, 4)?.readUInt32LE(0);
    if (at(0, 2)?.toString("latin1") !== "MZ" || header === undefined || at(header, 4)?.toString("latin1") !== "PE\0\0") return false;
    // The optional header follows the 20 bytes of the file header; its magic tells 32 from 64 bits.
    const optional = header + 24;
    const magic = at(optional, 2)?.readUInt16LE(0);
    if (magic !== 0x10b && magic !== 0x20b) return false;
    return (at(optional + (magic === 0x20b ? 112 : 96) + 4 * 8 + 4, 4)?.readUInt32LE(0) ?? 0) > 0;
  } finally {
    closeSync(file);
  }
}

/** Every .exe below `dir`, with "/" in its path from there. */
export function programsIn(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.exe$/i.test(entry.name))
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

/**
 * Signs every unsigned program in the app's `resources` folder, once each. A signature that fails
 * stops the package. `sign` is electron-builder's own signing step (scripts/sign-windows.cjs).
 */
export async function signPrograms(resources, { sign, log = () => {} } = {}) {
  const signer = sign ?? createRequire(import.meta.url)("./sign-windows.cjs").default;
  for (const name of programsIn(resources)) {
    // electron-builder signs these itself, after this.
    if (name.startsWith("app.asar.unpacked/")) continue;
    const path = join(resources, ...name.split("/"));
    if (isSigned(path)) continue;
    log("Signing resources/" + name);
    await signer({ path, name: "Botkins" });
  }
}
