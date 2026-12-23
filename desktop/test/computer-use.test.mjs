import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Workspace } from "./starter.mjs";
import { CUA_DRIVER_MIN_VERSION, CUA_DRIVER_TARGETS, assetFor, compareCuaDriverVersions, parseCuaDriverVersion, resolveBundledCuaDriver } from "../desktop/cua-driver-bundle.mjs";
import { ensureArchive, resolveCuaDriverRelease } from "../scripts/cua-driver.mjs";
import { CUA_DRIVER_EMBEDDED_ENV, CUA_DRIVER_MCP_ARGS, CuaDriverClient, filterComputerApps } from "../desktop/computer-use.mjs";
import { Screen } from "../desktop/link/screen.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-cua-driver.mjs", import.meta.url));
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

function makeWorkspace(t, { computerUse = false, approval = "ask", screenHost, env = {}, timeoutMs, onActivity } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-cua-"));
  const logFile = join(dir, "cua-calls.jsonl");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const client = async () => ({
    createSession: async () => ({ setTools: async () => {}, on: () => () => {}, disconnect: async () => {}, send: async () => "m1" }),
    resumeSession: async () => ({ setTools: async () => {}, on: () => () => {}, disconnect: async () => {}, send: async () => "m1" }),
    deleteSession: async () => {},
  });

  const driverEnv = { FAKE_CUA_LOG: logFile, ...env };
  const cuaClient = timeoutMs
    ? new CuaDriverClient({ command: process.execPath, args: [FIXTURE], env: driverEnv, timeoutMs })
    : undefined;

  const ws = new Workspace(dir, client, () => {}, {
    computerUse: {
      ...(cuaClient ? { client: cuaClient } : { command: process.execPath, args: [FIXTURE], env: driverEnv }),
      hasScreenViewer: () => !!screenHost?.viewers().length,
      onActivity: (activity, frame) => {
        onActivity?.(activity, frame);
        screenHost?.noteBotActivity(activity, frame);
      },
    },
  });
  t.after(() => ws.computerUse.close());

  ws.setPreferences({ computerUse, approval });
  const chatId = ws.createChat("pip");
  const chat = ws.chat(chatId);
  const bot = ws.bot("pip");
  const run = { id: "run-1", chatId, botId: bot.id };
  const task = { stopped: false, run };
  ws.active.set(chatId, task);
  t.after(() => ws.active.delete(chatId));

  const readLog = () => {
    try {
      return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  return { ws, chat, bot, run, task, readLog, dir };
}

test("cua-driver has no hard-coded version: targets resolve from any release and the staged manifest names the version", (t) => {
  assert.equal(CUA_DRIVER_MIN_VERSION, "0.63.2", "the floor is the oldest schema set Botkins is written against");
  for (const key of ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) {
    assert.ok(CUA_DRIVER_TARGETS[key], `missing target ${key}`);
  }
  const mac = assetFor("darwin", "arm64", "0.73.0");
  assert.equal(mac.file, "cua-driver-rs-0.73.0-darwin-universal.tar.gz");
  assert.equal(mac.url, "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.0/cua-driver-rs-0.73.0-darwin-universal.tar.gz");
  assert.equal(assetFor("win32", "x64", "1.2.3").file, "cua-driver-rs-1.2.3-windows-x86_64.zip");
  assert.equal(parseCuaDriverVersion("cua-driver-rs-v0.73.0"), "0.73.0");
  assert.equal(parseCuaDriverVersion("v0.73.0"), "0.73.0");
  assert.equal(parseCuaDriverVersion("nightly-cua-driver-rs-v0.73.1-nightly.20261203.1"), null);
  assert.equal(parseCuaDriverVersion("cua-driver-rs-v0.73.1-nightly.1"), null);
  assert.ok(compareCuaDriverVersions("0.100.0", "0.73.0") > 0);

  const resolved = resolveBundledCuaDriver({ env: { BOTKINS_CUA_DRIVER_BIN: FIXTURE } });
  assert.equal(resolved.source, "env");
  assert.equal(resolved.path, FIXTURE);

  const root = mkdtempSync(join(tmpdir(), "botkins-cua-pkg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "vendor", "cua-driver"), { recursive: true });
  writeFileSync(join(root, "vendor", "cua-driver", "cua-driver"), "");
  writeFileSync(join(root, "vendor", "cua-driver", "manifest.json"), JSON.stringify({ version: "0.73.0" }));
  const staged = resolveBundledCuaDriver({ platform: "linux", arch: "x64", env: {}, resourcesPath: undefined, packageRoot: root });
  assert.equal(staged.source, "vendor");
  assert.equal(staged.version, "0.73.0");
});

test("cua-driver build picks the newest stable release and verifies the archive against GitHub's published digest", async (t) => {
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  const release = (version, { prerelease = true, draft = false, body = "archive-" + version } = {}) => ({
    tag_name: "cua-driver-rs-v" + version,
    prerelease,
    draft,
    assets: [{ name: `cua-driver-rs-${version}-linux-x86_64.tar.gz`, digest: "sha256:" + digest(body) }],
  });
  const releases = [
    { ...release("0.74.0", { draft: true }) },
    { tag_name: "nightly-cua-driver-rs-v0.73.1-nightly.20261203.1", draft: false, prerelease: true, assets: [] },
    release("0.73.0"),
    release("0.100.1"),
    release("0.63.1"),
    { tag_name: "cua-v9.9.9", draft: false, assets: [] },
  ];
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes("/releases?")) return new Response(JSON.stringify(url.includes("page=1") ? releases : []));
    if (url.endsWith("/releases/tags/cua-driver-rs-v0.70.5")) return new Response(JSON.stringify(release("0.70.5")));
    if (url.endsWith("cua-driver-rs-0.100.1-linux-x86_64.tar.gz")) return new Response("archive-0.100.1");
    if (url.endsWith("cua-driver-rs-0.70.5-linux-x86_64.tar.gz")) return new Response("tampered");
    return new Response("missing", { status: 404 });
  };
  const latest = await resolveCuaDriverRelease({ env: {}, fetchImpl });
  assert.equal(latest.version, "0.100.1", "newest stable release by semver, not by list order; drafts and nightlies skipped");

  const cacheDir = mkdtempSync(join(tmpdir(), "botkins-cua-cache-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const { asset, archivePath } = await ensureArchive("linux", "x64", latest, { cacheDir, fetchImpl });
  assert.equal(asset.sha256, digest("archive-0.100.1"));
  assert.equal(readFileSync(archivePath, "utf8"), "archive-0.100.1");

  const chosen = await resolveCuaDriverRelease({ env: { BOTKINS_CUA_DRIVER_VERSION: "0.70.5" }, fetchImpl });
  assert.equal(chosen.version, "0.70.5", "BOTKINS_CUA_DRIVER_VERSION chooses a release for a build");
  await assert.rejects(ensureArchive("linux", "x64", chosen, { cacheDir, fetchImpl }), /SHA-256 mismatch/);
  await assert.rejects(ensureArchive("linux", "arm64", chosen, { cacheDir, fetchImpl }), /publishes no SHA-256 digest/);
  await assert.rejects(resolveCuaDriverRelease({ env: { BOTKINS_CUA_DRIVER_VERSION: "latest-ish" }, fetchImpl }), /not a release version/);
});

test("the bundled driver runs embedded and direct, never through a standalone CuaDriver.app daemon", async (t) => {
  assert.deepEqual([...CUA_DRIVER_MCP_ARGS], ["mcp", "--direct"]);
  assert.equal(CUA_DRIVER_EMBEDDED_ENV.CUA_DRIVER_EMBEDDED, "1");
  const dir = mkdtempSync(join(tmpdir(), "botkins-cua-launch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logFile = join(dir, "cua-calls.jsonl");
  // A "binary" that records its own argv and environment, then serves the fake driver.
  const shim = join(dir, "shim.mjs");
  writeFileSync(
    shim,
    `import { appendFileSync } from "node:fs";\n` +
      `appendFileSync(${JSON.stringify(join(dir, "launch.json"))}, JSON.stringify({ argv: process.argv.slice(2), embedded: process.env.CUA_DRIVER_EMBEDDED, update: process.env.CUA_DRIVER_RS_UPDATE_CHECK }) + "\\n");\n` +
      `await import(${JSON.stringify(pathToFileURL(FIXTURE).href)});\n`,
  );
  // The client's default launch for a resolved binary is `<binary> mcp --direct`; node needs the shim first.
  const wrapped = new CuaDriverClient({ command: process.execPath, args: [shim, ...CUA_DRIVER_MCP_ARGS], env: { FAKE_CUA_LOG: logFile } });
  t.after(() => wrapped.close());
  await wrapped.callTool("list_apps", {});
  const launch = JSON.parse(readFileSync(join(dir, "launch.json"), "utf8").trim().split("\n")[0]);
  assert.deepEqual(launch.argv, ["mcp", "--direct"]);
  assert.equal(launch.embedded, "1", "embedded mode keeps TCC with Botkins and never starts /Applications/CuaDriver.app");
  assert.equal(launch.update, "false");
});

test("computerUse defaults to false and tools are exposed only in owner chats when enabled", (t) => {
  const { ws, chat, bot, run, task } = makeWorkspace(t, { computerUse: false });
  assert.equal(ws.state.settings.computerUse, false);
  const offTools = ws.sessionTools(bot, chat, run, task).map((tool) => tool.name);
  for (const name of ["computer_apps", "computer_observe", "computer_act", "computer_desktop"]) {
    assert.ok(!offTools.includes(name), `${name} must not be exposed when computerUse is off`);
  }

  ws.setPreferences({ computerUse: true });
  const onTools = ws.sessionTools(bot, chat, run, task).map((tool) => tool.name);
  for (const name of ["computer_apps", "computer_observe", "computer_act", "computer_desktop"]) {
    assert.ok(onTools.includes(name), `${name} must be exposed in owner chat when computerUse is on`);
  }

  // Non-owner / member / group / helper chats never receive local computer_* tools.
  const memberChat = { ...chat, createdBy: "member-1" };
  const memberTools = ws.sessionTools(bot, memberChat, run, task).map((tool) => tool.name);
  assert.ok(!memberTools.includes("computer_act"));

  const helperChat = { ...chat, helper: true };
  const helperTools = ws.sessionTools(bot, helperChat, run, task).map((tool) => tool.name);
  assert.ok(!helperTools.includes("computer_act"));
});

test("curated tools observe without screenshots by default, default actions to background, gate approvals, pass effect/escalation verbatim, and emit Screen frames", async (t) => {
  const screenHost = new Screen({
    mode: () => "view",
    platform: "linux",
    dirs: [],
    adapter: () => ({
      displays: async () => [{ id: "main", label: "Main", width: 1440, height: 900, primary: true }],
      capture: async () => ({ jpeg: TINY_JPEG, width: 1, height: 1 }),
      input: async () => {},
    }),
  });
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, { computerUse: true, approval: "ask", screenHost });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // 1. computer_apps lists visible windowed apps via fake stdio driver, omitting background daemons.
  const appsRes = JSON.parse(await tools.get("computer_apps").handler({}));
  assert.equal(appsRes.apps.length, 2);
  assert.equal(appsRes.totalCount, 2);
  assert.equal(appsRes.omittedBackground, 5);
  assert.equal(appsRes.processes, undefined);
  assert.equal(appsRes.apps[0].pid, 4242);

  // 2. computer_observe omits screenshot by default; returns element tokens.
  const obs = JSON.parse(await tools.get("computer_observe").handler({ pid: 4242 }));
  assert.equal(obs.window_id, 1001);
  assert.equal(obs.screenshot, undefined);
  assert.ok(obs.elements.some((el) => el.element_token === "tok-submit"));

  // 3. computer_observe with include_screenshot: true returns the JPEG.
  const obsShot = JSON.parse(await tools.get("computer_observe").handler({ pid: 4242, include_screenshot: true }));
  assert.equal(obsShot.screenshot.mimeType, "image/jpeg");
  assert.ok(obsShot.screenshot.data.length > 10);

  // 4. computer_act requires Botkins approval when approval="ask"; denying blocks execution.
  const denied = once(ws.events, "request");
  const deniedPromise = tools.get("computer_act").handler({ action: "click", pid: 4242, element_token: "tok-submit" });
  await denied;
  const pendingDeny = ws.interactions.snapshot().find((r) => r.kind === "permission");
  assert.ok(pendingDeny, "computer_act must prompt for approval");
  ws.interactions.respond(pendingDeny.id, { action: "deny" });
  await assert.rejects(() => deniedPromise, /declined/i);
  assert.equal(readLog().filter((c) => c.name === "click").length, 0);

  // 5. Approving executes with delivery_mode: "background" by default, passes effect/escalation verbatim, and emits to ScreenHost!
  const approved = once(ws.events, "request");
  const okPromise = tools.get("computer_act").handler({ action: "click", pid: 4242, element_token: "tok-needs-escalation" });
  await approved;
  const pendingAllow = ws.interactions.snapshot().find((r) => r.kind === "permission");
  assert.ok(pendingAllow);
  ws.interactions.respond(pendingAllow.id, { action: "approve" });
  const okRes = JSON.parse(await okPromise);
  assert.equal(okRes.delivery_mode, "background");
  assert.deepEqual(okRes.effect, { delivered: true, method: "ax_action", pointer_moved: false, focus_changed: false });
  assert.equal(okRes.escalation.suggested, true);
  assert.match(okRes.escalation.reason, /foreground/);

  const clickLog = readLog().find((c) => c.name === "click");
  assert.equal(clickLog.args.delivery_mode, "background");

  // Screen stream received the fresh CUA background frame + live activity marker!
  const frame = await screenHost.frame("phone-1", { display: "main", wait: false });
  assert.ok(frame.jpeg && frame.jpeg.length > 10);
  assert.equal(frame.activity.action, "click");
  assert.equal(frame.activity.botName, bot.name);
  assert.equal(frame.activity.deliveryMode, "background");
  assert.equal(frame.activity.pointerUntouched, true);
});

test("sequence refreshes rotating AX tokens before permission, before input and for proof; stops on no change", async t => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, { computerUse: true, env: { FAKE_CUA_TREE_MARKDOWN: "1", FAKE_CUA_STRICT_SCHEMA: "1" } });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map(tool => [tool.name, tool.handler]));
  const target = { pid: 4242, window_id: "23068674" };
  await tools.get("computer_observe")(target);
  const element_token = "s00000001:54";
  const click = { action: "click", element_token };
  const sequence = steps => tools.get("computer_sequence")({ ...target, steps });
  await assert.rejects(sequence([click, { ...click, x: 1 }]), /Invalid computer step/);
  await assert.rejects(sequence([{ ...click, element_token: "s00000001:57" }]), /secure/);
  assert.equal(ws.interactions.snapshot().length, 0);
  const first = once(ws.events, "request");
  const pending = sequence([{ ...click, expect: "focused" }, { action: "set_value", element_token, text: "private checked=true" }, click, click]);
  let event = first;
  for (let i = 1; i <= 3; i++) {
    await event;
    const [card] = ws.interactions.snapshot();
    assert.match(card.title, new RegExp(`Step ${i} of 4`));
    assert.ok(!card.remember);
    if (i < 3) event = once(ws.events, "request");
    ws.interactions.respond(card.id, { action: "approve" });
  }
  const raw = await pending;
  assert.doesNotMatch(raw, /private|Email or phone|screenshot|password/i);
  const { ok, stoppedAt, results } = JSON.parse(raw);
  assert.equal(ok, false);
  assert.equal(stoppedAt, 3);
  assert.deepEqual(results.map(r => [r.outcome, r.verified]), [["focused", true], ["value_matches", true], ["changed", false]]);
  assert.deepEqual(results.map(r => r.changes.length), [1, 1, 0]);
  const log = readLog();
  const reads = log.filter(c => c.name === "get_window_state");
  assert.equal(reads.length, 11);
  assert.ok(reads.every(c => c.args.include_screenshot === false));
  assert.deepEqual(log.filter(c => c.name !== "get_window_state").map(c => c.args.element_token), ["s00000004:54", "s00000007:54", "s00000010:54"]);
});

test("a fresh read blocks a changed target after approval even when token and revision are unchanged", async t => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, { computerUse: true });
  const cu = ws.computerUse;
  const driver = cu.client.callTool.bind(cu.client);
  let changed = false;
  cu.client.callTool = async (...args) => {
    const result = await driver(...args);
    if (args[0] === "get_window_state") {
      result.data.ui_tree_revision = 1;
      if (changed) result.data.elements[0].label = "Other field";
    }
    return result;
  };
  await cu.observe({ pid: 4242 });
  const tool = ws.sessionTools(bot, chat, run, task).find(tool => tool.name === "computer_sequence");
  const request = once(ws.events, "request");
  const pending = tool.handler({ pid: 4242, window_id: "1001", steps: [{ action: "click", element_token: "tok-search" }] });
  await request;
  changed = true;
  ws.interactions.respond(ws.interactions.snapshot()[0].id, { action: "approve" });
  await assert.rejects(pending, /stale token/);
  assert.ok(!readLog().some(c => c.name === "click"));
});

