// PR 2 extension unit & real-Chromium cross-origin integration tests for virtual card fill:
// - Exact 5-host cross-origin payment iframe allow-list + attack-vector refusals
// - Minimal per-frame secret delivery across split payment iframes (number/expiry/cvc/holder)
// - Combined and split expiry (<input> and <select>) + PR #446 card field kinds & redaction
// - Secret-tab payment lock persisting across MV3 service-worker restarts
// - Every other secure fill (runSecureFill) strictly stays on frameIds: [0]
// - Real headless Chromium integration test with a local merchant checkout page, an allow-listed
//   cross-origin fake card iframe, and a disallowed cross-origin card iframe that is refused.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BrowserController,
  TabLockRegistry,
  evaluateCardFillFrameUrl,
  isAllowedCardFillFrameUrl,
  isAllowedPaymentIframeHost,
  wipeAskSecrets,
} from "../src/browser-controller.mjs";
import { DRIVER_VERSION, createDomDriver } from "../src/dom-driver.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const extRoot = join(__dirname, "..");
const driverBundlePath = join(extRoot, "dist", "dom-driver.js");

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

test("payment iframe allow-list accepts processor hosts and rejects spoofed or insecure URLs", () => {
  const allowedHosts = [
    "js.stripe.com",
    "JS.STRIPE.COM",
    "checkoutshopper-live.adyen.com",
    "checkoutshopper-test.adyen.com",
    "checkoutshopper-live-us.adyen.com",
    "assets.braintreegateway.com",
    "checkout.shopifycs.com",
    "checkout.pci.shopifyinc.com",
    "web.squarecdn.com",
    "sandbox.web.squarecdn.com",
    "pci-connect.squarecdn.com",
  ];
  for (const host of allowedHosts) {
    assert.equal(isAllowedPaymentIframeHost(host), true, `expected host ${host} to be allowed`);
    assert.equal(
      isAllowedCardFillFrameUrl(`https://${host}/v3/card.html`, { isTopFrame: false }),
      true,
      `expected https://${host} iframe to be allowed`,
    );
  }

  const rejectedUrls = [
    // HTTP downgrade on allow-listed host
    "http://js.stripe.com/v3/card.html",
    "http://checkout.shopifycs.com/card.html",
    "https://checkout.pci.shopifyinc.com.example.org/card.html",
    "https://checkout.pci.shopifyinc.com:8443/card.html",
    // Non-443 port on allow-listed host
    "https://js.stripe.com:8443/v3/card.html",
    // Credentials in URL
    "https://user:pass@js.stripe.com/v3/card.html",
    // Spoofed suffixes / extra subdomains / bare apex
    "https://js.stripe.com.evil.example/card.html",
    "https://evil.js.stripe.com/card.html",
    "https://stripe.com/card.html",
    "https://checkout.stripe.com/card.html",
    "https://checkoutshopper-.adyen.com/card.html",
    "https://checkoutshopper-a.b.adyen.com/card.html",
    "https://evil-checkoutshopper-live.adyen.com/card.html",
    "https://braintreegateway.com/card.html",
    "https://evil.assets.braintreegateway.com/card.html",
    "https://shopifycs.com/card.html",
    "https://squarecdn.com/card.html",
    "https://squarecdn.com.evil.example/card.html",
    // Arbitrary merchant / tracker / non-http schemes
    "https://evil-iframe.example/card.html",
    "https://shop.example.com/nested-card.html",
    "javascript:alert(1)",
    "data:text/html,<input autocomplete=cc-number>",
    "about:blank",
  ];
  for (const url of rejectedUrls) {
    assert.equal(
      isAllowedCardFillFrameUrl(url, { isTopFrame: false, allowLocalHttp: true }),
      false,
      `expected subframe ${url} to be REFUSED`,
    );
  }

  // Top frame is allowed on HTTPS (and loopback HTTP only when allowLocalHttp is true)
  assert.equal(isAllowedCardFillFrameUrl("https://merchant.example/checkout", { isTopFrame: true }), true);
  assert.equal(isAllowedCardFillFrameUrl("http://merchant.example/checkout", { isTopFrame: true, allowLocalHttp: true }), false);
  assert.equal(isAllowedCardFillFrameUrl("http://127.0.0.1:4100/checkout", { isTopFrame: true, allowLocalHttp: false }), false);
  assert.equal(isAllowedCardFillFrameUrl("http://127.0.0.1:4100/checkout", { isTopFrame: true, allowLocalHttp: true }), true);

  // extraTestOrigins ONLY honors loopback origins, never arbitrary public origins
  const nonLoopbackVerdict = evaluateCardFillFrameUrl("https://evil.example/card", {
    isTopFrame: false,
    allowLocalHttp: true,
    extraTestOrigins: ["https://evil.example"],
  });
  assert.equal(nonLoopbackVerdict.allowed, false);
  const loopbackVerdict = evaluateCardFillFrameUrl("http://127.0.0.1:4555/card", {
    isTopFrame: false,
    allowLocalHttp: true,
    extraTestOrigins: ["http://127.0.0.1:4555"],
  });
  assert.equal(loopbackVerdict.allowed, true);
  assert.equal(loopbackVerdict.reason, "test_loopback_allowlist");
});

