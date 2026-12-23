import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ProviderCli, providerCliSetup } from "../desktop/providers/cli-resolver.mjs";
import { launcher } from "../desktop/providers/pi/index.mjs";
import { buildUpdatePlan, detectBinaryCopy, ProviderCliUpdates } from "../desktop/providers/cli-updates.mjs";
import { SignIns } from "../desktop/terminal/signin.mjs";

const posix = { skip: process.platform === "win32" };
function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cli-discovery-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "service");
  const options = { command: "claude", home, dataDir: join(home, "data"), env: { HOME: home, PATH: bin }, systemDirs: [] };
  const file = (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o755 });
    return path;
  };
  const cli = (path, version = "1.2.3", help = "--print --output-format stream-json") => file(path, `#!/bin/sh\nif [ "$1" = --version ]; then echo '${version} (Claude Code)'; else echo '${help}'; fi\n`);
  return { home, bin, options, file, cli };
}

test("split npm prefixes, login PATH and repeated symlinks: skip the unrelated command, keep one package", posix, async t => {
  const { home, bin, options, file, cli } = fixture(t);
  const login = join(home, "login");
  const prefix = join(home, "custom npm");
  cli(join(bin, "claude"), "9.1.2", "some other utility");
  file(join(bin, "npm"), `#!/bin/sh\necho '${home}/empty'`);
  file(join(login, "npm"), `#!/bin/sh\n[ "$*" = 'prefix -g' ] && echo '${prefix}'`);
  const target = cli(join(prefix, "lib/node_modules/@anthropic-ai/claude-code/cli.js"));
  const alias = join(prefix, "bin/claude");
  mkdirSync(dirname(alias));
  symlinkSync(target, alias);
  const resolver = new ProviderCli({ ...options, loginPath: login });
  assert.equal(await resolver.locate(), alias);
  symlinkSync(target, join(login, "claude"));
  const result = await resolver.scan();
  assert.equal(result.candidates.length, 2);
  assert.equal(result.candidates[0].state, "incompatible");
  assert.equal(result.selected.realPath, target);
  assert.equal(result.selected.version, "1.2.3");
  assert.match(result.selected.source, /npm/i);
});

test("discovery continues past a full batch of incompatible commands to a working copy", posix, async t => {
  const { home, options, cli } = fixture(t);
  const dirs = Array.from({ length: 13 }, (_, i) => join(home, `.nvm/versions/node/v24.${12 - i}.0/bin`));
  for (const dir of dirs.slice(0, -1)) cli(join(dir, "claude"), "1.0.0", "unrelated program");
  const good = cli(join(dirs.at(-1), "claude"));
  const resolver = new ProviderCli(options);
  const result = await resolver.scan();
  assert.equal(result.selected?.path, good);
  assert.equal(result.candidates.filter(item => item.state === "incompatible").length, 12);
});

test("a turn waits only for the copy it will use, not for a stale one or a scan under way", posix, async t => {
  const { home, bin, options, file, cli } = fixture(t);
  const good = cli(join(bin, "claude"));
  const started = join(home, "stale-started");
  file(join(home, "old/claude"), `#!/bin/sh\necho x >> '${started}'\nexec sleep 3\n`);
  const env = { ...options.env, PATH: bin + ":" + join(home, "old") };
  const timed = async promise => { const at = performance.now(); await promise; return performance.now() - at; };
  // Found on the path, chosen by the person, and while Settings scans every copy.
  const found = new ProviderCli({ ...options, env });
  const scan = found.scan();
  assert.ok(await timed(found.locate().then(path => assert.equal(path, good))) < 2500);
  assert.equal((await found.environment()).PATH.split(":")[0], bin, "the copy is known as soon as it is located");
  const chosen = new ProviderCli({ ...options, env, override: () => good });
  rmSync(started, { force: true });
  assert.ok(await timed(chosen.locate().then(path => assert.equal(path, good))) < 2500);
  assert.equal(existsSync(started), false, "a chosen copy starts no other");
  const all = await scan;
  assert.equal(all.selected.path, good);
  assert.equal(all.candidates.length, 2, "Settings still lists every copy");
});