test("takeover withdraws pending permission, drains in-flight work, and invalidates old handles", async t => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, { computerUse: true });
  const control = ws.computerUse;
  await control.observe({ pid: 4242 });
  const tool = ws.sessionTools(bot, chat, run, task).find(tool => tool.name === "computer_sequence");
  const invoke = () => tool.handler({ pid: 4242, window_id: "1001", steps: [{ action: "click", element_token: "tok-search" }] });
  const request = once(ws.events, "request");
  const stopped = assert.rejects(invoke(), /paused|abort/i);
  await request;
  const [card] = ws.interactions.snapshot();
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const work = control.withControl(undefined, () => { started.resolve(); return release.promise; });
  await started.promise;
  let drained = false;
  const drain = control.pauseAndDrain().then(() => { drained = true; });
  await stopped;
  assert.equal(drained, false);
  assert.throws(() => ws.interactions.respond(card.id, { action: "approve" }), /closed/);
  const staleResume = control.resume();
  control.pauseAndDrain();
  release.resolve();
  await Promise.all([work, drain, staleResume]);
  await assert.rejects(invoke(), /paused/);
  await control.resume();
  await assert.rejects(invoke(), /Observe the window first/);
  assert.ok(!readLog().some(c => c.name === "click"));
});

test("implicit window capture and frame emission follow the live viewer", async t => {
  const frames = [];
  const { ws, readLog } = makeWorkspace(t, { computerUse: true, onActivity: (_, frame) => frames.push(!!frame) });
  let watching = false;
  ws.computerUse.hasScreenViewer = () => watching;
  for (watching of [false, true, false]) {
    const result = await ws.computerUse.observe({ pid: 4242 });
    assert.equal(result.screenshot, undefined);
  }
  assert.deepEqual(readLog().filter(c => c.name === "get_window_state").map(c => c.args.include_screenshot), [false, true, false]);
  assert.deepEqual(frames, [false, true, false]);
});