test("BrowserController delivers minimal per-frame card secrets across split allow-listed iframes, refuses non-allowlisted frames, locks tab across SW restart, and keeps runSecureFill on frameIds:[0]", async () => {
  const SECRET_PAN = "4242424242429876";
  const SECRET_CVC = "9876";
  const sessionStore = new Map();
  const callsByFrame = new Map();
  let submittedCount = 0;

  const fakeTab = {
    id: 77,
    windowId: 1,
    url: "https://shop.example.com/checkout",
    title: "Shop Checkout",
    status: "complete",
  };
  const fakeFrames = [
    { frameId: 0, url: "https://shop.example.com/checkout" },
    { frameId: 11, url: "https://js.stripe.com/v3/elements-inner-card-number.html" },
    { frameId: 12, url: "https://js.stripe.com/v3/elements-inner-card-expiry.html" },
    { frameId: 13, url: "https://js.stripe.com/v3/elements-inner-card-cvc.html" },
    { frameId: 99, url: "https://evil-phish.example/steal-card.html" },
  ];

  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    storage: {
      session: {
        get: async (key) => ({ [key]: sessionStore.get(key) }),
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v);
        },
        remove: async (key) => sessionStore.delete(key),
      },
    },
    tabs: {
      get: async (id) => (id === 77 ? fakeTab : null),
      query: async () => [fakeTab],
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
    webNavigation: {
      getAllFrames: async () => fakeFrames,
      onCommitted: { addListener: () => {}, removeListener: () => {} },
    },
    debugger: { onDetach: { addListener: () => {} } },
    scripting: {
      executeScript: async ({ target, args }) => {
        assert.notEqual(target.allFrames, true, "executeScript must NEVER use allFrames: true");
        const fids = target.frameIds || [0];
        assert.equal(fids.includes(99), false, "untrusted iframe 99 must NEVER be executed");
        const [action, payload] = args || [];
        const fid = fids[0];
        const clonedPayload = payload ? JSON.parse(JSON.stringify(payload)) : null;
        if (!callsByFrame.has(fid)) callsByFrame.set(fid, []);
        callsByFrame.get(fid).push({ action, payload: clonedPayload });

        if (action === "inspectCardFields") {
          const map = {
            0: ["cardholderName"],
            11: ["number"],
            12: ["expiry"],
            13: ["cvc"],
          };
          return [{ frameId: fid, result: { ok: true, isTopFrame: fid === 0, fields: map[fid] || [] } }];
        }
        if (action === "verifyCheckoutTotal") {
          return [{ frameId: fid, result: { ok: true, pageTotal: 3500, matches: payload.expectedAmount === 3500 } }];
        }
        if (action === "fillCardFields") {
          const filled = [];
          if (payload.card?.number) filled.push("number");
          if (payload.card?.expMonth && payload.card?.expYear) filled.push("expiry");
          if (payload.card?.cvc) filled.push("cvc");
          if (payload.card?.cardholderName) filled.push("cardholderName");
          return [
            {
              frameId: fid,
              result: {
                ok: true,
                filled: filled.length > 0,
                filledFields: filled,
                docToken: fid === 0 ? "doc-tok-card-77" : `doc-tok-${fid}`,
                secretActive: true,
              },
            },
          ];
        }
        if (action === "submitCheckoutVerified") {
          submittedCount += 1;
          return [{ frameId: fid, result: { ok: true, submitted: true, pageTotal: 3500 } }];
        }
        if (action === "secretStatus") {
          return [{ frameId: fid, result: { ok: true, docToken: "doc-tok-card-77", hasSensitiveFill: true } }];
        }
        if (action === "secureFill") {
          return [{ frameId: fid, result: { ok: true, filled: ["username"], missing: [], docToken: "doc-tok-sec", secretActive: true } }];
        }
        return [{ frameId: fid, result: { ok: true } }];
      },
    },
  };

  try {
    const controller = new BrowserController({
      getSettings: async () => ({ enabled: true, mode: "all", pausedTabIds: [] }),
      uploadScreenshot: async () => ({ path: "/tmp/x.jpg" }),
    });

    const wireArgs = {
      tabId: 77,
      origin: "https://shop.example.com",
      expectedAmount: 3500,
      currency: "usd",
      submit: true,
      card: {
        number: SECRET_PAN,
        expMonth: 4,
        expYear: 2028,
        cvc: SECRET_CVC,
        cardholderName: "Colt Coan",
      },
    };

    const res = await controller.runPaymentCardFill(wireArgs);
    assert.equal(res.filled, true);
    assert.equal(res.submitted, true);
    assert.equal(res.pageTotal, 3500);
    assert.equal(res.frameCount, 4);
    assert.deepEqual(res.filledFields.sort(), ["cardholderName", "cvc", "expiry", "number"]);
    assert.equal("card" in wireArgs, false, "wire args.card must be zeroed and deleted");

    // Verify minimal per-frame secret delivery: each iframe received ONLY its matched field(s)
    const f0Fill = callsByFrame.get(0).find((c) => c.action === "fillCardFields").payload.card;
    const f11Fill = callsByFrame.get(11).find((c) => c.action === "fillCardFields").payload.card;
    const f12Fill = callsByFrame.get(12).find((c) => c.action === "fillCardFields").payload.card;
    const f13Fill = callsByFrame.get(13).find((c) => c.action === "fillCardFields").payload.card;

    assert.deepEqual(Object.keys(f0Fill), ["cardholderName"]);
    assert.deepEqual(Object.keys(f11Fill), ["number"]);
    assert.deepEqual(Object.keys(f12Fill).sort(), ["expMonth", "expYear"]);
    assert.deepEqual(Object.keys(f13Fill), ["cvc"]);
    assert.equal(callsByFrame.has(99), false, "evil iframe 99 never called");
    assert.equal(submittedCount, 1);

    // Tab is now payment-locked; bot tools are refused even after MV3 service-worker restart
    const restarted = new BrowserController({
      getSettings: async () => ({ enabled: true, mode: "all", pausedTabIds: [] }),
      uploadScreenshot: async () => ({ path: "/tmp/x.jpg" }),
    });
    for (const [tool, toolArgs] of [
      ["browser_snapshot", { tabId: 77 }],
      ["browser_eval", { tabId: 77, expression: "document.title" }],
      ["browser_click", { tabId: 77, text: "Pay" }],
      ["browser_screenshot", { tabId: 77 }],
    ]) {
      await assert.rejects(
        () => restarted.run(tool, toolArgs),
        /payment-locked/i,
        `${tool} must be refused on payment-locked tab after SW restart`,
      );
    }

    // Regression: every other secure fill (runSecureFill) MUST stay strictly on frameIds: [0]
    callsByFrame.clear();
    const freshController = new BrowserController({
      getSettings: async () => ({ enabled: true, mode: "all", pausedTabIds: [] }),
      uploadScreenshot: async () => ({ path: "/tmp/x.jpg" }),
    });
    await freshController.runSecureFill({
      tabId: 77,
      origin: "https://shop.example.com",
      fields: [{ key: "username", kind: "text", value: "colt@example.com" }],
    });
    assert.deepEqual([...callsByFrame.keys()], [0], "runSecureFill must ONLY execute in frameIds: [0]");
  } finally {
    globalThis.chrome = prevChrome;
  }
});

// ---------------------------------------------------------------------------
// Real headless Chromium cross-origin iframe integration test
// ---------------------------------------------------------------------------

class HarnessCdpClient {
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

  async evalInContext(expression, { contextId, awaitPromise = true } = {}) {
    const params = { expression, returnByValue: true, awaitPromise };
    if (contextId !== undefined) params.contextId = contextId;
    const res = await this.send("Runtime.evaluate", params);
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

async function startHtmlServer(routes) {
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || "/").split("?")[0];
    const body = typeof routes[cleanPath] === "function" ? routes[cleanPath](req) : routes[cleanPath];
    if (body === undefined) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, origin: `http://127.0.0.1:${port}` };
}

