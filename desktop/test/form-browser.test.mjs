import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";

import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";
import { BrowserRouter } from "../desktop/browser/router.mjs";
import { Credentials } from "../desktop/link/credentials.mjs";
import { CredentialGrants } from "../desktop/credential-grants.mjs";
import { SecureInputs, performSecureUse } from "../desktop/secure-input.mjs";
import { headlessHost } from "../desktop/host/headless.mjs";
import { createRuntime } from "../desktop/runtime.mjs";
import { seedBots } from "./starter.mjs";

test("headlessHost retires formBrowser and enables nativeBrowser by default on Linux X11 hosts while keeping non-X11 opt-in", async (t) => {
  const dirX11 = mkdtempSync(join(tmpdir(), "botkins-x11-host-"));
  const dirNoX11 = mkdtempSync(join(tmpdir(), "botkins-nox11-host-"));
  t.after(() => {
    rmSync(dirX11, { recursive: true, force: true });
    rmSync(dirNoX11, { recursive: true, force: true });
  });

  const x11Host = headlessHost({ version: "1.0.0", platform: "linux", env: { ...process.env, DISPLAY: ":99" } });
  assert.equal("formBrowser" in x11Host, false, "formBrowser must be retired from headlessHost");
  assert.deepEqual(x11Host.displayStatus(), { available: true, kind: "x11" });

  seedBots(dirX11);
  const rtX11 = await createRuntime({ host: x11Host, dataDir: dirX11, trial: true, link: { port: 0, announce: false } });
  t.after(() => rtX11.stop());
  assert.equal(rtX11.workspace.state.settings.nativeBrowser, true, "Linux X11 terminal host enables nativeBrowser by default");

  const chat = rtX11.workspace.chat(rtX11.workspace.createChat("pip"));
  const task = {};
  rtX11.workspace.active.set(chat.id, task);
  const toolNames = rtX11.workspace.sessionTools(rtX11.workspace.bot("pip"), chat, { id: "r1" }, task).map((tool) => tool.name);
  assert.ok(!toolNames.includes("browser_form"), "browser_form must never be exposed in sessionTools");
  assert.ok(toolNames.includes("browser_open"), "unified browser_* tools are available when nativeBrowser is enabled");
  assert.ok(toolNames.includes("use_credential"));

  const envNoDisplay = { ...process.env };
  delete envNoDisplay.DISPLAY;
  const macHost = headlessHost({ version: "1.0.0", platform: "darwin", env: envNoDisplay });
  seedBots(dirNoX11);
  const rtMac = await createRuntime({ host: macHost, dataDir: dirNoX11, trial: true, link: { port: 0, announce: false } });
  t.after(() => rtMac.stop());
  assert.equal(rtMac.workspace.state.settings.nativeBrowser, false, "macOS/non-X11 hosts keep nativeBrowser opt-in");
});

const chromeBin = findChromiumExecutable();