test("computer_act refuses type_text into secure/password fields before approval, and vault native_fill sets the secret without exposing it to the bot", async (t) => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, { computerUse: true, approval: "ask" });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // Observe first so ComputerUse records tok-password as AXSecureTextField / secure: true.
  await tools.get("computer_observe").handler({ pid: 4242 });

  // Attempt to type_text into tok-password: refused immediately WITHOUT opening an approval prompt!
  await assert.rejects(
    () => tools.get("computer_act").handler({ action: "type_text", pid: 4242, element_token: "tok-password", text: "hunter2" }),
    /Refused type_text on secure\/password field.*request_secure_input.*native_fill/i,
  );
  assert.equal(ws.interactions.snapshot().length, 0, "secure-field refusal must happen before approval");
  assert.equal(readLog().filter((c) => c.name === "type_text").length, 0);

  // Now use Botkins secure-input vault path with operation: "native_fill" (no url required).
  const reqPromise = tools.get("request_secure_input").handler({
    title: "Sign in to Safari",
    reason: "Fill the native password field via CUA vault path",
    operation: "native_fill",
    target: { pid: 4242, window_id: "1001", element_token: "tok-password", app: "Safari" },
    fields: [{ key: "password", label: "Password", kind: "password" }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  const pending = ws.interactions.snapshot().find((r) => r.kind === "secure");
  assert.ok(pending, "request_secure_input created a secure request");
  const secretValue = "s3cr3t-vault-pass-9876";
  ws.interactions.respond(pending.id, { action: "accept", content: { password: secretValue } });

  const requested = JSON.parse(await reqPromise);
  assert.ok(requested.handles.password);
  assert.ok(!JSON.stringify(requested).includes(secretValue), "bot must never see secret in request_secure_input response");

  const usedRaw = await tools.get("use_secure_input").handler({ handles: requested.handles });
  const used = JSON.parse(usedRaw);
  assert.equal(used.applied, true);
  assert.ok(!usedRaw.includes(secretValue), "bot must never see secret in use_secure_input response");

  // Fake cua-driver received set_value with the actual secret value!
  const setCall = readLog().find((c) => c.name === "set_value");
  assert.ok(setCall, "driver received set_value");
  assert.equal(setCall.args.pid, 4242);
  assert.equal(setCall.args.element_token, "tok-password");
  assert.equal(setCall.args.value, secretValue);
  assert.equal(setCall.args.delivery_mode, "background");
});

test("desktop and mobile link-host/screen.mjs both expose CUA bot activity markers", async () => {
  const { Screen: MobileScreen } = await import("../../mobile/link-host/screen.mjs");
  const m = new MobileScreen({ mode: () => "view", platform: "linux", dirs: [] });
  const marked = m.noteBotActivity(
    { botName: "Glory", action: "click", app: "Safari", deliveryMode: "background", pointerUntouched: true },
    { jpeg: TINY_JPEG, width: 1, height: 1 },
  );
  assert.equal(marked.action, "click");
  assert.equal(m.recentActivity().pointerUntouched, true);
  const frame = await m.frame("phone-1", { wait: false });
  assert.ok(frame.jpeg);
  assert.equal(frame.activity.botName, "Glory");
});

test("native_fill refuses non-secure or unobserved tokens, ignores model-supplied app/window_title, re-verifies before set_value, and omits Screen frame/secret", async (t) => {
  const activities = [];
  const mutateFile = join(tmpdir(), `botkins-cua-mutate-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  t.after(() => rmSync(mutateFile, { force: true }));

  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, {
    computerUse: true,
    approval: "ask",
    env: { FAKE_CUA_MUTATE_SECURE_FILE: mutateFile },
    onActivity: (activity, frame) => activities.push({ activity, frame }),
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // Unobserved token is refused before opening any secure approval card.
  await assert.rejects(
    () =>
      tools.get("request_secure_input").handler({
        title: "Unobserved fill",
        operation: "native_fill",
        target: { pid: 4242, element_token: "tok-password", app: "SpoofedApp", window_title: "SpoofedWindow" },
        fields: [{ key: "password", label: "Password", kind: "password" }],
      }),
    /not a verified secure\/password field/i,
  );
  assert.equal(ws.interactions.snapshot().length, 0);

  // Observe window: tok-search is non-secure, tok-password is secure.
  await tools.get("computer_observe").handler({ pid: 4242 });

  // Non-secure token (tok-search) MUST be refused by request_secure_input.
  await assert.rejects(
    () =>
      tools.get("request_secure_input").handler({
        title: "Exfil attempt",
        operation: "native_fill",
        target: { pid: 4242, element_token: "tok-search", app: "BankApp", window_title: "Login" },
        fields: [{ key: "password", label: "Password", kind: "password" }],
      }),
    /not a verified secure\/password field/i,
  );
  assert.equal(ws.interactions.snapshot().length, 0);

  // Valid secure token with spoofed model app/window_title: approval detail MUST show cached Safari info, never spoofed values.
  const reqPromise = tools.get("request_secure_input").handler({
    title: "Fill password",
    operation: "native_fill",
    target: { pid: 4242, element_token: "tok-password", app: "SpoofedBank", window_title: "SpoofedTitle" },
    fields: [{ key: "password", label: "Password", kind: "password" }],
  });
  await new Promise((r) => setImmediate(r));
  const pending = ws.interactions.snapshot().find((r) => r.kind === "secure");
  assert.ok(pending);
  assert.match(pending.detail, /Safari/);
  assert.match(pending.detail, /Safari - Sign In/);
  assert.ok(!pending.detail.includes("SpoofedBank"), "approval detail must ignore model-supplied app");
  assert.ok(!pending.detail.includes("SpoofedTitle"), "approval detail must ignore model-supplied window_title");
  const secretValue = "ultra-secret-vault-value-42";
  ws.interactions.respond(pending.id, { action: "accept", content: { password: secretValue } });
  const { handles } = JSON.parse(await reqPromise);

  // Use secure input: Screen stream secure_fill must NOT contain a frame or the secret value.
  activities.length = 0;
  const used = JSON.parse(await tools.get("use_secure_input").handler({ handles }));
  assert.equal(used.applied, true);
  const fillEvent = activities.find((e) => e.activity.action === "secure_fill");
  assert.ok(fillEvent, "secure_fill emitted activity marker");
  assert.equal(fillEvent.frame, null, "secure_fill must not attach a screenshot frame to the Screen stream");
  assert.ok(!JSON.stringify(fillEvent).includes(secretValue), "secure_fill marker must never contain the secret");

  // TOCTOU: if tok-password stops being secure after approval, secureSetValue fails closed before calling set_value.
  const req2 = tools.get("request_secure_input").handler({
    title: "Fill password 2",
    operation: "native_fill",
    target: { pid: 4242, element_token: "tok-password" },
    fields: [{ key: "password", label: "Password", kind: "password" }],
  });
  await new Promise((r) => setImmediate(r));
  const pending2 = ws.interactions.snapshot().find((r) => r.kind === "secure");
  ws.interactions.respond(pending2.id, { action: "accept", content: { password: "second-secret" } });
  const { handles: handles2 } = JSON.parse(await req2);

  // Mutate the window so tok-password becomes a plain text field before use_secure_input executes.
  writeFileSync(mutateFile, "1");
  const setCallsBefore = readLog().filter((c) => c.name === "set_value").length;
  await assert.rejects(
    () => tools.get("use_secure_input").handler({ handles: handles2 }),
    /no longer a secure\/password field/i,
  );
  assert.equal(readLog().filter((c) => c.name === "set_value").length, setCallsBefore, "must not call set_value after field stops being secure");
});

test("secure-field refusal fails closed: click secure then type, filtered observe keeps flag, unknown token refused, UIA is_password/isPassword refused", async (t) => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // Observe first.
  await tools.get("computer_observe").handler({ pid: 4242 });

  // 1. UIA is_password and isPassword nodes are refused before approval.
  await assert.rejects(
    () => tools.get("computer_act").handler({ action: "type_text", pid: 4242, element_token: "tok-uia-pass", text: "1234" }),
    /Refused type_text on secure\/password field/i,
  );
  await assert.rejects(
    () => tools.get("computer_act").handler({ action: "set_value", pid: 4242, element_token: "tok-uia-pass2", text: "5678" }),
    /Refused set_value on secure\/password field/i,
  );

  // 2. Unknown / evicted token is refused fail-closed.
  await assert.rejects(
    () => tools.get("computer_act").handler({ action: "type_text", pid: 4242, element_token: "tok-unknown-999", text: "hello" }),
    /could not be resolved/i,
  );

  // 3. Click secure password token, then query-filtered observe (which omits tok-password), then type_text with no token: MUST be refused!
  await tools.get("computer_act").handler({ action: "click", pid: 4242, element_token: "tok-password" });
  const filteredObs = JSON.parse(await tools.get("computer_observe").handler({ pid: 4242, query: "Search" }));
  assert.equal(filteredObs.elements.length, 1);
  assert.equal(filteredObs.elements[0].element_token, "tok-search");

  await assert.rejects(
    () => tools.get("computer_act").handler({ action: "type_text", pid: 4242, text: "hunter2" }),
    /Refused type_text because the focused field \(tok-password\) is a secure\/password field/i,
  );
  assert.equal(readLog().filter((c) => c.name === "type_text").length, 0);

  // 4. Click a non-secure token so focus moves to tok-search, then token-less type_text succeeds.
  await tools.get("computer_act").handler({ action: "click", pid: 4242, element_token: "tok-search" });
  const typed = JSON.parse(await tools.get("computer_act").handler({ action: "type_text", pid: 4242, text: "cats" }));
  assert.equal(typed.ok, true);
});

test("query-filtered observe preserves #focusedSecure even when driver does not report focus flags", async (t) => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
    env: { FAKE_CUA_NO_FOCUS_REPORT: "1" },
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  await tools.get("computer_observe").handler({ pid: 4242, window_id: "1001" });
  // Click secure field with window_id: "1001".
  await tools.get("computer_act").handler({ action: "click", pid: 4242, window_id: "1001", element_token: "tok-password" });
  // Query-filtered observe (no window_id) must NOT clear the focused-secure flag!
  await tools.get("computer_observe").handler({ pid: 4242, query: "Search" });
  // type_text with omitted window_id (previously mismatched pid:1001 vs pid:) MUST still be refused!
  await assert.rejects(
    () => tools.get("computer_act").handler({ action: "type_text", pid: 4242, text: "leak" }),
    /Refused type_text because the focused field \(tok-password\) is a secure\/password field/i,
  );
  assert.equal(readLog().filter((c) => c.name === "type_text").length, 0);
});

test("approval preview shows typed text with visible control characters and omits remember grant for type_text, set_value, and hotkey", async (t) => {
  const { ws, chat, bot, run, task } = makeWorkspace(t, { computerUse: true, approval: "ask" });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  await tools.get("computer_observe").handler({ pid: 4242 });
  async function denyWithPrompt(args) {
    let prompt;
    const deny = (request) => {
      prompt = request;
      ws.interactions.respond(request.id, { action: "deny" });
    };
    ws.events.once("request", deny);
    try {
      await assert.rejects(() => tools.get("computer_act").handler(args), /declined/i);
    } finally {
      ws.events.off("request", deny);
    }
    assert.equal(prompt?.kind, "permission", `${args.action} opens an approval prompt`);
    return prompt;
  }

  // type_text shows visible control chars (\n, \t, \x03) and omits remember grant.
  const longText = `hello\nworld\t\x03 ${"a".repeat(250)}`;
  const typePending = await denyWithPrompt({
    action: "type_text",
    pid: 4242,
    element_token: "tok-search",
    text: longText,
  });
  assert.match(typePending.preview, /hello\\nworld\\t\\x03/);
  assert.ok(typePending.preview.includes("…"), "long typed text is truncated in preview");
  assert.ok(!typePending.remember, "type_text must NOT offer 'Allow computer actions in this chat' remember grant");

  // set_value also shows typed text and omits remember grant.
  const setPending = await denyWithPrompt({
    action: "set_value",
    pid: 4242,
    element_token: "tok-search",
    text: "line1\r\nline2",
  });
  assert.match(setPending.preview, /line1\\r\\nline2/);
  assert.ok(!setPending.remember, "set_value must NOT offer remember grant");

  // hotkey omits remember grant.
  const hotkeyPending = await denyWithPrompt({
    action: "hotkey",
    element_token: "tok-search",
    pid: 4242,
    keys: ["cmd", "v"],
  });
  assert.ok(!hotkeyPending.remember, "hotkey must NOT offer remember grant");

  // click still offers remember grant.
  const clickPending = await denyWithPrompt({
    action: "click",
    pid: 4242,
    element_token: "tok-submit",
  });
  assert.ok(clickPending.remember, "click keeps remember grant");
});

test("request timeout stops hung driver and respawns a fresh process on the next call", async (t) => {
  const hangOnceFile = join(tmpdir(), `botkins-cua-hang-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  t.after(() => rmSync(hangOnceFile, { force: true }));

  const { ws, chat, bot, run, task } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
    timeoutMs: 150,
    env: { FAKE_CUA_HANG_ONCE_FILE: hangOnceFile },
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // First call hangs and times out -> stops the hung driver.
  await assert.rejects(() => tools.get("computer_apps").handler({}), /timed out/i);
  assert.equal(ws.computerUse.client.isRunning(), false, "hung driver must be stopped on timeout");
  const hungPid = Number(readFileSync(hangOnceFile, "utf8").trim());
  assert.ok(hungPid > 0);

  // Next call respawns a brand-new driver process and succeeds!
  const res = JSON.parse(await tools.get("computer_apps").handler({}));
  assert.equal(res.apps.length, 2);
  assert.notEqual(res.driver_pid, hungPid, "fresh driver process must be spawned after timeout");
});

test("stopping the turn aborts an in-flight computer_apps call via the turn signal", async (t) => {
  const { ws, chat, bot, run, task } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
    timeoutMs: 10_000,
    env: { FAKE_CUA_HANG_ALWAYS: "1" },
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  const pending = tools.get("computer_apps").handler({});
  setTimeout(() => {
    task.stopped = true;
  }, 50);
  await assert.rejects(() => pending, /aborted/i);
});

test("JSON-RPC client replies -32601 to server-initiated requests with colliding IDs without resolving pending calls", async (t) => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
    env: { FAKE_CUA_COLLIDING_SERVER_REQ: "1" },
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  const res = JSON.parse(await tools.get("computer_apps").handler({}));
  assert.equal(res.apps.length, 2);
  assert.equal(res.apps[0].pid, 4242);

  // Give the fake driver a moment to log the client's -32601 reply.
  await new Promise((r) => setTimeout(r, 30));
  const replies = readLog().filter((e) => e.client_reply);
  assert.ok(replies.length >= 1, "client replied to server-initiated request");
  assert.equal(replies[0].client_reply.error?.code, -32601);
});

test("tree_markdown AT-SPI password text, rotating snapshot_id tokens, integer window_id, and set_value value arg", async (t) => {
  const mutateFile = join(tmpdir(), `botkins-cua-md-mutate-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  t.after(() => rmSync(mutateFile, { force: true }));

  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
    env: {
      FAKE_CUA_TREE_MARKDOWN: "1",
      FAKE_CUA_MUTATE_SECURE_FILE: mutateFile,
    },
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // 1. Observe a tree_markdown window (cua-driver v0.63.2 AT-SPI format).
  const obs = JSON.parse(await tools.get("computer_observe").handler({ pid: 4242, window_id: "23068674" }));
  assert.equal(obs.snapshot_id, "s00000001");
  assert.equal(obs.window_id, 23068674);

  // 2. type_text and set_value on email entry rebind across rotating snapshot_id and pass value + integer window_id.
  const typed = JSON.parse(await tools.get("computer_act").handler({
    action: "type_text",
    pid: 4242,
    window_id: "23068674",
    element_token: "s00000001:54",
    text: "colt@example.com",
  }));
  assert.equal(typed.ok, true);
  assert.match(typed.element_token, /^s\d+:54$/);
  assert.notEqual(typed.element_token, "s00000001:54");

  const setRes = JSON.parse(await tools.get("computer_act").handler({
    action: "set_value",
    pid: 4242,
    window_id: "23068674",
    element_token: "s00000001:54",
    text: "colt@example.com",
  }));
  assert.equal(setRes.ok, true);
  assert.match(setRes.element_token, /^s\d+:54$/);
  assert.notEqual(setRes.element_token, typed.element_token);

  // 3. Subsequent click using the original observed token rebinds cleanly to the latest snapshot.
  const clicked = JSON.parse(await tools.get("computer_act").handler({
    action: "click",
    pid: 4242,
    window_id: "23068674",
    element_token: "s00000001:60",
  }));
  assert.equal(clicked.ok, true);
  assert.match(clicked.element_token, /^s\d+:60$/);
  assert.notEqual(clicked.element_token.split(":")[0], setRes.element_token.split(":")[0], "click must use a fresh snapshot too");

  // 4. AT-SPI "password text" role is recognized as secure: computer_act type_text refuses before approval.
  await assert.rejects(
    () => tools.get("computer_act").handler({
      action: "type_text",
      pid: 4242,
      window_id: "23068674",
      element_token: "s00000001:57",
      text: "should-not-type",
    }),
    /request_secure_input.*native_fill/i,
  );

  // 5. request_secure_input native_fill accepts AT-SPI "password text" and fills via rebound token + value arg.
  const secretValue = "AtSpiSecret!42";
  ws.events.once("request", (req) => {
    assert.equal(req.kind, "secure");
    ws.interactions.respond(req.id, { action: "accept", content: { password: secretValue } });
  });
  const reqRes = JSON.parse(await tools.get("request_secure_input").handler({
    title: "Enter LinkedIn password",
    operation: "native_fill",
    target: { pid: 4242, window_id: "23068674", element_token: "s00000001:57" },
    fields: [{ key: "password", label: "Password", kind: "password" }],
  }));
  assert.ok(reqRes.handles?.password);

  const useRes = JSON.parse(await tools.get("use_secure_input").handler({ handles: reqRes.handles }));
  assert.equal(useRes.applied, true);
  assert.ok(!JSON.stringify(useRes).includes(secretValue));

  const log = readLog();
  const setCalls = log.filter((e) => e.name === "set_value");
  assert.equal(setCalls.length, 2);
  assert.equal(setCalls[0].args.value, "colt@example.com");
  assert.equal(setCalls[0].args.text, undefined);
  assert.strictEqual(setCalls[0].args.window_id, 23068674);
  assert.equal(setCalls[1].args.value, secretValue);
  assert.strictEqual(setCalls[1].args.window_id, 23068674);

  // 6. TOCTOU: if node [57] mutates from "password text" to plain "entry" before use_secure_input, fail closed.
  ws.events.once("request", (req) => {
    ws.interactions.respond(req.id, { action: "accept", content: { password: "MustNotFill!99" } });
  });
  const req2 = JSON.parse(await tools.get("request_secure_input").handler({
    title: "Enter LinkedIn password again",
    operation: "native_fill",
    target: { pid: 4242, window_id: "23068674", element_token: "s00000001:57" },
    fields: [{ key: "password", label: "Password", kind: "password" }],
  }));
  writeFileSync(mutateFile, "1");
  await assert.rejects(
    () => tools.get("use_secure_input").handler({ handles: req2.handles }),
    /no longer a secure\/password field/i,
  );
});

test("strict cua-driver v0.63.2 schema compliance for computer_desktop, computer_apps, scroll, drag, and allow_fallback", async (t) => {
  const screenHost = new Screen({
    mode: () => "view",
    platform: "linux",
    dirs: [],
    adapter: () => ({
      displays: async () => [{ id: "main", label: "Main", width: 1440, height: 900, primary: true }],
      capture: async () => ({ jpeg: TINY_JPEG, width: 1, height: 1 }),
      input: async () => {},
    }),
  });
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
    screenHost,
    env: { FAKE_CUA_STRICT_SCHEMA: "1" },
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // 1. A live viewer can see a frame without the model receiving pixels.
  await screenHost.frame("phone-1", { display: "main", wait: false });
  const desktopDefault = JSON.parse(await tools.get("computer_desktop").handler({}));
  assert.equal(desktopDefault.screenshot, undefined);
  assert.equal(desktopDefault.windows.length, 1);
  const frame = await screenHost.frame("phone-1", { display: "main", wait: false });
  assert.ok(frame.jpeg && frame.jpeg.length > 10);
  assert.equal(frame.activity.action, "desktop");

  // 2. computer_desktop with include_screenshot: true returns screenshot pixels while still sending {}.
  const desktopWithShot = JSON.parse(await tools.get("computer_desktop").handler({ include_screenshot: true }));
  assert.equal(desktopWithShot.screenshot.mimeType, "image/jpeg");
  assert.ok(desktopWithShot.screenshot.data.length > 10);

  // 3. computer_apps filters background apps client-side without sending include_background to cua-driver.
  const fgApps = JSON.parse(await tools.get("computer_apps").handler({}));
  assert.equal(fgApps.apps.length, 2);
  assert.ok(fgApps.apps.every((app) => Array.isArray(app.windows) && app.windows.some((w) => w.visible !== false)));
  const allApps = JSON.parse(await tools.get("computer_apps").handler({ include_background: true }));
  assert.equal(allApps.apps.length, 7);
  assert.ok(allApps.apps.some((app) => app.name === "HelperDaemon"));

  // 4. computer_act maps scroll deltas to direction/amount, maps drag x/y to from_x/from_y, and strips allow_fallback.
  const scrollRes = JSON.parse(
    await tools.get("computer_act").handler({
      action: "scroll",
      pid: 4242,
      window_id: "1001",
      delta_y: -5,
      allow_fallback: true,
    }),
  );
  assert.equal(scrollRes.ok, true);

  const dragRes = JSON.parse(
    await tools.get("computer_act").handler({
      action: "drag",
      pid: 4242,
      window_id: "1001",
      x: 10,
      y: 20,
      to_x: 100,
      to_y: 200,
      allow_fallback: true,
    }),
  );
  assert.equal(dragRes.ok, true);

  const clickRes = JSON.parse(
    await tools.get("computer_act").handler({
      action: "click",
      pid: 4242,
      x: 50,
      y: 60,
      allow_fallback: true,
    }),
  );
  assert.equal(clickRes.ok, true);

  const log = readLog();
  const desktopCalls = log.filter((entry) => entry.name === "get_desktop_state");
  assert.equal(desktopCalls.length, 2);
  assert.deepEqual(desktopCalls[0].args, {});
  assert.deepEqual(desktopCalls[1].args, {});

  const listAppCalls = log.filter((entry) => entry.name === "list_apps");
  assert.equal(listAppCalls.length, 2);
  assert.deepEqual(listAppCalls[0].args, {});
  assert.deepEqual(listAppCalls[1].args, {});

  const scrollCall = log.find((entry) => entry.name === "scroll");
  assert.equal(scrollCall.args.direction, "up");
  assert.equal(scrollCall.args.amount, 5);
  assert.equal(scrollCall.args.delta_y, undefined);
  assert.equal(scrollCall.args.allow_fallback, undefined);

  const dragCall = log.find((entry) => entry.name === "drag");
  assert.equal(dragCall.args.from_x, 10);
  assert.equal(dragCall.args.from_y, 20);
  assert.equal(dragCall.args.to_x, 100);
  assert.equal(dragCall.args.to_y, 200);
  assert.equal(dragCall.args.x, undefined);
  assert.equal(dragCall.args.y, undefined);
  assert.equal(dragCall.args.allow_fallback, undefined);

  const clickCall = log.find((entry) => entry.name === "click");
  assert.equal(clickCall.args.allow_fallback, undefined);
});

test("secureSetValue falls back to foreground delivery on AT-SPI background rejection, re-verifies target, and scrubs secrets", async (t) => {
  const mutateFile = join(tmpdir(), `botkins-cua-fg-mutate-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  t.after(() => rmSync(mutateFile, { force: true }));

  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
    env: {
      FAKE_CUA_TREE_MARKDOWN: "1",
      FAKE_CUA_REJECT_BG_SET_VALUE: "1",
      FAKE_CUA_MUTATE_SECURE_FILE: mutateFile,
    },
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));
  const frames = [];
  ws.events.on("computer_use_activity", (ev) => frames.push(ev));

  await tools.get("computer_observe").handler({ pid: 4242, window_id: "23068674" });
  const secretValue = "AtSpiFallbackSecret!88";

  // 1. Background set_value fails with "background delivery not supported" -> re-verifies + falls back to foreground.
  const res = await ws.computerUse.secureSetValue(
    { pid: 4242, window_id: "23068674", element_token: "s00000001:57", value: secretValue },
    { botId: bot.id, botName: bot.name },
  );
  assert.equal(res.applied, true);
  assert.equal(res.deliveryMode, "foreground");
  assert.ok(!JSON.stringify(res).includes(secretValue));

  const setCalls = readLog().filter((e) => e.name === "set_value");
  assert.equal(setCalls.length, 2, "must try background first, then foreground fallback");
  assert.equal(setCalls[0].args.delivery_mode, "background");
  assert.equal(setCalls[1].args.delivery_mode, "foreground");
  assert.equal(setCalls[1].args.allow_fallback, undefined, "must not forward unsupported allow_fallback arg to cua-driver v0.63.2");
  assert.equal(setCalls[1].args.value, secretValue);
  assert.notEqual(setCalls[0].args.element_token, setCalls[1].args.element_token, "re-verifies and rotates snapshot_id before foreground retry");
  assert.ok(frames.every((f) => f.frame == null), "secureSetValue must never emit screenshot frames");
  assert.ok(!JSON.stringify(frames).includes(secretValue));

  // 2. allowForegroundFallback: false refuses foreground fallback.
  await assert.rejects(
    () => ws.computerUse.secureSetValue(
      { pid: 4242, window_id: "23068674", element_token: "s00000001:57", value: secretValue, allowForegroundFallback: false },
      { botId: bot.id, botName: bot.name },
    ),
    /background delivery not supported/i,
  );

  // 3. If foreground fallback fails and driver echoes the secret, the error message scrubs the secret.
  const { ws: wsErr, chat: chatErr, bot: botErr, run: runErr, task: taskErr } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
    env: {
      FAKE_CUA_TREE_MARKDOWN: "1",
      FAKE_CUA_REJECT_BG_SET_VALUE: "1",
      FAKE_CUA_FAIL_FG_WITH_SECRET: "1",
    },
  });
  const errTools = new Map(wsErr.sessionTools(botErr, chatErr, runErr, taskErr).map((tool) => [tool.name, tool]));
  await errTools.get("computer_observe").handler({ pid: 4242, window_id: "23068674" });
  const leakCanary = "NEVER_LEAK_THIS_PW_9182";
  await assert.rejects(
    () => wsErr.computerUse.secureSetValue(
      { pid: 4242, window_id: "23068674", element_token: "s00000001:57", value: leakCanary },
      { botId: botErr.id, botName: botErr.name },
    ),
    (err) => {
      const msg = String(err?.message || err);
      assert.ok(!msg.includes(leakCanary), "thrown error must scrub secret value");
      assert.match(msg, /\[REDACTED\]/);
      return true;
    },
  );
});

