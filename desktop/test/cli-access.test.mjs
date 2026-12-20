// Terminal access to a provider's command: scans, consent and revision checks, no overwrite or
// shadowing, rollback on failed startup, and the system scope's ownership rules. Every path is
// a scratch fixture; the real PATH, profiles and /usr/local/bin are never read or written.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { cliAccess } from "../desktop/providers/cli-access.mjs";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "botkins-cli-access-")));
chmodSync(scratch, 0o755);
after(() => rmSync(scratch, { recursive: true, force: true }));
const uid = process.getuid?.() ?? -1;
let n = 0;

/** A fresh home with ~/.local/bin on the login PATH and an installed command outside it. */
function fixture({ platform = "linux", onPath = true } = {}) {
  const root = join(scratch, `case-${++n}`);
  const home = join(root, "home");
  const bin = join(home, ".local", "bin");
  const tool = join(root, "tools", "fixture-cli");
  mkdirSync(bin, { recursive: true, mode: 0o755 });
  mkdirSync(join(root, "tools"), { mode: 0o755 });
  chmodSync(root, 0o755);
  chmodSync(home, 0o755);
  writeFileSync(tool, "#!/bin/sh\necho fixture-cli \"$@\"\n", { mode: 0o755 });
  const calls = [];
  const input = {
    command: "fixture-cli",
    selected: { path: tool, realPath: tool, version: "1.0.0", source: "npm", bundled: false, state: "ready" },
    home,
    platform,
    env: { PATH: "/botkins/only", NODE_OPTIONS: "--inspect", ELECTRON_RUN_AS_NODE: "1", LANG: "C.UTF-8" },
    dataDir: join(root, "data"),
    loginPath: onPath ? [bin, join(root, "empty")].join(platform === "win32" ? ";" : ":") : join(root, "empty"),
    verify: async (file, env) => (calls.push({ file, env }), true),
  };
  const internals = { uid, rootUid: uid + 1, guiPath: join(root, "gui"), systemDir: join(root, "system") };
  return { root, home, bin, tool, input, calls, internals, run: (request) => cliAccess(input, request, internals) };
}

const byScope = (entries, scope) => entries.find((e) => e.scope === scope);

test("a writable home blocks both adding and removing a shortcut inside otherwise private folders", { skip: process.platform === "win32" }, async () => {
  const f = fixture();
  const user = byScope(await f.run(), "user");
  const enable = { action: "enable", scope: "user", revision: user.revision, confirmed: true };
  chmodSync(f.home, 0o775);
  const blocked = byScope(await f.run(), "user");
  assert.equal(blocked.available, false);
  await assert.rejects(f.run(enable), /changed|private/);
  assert.equal(existsSync(user.path), false);
  chmodSync(f.home, 0o700);
  const on = byScope(await f.run(enable), "user");
  chmodSync(f.home, 0o777);
  await assert.rejects(f.run({ ...enable, action: "disable", revision: on.revision }), /changed|private/);
  assert.equal(existsSync(user.path), true);
});

test("turns user access on after consent, starts it in a clean terminal, and turns it off", { skip: process.platform === "win32" }, async () => {
  const f = fixture();
  const user = byScope(await f.run(), "user");
  assert.deepEqual(Object.keys(user).sort(), ["available", "enabled", "message", "path", "revision", "scope"]);
  assert.equal(user.path, join(f.bin, "fixture-cli"));
  assert.equal(user.available, true);

  const on = byScope(await f.run({ action: "enable", scope: "user", revision: user.revision, confirmed: true, path: "/etc/passwd" }), "user");
  assert.equal(on.enabled, true);
  assert.equal(on.path, user.path);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].env.PATH, f.internals.guiPath);
  assert.equal(f.calls[0].file, "fixture-cli");
  assert.equal(f.calls[1].file, user.path);
  assert.deepEqual(f.calls[0].env, { LANG: "C.UTF-8", HOME: f.home, PATH: f.input.loginPath });
  const out = execFileSync("/bin/sh", ["-c", "fixture-cli hi"], { env: f.calls[0].env, encoding: "utf8" });
  assert.equal(out, "fixture-cli hi\n");

  const off = byScope(await f.run({ action: "disable", scope: "user", revision: on.revision, confirmed: true }), "user");
  assert.equal(off.enabled, false);
  assert.equal(existsSync(user.path), false);
});