test(
  "unified NativeBrowserEngine + use_credential(page_fill): fail-closed auto-mapping (single-screen, 2-step, TOTP, masquerading password, ambiguous inputs)",
  { skip: !chromeBin ? "Chromium or Google Chrome is not installed" : false, timeout: 45_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "botkins-unified-automap-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
        "-days",
        "1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );

    const receipts = [];
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      const path = (req.url || "/").split("?")[0];
      if (path === "/receipt" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        receipts.push(JSON.parse(body || "{}"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (path === "/single") {
        res.end(`<!doctype html><html><body>
          <form id="f">
            <input id="u" name="email" type="email" autocomplete="username">
            <input id="p" name="password" type="password" autocomplete="current-password">
            <button id="go" type="submit">Sign in</button>
          </form>
          <script>
            document.getElementById('f').addEventListener('submit', (e) => {
              e.preventDefault();
              fetch('/receipt', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  page: 'single',
                  u: document.getElementById('u').value,
                  p: document.getElementById('p').value,
                }),
              });
            });
          </script>
        </body></html>`);
        return;
      }
      if (path === "/two-step") {
        res.end(`<!doctype html><html><body>
          <div id="s1">
            <input id="email" name="identifier" type="email" autocomplete="username">
            <button id="next" type="button">Continue</button>
          </div>
          <div id="s2" style="display:none">
            <input id="pw" name="passwd" type="password" autocomplete="current-password">
            <button id="finish" type="button">Sign in</button>
          </div>
          <script>
            document.getElementById('next').addEventListener('click', () => {
              document.getElementById('s1').style.display = 'none';
              document.getElementById('s2').style.display = 'block';
            });
            document.getElementById('finish').addEventListener('click', () => {
              fetch('/receipt', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  page: 'two-step',
                  u: document.getElementById('email').value,
                  p: document.getElementById('pw').value,
                }),
              });
            });
          </script>
        </body></html>`);
        return;
      }
      if (path === "/totp") {
        res.end(`<!doctype html><html><body>
          <input id="otp" name="verification_code" type="text" autocomplete="one-time-code">
          <button id="verify" type="button">Verify</button>
          <script>
            document.getElementById('verify').addEventListener('click', () => {
              fetch('/receipt', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  page: 'totp',
                  code: document.getElementById('otp').value,
                }),
              });
            });
          </script>
        </body></html>`);
        return;
      }
      if (path === "/masquerade") {
        res.end(`<!doctype html><html><body>
          <input id="email" name="email" type="email" autocomplete="username">
          <input id="fake-pw" name="password" type="text" autocomplete="current-password">
        </body></html>`);
        return;
      }
      if (path === "/ambiguous") {
        res.end(`<!doctype html><html><body>
          <input id="email1" name="primary_email" type="email" autocomplete="username">
          <input id="email2" name="recovery_email" type="email" autocomplete="username">
          <input id="pw1" name="password" type="password">
        </body></html>`);
        return;
      }
      res.end("<!doctype html><html><body>ok</body></html>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `https://127.0.0.1:${server.address().port}`;
    t.after(() => {
      server.closeAllConnections?.();
      server.close();
    });

    const engine = new NativeBrowserEngine({
      executable: chromeBin,
      allowPrivate: true,
      persist: false,
      displayMode: "headless",
      dataDir: dir,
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
      dir: join(dir, "vault"),
      protect: (s) => Buffer.from(String(s), "utf8").toString("base64"),
      reveal: (s) => Buffer.from(String(s), "base64").toString("utf8"),
    });
    const grants = new CredentialGrants({ file: join(dir, "grants.json") });
    const secretPw = "UnifiedAutoMap!7711";
    const credId = await creds.save({
      name: "Unified Test Login",
      kind: "login",
      username: "colt@unified.test",
      website: origin,
      value: secretPw,
      totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
    });

    const chat = { id: "chat-unified-am" };
    const bot = { id: "glory", name: "Glory" };
    const run = { id: "run-unified-am" };
    const task = { id: "task-unified-am", stopped: false, ended: false };
    const fakeWs = {
      closing: false,
      active: new Map([[chat.id, task]]),
      accessForTurn: () => ({ member: false }),
      peopleOf: () => ({ invited: [] }),
      interactions: {
        request: async (_chat, _task, card) => {
          assert.ok(!JSON.stringify(card).includes(secretPw), "approval card must never contain secret");
          return { action: "approve" };
        },
      },
    };
    const secureInputs = new SecureInputs(fakeWs, performSecureUse, {
      credentials: () => creds,
      credentialGrants: grants,
      browserTools: router,
      savedLogins: (_chatId, o, opts) => creds.findForSite({ url: opts?.url ?? o, query: opts?.query }),
    });
    const tools = new Map(secureInputs.tools(bot, chat, run, task).map((x) => [x.name, x.handler]));
    assert.equal(tools.has("browser_form"), false);
    const useCred = tools.get("use_credential");

    // 1. Single-screen login with fields omitted: fills email + password and submits cleanly.
    {
      const opened = await router.call("browser_open", { browser: "native", url: `${origin}/single` });
      const tabId = opened.id ?? opened.tabId;
      const res = JSON.parse(await useCred({
        credentialId: credId,
        operation: "page_fill",
        destination: `${origin}/single`,
        target: { browser: "native", tabId },
        submit: true,
      }));
      assert.equal(res.applied, true);
      assert.equal(res.submitted, true);
      assert.deepEqual(res.filled, ["username", "password"]);
      assert.ok(!JSON.stringify(res).includes(secretPw));
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(receipts.length, 1);
      assert.deepEqual(receipts[0], { page: "single", u: "colt@unified.test", p: secretPw });
      await router.call("browser_close_tab", { browser: "native", tabId });
    }

    // 2. 2-step email-only login with fields omitted: step 1 fills username + returns stepHint; step 2 fills password.
    {
      const opened = await router.call("browser_open", { browser: "native", url: `${origin}/two-step` });
      const tabId = opened.id ?? opened.tabId;
      const step1 = JSON.parse(await useCred({
        credentialId: credId,
        operation: "page_fill",
        destination: `${origin}/two-step`,
        target: { browser: "native", tabId },
      }));
      assert.equal(step1.applied, true);
      assert.deepEqual(step1.filled, ["username"]);
      assert.deepEqual(step1.missing, []);
      assert.equal(step1.stepHint, "No password input visible; submit/continue then fill password.");

      await router.call("browser_click", { browser: "native", tabId, selector: "#next" });

      const step2 = JSON.parse(await useCred({
        credentialId: credId,
        operation: "page_fill",
        destination: `${origin}/two-step`,
        target: { browser: "native", tabId },
        submit: true,
      }));
      assert.equal(step2.applied, true);
      assert.equal(step2.submitted, true);
      assert.deepEqual(step2.filled, ["password"]);
      assert.ok(!JSON.stringify(step2).includes(secretPw));
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(receipts.length, 2);
      assert.deepEqual(receipts[1], { page: "two-step", u: "colt@unified.test", p: secretPw });
      await router.call("browser_close_tab", { browser: "native", tabId });
    }

    // 3. TOTP auto-mapping to autocomplete="one-time-code".
    {
      const opened = await router.call("browser_open", { browser: "native", url: `${origin}/totp` });
      const tabId = opened.id ?? opened.tabId;
      const res = JSON.parse(await useCred({
        credentialId: credId,
        operation: "page_fill",
        destination: `${origin}/totp`,
        target: { browser: "native", tabId },
        totp: true,
        submit: true,
      }));
      assert.equal(res.applied, true);
      assert.deepEqual(res.filled, ["totp"]);
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(receipts.length, 3);
      assert.equal(receipts[2].page, "totp");
      assert.match(receipts[2].code, /^\d{6}$/);
      await router.call("browser_close_tab", { browser: "native", tabId });
    }

    // 4. Never writes a password into a masquerading non-password input (type="text" name="password").
    {
      const opened = await router.call("browser_open", { browser: "native", url: `${origin}/masquerade` });
      const tabId = opened.id ?? opened.tabId;
      await assert.rejects(
        () => useCred({
          credentialId: credId,
          operation: "page_fill",
          destination: `${origin}/masquerade`,
          target: { browser: "native", tabId },
        }),
        /only be filled into a password input/i,
      );
      const snap = await router.call("browser_snapshot", { browser: "native", tabId });
      assert.ok(!JSON.stringify(snap).includes(secretPw), "password must never be written into text input");
      await router.call("browser_close_tab", { browser: "native", tabId });
    }

    // 5. Ambiguous matching inputs (>1 username input) fail closed and return available fieldKeys without filling anything.
    {
      const opened = await router.call("browser_open", { browser: "native", url: `${origin}/ambiguous` });
      const tabId = opened.id ?? opened.tabId;
      const res = JSON.parse(await useCred({
        credentialId: credId,
        operation: "page_fill",
        destination: `${origin}/ambiguous`,
        target: { browser: "native", tabId },
      }));
      assert.equal(res.applied, false);
      assert.equal(res.ambiguous, true);
      assert.ok(Array.isArray(res.fieldKeys) && res.fieldKeys.length >= 2);
      assert.ok(res.fieldKeys.includes("primary_email"));
      assert.ok(res.fieldKeys.includes("recovery_email"));
      assert.ok(!JSON.stringify(res).includes(secretPw));
      await router.call("browser_close_tab", { browser: "native", tabId });
    }
  },
);
