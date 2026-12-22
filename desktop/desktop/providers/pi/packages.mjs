// The Pi packages a person installed from the Marketplace before it stopped offering them. They keep
// loading in the Pi harness until they are switched off or removed. Nothing here installs one.
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";

const validName = (s) => typeof s === "string" && s.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(s);
const validVersion = (s) => typeof s === "string" && /^[0-9][0-9A-Za-z.+-]*$/.test(s) && !!semver.valid(s);
const folderId = (name) => createHash("sha256").update(name).digest("hex");
const recordFile = "botkins-package.json";
function requireName(name) {
  if (!validName(name)) throw new Error("Choose an installed Pi package.");
}
function requireVersion(version) {
  if (!validVersion(version)) throw new Error("Name the exact installed version.");
}
function readRecord(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, recordFile), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
function writeRecord(dir, record) {
  const temp = join(dir, randomUUID() + ".tmp");
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
  renameSync(temp, join(dir, recordFile));
}

export class PiPackages {
  constructor({ dataDir }) {
    this.dir = join(dataDir, "packages");
  }
  list() {
    let dirs;
    try {
      dirs = readdirSync(this.dir);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return dirs
      .filter((id) => /^[a-f0-9]{64}$/.test(id))
      .map((id) => {
        const record = readRecord(join(this.dir, id));
        if (
          !record ||
          !validName(record.name) ||
          folderId(record.name) !== id ||
          !validVersion(record.version) ||
          typeof record.enabled !== "boolean"
        )
          throw new Error("A Botkins Pi package record could not be read.");
        return record;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  activePaths() {
    return this.active().map(({ path }) => path);
  }
  /** The reviewed packages that are switched on, with the identity a warm session is keyed by. */
  active() {
    return this.list()
      .filter((item) => item.enabled)
      .map(({ name, version }) => ({ name, version, path: join(this.dir, folderId(name), "npm", "node_modules", name) }));
  }
  setEnabled(name, version, enabled) {
    requireName(name);
    requireVersion(version);
    if (typeof enabled !== "boolean") throw new Error("Choose on or off.");
    const dir = join(this.dir, folderId(name));
    const record = readRecord(dir);
    if (!record || record.version !== version) throw new Error("That package version is no longer installed.");
    const next = { ...record, enabled };
    writeRecord(dir, next);
    return next;
  }
  // Takes the package out of every chat's next turn and deletes its files. The folder is first moved
  // aside in one step, so a list or a turn that starts meanwhile never sees half a package.
  remove(name, version) {
    requireName(name);
    requireVersion(version);
    const dir = join(this.dir, folderId(name));
    const record = readRecord(dir);
    if (!record || record.version !== version) throw new Error("That package version is no longer installed.");
    const trash = join(this.dir, ".remove-" + randomUUID());
    renameSync(dir, trash);
    rmSync(trash, { recursive: true, force: true });
  }
}