test("bundled Pi works internally without Node but needs a verified external runtime for a shortcut", async t => {
  const { home, bin, options, file } = fixture(t);
  const bundle = file(join(home, "app/bundle/cli.js"), '#!/usr/bin/env node\nconsole.log(process.argv[2] === "--version" ? "1.2.3" : "--mode rpc")');
  const cliResolver = new ProviderCli({ ...options, command: "pi", launcher, bundled: () => bundle, loginPath: join(home, ".local/bin") });
  const workspace = { providers: { require: () => ({ cliResolver }) }, isProviderBusy: () => false };
  const setup = request => providerCliSetup(workspace, { open: () => false }, "pi", request);
  const initial = await setup({ action: "scan" });
  assert.equal(initial.state, "ready");
  assert.equal(initial.access[0].available, false);
  assert.match(initial.access[0].message, /Node\.js/);
  mkdirSync(bin);
  const node = join(bin, process.platform === "win32" ? "node.exe" : "node");
  if (process.platform === "win32") copyFileSync(process.execPath, node);
  else {
    file(node, "#!/bin/sh\nexit 1\n");
    const incompatible = await setup({ action: "scan" });
    assert.equal(incompatible.state, "ready");
    assert.equal(incompatible.access[0].available, false);
    rmSync(node);
    symlinkSync(process.execPath, node);
  }
  const [user] = (await setup({ action: "scan" })).access;
  assert.equal(user.available, true, user.message);
  const change = { scope: "user", confirmed: true, revision: user.revision };
  const [enabled] = (await setup({ ...change, action: "enable" })).access;
  assert.equal(enabled.enabled, true);
  await setup({ ...change, action: "disable", revision: enabled.revision });
  assert.equal(existsSync(user.path), false);
});

test("simple login aliases resolve without evaluating shell text; environment overrides still win", posix, async t => {
  const { home, options, cli } = fixture(t);
  const alias = cli(join(home, "custom tools/agent"));
  const envPath = cli(join(home, "fixed/claude"), "2.4.1");
  const resolver = new ProviderCli({ ...options, aliases: `alias claude='${alias}'` });
  assert.equal(await resolver.locate(), alias);
  options.env.BOTKINS_CLAUDE_BINARY = envPath;
  assert.equal(await resolver.locate(), envPath);
  await assert.rejects(resolver.select(alias), /override/);
  rmSync(envPath);
  await assert.rejects(resolver.locate(), /missing/);
});

test("an npm package without its command is broken, never an invitation to overwrite it", posix, async t => {
  const { home, options, file } = fixture(t);
  const npmPackage = "@anthropic-ai/claude-code";
  file(join(home, ".npm-global/lib/node_modules", npmPackage, "package.json"), JSON.stringify({ name: npmPackage }));
  const resolver = new ProviderCli({ ...options, npmPackage });
  assert.equal((await resolver.scan()).state, "broken");
  await assert.rejects(resolver.requireMissing("Claude"), /missing or not executable/);
});

test("missing PATH and Node, a version manager, explicit selection across upgrades and removals", posix, async t => {
  const { home, options, file, cli } = fixture(t);
  delete options.env.PATH;
  const versionDir = join(home, ".nvm/versions/node/v24.9.0/bin");
  const first = file(join(versionDir, "claude"), '#!/usr/bin/env node\nconsole.log(process.argv[2] === "--version" ? "1.1.0" : "--print --output-format")');
  const resolver = new ProviderCli(options);
  const broken = await resolver.scan();
  assert.equal(broken.state, "broken");
  assert.match(broken.candidates[0].message, /node/i);
  symlinkSync(process.execPath, join(versionDir, "node"));
  assert.equal((await resolver.scan()).selected.path, first);
  const other = cli(join(home, "private/claude"), "2.1.0");
  await resolver.select(other);
  const restarted = new ProviderCli(options);
  assert.equal(await restarted.locate(), other);
  cli(other, "2.2.0");
  assert.equal((await restarted.scan()).selected.version, "2.2.0");
  rmSync(other);
  const gone = await restarted.scan();
  assert.equal(gone.state, "broken");
  assert.equal(gone.selected, null);
  assert.ok(gone.candidates.some(c => c.path === first && c.state === "ready"));
  await assert.rejects(restarted.select("relative/path"), /absolute/i);
  await restarted.select(null);
  assert.equal(await restarted.locate(), first);
  chmodSync(first, 0o600);
  assert.equal((await restarted.scan()).state, "broken");
});

test("an app bundle stays read-only through a PATH link and cannot be updated by a fallback install", posix, async t => {
  const { home, bin, cli, options } = fixture(t);
  const app = cli(join(home, "Applications/Claude.app/Contents/Resources/claude"));
  const resolver = new ProviderCli({ ...options, platform: "darwin" });
  assert.equal((await resolver.scan()).selected.path, app);
  mkdirSync(bin);
  const link = join(bin, "claude");
  symlinkSync(app, link);
  const result = await resolver.scan();
  assert.equal(result.candidates.length, 1);
  assert.equal(result.selected.bundled, true);
  assert.equal(buildUpdatePlan(detectBinaryCopy(link), { install: { command: "npm install -g claude", selfUpdateArgs: ["update"] } }).canUpdate, false);
});

