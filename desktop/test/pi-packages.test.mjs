import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiPackages } from "../desktop/providers/pi/packages.mjs";

const name = "@garden/pi-rose";
const version = "1.2.3";

/** A package as the Marketplace left it on disk when it still installed them. */
function setup(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "botkins-pi-market-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const dir = join(dataDir, "packages", createHash("sha256").update(name).digest("hex"));
  mkdirSync(join(dir, "npm", "node_modules", name), { recursive: true });
  writeFileSync(join(dir, "botkins-package.json"), JSON.stringify({ name, version, enabled: true }));
  return { dataDir, packages: new PiPackages({ dataDir }) };
}

test("a package installed earlier still loads, and its switch survives a restart", (t) => {
  const { dataDir, packages } = setup(t);
  assert.deepEqual(packages.list(), [{ name, version, enabled: true }]);
  assert.ok(packages.activePaths()[0].endsWith(join("node_modules", name)));
  packages.setEnabled(name, version, false);
  const reopened = new PiPackages({ dataDir });
  assert.deepEqual(reopened.activePaths(), []);
  assert.throws(() => reopened.setEnabled(name, "1.2.2", true), /version/);
  reopened.setEnabled(name, version, true);
  assert.equal(reopened.activePaths().length, 1);
});

test("remove deletes only the named, installed version", (t) => {
  const { dataDir, packages } = setup(t);
  const [path] = packages.activePaths();
  assert.throws(() => packages.remove(name, "1.2.2"), /version/);
  assert.throws(() => packages.remove("../folder", version), /installed Pi package/);
  assert.ok(existsSync(path));
  packages.remove(name, version);
  assert.equal(existsSync(path), false);
  assert.deepEqual(new PiPackages({ dataDir }).list(), []);
  assert.throws(() => packages.remove(name, version), /no longer installed/);
});

test("nothing here can browse for or install a package", () => {
  const packages = new PiPackages({ dataDir: "/nowhere" });
  for (const method of ["browse", "preview", "install"]) assert.equal(packages[method], undefined, method);
});