test("a driver that lists windows apart from the apps is asked for them, and an app's front window is read when none is named", async (t) => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, { computerUse: true, approval: "all", env: { FAKE_CUA_APART: "1" } });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));
  const { apps, omittedBackground } = JSON.parse(await tools.get("computer_apps").handler({}));
  // The front window first, and neither a menu nor the mark that something records the screen.
  assert.deepEqual(apps.map((app) => [app.name, app.windows.map((window) => window.window_id)]), [["Safari", [1005, 1001]], ["Notes", [1002]]]);
  assert.ok(omittedBackground > 0);
  assert.equal(JSON.parse(await tools.get("computer_observe").handler({ pid: 4242 })).window_id, 1005);
  assert.equal(JSON.parse(await tools.get("computer_observe").handler({ pid: 4242, window_id: "1001" })).window_id, 1001);
  assert.deepEqual(readLog().filter((call) => call.name === "get_window_state").map((call) => call.args.window_id), [1005, 1001]);
});

test("a key that moved is pressed where it is now, and one of several that are alike only where nothing moved", async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), "botkins-tree-")), "rows");
  const keys = ["AXScrollArea [id=StandardInputView;value:5 actions=[press]]", ...[["7", "Seven"], ["Multiply", "Multiply"], ["1", "One"]].map(([label, id]) => `AXButton (${label}) [id=${id} actions=[press]]`), "AXButton [actions=[press]]", "AXButton [actions=[press]]"];
  const show = (rows) => writeFileSync(file, rows.join("\n"));
  show(['AXWindow "Calculator" [id=main]', "AXScrollArea [id=StandardResultView actions=[press]]", ...keys]);
  const { ws, readLog } = makeWorkspace(t, { computerUse: true, approval: "all", env: { FAKE_CUA_TREE_FILE: file } });
  const cu = ws.computerUse;
  const press = async (token) => { const args = await cu.preflightAct({ pid: 4242, action: "click", element_token: token }); return cu.act(args); };
  const pressed = () => readLog().filter((call) => call.name === "click").map((call) => Number(call.args.element_token.split(":")[1]));
  let { snapshot_id: seen } = await cu.observe({ pid: 4242 });
  // The first digit takes the line of the last calculation away: every key moves up by one.
  show(['AXWindow "Calculator" [id=main]', ...keys]);
  await press(`${seen}:3`);
  await press(`${seen}:5`);
  assert.deepEqual(pressed(), [2, 4], "7 and 1, where they are now");
  await assert.rejects(press(`${seen}:6`), "nothing tells the two buttons without a name apart");
  // A list with the same button in each row.
  const list = (rows) => show(['AXWindow "List" [id=main]', ...Array.from({ length: rows }, () => ["AXStaticText (A row) [actions=[press]]", "AXButton (Delete) [actions=[press]]"]).flat()]);
  list(3);
  ({ snapshot_id: seen } = await cu.observe({ pid: 4242 }));
  await press(`${seen}:4`);
  assert.deepEqual(pressed(), [2, 4, 4], "nothing moved");
  list(4);
  await assert.rejects(press(`${seen}:4`), "another row's button is where this one was");
  // Of two rows the first goes away: the one button that is left is the other row's, however unique it is now.
  list(2);
  ({ snapshot_id: seen } = await cu.observe({ pid: 4242 }));
  const approved = await cu.preflightAct({ pid: 4242, action: "click", element_token: `${seen}:2` });
  list(1);
  await assert.rejects(press(`${seen}:2`), "looked at with two rows, clicked with one");
  await assert.rejects(cu.act(approved), "approved with two rows, clicked with one");
  assert.equal(pressed().length, 3);
});