test("refuses unconfirmed or stale changes without touching anything", { skip: process.platform === "win32" }, async () => {
  const f = fixture();
  const user = byScope(await f.run(), "user");
  await assert.rejects(f.run({ action: "enable", scope: "user", revision: user.revision }), { code: "unconfirmed" });
  await assert.rejects(f.run({ action: "enable", scope: "elsewhere", revision: user.revision, confirmed: true }), { code: "invalid" });
  mkdirSync(join(f.root, "empty"));
  await assert.rejects(f.run({ action: "enable", scope: "user", revision: "old", confirmed: true }), { code: "stale" });
  // Another command appearing later on PATH changes the revision too.
  writeFileSync(join(f.root, "empty", "fixture-cli"), "#!/bin/sh\n", { mode: 0o755 });
  await assert.rejects(f.run({ action: "enable", scope: "user", revision: user.revision, confirmed: true }), { code: "stale" });
  assert.equal(existsSync(user.path), false);
  assert.equal(f.calls.length, 0);
});

test("an upgrade at the same path invalidates consent; edited shortcuts are no longer managed", { skip: process.platform === "win32" }, async () => {
  const f = fixture();
  const request = { action: "enable", scope: "user", revision: byScope(await f.run(), "user").revision, confirmed: true };
  writeFileSync(f.tool, "#!/bin/sh\necho updated\n");
  await assert.rejects(f.run(request), { code: "stale" });
  request.revision = byScope(await f.run(), "user").revision;
  const on = byScope(await f.run(request), "user");
  const edited = readFileSync(on.path, "utf8") + "# my change\n";
  writeFileSync(on.path, edited);
  await assert.rejects(f.run({ ...request, action: "disable", revision: on.revision }), { code: "stale" });
  assert.equal(byScope(await f.run(), "user").enabled, false);
  assert.equal(readFileSync(on.path, "utf8"), edited);
});