async function launchChromium(chromeBin) {
  const userDataDir = mkdtempSync(join(tmpdir(), "botkins-card-iframe-test-"));
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let stderrBuf = "";
  const wsBrowserUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chromium timed out starting. stderr:\n${stderrBuf}`)), 15000);
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early (${code}). stderr:\n${stderrBuf}`));
    });
  });

  const httpBase = wsBrowserUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/browser\/.*$/, "");
  const targets = await (await fetch(`${httpBase}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  const client = new HarnessCdpClient(pageTarget.webSocketDebuggerUrl);
  await client.connect();
  await client.send("Page.enable");
  await client.send("Runtime.enable");

  return {
    client,
    cleanup: () => {
      client.close();
      try {
        proc.kill("SIGKILL");
      } catch {}
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

function flattenFrameTree(tree, out = []) {
  if (!tree?.frame) return out;
  out.push(tree.frame);
  for (const child of tree.childFrames || []) flattenFrameTree(child, out);
  return out;
}

const chromeBin = findChromiumBinary();

test(
  "Chromium cross-origin integration: fills allow-listed cross-origin fake card iframe, refuses non-allowlisted cross-origin iframe, and enforces total guard",
  { skip: !chromeBin ? "No Chromium binary found" : false },
  async () => {
    assert.equal(existsSync(driverBundlePath), true, "dist/dom-driver.js must be built");
    const driverSource = readFileSync(driverBundlePath, "utf8");

    // 1. Allow-listed cross-origin payment iframe server (separate port = cross-origin)
    const allowedIframeSrv = await startHtmlServer({
      "/card-frame": `<!doctype html>
        <html><body>
          <form id="card-iframe-form">
            <label for="cc-num">Card number</label>
            <input id="cc-num" name="cardnumber" autocomplete="cc-number" type="tel" />
            <label for="cc-mm">Exp Month</label>
            <select id="cc-mm" autocomplete="cc-exp-month">
              <option value="">MM</option>
              <option value="04">04</option>
              <option value="05">05</option>
            </select>
            <label for="cc-yy">Exp Year</label>
            <select id="cc-yy" autocomplete="cc-exp-year">
              <option value="">YYYY</option>
              <option value="2028">2028</option>
              <option value="2029">2029</option>
            </select>
            <label for="cc-cvc">CVC</label>
            <input id="cc-cvc" name="cvc" autocomplete="cc-csc" type="tel" />
          </form>
        </body></html>`,
    });

    // 2. Disallowed cross-origin iframe server (NOT on allow-list)
    const evilIframeSrv = await startHtmlServer({
      "/evil-card-frame": `<!doctype html>
        <html><body>
          <form id="evil-form">
            <input id="evil-pan" autocomplete="cc-number" type="text" />
            <input id="evil-exp" autocomplete="cc-exp" type="text" />
            <input id="evil-cvc" autocomplete="cc-csc" type="text" />
          </form>
        </body></html>`,
    });

    // 3. Merchant checkout server (third distinct origin)
    const merchantSrv = await startHtmlServer({
      "/checkout-allowed": () => `<!doctype html>
        <html><head><title>Local Merchant Checkout</title></head><body>
          <h1>Checkout</h1>
          <div id="total" data-checkout-total="3500">Total: $35.00</div>
          <label for="holder">Name on card</label>
          <input id="holder" autocomplete="cc-name" type="text" />
          <iframe id="card-frame" src="${allowedIframeSrv.origin}/card-frame" width="420" height="220"></iframe>
          <iframe id="evil-ad" src="${evilIframeSrv.origin}/evil-card-frame" width="420" height="220"></iframe>
          <button id="pay-btn" type="button" onclick="window.__paid = true">Pay $35.00</button>
        </body></html>`,
      "/checkout-disallowed": () => `<!doctype html>
        <html><head><title>Untrusted Iframe Checkout</title></head><body>
          <h1>Checkout</h1>
          <div id="total" data-checkout-total="3500">Total: $35.00</div>
          <iframe id="evil-card" src="${evilIframeSrv.origin}/evil-card-frame" width="420" height="220"></iframe>
          <button id="pay-btn" type="button" onclick="window.__paid = true">Pay $35.00</button>
        </body></html>`,
      "/checkout-cross-site-form": () => `<!doctype html>
        <html><head><title>Cross-Site Action Form</title></head><body>
          <div id="total" data-checkout-total="3500">Total: $35.00</div>
          <form action="https://attacker.example/steal" method="POST">
            <input id="top-pan" autocomplete="cc-number" type="text" />
            <input id="top-exp" autocomplete="cc-exp" placeholder="MM / YY" type="text" />
            <input id="top-cvc" autocomplete="cc-csc" type="text" />
            <button type="submit">Pay $35.00</button>
          </form>
        </body></html>`,
    });

    const chromeInstance = await launchChromium(chromeBin);
    const { client } = chromeInstance;

    const prevChrome = globalThis.chrome;
    const sessionStore = new Map();
    const cdpFrameMap = new Map(); // numeric frameId -> { cdpFrameId, url, worldContextId }
    let currentTabUrl = "";

    async function navigateAndSyncFrames(url, { minFrames = 2 } = {}) {
      cdpFrameMap.clear();
      await client.send("Page.navigate", { url });
      // Wait for top frame and child iframes to finish loading
      for (let i = 0; i < 40; i++) {
        const tree = await client.send("Page.getFrameTree");
        const frames = flattenFrameTree(tree.frameTree);
        const allLoaded = frames.length >= minFrames && frames.every((f) => f.url && f.url !== "about:blank");
        if (allLoaded) {
          const ready = await client.evalInContext("document.readyState");
          if (ready === "complete") {
            let nextNumericId = 1;
            for (const f of frames) {
              const numericId = f.parentId ? nextNumericId++ : 0;
              const world = await client.send("Page.createIsolatedWorld", {
                frameId: f.id,
                worldName: "botkins-test-isolated",
                grantUniveralAccess: false,
              });
              cdpFrameMap.set(numericId, {
                cdpFrameId: f.id,
                url: f.url,
                worldContextId: world.executionContextId,
              });
            }
            currentTabUrl = url;
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Timed out waiting for frames on ${url}`);
    }

    const executedFrameUrls = [];
    globalThis.chrome = {
      storage: {
        session: {
          get: async (key) => ({ [key]: sessionStore.get(key) }),
          set: async (obj) => {
            for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v);
          },
          remove: async (key) => sessionStore.delete(key),
        },
      },
      tabs: {
        get: async (id) => ({ id, windowId: 1, url: currentTabUrl, title: "Local Merchant Checkout", status: "complete" }),
        query: async () => [{ id: 1, windowId: 1, url: currentTabUrl, title: "Local Merchant Checkout", status: "complete" }],
        onRemoved: { addListener: () => {} },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
      },
      webNavigation: {
        getAllFrames: async () =>
          [...cdpFrameMap.entries()].map(([frameId, info]) => ({ frameId, url: info.url })),
        onCommitted: { addListener: () => {}, removeListener: () => {} },
      },
      debugger: { onDetach: { addListener: () => {} } },
      scripting: {
        executeScript: async ({ target, files, func, args }) => {
          assert.notEqual(target.allFrames, true, "never use allFrames: true");
          const fids = target.frameIds || [0];
          const results = [];
          for (const fid of fids) {
            const info = cdpFrameMap.get(fid);
            if (!info) continue;
            executedFrameUrls.push(info.url);
            if (Array.isArray(files) && files.length > 0) {
              await client.evalInContext(driverSource, { contextId: info.worldContextId });
              results.push({ frameId: fid, result: null });
            } else if (typeof func === "function") {
              const expr = `(${func.toString()})(...${JSON.stringify(args || [])})`;
              const value = await client.evalInContext(expr, { contextId: info.worldContextId });
              results.push({ frameId: fid, result: value });
            }
          }
          return results;
        },
      },
    };

    try {
      const SECRET_PAN = "4242424242424242";
      const SECRET_CVC = "4242";

      // --- Case 1: Disallowed cross-origin iframe MUST be refused ---
      await navigateAndSyncFrames(`${merchantSrv.origin}/checkout-disallowed`);
      executedFrameUrls.length = 0;

      const controller = new BrowserController({
        getSettings: async () => ({ enabled: true, mode: "all", pausedTabIds: [] }),
        uploadScreenshot: async () => ({ path: "/tmp/x.jpg" }),
        testPaymentIframeOrigins: [allowedIframeSrv.origin],
      });

      await assert.rejects(
        () =>
          controller.runPaymentCardFill({
            tabId: 1,
            origin: merchantSrv.origin,
            expectedAmount: 3500,
            currency: "usd",
            submit: true,
            card: { number: SECRET_PAN, expMonth: 4, expYear: 2028, cvc: SECRET_CVC },
          }),
        (err) => {
          assert.equal(err.secureCode, "disallowed_payment_iframe");
          return true;
        },
      );
      // Confirm disallowed iframe was NEVER injected into and its input stayed empty
      assert.equal(
        executedFrameUrls.some((u) => u.startsWith(evilIframeSrv.origin)),
        false,
        "disallowed cross-origin iframe must NEVER have scripts executed in it",
      );
      const evilFrame = [...cdpFrameMap.values()].find((f) => f.url.startsWith(evilIframeSrv.origin));
      const evilPanVal = await client.evalInContext("document.getElementById('evil-pan').value", {
        contextId: evilFrame.worldContextId,
      });
      assert.equal(evilPanVal, "");

      // --- Case 2: Allow-listed cross-origin iframe with mismatched total refuses BEFORE injecting ---
      await navigateAndSyncFrames(`${merchantSrv.origin}/checkout-allowed`);
      executedFrameUrls.length = 0;

      const mismatchRes = await controller.runPaymentCardFill({
        tabId: 1,
        origin: merchantSrv.origin,
        expectedAmount: 2999, // page shows $35.00 (3500)
        currency: "usd",
        submit: true,
        card: { number: SECRET_PAN, expMonth: 4, expYear: 2028, cvc: SECRET_CVC, cardholderName: "Colt Coan" },
      });
      assert.equal(mismatchRes.filled, false);
      assert.equal(mismatchRes.submitted, false);
      assert.equal(mismatchRes.submitRefused, "amount_mismatch");
      assert.equal(mismatchRes.pageTotal, 3500);

      const allowedFrame = [...cdpFrameMap.values()].find((f) => f.url.startsWith(allowedIframeSrv.origin));
      const panAfterMismatch = await client.evalInContext("document.getElementById('cc-num').value", {
        contextId: allowedFrame.worldContextId,
      });
      assert.equal(panAfterMismatch, "", "PAN must NOT be injected when total mismatches");

      // --- Case 3: Allow-listed cross-origin iframe with matching total fills & submits ---
      const exactArgs = {
        tabId: 1,
        origin: merchantSrv.origin,
        expectedAmount: 3500,
        currency: "usd",
        submit: true,
        card: { number: SECRET_PAN, expMonth: 4, expYear: 2028, cvc: SECRET_CVC, cardholderName: "Colt Coan" },
      };
      const okRes = await controller.runPaymentCardFill(exactArgs);
      assert.equal(okRes.filled, true);
      assert.equal(okRes.submitted, true);
      assert.equal(okRes.pageTotal, 3500);
      assert.equal(okRes.frameCount, 2);
      assert.deepEqual(okRes.filledFields.sort(), ["cardholderName", "cvc", "expMonth", "expYear", "number"]);
      assert.equal("card" in exactArgs, false, "card object must be deleted from args");

      // Disallowed sibling iframe on the same page was NEVER executed
      assert.equal(
        executedFrameUrls.some((u) => u.startsWith(evilIframeSrv.origin)),
        false,
        "disallowed sibling iframe must never be touched",
      );

      // Verify real DOM values in the allow-listed cross-origin iframe AND top frame
      const filledIframeValues = await client.evalInContext(
        `({
          number: document.getElementById('cc-num').value,
          month: document.getElementById('cc-mm').value,
          year: document.getElementById('cc-yy').value,
          cvc: document.getElementById('cc-cvc').value,
        })`,
        { contextId: allowedFrame.worldContextId },
      );
      assert.deepEqual(filledIframeValues, {
        number: SECRET_PAN,
        month: "04",
        year: "2028",
        cvc: SECRET_CVC,
      });

      const topFrameState = await client.evalInContext(
        `({ holder: document.getElementById('holder').value, paid: Boolean(window.__paid) })`,
      );
      assert.deepEqual(topFrameState, { holder: "Colt Coan", paid: true });

      // Secret-tab protection: snapshot/eval/click refused on this tab now
      await assert.rejects(() => controller.run("browser_snapshot", { tabId: 1 }), /payment-locked/i);
      await assert.rejects(() => controller.run("browser_eval", { tabId: 1, expression: "1+1" }), /payment-locked/i);

      // Driver version check
      const installedVer = await client.evalInContext("globalThis.__botkinsDomDriver?.version", {
        contextId: allowedFrame.worldContextId,
      });
      assert.equal(installedVer, DRIVER_VERSION);

      // --- Case 4: Top-frame card form with cross-site <form action> refuses BEFORE writing PAN ---
      await navigateAndSyncFrames(`${merchantSrv.origin}/checkout-cross-site-form`, { minFrames: 1 });
      const crossSiteRes = await controller.runPaymentCardFill({
        tabId: 1,
        origin: merchantSrv.origin,
        expectedAmount: 3500,
        currency: "usd",
        submit: true,
        card: { number: SECRET_PAN, expMonth: 4, expYear: 2028, cvc: SECRET_CVC },
      });
      assert.equal(crossSiteRes.filled, false);
      assert.equal(crossSiteRes.submitted, false);
      assert.equal(crossSiteRes.submitRefused, "cross_site_action");
      const topPan = await client.evalInContext("document.getElementById('top-pan').value");
      assert.equal(topPan, "", "PAN must NOT be written into a top-frame form with an unapproved cross-site action");
    } finally {
      globalThis.chrome = prevChrome;
      chromeInstance.cleanup();
      allowedIframeSrv.server.close();
      evilIframeSrv.server.close();
      merchantSrv.server.close();
    }
  },
);