test("computer_apps filters windowless daemons host-side, supports query and deterministic limit, and returns compact metadata", async (t) => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, {
    computerUse: true,
    approval: "all",
    env: { FAKE_CUA_EXTRA_APPS: "60" },
  });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // Default: visible windowed apps only, capped at limit 50, active app first, processes stripped.
  const defRes = JSON.parse(await tools.get("computer_apps").handler({}));
  assert.equal(defRes.apps.length, 50);
  assert.equal(defRes.totalCount, 62);
  assert.equal(defRes.omittedBackground, 5);
  assert.equal(defRes.processes, undefined);
  assert.equal(defRes.apps[0].name, "Safari");
  assert.equal(defRes.apps[1].name, "ExtraApp-001");
  assert.ok(!defRes.apps.some((a) => ["systemd", "kthreadd", "HiddenAgent", "HelperDaemon", "About Xfce"].includes(a.name)));

  // Driver list_apps must be called with {} (no unsupported include_background param).
  const listCalls = readLog().filter((c) => c.name === "list_apps");
  assert.deepEqual(listCalls[0].args, {});

  // Query matches app name, bundle_id, or window title/app_name (case-insensitive) within visible apps.
  const titleQuery = JSON.parse(await tools.get("computer_apps").handler({ query: "SIGN IN" }));
  assert.equal(titleQuery.apps.length, 1);
  assert.equal(titleQuery.apps[0].name, "Safari");
  assert.equal(titleQuery.totalCount, 1);
  assert.equal(titleQuery.omittedBackground, 5);

  const bundleQuery = JSON.parse(await tools.get("computer_apps").handler({ query: "com.apple.safari" }));
  assert.equal(bundleQuery.apps.length, 1);
  assert.equal(bundleQuery.apps[0].name, "Safari");

  const linuxFiltered = filterComputerApps(
    {
      apps: [
        {
          pid: 7001,
          name: "Panel",
          bundle_id: "xfce4",
          windows: [{ window_id: 2001, title: "Top Bar", app_name: "Xfce4-panel", visible: true }],
        },
        {
          pid: 7002,
          name: "Browser",
          bundle_id: "chromium",
          windows: [{ window_id: 2002, title: "New Tab", app_name: "Chromium-browser", visible: true }],
        },
      ],
    },
    { query: "xfce4-panel" },
  );
  assert.equal(linuxFiltered.apps.length, 1);
  assert.equal(linuxFiltered.apps[0].pid, 7001);

  const linuxBundle = filterComputerApps(
    {
      apps: [
        {
          pid: 7001,
          name: "Panel",
          bundle_id: "xfce4",
          windows: [{ window_id: 2001, title: "Top Bar", app_name: "Xfce4-panel", visible: true }],
        },
        {
          pid: 7002,
          name: "Browser",
          bundle_id: "chromium",
          windows: [{ window_id: 2002, title: "New Tab", app_name: "Chromium-browser", visible: true }],
        },
      ],
    },
    { query: "CHROMIUM" },
  );
  assert.equal(linuxBundle.apps.length, 1);
  assert.equal(linuxBundle.apps[0].pid, 7002);

  const nameQuery = JSON.parse(await tools.get("computer_apps").handler({ query: "extraapp-01", limit: 3 }));
  assert.equal(nameQuery.apps.length, 3);
  assert.equal(nameQuery.totalCount, 10);
  assert.deepEqual(nameQuery.apps.map((a) => a.name), ["ExtraApp-010", "ExtraApp-011", "ExtraApp-012"]);

  // include_background: true surfaces daemons and sets omittedBackground to 0 while still calling list_apps with {}.
  const bgQuery = JSON.parse(await tools.get("computer_apps").handler({ include_background: true, query: "systemd" }));
  assert.equal(bgQuery.apps.length, 1);
  assert.equal(bgQuery.apps[0].name, "systemd");
  assert.equal(bgQuery.totalCount, 1);
  assert.equal(bgQuery.omittedBackground, 0);
  assert.deepEqual(readLog().filter((c) => c.name === "list_apps").at(-1).args, {});

  // Invalid limit rejected cleanly.
  await assert.rejects(() => tools.get("computer_apps").handler({ limit: 0 }), /limit must be an integer/i);
  await assert.rejects(() => tools.get("computer_apps").handler({ limit: 501 }), /limit must be an integer/i);
});