test("the nested ChatGPT app copy must run independently and stays read-only even through a symlink", posix, async t => {
  const { home, bin, options, file } = fixture(t);
  const nested = join(home, "Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex");
  const guiMarker = join(home, "gui-ran");
  file(join(home, "Applications/ChatGPT.app/Contents/MacOS/ChatGPT"), `#!/bin/sh\n: > '${guiMarker}'`);
  const resolver = new ProviderCli({ ...options, command: "codex", platform: "darwin" });
  file(nested, `#!/bin/sh\nif [ "$1" = --version ]; then echo codex-cli 1.2.3; else exit 1; fi`);
  const unsupported = await resolver.scan();
  assert.equal(unsupported.state, "incompatible");
  assert.match(unsupported.candidates[0].message, /standalone|outside ChatGPT/i);
  assert.equal(unsupported.selected, null);
  const helper = loginHelp => file(nested, `#!/bin/sh
if [ "$1 $2" = 'login --help' ]; then echo '${loginHelp}'; exit 0; fi
[ "$1" = app-server ] || exit 1
read -r request
case "$request" in *initialize*) echo '{"id":1,"result":{"userAgent":"codex-cli/1.2.3"}}';; esac
read -r done
`);
  helper("login via desktop app only");
  const needsApp = await resolver.scan();
  assert.equal(needsApp.state, "incompatible");
  assert.equal(needsApp.candidates[0].version, "1.2.3");
  helper("login --device-auth --with-api-key");
  const found = await resolver.scan();
  assert.equal(found.selected?.path, nested);
  assert.equal(found.selected.version, "1.2.3");
  assert.equal(found.selected.bundled, true);
  mkdirSync(bin);
  const alias = join(bin, "codex");
  symlinkSync(nested, alias);
  const linked = await resolver.scan();
  assert.equal(linked.candidates.length, 1);
  assert.equal(linked.selected.bundled, true);
  assert.equal(buildUpdatePlan(detectBinaryCopy(alias), { install: { npmPackage: "@openai/codex", selfUpdateArgs: ["update"] } }).canUpdate, false);
  assert.equal(existsSync(guiMarker), false);
});

test("an install retry checks the filesystem even with a cached missing status", posix, async t => {
  const { bin, options, cli } = fixture(t);
  const cliResolver = new ProviderCli(options);
  const provider = { id: "claude", name: "Claude", cliResolver };
  const registry = { require: () => provider, status: async () => ({ installed: false, install: { command: "exit 1" } }) };
  const signIns = new SignIns({ providers: () => registry, env: options.env, home: options.home });
  t.after(() => signIns.close());
  assert.equal((await cliResolver.scan()).state, "missing");
  const { session } = await signIns.install(provider.id);
  await signIns.sessions.get(session).over;
  assert.match(signIns.sessions.get(session).error, /didn't finish/);
  cli(join(bin, "claude"));
  await assert.rejects(signIns.install(provider.id), /already installed/);
  assert.equal(signIns.sessions.size, 1);
});

test("a Windows npm shim and PowerShell alias launch one verified package through the adjacent Node", async t => {
  const { bin, options, file } = fixture(t);
  const dir = join(bin, "node_modules/@anthropic-ai/claude-code");
  file(join(dir, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "1.2.3" }));
  const script = file(join(dir, "cli.js"), 'console.log(process.argv[2] === "--version" ? "1.2.3" : "--print --output-format")');
  const cmd = file(join(bin, "claude.cmd"), '@"%dp0%\\node.exe" "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n');
  const ps = file(join(bin, "claude.ps1"), '& "$basedir/node.exe" "$basedir/node_modules/@anthropic-ai/claude-code/cli.js" $args');
  const resolver = new ProviderCli({ ...options, platform: "win32", loginPath: join(options.home, ".local/bin") });
  assert.match((await resolver.scan()).candidates[0].message, /Node/);
  const node = join(bin, "node.exe");
  if (process.platform === "win32") copyFileSync(process.execPath, node);
  else symlinkSync(process.execPath, node);
  const ready = await resolver.scan();
  assert.equal(ready.selected.path, cmd);
  assert.equal(ready.candidates.length, 1);
  const picked = await resolver.select(ps);
  assert.equal(picked.candidates.length, 1);
  assert.equal(picked.selected.script, script);
  assert.equal(picked.selected.node, node);
  rmSync(script);
  assert.equal((await resolver.scan()).state, "broken");
});