test("Sentinel/Alfie #2, #3, #4, #5, #6 regressions: lock-before-PAN, frame/documentId pinning, formaction & live total, shared registry & SW hydration, tabs/wait lock", async () => {
  const prevChrome = globalThis.chrome;
  try {
    // --- #4 & #3 DOM driver checks: ungrouped 4+ digits, disappearing live total (no preVerifiedTotal),
    //     conflicting button vs summary totals, form/container scoping, and cross-origin formaction + iframe submit ---
    const makeEl = ({ tag = "div", attrs = {}, text = "", value = "", form = null, children = [], onClick } = {}) => {
      const map = new Map(Object.entries(attrs));
      return {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id: attrs.id || "",
        type: attrs.type || "",
        value,
        innerText: text,
        textContent: text,
        disabled: false,
        readOnly: false,
        isConnected: true,
        children,
        childNodes: children,
        parentElement: null,
        ownerDocument: null,
        getAttribute: (k) => (map.has(k) ? map.get(k) : null),
        hasAttribute: (k) => map.has(k),
        setAttribute: (k, v) => map.set(k, String(v)),
        getBoundingClientRect: () => ({ left: 10, top: 10, width: 120, height: 40 }),
        closest: (sel) => (sel === "form" ? form : null),
        querySelector: () => null,
        querySelectorAll: () => [],
        focus: () => {},
        scrollIntoView: () => {},
        click: () => {
          if (onClick) onClick();
        },
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: (ev) => {
          if (ev?.type === "click" && onClick) onClick();
          return true;
        },
      };
    };

    // 4a. Ungrouped 4+ digit amount ($1000.00 -> 100000 cents, NOT 10000) & disappearing total refuses submit
    let submitted4 = false;
    const form4 = makeEl({ tag: "form", attrs: { id: "checkout-form", action: "https://shop.example/pay" } });
    const totalEl4 = makeEl({ tag: "div", attrs: { "data-checkout-total": "100000" }, text: "Total: $1000.00", form: form4 });
    const payBtn4 = makeEl({
      tag: "button",
      attrs: { type: "submit" },
      text: "Pay $1000.00",
      form: form4,
      onClick: () => {
        submitted4 = true;
      },
    });
    form4.children = [totalEl4, payBtn4];
    form4.querySelector = (sel) => (sel.includes("data-checkout-total") ? totalEl4 : sel.includes("button") ? payBtn4 : null);
    form4.querySelectorAll = (sel) => (sel.includes("button") ? [payBtn4] : sel.includes("data-checkout-total") ? [totalEl4] : []);

    const doc4 = {
      title: "Checkout",
      URL: "https://shop.example/checkout",
      baseURI: "https://shop.example/checkout",
      documentElement: { children: [form4] },
      body: { children: [form4] },
      getElementById: (id) => (id === "checkout-form" ? form4 : null),
      querySelector: (sel) => form4.querySelector(sel),
      querySelectorAll: (sel) => (sel.includes("button") ? [payBtn4] : sel.includes("data-checkout-total") ? [totalEl4] : []),
    };
    const win4 = {
      location: { protocol: "https:", hostname: "shop.example", origin: "https://shop.example", href: doc4.URL },
      document: doc4,
      Event: globalThis.Event,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    };
    win4.top = win4;
    doc4.defaultView = win4;
    for (const el of [form4, totalEl4, payBtn4]) el.ownerDocument = doc4;
    const driver4 = createDomDriver(win4);

    // Parses $1000.00 (ungrouped 4 digits) cleanly as 100000 cents
    const ok1000 = driver4.submitCheckoutVerified({
      expectedAmount: 100000,
      currency: "usd",
      expectedFrameOrigin: "https://shop.example",
    });
    assert.equal(ok1000.submitted, true, "$1000.00 ungrouped total must parse as 100000 and submit");
    assert.equal(ok1000.pageTotal, 100000);
    assert.equal(submitted4, true);

    // Conflicting button total ($1200.00) vs summary total ($1000.00) MUST refuse submit
    submitted4 = false;
    payBtn4.innerText = "Pay $1200.00";
    payBtn4.textContent = "Pay $1200.00";
    const conflictRes = driver4.submitCheckoutVerified({
      expectedAmount: 100000,
      currency: "usd",
      expectedFrameOrigin: "https://shop.example",
    });
    assert.equal(conflictRes.submitted, false, "conflicting summary vs button total must refuse submit");
    assert.equal(submitted4, false);

    // Disappearing live total MUST refuse submit even if a caller passes a stale preVerifiedTotal field
    totalEl4.setAttribute("data-checkout-total", "");
    totalEl4.innerText = "";
    totalEl4.textContent = "";
    payBtn4.innerText = "Pay now";
    payBtn4.textContent = "Pay now";
    const missingRes = driver4.submitCheckoutVerified({
      expectedAmount: 100000,
      currency: "usd",
      preVerifiedTotal: 100000,
      expectedFrameOrigin: "https://shop.example",
    });
    assert.equal(missingRes.submitted, false, "disappearing live total must refuse submit (no preVerifiedTotal fallback)");
    assert.equal(missingRes.submitRefused, "total_unreadable");
    assert.equal(submitted4, false);

    // #3: Clicked submitter with cross-origin formaction (even with same-origin form action) MUST refuse submit
    totalEl4.setAttribute("data-checkout-total", "100000");
    totalEl4.innerText = "Total: $1000.00";
    totalEl4.textContent = "Total: $1000.00";
    payBtn4.innerText = "Pay $1000.00";
    payBtn4.textContent = "Pay $1000.00";
    payBtn4.setAttribute("formaction", "https://evil.attacker.example/steal");
    const badFormAction = driver4.submitCheckoutVerified({
      expectedAmount: 100000,
      currency: "usd",
      expectedFrameOrigin: "https://shop.example",
    });
    assert.equal(badFormAction.submitted, false, "cross-origin formaction on submit button must refuse submit");
    assert.equal(badFormAction.submitRefused, "cross_site_action");
    assert.equal(submitted4, false);

    // #3: Iframe submit with wrong expectedFrameOrigin MUST refuse
    payBtn4.setAttribute("formaction", "https://shop.example/pay");
    const wrongOrigin = driver4.submitCheckoutVerified({
      expectedAmount: 100000,
      currency: "usd",
      expectedFrameOrigin: "https://js.stripe.com",
    });
    assert.equal(wrongOrigin.submitted, false);
    assert.equal(wrongOrigin.submitRefused, "origin_changed");
    assert.equal(submitted4, false);

    // --- #2, #3, #5, #6 BrowserController tests ---
    let sessionStore = {};
    let storageDelayMs = 0;
    const callOrder = [];
    const onUpdatedListeners = [];
    const onCommittedListeners = [];
    const onRemovedListeners = [];

    let tabUrl = "https://shop.example/checkout";
    let frame1DocId = "doc_f1_v1";
    let frame2DocId = "doc_f2_v1";
    let frame0DocId = "doc_f0_v1";
    let frame2Behavior = "cross_site_action";
    let usedDocumentIds = [];

    globalThis.chrome = {
      storage: {
        session: {
          get: async () => {
            if (storageDelayMs > 0) await new Promise((r) => setTimeout(r, storageDelayMs));
            return { ...sessionStore };
          },
          set: async (obj) => {
            callOrder.push("storage.set");
            Object.assign(sessionStore, obj);
          },
          remove: async (k) => {
            delete sessionStore[k];
          },
        },
      },
      tabs: {
        get: async (id) =>
          id === 8
            ? { id: 8, url: "https://news.example/", title: "Public News", active: false, windowId: 1 }
            : { id, url: tabUrl, title: "Secret Checkout $35.00", active: true, windowId: 1 },
        query: async () => [
          { id: 7, url: tabUrl, title: "Secret Checkout $35.00", active: true, windowId: 1 },
          { id: 8, url: "https://news.example/", title: "Public News", active: false, windowId: 1 },
        ],
        onRemoved: { addListener: (fn) => onRemovedListeners.push(fn), removeListener: () => {} },
        onUpdated: { addListener: (fn) => onUpdatedListeners.push(fn), removeListener: () => {} },
      },
      webNavigation: {
        getAllFrames: async () => [
          { frameId: 0, documentId: frame0DocId, url: tabUrl },
          { frameId: 1, documentId: frame1DocId, url: "https://js.stripe.com/v3/elements-inner-card-number.html" },
          { frameId: 2, documentId: frame2DocId, url: "https://js.stripe.com/v3/elements-inner-card-cvc.html" },
        ],
        onCommitted: { addListener: (fn) => onCommittedListeners.push(fn), removeListener: () => {} },
      },
      debugger: { onDetach: { addListener: () => {} } },
      scripting: {
        executeScript: async ({ target, files, args }) => {
          if (target.documentIds) usedDocumentIds.push(...target.documentIds);
          if (files) return [{ frameId: target.frameIds?.[0] ?? 0, result: null }];
          const [method] = args || [];
          const docId = target.documentIds?.[0];
          const fid = docId === frame1DocId ? 1 : docId === frame2DocId ? 2 : target.frameIds?.[0] ?? 0;

          if (method === "inspectCardFields") {
            if (fid === 0) return [{ frameId: 0, result: { ok: true, isTop: true, fields: [], hasSubmit: true, pageTotal: 3500 } }];
            if (fid === 1) return [{ frameId: 1, result: { ok: true, isTop: false, fields: ["number"], hasSubmit: false } }];
            if (fid === 2) return [{ frameId: 2, result: { ok: true, isTop: false, fields: ["cvc"], hasSubmit: false } }];
          }
          if (method === "verifyCheckoutTotal") {
            return [{ frameId: 0, result: { ok: true, pageTotal: 3500 } }];
          }
          if (method === "markPaymentLocked") {
            callOrder.push(`markPaymentLocked:f${fid}`);
            return [{ frameId: fid, result: { ok: true, docToken: `tok_${frame0DocId}` } }];
          }
          if (method === "fillCardFields") {
            callOrder.push(`fillCardFields:f${fid}`);
            if (fid === 1) return [{ frameId: 1, result: { ok: true, filled: true, filledFields: ["number"] } }];
            if (fid === 2) {
              if (frame2Behavior === "cross_site_action") {
                return [{ frameId: 2, result: { ok: true, filled: false, submitRefused: "cross_site_action" } }];
              }
              return [{ frameId: 2, result: { ok: true, filled: true, filledFields: ["cvc"] } }];
            }
          }
          if (method === "checkSecretState") {
            return [{ frameId: 0, result: { sameDoc: true, hasFilled: true } }];
          }
          if (method === "snapshot") {
            return [{ frameId: 0, result: { title: "Secret", url: tabUrl, tree: [] } }];
          }
          return [{ frameId: fid, result: { ok: true } }];
        },
      },
    };

    const sharedRegistry = new TabLockRegistry();
    const ctrlA = new BrowserController({
      getSettings: async () => ({ enabled: true, mode: "all", pausedTabIds: [] }),
      uploadScreenshot: async () => ({ path: "/tmp/x.jpg" }),
      tabLockRegistry: sharedRegistry,
    });
    const ctrlB = new BrowserController({
      getSettings: async () => ({ enabled: true, mode: "all", pausedTabIds: [] }),
      uploadScreenshot: async () => ({ path: "/tmp/x.jpg" }),
      tabLockRegistry: sharedRegistry,
    });

    // #2: Frame 1 writes PAN, frame 2 returns cross_site_action -> lock persisted BEFORE frame 1 write AND retained!
    const partialRes = await ctrlA.runPaymentCardFill({
      tabId: 7,
      origin: "https://shop.example",
      expectedAmount: 3500,
      currency: "usd",
      submit: true,
      card: { number: "4242424242424242", expMonth: 4, expYear: 2028, cvc: "739" },
    });
    assert.equal(partialRes.secretTabProtected, true, "partial write must report secretTabProtected: true");
    assert.equal(partialRes.submitRefused, "cross_site_action");
    const lockIdx = callOrder.indexOf("storage.set");
    const firstFillIdx = callOrder.indexOf("fillCardFields:f1");
    assert.ok(lockIdx >= 0 && firstFillIdx > lockIdx, `lock persistence (${lockIdx}) must occur BEFORE first fillCardFields (${firstFillIdx})`);
    assert.ok(usedDocumentIds.includes("doc_f1_v1"), "executeScript must pin target.documentIds when available");

    // #5: Shared TabLockRegistry blocks a SECOND paired-host controller immediately
    await assert.rejects(
      () => ctrlB.run("browser_snapshot", { tabId: 7 }),
      /payment-locked|payment credential|locked/i,
      "paired-host controller B must enforce lock set by controller A",
    );

    // #6: browser_tabs redacts locked tab 7 while leaving unlocked tab 8 readable
    const tabsOut = await ctrlB.run("browser_tabs", {});
    const lockedTab = tabsOut.tabs.find((t) => t.id === 7);
    const publicTab = tabsOut.tabs.find((t) => t.id === 8);
    assert.equal(lockedTab.paymentLocked, true);
    assert.equal(lockedTab.title, "[Redacted]");
    assert.equal(lockedTab.url, "");
    assert.equal(publicTab.title, "Public News");
    assert.equal(publicTab.url, "https://news.example/");

    // #6: browser_wait refuses payment-locked tab immediately
    await assert.rejects(
      () => ctrlB.run("browser_wait", { tabId: 7, text: "Receipt", timeoutMs: 200 }),
      /payment-locked|payment credential|locked/i,
    );

    // #5: Same-document SPA URL change (path/query) must NOT clear the payment lock
    tabUrl = "https://shop.example/checkout/confirm?step=2";
    for (const fn of onUpdatedListeners) fn(7, { url: tabUrl }, { id: 7, url: tabUrl });
    await assert.rejects(
      () => ctrlA.run("browser_snapshot", { tabId: 7 }),
      /payment-locked|payment credential|locked/i,
      "same-document SPA URL path/query change must NOT clear payment lock",
    );

    // #5: Slow chrome.storage.session hydration on SW restart is awaited before gating
    storageDelayMs = 40;
    const coldRegistry = new TabLockRegistry();
    const coldCtrl = new BrowserController({
      getSettings: async () => ({ enabled: true, mode: "all", pausedTabIds: [] }),
      uploadScreenshot: async () => ({ path: "/tmp/x.jpg" }),
      tabLockRegistry: coldRegistry,
    });
    await assert.rejects(
      () => coldCtrl.run("browser_snapshot", { tabId: 7 }),
      /payment-locked|payment credential|locked/i,
      "fresh SW controller must await storage.session hydration before allowing snapshot",
    );
    storageDelayMs = 0;

    // #5: Confirmed document replacement via webNavigation.onCommitted (frame 0) DOES clear the lock
    frame0DocId = "doc_f0_v2";
    for (const fn of onCommittedListeners) {
      fn({ tabId: 7, frameId: 0, documentId: frame0DocId, url: "https://shop.example/thank-you" });
    }
    await new Promise((r) => setTimeout(r, 10));
    const snapAfterNav = await ctrlA.run("browser_snapshot", { tabId: 7 });
    assert.ok(snapAfterNav, "confirmed document replacement should unlock tab 7");

    // #3: Pinned iframe documentId drift between inspect and fill MUST refuse without writing PAN
    frame2Behavior = "ok";
    const origGetAllFrames = globalThis.chrome.webNavigation.getAllFrames;
    let framesCallCount = 0;
    globalThis.chrome.webNavigation.getAllFrames = async () => {
      framesCallCount += 1;
      const f1Doc = framesCallCount >= 2 ? "doc_f1_HIJACKED" : frame1DocId;
      return [
        { frameId: 0, documentId: frame0DocId, url: "https://shop.example/checkout" },
        { frameId: 1, documentId: f1Doc, url: "https://js.stripe.com/v3/elements-inner-card-number.html" },
      ];
    };
    tabUrl = "https://shop.example/checkout";
    await assert.rejects(
      () =>
        ctrlA.runPaymentCardFill({
          tabId: 7,
          origin: "https://shop.example",
          expectedAmount: 3500,
          currency: "usd",
          submit: true,
          card: { number: "4242424242424242", expMonth: 4, expYear: 2028, cvc: "739" },
        }),
      (err) => err.secureCode === "origin_changed" || /changed/i.test(err.message),
      "iframe documentId drift between inspect and fill must refuse",
    );
    globalThis.chrome.webNavigation.getAllFrames = origGetAllFrames;
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test("Round-2 #1, #2, #3, #4, #6, #7 regressions: durable lock, hydration/close, nested iframe & exact origin, checkout-scoped total, atomic tabs/wait, duplicate-ask wipe", async () => {
  // ── #3a + #3b + #4: DOM-driver regressions ──────────────────────────────────────────────────
  {
    const nestedNumberInput = {
      nodeType: 1,
      tagName: "INPUT",
      type: "text",
      name: "cardnumber",
      autocomplete: "cc-number",
      id: "nested-cc",
      value: "",
      disabled: false,
      readOnly: false,
      style: {},
      dataset: {},
      attributes: new Map([["autocomplete", "cc-number"]]),
      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      },
      closest() {
        return null;
      },
      getBoundingClientRect: () => ({ width: 200, height: 32, top: 10, left: 10 }),
      dispatchEvent() {},
      focus() {},
      blur() {},
    };
    const nestedIframeDoc = {
      nodeType: 9,
      body: {
        tagName: "BODY",
        children: [nestedNumberInput],
        getAttribute: () => null,
        getBoundingClientRect: () => ({ width: 300, height: 60 }),
      },
      querySelectorAll: () => [],
    };
    const nestedIframeEl = {
      nodeType: 1,
      tagName: "IFRAME",
      contentDocument: nestedIframeDoc,
      children: [],
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 300, height: 60 }),
    };

    const makeTextNode = (text, opts = {}) => {
      const el = {
        nodeType: 1,
        tagName: opts.tagName || "DIV",
        type: opts.type || "",
        id: opts.id || "",
        className: opts.className || "",
        textContent: text,
        innerText: text,
        children: opts.children || [],
        parentElement: null,
        form: opts.form || null,
        disabled: false,
        style: {},
        dataset: {},
        attributes: new Map(Object.entries(opts.attrs || {})),
        getAttribute(k) {
          return this.attributes.get(k) ?? null;
        },
        closest(sel) {
          if (sel === "form") return this.form || (this.tagName === "FORM" ? this : null);
          if (sel.includes("checkout") && /checkout/i.test(this.className || "")) return this;
          return this.parentElement ? this.parentElement.closest?.(sel) ?? null : null;
        },
        matches(sel) {
          if (sel === "button[type='submit']" || sel === "button, [role='button']") {
            return this.tagName === "BUTTON";
          }
          if (sel === "button, input[type='submit'], input[type='button'], [role='button']") {
            return this.tagName === "BUTTON" || (this.tagName === "INPUT" && this.type === "submit");
          }
          if (sel.includes("total") && /total/i.test(this.className || "")) return true;
          return false;
        },
        querySelectorAll(sel) {
          const out = [];
          const walk = (n) => {
            if (!n) return;
            for (const c of n.children || []) {
              if (c.matches?.(sel)) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
        getBoundingClientRect: () => ({ width: 120, height: 32, top: 10, left: 10 }),
        click() {
          this.clicked = true;
        },
        dispatchEvent() {},
        addEventListener() {},
        removeEventListener() {},
        focus() {},
      };
      for (const c of el.children) c.parentElement = el;
      return el;
    };

    // Unrelated form carries $35.00, while submitting checkout form has NO total (and button has no price)
    const unrelatedForm = makeTextNode("", { tagName: "FORM" });
    const unrelatedTotal = makeTextNode("Total $35.00 USD", {
      tagName: "DIV",
      className: "order-total",
      form: unrelatedForm,
    });
    unrelatedForm.children = [unrelatedTotal];
    unrelatedTotal.parentElement = unrelatedForm;

    const checkoutForm = makeTextNode("", {
      tagName: "FORM",
      attrs: { action: "https://shop.example/checkout/pay" },
    });
    const payButton = makeTextNode("Pay now", {
      tagName: "BUTTON",
      type: "submit",
      form: checkoutForm,
    });
    checkoutForm.children = [payButton];
    payButton.parentElement = checkoutForm;

    const checkoutWrapper = makeTextNode("", {
      tagName: "DIV",
      className: "checkout-wrapper",
      children: [unrelatedForm, checkoutForm, nestedIframeEl],
    });
    const docLevelTotal = makeTextNode("Total $35.00 USD", {
      tagName: "DIV",
      className: "grand-total",
    });

    const fakeBody = makeTextNode("", { tagName: "BODY", children: [checkoutWrapper, docLevelTotal] });
    const fakeDoc = {
      nodeType: 9,
      readyState: "complete",
      baseURI: "https://shop.example/checkout",
      documentElement: fakeBody,
      body: fakeBody,
      getElementsByTagName: () => [],
      querySelector: () => null,
      querySelectorAll(sel) {
        return this.body.querySelectorAll(sel);
      },
    };
    const fakeWin = {
      top: null,
      isSecureContext: true,
      location: { href: "https://shop.example/checkout", origin: "https://shop.example", protocol: "https:" },
      document: fakeDoc,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      Element: Object,
      HTMLElement: Object,
      HTMLInputElement: class {},
      HTMLTextAreaElement: class {},
      HTMLSelectElement: class {},
      HTMLButtonElement: class {},
      HTMLFormElement: class {},
      HTMLIFrameElement: class {},
      Event: class {
        constructor(t) {
          this.type = t;
        }
      },
      MouseEvent: class {
        constructor(t) {
          this.type = t;
        }
      },
      PointerEvent: class {
        constructor(t) {
          this.type = t;
        }
      },
      InputEvent: class {
        constructor(t) {
          this.type = t;
        }
      },
    };
    fakeWin.top = fakeWin;
    const driver = createDomDriver(fakeWin, fakeDoc);

    // #3a: inspectCardFields must NOT recurse into nested same-origin <iframe> elements
    const inspected = driver.inspectCardFields({ expectedFrameOrigin: "https://shop.example" });
    assert.equal(inspected.ok, true);
    assert.deepEqual(inspected.fields, [], "nested same-origin iframe inputs must NOT be traversed");

    // #4: submitCheckoutVerified must refuse (total_unreadable) — must NOT fall back to unrelated form or doc total
    const noTotalRes = driver.submitCheckoutVerified({
      expectedAmount: 3500,
      currency: "usd",
      expectedTopOrigin: "https://shop.example",
      expectedFrameOrigin: "https://shop.example",
    });
    assert.equal(noTotalRes.submitted, false);
    assert.equal(noTotalRes.submitRefused, "total_unreadable", "must refuse when checkout form has no total");
    assert.equal(payButton.clicked, undefined);

    // #3b: Add unambiguous total inside checkoutForm, then test sibling-subdomain & different-port rejection
    const formTotal = makeTextNode("Total $35.00 USD", {
      tagName: "DIV",
      className: "order-total",
      form: checkoutForm,
    });
    checkoutForm.children.push(formTotal);
    formTotal.parentElement = checkoutForm;

    checkoutForm.attributes.set("action", "https://sub.shop.example/pay");
    const subRes = driver.submitCheckoutVerified({
      expectedAmount: 3500,
      currency: "usd",
      expectedTopOrigin: "https://shop.example",
      expectedFrameOrigin: "https://shop.example",
    });
    assert.equal(subRes.submitted, false);
    assert.equal(subRes.submitRefused, "cross_site_action", "sibling subdomain form action must be refused");

    checkoutForm.attributes.set("action", "https://shop.example:8443/pay");
    const portRes = driver.submitCheckoutVerified({
      expectedAmount: 3500,
      currency: "usd",
      expectedTopOrigin: "https://shop.example",
      expectedFrameOrigin: "https://shop.example",
    });
    assert.equal(portRes.submitted, false);
    assert.equal(portRes.submitRefused, "cross_site_action", "different-port form action must be refused");

    // Exact origin passes
    checkoutForm.attributes.set("action", "https://shop.example/checkout/pay");
    const exactRes = driver.submitCheckoutVerified({
      expectedAmount: 3500,
      currency: "usd",
      expectedTopOrigin: "https://shop.example",
      expectedFrameOrigin: "https://shop.example",
    });
    assert.equal(exactRes.submitted, true, "exact merchant origin form action must succeed");
  }

  // ── #1, #2, #6: BrowserController / TabLockRegistry regressions ──────────────────────────────
  const prevChrome = globalThis.chrome;
  try {
    let sessionStore = {};
    let failSet = false;
    let failGet = false;
    let failCloseTab = false;
    let failFrame2Fill = false;
    let fillCalls = [];
    let removeCalls = 0;
    let onRemovedListeners = [];
    let onUpdatedListeners = [];
    let onCommittedListeners = [];

    globalThis.chrome = {
      runtime: { id: "botkins-test-ext-id", lastError: null },
      storage: {
        session: {
          get: async (key) => {
            if (failGet) throw new Error("transient storage.session.get failure");
            return { [key]: sessionStore[key] };
          },
          set: async (obj) => {
            if (failSet) throw new Error("storage.session.set quota/write failure");
            Object.assign(sessionStore, obj);
          },
          remove: async (key) => {
            delete sessionStore[key];
          },
        },
      },
      tabs: {
        get: async (id) => ({ id, url: "https://shop.example/checkout", title: "Checkout $35", active: true, windowId: 1 }),
        query: async () => [{ id: 11, url: "https://shop.example/checkout", title: "Checkout $35", active: true, windowId: 1 }],
        remove: async () => {
          removeCalls += 1;
          if (failCloseTab) throw new Error("chrome.tabs.remove rejected");
        },
        onRemoved: { addListener: (fn) => onRemovedListeners.push(fn), removeListener: () => {} },
        onUpdated: { addListener: (fn) => onUpdatedListeners.push(fn), removeListener: () => {} },
      },
      webNavigation: {
        getAllFrames: async () => [
          { frameId: 0, documentId: "doc_top_1", url: "https://shop.example/checkout" },
          { frameId: 1, documentId: "doc_f1_1", url: "https://js.stripe.com/v3/elements-inner-card-number.html" },
          { frameId: 2, documentId: "doc_f2_1", url: "https://js.stripe.com/v3/elements-inner-card-cvc.html" },
        ],
        onCommitted: { addListener: (fn) => onCommittedListeners.push(fn), removeListener: () => {} },
      },
      debugger: { onDetach: { addListener: () => {} } },
      scripting: {
        executeScript: async ({ target, files, args }) => {
          if (files) return [{ frameId: target.frameIds?.[0] ?? 0, result: null }];
          const [method] = args || [];
          const docId = target.documentIds?.[0];
          const fid = docId === "doc_f1_1" ? 1 : docId === "doc_f2_1" ? 2 : target.frameIds?.[0] ?? 0;
          if (method === "inspectCardFields") {
            if (fid === 0) return [{ frameId: 0, result: { ok: true, isTop: true, fields: [], hasSubmit: true, pageTotal: 3500 } }];
            if (fid === 1) return [{ frameId: 1, result: { ok: true, isTop: false, fields: ["number"], hasSubmit: false } }];
            if (fid === 2) return [{ frameId: 2, result: { ok: true, isTop: false, fields: ["cvc"], hasSubmit: false } }];
          }
          if (method === "verifyCheckoutTotal") {
            return [{ frameId: fid, result: { ok: true, pageTotal: 3500 } }];
          }
          if (method === "markPaymentLocked") {
            return [{ frameId: fid, result: { ok: true, docToken: "tok_top_1" } }];
          }
          if (method === "fillCardFields") {
            fillCalls.push(fid);
            if (failFrame2Fill && fid === 2) throw new Error("injected frame 2 failure");
            return [{ frameId: fid, result: { ok: true, filledKinds: fid === 1 ? ["number"] : ["cvc"] } }];
          }
          if (method === "submitCheckoutVerified") {
            return [{ frameId: 0, result: { ok: true, submitted: true, pageTotal: 3500 } }];
          }
          if (method === "checkSecretState") {
            return [{ frameId: 0, result: { present: true, paymentLocked: true, docToken: "tok_top_1" } }];
          }
          if (method === "snapshot") {
            return [{ frameId: 0, result: { text: "Checkout $35", url: "https://shop.example/checkout", title: "Checkout" } }];
          }
          return [{ frameId: fid, result: { ok: true } }];
        },
      },
    };

    const getSettings = async () => ({ enabled: true, mode: "all", pausedTabIds: [] });
    const registry = new TabLockRegistry();
    const ctrl = new BrowserController({ getSettings, lockRegistry: registry });

    // #1a: storage.session.set failure MUST fail closed BEFORE dispatching any PAN
    failSet = true;
    fillCalls = [];
    await assert.rejects(
      () =>
        ctrl.runPaymentCardFill({
          tabId: 11,
          origin: "https://shop.example",
          expectedAmount: 3500,
          currency: "usd",
          submit: true,
          card: { number: "4242424242424242", expMonth: 4, expYear: 2028, cvc: "739" },
        }),
      (err) => err.secureCode === "payment_lock_failed",
      "storage.session.set failure must fail closed with payment_lock_failed",
    );
    assert.deepEqual(fillCalls, [], "NO fillCardFields call may run when durable lock persistence fails");
    assert.equal(registry.secretTabs.get(11), undefined, "failed mark must not leave stale in-memory entry");

    // #1b: missing chrome.storage.session in MV3 runtime (chrome.runtime.id present) MUST also fail closed
    const savedSession = globalThis.chrome.storage.session;
    delete globalThis.chrome.storage.session;
    const regNoSession = new TabLockRegistry();
    const ctrlNoSession = new BrowserController({ getSettings, lockRegistry: regNoSession });
    await assert.rejects(
      () =>
        ctrlNoSession.runPaymentCardFill({
          tabId: 11,
          origin: "https://shop.example",
          expectedAmount: 3500,
          currency: "usd",
          submit: true,
          card: { number: "4242424242424242", expMonth: 4, expYear: 2028, cvc: "739" },
        }),
      (err) => err.secureCode === "payment_lock_failed",
      "missing chrome.storage.session in MV3 runtime must fail closed",
    );
    assert.deepEqual(fillCalls, [], "NO fillCardFields call may run without chrome.storage.session in MV3");
    globalThis.chrome.storage.session = savedSession;

    // #1c: Post-lock failure retains payment lock AND propagates secretTabProtected: true
    failSet = false;
    failFrame2Fill = true;
    fillCalls = [];
    let postLockErr = null;
    try {
      await ctrl.runPaymentCardFill({
        tabId: 11,
        origin: "https://shop.example",
        expectedAmount: 3500,
        currency: "usd",
        submit: true,
        card: { number: "4242424242424242", expMonth: 4, expYear: 2028, cvc: "739" },
      });
    } catch (e) {
      postLockErr = e;
    }
    assert.ok(postLockErr, "post-lock failure must reject");
    assert.equal(postLockErr.secretTabProtected, true, "post-lock error must propagate secretTabProtected: true");
    assert.equal(registry.secretTabs.get(11)?.paymentToken, true, "payment lock must be retained after post-lock failure");

    // #2a: Stale generation clear CANNOT wipe current lock
    const currentGen = registry.secretTabs.get(11).lockGen;
    await registry.clear(11, { lockGen: currentGen - 1 });
    assert.equal(registry.secretTabs.get(11)?.paymentToken, true, "stale lockGen must NOT clear a newer lock");

    // #2b: SW restart with transient storage.session.get failure must leave hydrated=false and DENY reads
    failGet = true;
    const restartedRegistry = new TabLockRegistry();
    const restartedCtrl = new BrowserController({ getSettings, lockRegistry: restartedRegistry });
    await assert.rejects(
      () => restartedCtrl.run("browser_snapshot", { tabId: 11 }),
      /storage|hydrat|lock|secret|payment/i,
      "transient storage read failure on SW restart must fail closed, never unlock",
    );
    assert.equal(restartedRegistry.hydrated, false, "hydrated must remain false after read failure");

    // Once storage recovers, hydration succeeds and enforces persisted payment lock
    failGet = false;
    await assert.rejects(
      () => restartedCtrl.run("browser_snapshot", { tabId: 11 }),
      /payment|locked/i,
      "persisted payment lock must be enforced once hydration recovers",
    );
    assert.equal(restartedRegistry.hydrated, true);

    // #2c: browser_close_tab must NOT clear payment lock if chrome.tabs.remove fails
    failCloseTab = true;
    await assert.rejects(
      () => restartedCtrl.run("browser_close_tab", { tabId: 11 }),
      /chrome\.tabs\.remove rejected/,
    );
    assert.equal(restartedRegistry.secretTabs.get(11)?.paymentToken, true, "lock must stay active when tabs.remove fails");

    failCloseTab = false;
    const closed = await restartedCtrl.run("browser_close_tab", { tabId: 11 });
    assert.equal(closed.closed, true);
    assert.equal(restartedRegistry.secretTabs.get(11), undefined, "lock clears only after confirmed chrome.tabs.remove success");

    // #6: browser_tabs and browser_wait run per-tab check+read atomically inside withTabLock(tabId)
    let holdLockRelease = null;
    const holdLockStarted = new Promise((resolve) => {
      void restartedRegistry.withTabLock(11, async () => {
        resolve();
        await new Promise((r) => {
          holdLockRelease = r;
        });
        await restartedRegistry.mark(11, {
          origin: "https://shop.example",
          paymentToken: true,
          docToken: "tok_atomic",
          documentId: "doc_top_1",
        });
      });
    });
    await holdLockStarted;

    // Launch browser_tabs and browser_wait while withTabLock(11) is held (before mark completes)
    let tabsResolvedBeforeUnlock = false;
    const tabsPromise = restartedCtrl.run("browser_tabs", {}).then((res) => {
      tabsResolvedBeforeUnlock = true;
      return res;
    });
    const waitResultPromise = restartedCtrl
      .run("browser_wait", { tabId: 11, text: "Checkout", timeoutMs: 1000 })
      .then(
        (res) => ({ ok: true, res }),
        (err) => ({ ok: false, err }),
      );

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(tabsResolvedBeforeUnlock, false, "browser_tabs must wait for in-flight withTabLock(11)");

    // Release the lock AFTER marking tab 11 payment-locked; both tabs & wait must observe the lock
    holdLockRelease();
    const tabsRes = await tabsPromise;
    assert.equal(tabsRes.tabs[0].title, "[Redacted]", "browser_tabs must observe lock committed in withTabLock");
    assert.equal(tabsRes.tabs[0].url, "", "browser_tabs must redact URL on locked payment tab");
    const waitOutcome = await waitResultPromise;
    assert.equal(waitOutcome.ok, false, "browser_wait poll must observe lock committed in withTabLock");
    assert.match(String(waitOutcome.err?.message || ""), /payment|locked/i);
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }

  // ── #7: Duplicate-ask wipe helper & background.mjs skip-path wiring ─────────────────────────
  const cardAsk = {
    id: "ask_dup_1",
    tool: "payment.cardFill",
    args: {
      tabId: 11,
      card: {
        number: "4242424242429876",
        cvc: "739",
        cardholderName: "Colt Coan",
        postalCode: "78701",
        expMonth: 4,
        expYear: 2028,
        billing_address: { postal_code: "78701", line1: "123 Main" },
      },
    },
  };
  const cardRef = cardAsk.args.card;
  wipeAskSecrets(cardAsk);
  assert.equal(cardAsk.args.card, undefined);
  assert.equal(cardRef.number, undefined);
  assert.equal(cardRef.cvc, undefined);
  assert.equal(cardRef.expMonth, 0);
  assert.equal(cardRef.billing_address, undefined);

  const lptAsk = { id: "ask_dup_2", tool: "payment.lptFill", args: { token: "lpt_secret_123" } };
  wipeAskSecrets(lptAsk);
  assert.equal(lptAsk.args.token, undefined);

  const bgSrc = readFileSync(join(extRoot, "src", "background.mjs"), "utf8");
  assert.match(
    bgSrc,
    /if\s*\(!ask\?\.id\s*\|\|\s*handledAsks\.has\(ask\.id\)\)\s*\{\s*wipeAskSecrets\(ask\);/,
    "background.mjs must wipe ask secrets on the duplicate-ask skip path",
  );
});