test("never installs twice, shadows another command or replaces a file", { skip: process.platform === "win32" }, async () => {
  const already = fixture();
  already.input.loginPath = `${join(already.root, "tools")}:${already.bin}`;
  const dup = byScope(await already.run(), "user");
  assert.equal(dup.available, false);
  assert.match(dup.message, /already run this command/);

  const other = fixture();
  mkdirSync(join(other.root, "empty"));
  writeFileSync(join(other.root, "empty", "fixture-cli"), "#!/bin/sh\n", { mode: 0o755 });
  assert.match(byScope(await other.run(), "user").message, /won't hide it/);

  const taken = fixture();
  writeFileSync(join(taken.bin, "fixture-cli"), "mine\n", { mode: 0o644 });
  const entry = byScope(await taken.run(), "user");
  assert.equal(entry.available, false);
  assert.match(entry.message, /won't replace it/);
  const kept = byScope(await taken.run({ action: "disable", scope: "user", revision: entry.revision, confirmed: true }), "user");
  assert.equal(kept.enabled, false);
  assert.equal(readFileSync(join(taken.bin, "fixture-cli"), "utf8"), "mine\n");
});

test("rolls back when the command doesn't start, and never edits profiles to reach PATH", { skip: process.platform === "win32" }, async () => {
  const f = fixture();
  f.input.verify = async () => false;
  const user = byScope(await f.run(), "user");
  await assert.rejects(f.run({ action: "enable", scope: "user", revision: user.revision, confirmed: true }), { code: "failed" });
  assert.equal(existsSync(user.path), false);

  const g = fixture();
  rmSync(g.bin, { recursive: true });
  g.input.verify = async () => { throw Object.assign(new Error("cancelled"), { name: "AbortError" }); };
  const created = byScope(await g.run(), "user");
  await assert.rejects(g.run({ action: "enable", scope: "user", revision: created.revision, confirmed: true }), /cancelled/);
  assert.equal(existsSync(g.bin), false);

  const h = fixture({ onPath: false });
  const missing = byScope(await h.run(), "user");
  assert.equal(missing.available, false);
  assert.match(missing.message, /Add ~\/\.local\/bin to PATH/);
});

test("system access needs root, root-owned folders and a target nobody else can change", { skip: process.platform === "win32" }, async () => {
  const f = fixture();
  mkdirSync(f.internals.systemDir, { mode: 0o755 });
  for (const path of [f.internals.systemDir, join(f.root, "tools"), f.tool]) chmodSync(path, 0o755);
  f.input.loginPath += `:${f.internals.systemDir}`;
  assert.match(byScope(await f.run(), "system").message, /administrator rights/);

  // Pretend this account is root so ownership rules can run on the fixture.
  Object.assign(f.internals, { rootUid: uid, stopAt: scratch });
  const system = byScope(await f.run(), "system");
  assert.equal(system.available, true, system.message);
  const on = byScope(await f.run({ action: "enable", scope: "system", revision: system.revision, confirmed: true }), "system");
  assert.equal(on.enabled, true);
  assert.match(readFileSync(on.path, "utf8"), /exec '.*\/tools\/fixture-cli' "\$@"/);
  assert.equal(byScope(await f.run(), "user").available, false);
  const off = byScope(await f.run({ action: "disable", scope: "system", revision: on.revision, confirmed: true }), "system");
  assert.equal(off.enabled, false);

  chmodSync(join(f.root, "tools"), 0o777);
  assert.match(byScope(await f.run(), "system").message, /changed by other accounts/);
  chmodSync(join(f.root, "tools"), 0o755);
});

test("Windows writes a .cmd shim for a node command and offers no system scope", async () => {
  const f = fixture({ platform: "win32" });
  const node = join(f.root, "tools", "node.exe");
  writeFileSync(node, "", { mode: 0o755 });
  Object.assign(f.input.selected, { bundled: true, node });
  f.input.env.PATHEXT = ".EXE;.CMD";
  const [user, system] = await f.run();
  assert.equal(system.available, false);
  assert.match(system.message, /Windows/);
  assert.equal(user.path, join(f.bin, "fixture-cli.cmd"));
  const on = byScope(await f.run({ action: "enable", scope: "user", revision: user.revision, confirmed: true }), "user");
  assert.equal(on.enabled, true);
  assert.ok(readFileSync(on.path, "utf8").endsWith(`"${node}" "${f.tool}" %*\r\n`));
  assert.equal(f.calls[0].env.USERPROFILE, f.home);
  assert.equal(f.calls[0].env.PATH, f.input.loginPath);
  if (process.platform === "win32") {
    // Exercise real command lookup and %* forwarding on the Windows CI leg.
    const off = byScope(await f.run({ action: "disable", scope: "user", revision: on.revision, confirmed: true }), "user");
    assert.equal(off.enabled, false);
    writeFileSync(f.tool, 'console.log(process.argv[2])');
    f.input.selected.node = process.execPath;
    f.input.env.SystemRoot = process.env.SystemRoot;
    f.internals.guiPath = f.input.loginPath;
    f.input.verify = async (_file, env) => execFileSync(process.env.ComSpec, ["/d", "/c", "fixture-cli hello"], { cwd: f.home, env, encoding: "utf8" }).trim() === "hello";
    const current = byScope(await f.run(), "user");
    const enabled = byScope(await f.run({ action: "enable", scope: "user", revision: current.revision, confirmed: true }), "user");
    assert.equal(enabled.enabled, true);
  }
});

test("macOS explains that Dock apps don't read the terminal PATH", { skip: process.platform === "win32" }, async () => {
  const f = fixture({ platform: "darwin" });
  const user = byScope(await f.run(), "user");
  assert.match(user.message, /Dock or Finder/);
  f.input.verify = async (file, env) => execFileSync(file, ["test"], { cwd: f.home, env, encoding: "utf8" }).trim() === "fixture-cli test";
  await f.run({ action: "enable", scope: "user", revision: user.revision, confirmed: true });
  assert.throws(() => execFileSync("fixture-cli", [], { env: { PATH: f.internals.guiPath } }), { code: "ENOENT" });
});