test("a new shortcut runs the selected provider outside Botkins and is never selected as an installation", posix, async t => {
  const { home, bin, options, cli } = fixture(t);
  const path = cli(join(bin, "claude"));
  const cliResolver = new ProviderCli({ ...options, loginPath: join(home, ".local/bin") });
  const workspace = { providers: { require: () => ({ cliResolver }) }, isProviderBusy: () => false };
  const setup = request => providerCliSetup(workspace, { open: () => false }, "claude", request);
  const initial = await setup({ action: "scan" });
  const [user] = initial.access;
  assert.equal(user.available, true, user.message);
  const change = { scope: "user", confirmed: true, action: "enable", revision: user.revision };
  await setup(change);
  const current = await setup({ action: "scan" });
  assert.equal(current.candidates.length, 1);
  assert.equal(current.selected.path, path);
  assert.equal(current.access[0].enabled, true);
  await setup({ ...change, action: "disable", revision: current.access[0].revision });
  assert.equal(existsSync(user.path), false);
  assert.equal(existsSync(path), true);
});

test("an install is cancelled if a compatible command appears between plan and launch", posix, async t => {
  const { bin, options, cli } = fixture(t);
  const cliResolver = new ProviderCli(options);
  const provider = { id: "claude", name: "Claude", cliResolver };
  const registry = { require: () => provider, status: async () => {
    cli(join(bin, "claude"));
    return { installed: false, install: { command: "exit 1" } };
  } };
  const signIns = new SignIns({ providers: () => registry, env: options.env, home: options.home, launch: () => assert.fail("installer started") });
  t.after(() => signIns.close());
  const { session } = await signIns.install(provider.id);
  await signIns.sessions.get(session).over;
  assert.match(signIns.sessions.get(session).error, /already installed/);
});

test("a queued install checks again after compute admission and releases the unused lease", posix, async t => {
  const { bin, options, cli, home } = fixture(t);
  const cliResolver = new ProviderCli(options);
  const provider = { id: "claude", name: "Claude", cliResolver };
  const marker = join(home, "started");
  const registry = { require: () => provider, status: async () => ({ installed: false, install: { command: `: > '${marker}'` } }) };
  const steps = [];
  const compute = {
    retain() { steps.push("retain"); }, release() { steps.push("release"); },
    async acquire(request) {
      steps.push(request.kind);
      assert.equal("beforeLaunch" in request, false);
      cli(join(bin, "claude"));
      return { finish() { steps.push("finish"); } };
    },
  };
  const signIns = new SignIns({ providers: () => registry, env: options.env, home, compute });
  t.after(() => signIns.close());
  const { session } = await signIns.install(provider.id);
  await signIns.sessions.get(session).over;
  assert.match(signIns.sessions.get(session).error, /already installed/);
  assert.deepEqual(steps, ["retain", "install", "finish", "release"]);
  assert.equal(existsSync(marker), false);
});

test("an update waiting for a compute lease cannot follow a retargeted link into an app", posix, async t => {
  const { home, options, bin, cli, file } = fixture(t);
  const original = cli(join(home, "standalone/claude"));
  const marker = join(home, "updated");
  const bundled = file(join(home, "Applications/Claude.app/Contents/Resources/claude"), `#!/bin/sh
case "$1" in
  --version) echo '1.2.3' ;;
  --help) echo '--print --output-format' ;;
  update) : > '${marker}' ;;
esac`);
  const alias = join(bin, "claude");
  mkdirSync(bin);
  symlinkSync(original, alias);
  const cliResolver = new ProviderCli({ ...options, platform: "darwin" });
  const provider = { id: "claude", name: "Claude", cliResolver, cliInfo: () => ({ binary: () => cliResolver.locate(), install: { selfUpdateArgs: ["update"] } }) };
  let finished = false;
  const compute = {
    dir: home, retain() {}, release() {},
    async acquire() {
      rmSync(alias);
      symlinkSync(bundled, alias);
      return { finish() { finished = true; }, update() {}, cancelled: () => false };
    },
  };
  const updates = new ProviderCliUpdates({ compute, providers: { require: () => provider }, env: options.env });
  t.after(() => updates.stop());
  await assert.rejects(updates.update("claude", { wait: true }), /selected command changed/i);
  assert.equal(finished, true);
  assert.equal(existsSync(marker), false);
});