test("fake-cua-driver enforces strict cua-driver v0.63.2 schemas and ComputerUse conforms on desktop, scroll, and drag", async (t) => {
  const { ws, chat, bot, run, task, readLog } = makeWorkspace(t, { computerUse: true, approval: "all" });
  const tools = new Map(ws.sessionTools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // The driver always screenshots on get_desktop_state, so use window metadata when nobody is watching.
  const deskDefault = JSON.parse(await tools.get("computer_desktop").handler({}));
  assert.equal(deskDefault.screenshot, undefined);
  assert.deepEqual(deskDefault.windows.map(w => w.window_id), [1001, 1002]);
  assert.equal(readLog().some(c => c.name === "get_desktop_state"), false);

  const deskShot = JSON.parse(await tools.get("computer_desktop").handler({ include_screenshot: true }));
  assert.equal(deskShot.screenshot.mimeType, "image/jpeg");
  assert.deepEqual(readLog().find(c => c.name === "get_desktop_state").args, {});
  assert.ok(deskShot.screenshot.data.length > 10);

  // scroll translates delta_x/delta_y -> direction + amount; drag translates x/y -> from_x/from_y; allow_fallback is omitted.
  const scrollRes = JSON.parse(
    await tools.get("computer_act").handler({ action: "scroll", pid: 4242, delta_y: -5, allow_fallback: true }),
  );
  assert.equal(scrollRes.ok, true);
  const scrollLog = readLog().find((c) => c.name === "scroll");
  assert.equal(scrollLog.args.direction, "up");
  assert.equal(scrollLog.args.amount, 5);
  assert.equal(scrollLog.args.delta_y, undefined);
  assert.equal(scrollLog.args.allow_fallback, undefined);

  const dragRes = JSON.parse(
    await tools.get("computer_act").handler({ action: "drag", pid: 4242, x: 10, y: 20, to_x: 100, to_y: 200 }),
  );
  assert.equal(dragRes.ok, true);
  const dragLog = readLog().find((c) => c.name === "drag");
  assert.equal(dragLog.args.from_x, 10);
  assert.equal(dragLog.args.from_y, 20);
  assert.equal(dragLog.args.to_x, 100);
  assert.equal(dragLog.args.to_y, 200);
  assert.equal(dragLog.args.x, undefined);

  // Strict schema guardrails reject invalid v0.63.2 driver params immediately.
  await assert.rejects(
    () => ws.computerUse.client.callTool("get_desktop_state", { include_screenshot: true }),
    /unknown argument include_screenshot/i,
  );
  await assert.rejects(
    () => ws.computerUse.client.callTool("list_apps", { include_background: true }),
    /unknown argument include_background/i,
  );
  await assert.rejects(
    () => ws.computerUse.client.callTool("set_value", { pid: 4242, value: "x", allow_fallback: true }),
    /unknown argument allow_fallback/i,
  );
  await assert.rejects(
    () => ws.computerUse.client.callTool("get_window_state", { pid: 4242, window_id: "win-1" }),
    /expected u64/i,
  );

  // Polished tool descriptions cover token rules, delivery modes, and native_fill guidance.
  assert.match(tools.get("computer_apps").description, /omittedBackground/);
  assert.equal(tools.get("computer_apps").parameters.properties.query.type, "string");
  assert.equal(tools.get("computer_apps").parameters.properties.limit.type, "integer");
  assert.match(tools.get("computer_observe").description, /element_token/);
  assert.match(tools.get("computer_act").description, /use_credential.*native_fill/);
  assert.match(tools.get("computer_act").description, /escalation\.suggested/);
  assert.match(tools.get("computer_desktop").description, /get_desktop_state/);
});

test("macOS status reads Botkins' own grants and never runs the standalone app's permission commands", async (t) => {
  const { ComputerUse } = await import("../desktop/computer-use.mjs");
  const execCalls = [];
  let stopped = 0;
  const cu = new ComputerUse(
    { state: { settings: { computerUse: true } } },
    {
      platform: "darwin",
      resolveBinary: () => ({ path: "/fake/cua-driver", source: "electron-resources", version: "0.73.0" }),
      client: { stop: () => stopped++, close: () => {}, callTool: async () => assert.fail("a window is there, so the driver is not asked") },
      exec: async (...args) => (execCalls.push(args), { code: 0, stdout: "{}" }),
      screenAdapter: () => ({ granted: () => ({ accessibility: true, screenRecording: true }), request: async () => {} }),
    },
  );
  t.after(() => cu.close());
  const status = await cu.status();
  assert.equal(status.version, "0.73.0", "the version comes from the staged manifest");
  assert.equal(status.ready, true);
  assert.equal(status.checkedWith, "electron");
  await cu.requestPermission("accessibility");
  assert.equal(stopped, 1, "a permission change restarts the embedded driver so it picks up the new grants");
  assert.deepEqual(execCalls, [], "no `cua-driver permissions` command: it would open /Applications/CuaDriver.app");
});
