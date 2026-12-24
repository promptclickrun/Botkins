// Makes the golden vectors the Rust tests replay: each case is an input and what the JavaScript
// host (desktop/desktop/browser/*.mjs, desktop/desktop/browsertools.mjs, mobile/link-host/browser.mjs)
// answered for it, or the exact words of the error it threw.
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-browser/tests/generate.mjs
//
// It writes tests/golden/*.json (compact) and src/browser_tools.json (the tool list of the phone's
// browser). Nothing here reaches the network or any file but those.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const browser = (name) => import(pathToFileURL(join(root, "desktop/desktop/browser", name)).href);
const policy = await browser("policy.mjs");
const chromium = await browser("chromium.mjs");
const execution = await browser("execution.mjs");
const readiness = await browser("page-readiness.mjs");
const ax = await browser("ax.mjs");
const router = await browser("router.mjs");
const engine = await browser("native-engine.mjs");
const tools = await import(pathToFileURL(join(root, "desktop/desktop/browsertools.mjs")).href);
const phone = await import(pathToFileURL(join(root, "mobile/link-host/browser.mjs")).href);

mkdirSync(join(here, "golden"), { recursive: true });
const write = (name, cases) => writeFileSync(join(here, "golden", `${name}.json`), JSON.stringify(cases));
// What a call answered: `{ ok }`, or `{ error }` with the words it threw.
const attempt = (work) => {
  try {
    return { ok: work() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const attemptAsync = async (work) => {
  try {
    return { ok: await work() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const keep = (value) => JSON.parse(JSON.stringify(value ?? null));

// ---- policy ----------------------------------------------------------------------------------
{
  const cases = [];
  const ips = [
    "127.0.0.1", "10.1.2.3", "100.64.0.1", "100.127.255.255", "100.128.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "172.32.0.1",
    "192.0.0.1", "192.0.2.5", "192.168.1.1", "198.18.0.1", "198.19.255.1", "198.20.0.1", "198.51.100.7", "203.0.113.9", "224.0.0.1", "255.255.255.255",
    "8.8.8.8", "1.1.1.1", "93.184.216.34", "0.0.0.0", "256.1.1.1", "1.2.3", "01.2.3.4", "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "2001:db8::1",
    "2001:4860:4860::8888", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "fec0::1", "ff02::1", "[::1]",
    "fe80::1%eth0", "1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7", "::1::2", "gggg::1", "", "not an ip", "2606:4700:4700::1111",
  ];
  for (const ip of ips) cases.push({ fn: "isPrivateOrReservedIp", input: { ip }, out: keep(policy.isPrivateOrReservedIp(ip)) });
  const urls = [
    "https://example.com/", "http://example.com/a?b=c#d", "HTTPS://EXAMPLE.COM:8443/x", "https://user:pass@example.com/", "https://127.0.0.1/", "http://localhost/",
    "http://localhost:3000/x", "http://foo.localhost/", "https://[::1]/", "https://10.0.0.1/", "https://192.168.0.10:8080/", "https://169.254.169.254/latest/meta-data",
    "http://0x7f.0.0.1/", "http://2130706433/", "http://127.1/", "http://[::ffff:127.0.0.1]/", "http://internal/", "http://printer.local/", "http://host.internal/",
    "ftp://example.com/", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "about:blank", "chrome://settings", "blob:https://a.com/x", "", "   ",
    "example.com", "//example.com", "https://", "https:///x", "https://exa mple.com/", "https://例え.jp/", "https://xn--r8jz45g.jp/", "https://a.b.c.d.e.f/", " https://example.com/ ",
    "https://example.com:99999/", "https://8.8.8.8/", "https://[2001:4860:4860::8888]/", "http://metadata.google.internal/", "https://example.com./", "http://LOCALHOST./",
  ];
  for (const url of urls) {
    for (const allowPrivate of [false, true]) {
      cases.push({ fn: "parseAllowedUrl", input: { url, allowPrivate }, out: attempt(() => policy.parseAllowedUrl(url, { allowPrivate }).href) });
    }
  }
  for (const odd of [null, 5, true, {}, [], ["https://a.com"]]) {
    cases.push({ fn: "parseAllowedUrl", input: { url: odd, allowPrivate: false }, out: attempt(() => policy.parseAllowedUrl(odd).href) });
  }
  const origins = [
    ["https://shop.example/pay", "https://shop.example"], ["https://shop.example/pay", "https://shop.example/"], ["https://shop.example:443/pay", "https://shop.example"],
    ["https://evil.example/pay", "https://shop.example"], ["http://shop.example/pay", "https://shop.example"], ["http://127.0.0.1:8080/x", "http://127.0.0.1:8080"],
    ["http://localhost:8080/x", "http://localhost:8080"], ["https://shop.example/pay", ""], ["", "https://shop.example"], ["not a url", "https://shop.example"], [null, null],
    ["https://shop.example.evil.com/", "https://shop.example"], ["https://SHOP.example/", "https://shop.example"], ["https://shop.example@evil.com/", "https://shop.example"],
  ];
  for (const [url, expected] of origins) {
    for (const allowLocalHttp of [false, true]) {
      cases.push({ fn: "isApprovedSubmitOrigin", input: { url, expected, allowLocalHttp }, out: keep(policy.isApprovedSubmitOrigin(url, expected, { allowLocalHttp })) });
    }
  }
  const requests = [
    { url: "https://a.com/", method: "POST", postData: "x=1" },
    { url: "https://a.com/", method: "post", postData: "x=1" },
    { url: "https://a.com/", method: "GET" },
    { url: "https://a.com/", method: "PUT", hasPostData: true },
    { url: "https://a.com/", method: "POST" },
    { url: "https://a.com/", method: "DELETE", postData: "" },
    { url: "https://a.com/", method: "POST", postData: "x", frameId: "f1" },
    { url: "https://a.com/?a=1", method: "GET", headers: { Authorization: "Bearer x" } },
    { url: "https://a.com/", method: "GET", headers: { Cookie: "a=b" } },
    { url: "https://a.com/", method: "GET", headers: { "X-Custom": "1" } },
    {},
    null,
  ];
  for (const request of requests) {
    for (const resourceType of ["Document", "XHR", "Fetch", "Image", "Ping", ""]) {
      for (const [mainFrameId, frameId] of [[null, null], ["m", "f1"]]) {
        cases.push({
          fn: "isCredentialBearingRequest",
          input: { request, resourceType, mainFrameId, frameId },
          out: attempt(() => keep(policy.isCredentialBearingRequest(request, resourceType, { mainFrameId, frameId }))),
        });
      }
    }
  }
  const fieldSets = [
    [{ value: "hunter2" }, { value: "ab" }, { value: "a" }, { value: "" }],
    [{ value: "p@ss w0rd!" }, { value: "  spaced  " }, { value: 12345 }, { value: null }, null, "x", {}],
    [{ value: "4111 1111 1111 1111" }, { value: "4111111111111111" }, { value: "12/34" }, { value: "123" }],
    [{ value: "ünïcödé-secret" }, { value: "日本語のパスワード" }, { value: "x".repeat(300) }],
    [{ value: "abc" }, { value: "abc" }, { value: "ABC" }],
    "none", null, [], {},
  ];
  for (const fields of fieldSets) cases.push({ fn: "extractSecretNeedles", input: { fields }, out: attempt(() => keep(policy.extractSecretNeedles(fields))) });
  write("policy", cases);
}

// ---- chromium ----------------------------------------------------------------------------------
{
  process.env.HOME = process.env.USERPROFILE = "/home/golden"; // the candidates of a Mac or Linux name the home folder, which Windows calls the profile
  const cases = [];
  const flags = [
    "--foo", "--foo=bar", "--FOO=BAR", "foo", "-foo", "--", "--a b", "--remote-debugging-port=9222", "--REMOTE-DEBUGGING-PIPE", "--no-sandbox", "--user-data-dir=/tmp/x",
    "--proxy-server=http://x", "--lang=de", "--disable-blink-features=Foo,Bar", "--disable-blink-features=AutomationControlled", "--disable-blink-features=", "--0abc", "--a-b-c=1=2",
    "--a_b", "--ünï", "--\u212Aey", "--js-flags=--expose-gc", "--window-size=800,600", "--force-device-scale-factor=2", "--headless", "--enable-automation", "--proxy-pac-url=x",
  ];
  const values = [
    "", "  ", flags.join(" "), "--a   --b\t--c\n--d", `${flags[1]}\u00a0${flags[2]}`, flags, [...flags, 5, null, "  --x  "], null, undefined, 5, true, {}, "--a=" + "x".repeat(1995),
    "--a=" + "x".repeat(1996), "--ok --no-sandbox --other", "  --padded  ",
  ];
  for (const value of values) {
    cases.push({ fn: "parseExtraChromiumArgs", input: { value }, out: keep(chromium.parseExtraChromiumArgs(value)) });
    cases.push({ fn: "validateExtraChromiumArgs", input: { value }, out: attempt(() => chromium.validateExtraChromiumArgs(value)) });
  }
  for (const value of ["auto", "visible", "headless", " Visible ", "HEADLESS", "other", "", null, undefined, 5, true, {}]) {
    cases.push({ fn: "normalizeNativeBrowserDisplay", input: { value }, out: keep(chromium.normalizeNativeBrowserDisplay(value)) });
  }
  const displays = [":0", ":103", ":0.0", "localhost:10.0", "host.name:1", "_x:2", "x:", ":", ":a", "", "  :1  ", "a b:1", "unix:0", "::1", ":1.2.3", "ü:1"];
  for (const display of displays) cases.push({ fn: "hasValidX11Display", input: { env: { DISPLAY: display } }, out: chromium.hasValidX11Display({ DISPLAY: display }) });
  cases.push({ fn: "hasValidX11Display", input: { env: {} }, out: chromium.hasValidX11Display({}) });
  for (const displayMode of [undefined, "auto", "visible", "headless", "bogus", null, 5]) {
    for (const headless of [undefined, true, false]) {
      for (const platform of ["linux", "darwin"]) {
        for (const env of [{}, { DISPLAY: ":0" }]) {
          cases.push({ fn: "resolveDisplayMode", input: { displayMode, headless, platform, env }, out: keep(chromium.resolveDisplayMode({ displayMode, headless, platform, env })) });
        }
      }
    }
  }
  const envs = [
    {},
    { PATH: "/a:/b", HOME: "/home/x", DISPLAY: ":0", XAUTHORITY: "/x", LANG: "en_US.UTF-8", LC_ALL: "C", TZ: "UTC", TMPDIR: "/tmp", USER: "u", LOGNAME: "u", SECRET_TOKEN: "no", OPENAI_API_KEY: "no" },
    { HOME: "/h", PATH: "", DISPLAY: "", SystemRoot: "D:\\Win", USERPROFILE: "C:\\Users\\x", APPDATA: "a", LOCALAPPDATA: "b", TEMP: "t", TMP: "t2", PROGRAMFILES: "p", "PROGRAMFILES(X86)": "p86" },
    { HOME: "/h", XDG_RUNTIME_DIR: "/run/user/1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" },
  ];
  for (const env of envs) for (const platform of ["linux", "darwin", "win32"]) {
    cases.push({ fn: "buildChromiumEnv", input: { env: { HOME: "/h", ...env }, platform }, out: keep(chromium.buildChromiumEnv({ env: { HOME: "/h", ...env }, platform })) });
  }
  const profile = "/tmp/botkins profile";
  const argSets = [
    {},
    { headless: true },
    { headless: false },
    { displayMode: "visible" },
    { displayMode: "headless" },
    { displayMode: "auto", env: { DISPLAY: ":0" } },
    { extraArgs: ["--ignore-certificate-errors-spki-list=abc", "--disable-blink-features=Foo", "--disable-blink-features=Bar,AutomationControlled,Foo"] },
    { userArgs: "--lang=de --no-sandbox --disable-blink-features=Baz" },
    { env: { BOTKINS_CHROMIUM_ARGS: "--lang=fr --remote-debugging-port=1 --disable-blink-features=Env" }, userArgs: "--lang=de" },
    { env: { BOTKINS_CHROMIUM_NO_SANDBOX: "1" } },
    { env: { BOTKINS_CHROMIUM_NO_SANDBOX: "0" } },
    { userArgs: ["--a", "--b=c", 3] },
    { extraArgs: "not a list", userArgs: 5 },
  ];
  for (const set of argSets) {
    for (const platform of ["linux", "darwin", "win32"]) {
      const call = { profileDir: profile, platform, env: {}, ...set };
      const run = { ...call };
      cases.push({ fn: "buildChromiumArgs", input: call, out: keep(chromium.buildChromiumArgs(run)) });
    }
  }
  // Which browser is found: the first candidate that exists. Candidate lists are the order itself.
  for (const platform of ["darwin", "linux", "win32"]) {
    for (const env of [
      { HOME: "/home/x" },
      { HOME: "/home/x", BOTKINS_CHROMIUM_PATH: "/custom/chrome" },
      { HOME: "/home/x", LOCALAPPDATA: "C:\\L", PROGRAMFILES: "C:\\P", "PROGRAMFILES(X86)": "C:\\P86" },
      { HOME: "/home/x", BOTKINS_CHROMIUM_PATH: "" },
    ]) {
      const seen = [];
      chromium.findChromiumExecutable({ platform, env, check: (path) => (seen.push(path), false) });
      cases.push({ fn: "candidates", input: { platform, env }, out: seen });
      for (const pick of [0, 1, seen.length - 1].filter((index) => index >= 0 && index < seen.length)) {
        const found = chromium.findChromiumExecutable({ platform, env, check: (path) => path === seen[pick] });
        cases.push({ fn: "findChromiumExecutable", input: { platform, env, exists: [seen[pick]] }, out: keep(found) });
      }
    }
  }
  write("chromium", cases);
}

// ---- execution ---------------------------------------------------------------------------------
{
  const cases = [];
  const conditions = [
    {}, { ref: "e1" }, { selector: "#a" }, { text: "Hi" }, { urlContains: "/x" }, { ref: "e1", selector: "#a" }, { ref: " " }, { selector: "" }, { text: "   " },
    { state: "visible" }, { state: "visible", ref: "e1" }, { state: "hidden", selector: "#a" }, { state: "bogus", ref: "e1" }, { state: 5, ref: "e1" },
    { value: "x" }, { value: "x", ref: "e1" }, { value: "x", ref: "e1", state: "hidden" }, { checked: true, selector: "#c" }, { checked: "yes", selector: "#c" }, { checked: false },
    { textEquals: "x", ref: "e2" }, { selectedLabel: "A", ref: "e2" }, { timeoutMs: 10 }, { timeoutMs: -1, ref: "e1" }, { timeoutMs: "5", ref: "e1" }, { stableMs: 0, ref: "e1" },
    { text: 5 }, { ref: 5 }, { urlContains: null, text: "x" }, { ref: null, text: "x" }, { ms: 10 }, { unknown: 1, text: "x" },
  ];
  for (const condition of conditions) {
    for (const required of [false, true]) {
      cases.push({ fn: "validateCondition", input: { condition, required }, out: attempt(() => keep(execution.validateCondition(condition, required))) });
    }
  }
  const step = (extra) => ({ action: "click", ref: "e1", ...extra });
  const stepsList = [
    [step({})], [step({ doubleClick: true })], [step({ doubleClick: "yes" })], [step({ timeoutMs: 100 })], [step({ timeoutMs: -1 })], [{ action: "click", selector: "#a" }],
    [step({ selector: "#a" })], [step({ ref: " " })], [{ action: "click" }], [{ action: "click", text: "Buy" }], [{ action: "click", x: 1, y: 2 }], [{ action: "click", x: 1 }],
    [{ action: "click", text: "   " }], [{ action: "type", ref: "e1", text: "hi" }], [{ action: "type", ref: "e1", text: "hi", clear: true, submit: true }], [{ action: "type", ref: "e1" }],
    [{ action: "type", ref: "e1", text: 5 }], [{ action: "type", ref: "e1", text: "x".repeat(50001) }],
    [{ action: "select", ref: "e1", value: "a" }], [{ action: "select", ref: "e1", label: "A" }], [{ action: "select", ref: "e1", index: 2 }], [{ action: "select", ref: "e1", index: 1.5 }],
    [{ action: "select", ref: "e1" }], [{ action: "select", value: "a" }], [{ action: "select", ref: "e1", value: "a", label: "A" }],
    [{ action: "fill", fields: [{ ref: "e1", text: "a" }, { selector: "#b", value: "v" }, { ref: "e3", label: "L" }, { ref: "e4", index: 1 }] }],
    [{ action: "fill", fields: [] }], [{ action: "fill" }], [{ action: "fill", fields: "x" }], [{ action: "fill", fields: [{ text: "a" }] }], [{ action: "fill", fields: [null] }],
    [{ action: "fill", fields: [{ ref: "e1", text: "a", bogus: 1 }] }], [{ action: "fill", fields: [{ ref: "e1" }] }],
    [{ action: "fill", fields: Array.from({ length: 15 }, (_, i) => ({ ref: `e${i}`, text: "a" })) }],
    [{ action: "fill", fields: Array.from({ length: 16 }, (_, i) => ({ ref: `e${i}`, text: "a" })) }],
    [{ action: "fill", fields: Array.from({ length: 10 }, (_, i) => ({ ref: `e${i}`, text: "a" })) }, step({}), step({}), step({}), step({}), step({}), step({})],
    [{ action: "press", key: "Enter" }], [{ action: "press", key: " " }], [{ action: "press" }], [{ action: "press", key: 5 }],
    [{ action: "scroll" }], [{ action: "scroll", direction: "down", amount: 300, selector: "#a" }], [{ action: "scroll", direction: "left" }], [{ action: "scroll", amount: -1 }],
    [{ action: "navigate", url: "https://example.com" }], [{ action: "navigate", url: "HTTP://example.com/x" }], [{ action: "navigate", url: "ftp://x" }], [{ action: "navigate", url: "https://" }],
    [{ action: "navigate" }], [{ action: "navigate", url: "https://exa mple.com" }], [{ action: "navigate", url: "http://[::1" }],
    [{ action: "wait", ms: 100 }], [{ action: "wait", text: "Done", timeoutMs: 500, stableMs: 100 }], [{ action: "wait" }], [{ action: "wait", ms: -1 }], [{ action: "wait", state: "bogus", ref: "e1" }],
    [{ action: "verify", text: "Done" }], [{ action: "verify" }], [{ action: "verify", ref: "e1", value: "x" }], [{ action: "verify", ms: 5, text: "x" }],
    [{ action: "bogus" }], [{ action: 5 }], [{}], [null], ["click"], [[]], [5], "x", null, [], {}, Array.from({ length: 16 }, () => step({})),
    [step({ unknown: 1 })], [step({ text: "x".repeat(10) })], [{ action: "click", ref: "e1", x: "1" }],
  ];
  for (const steps of stepsList) {
    cases.push({ fn: "validateBatchSteps", input: { steps }, out: attempt(() => keep(execution.validateBatchSteps(steps))) });
  }
  const batches = [
    { steps: [step({})] },
    { steps: [step({})], verify: [{ text: "Done" }, { ref: "e1", state: "visible" }] },
    { steps: [step({})], verify: [] },
    { steps: [step({})], verify: null },
    { steps: [step({})], verify: [{}] },
    { steps: [step({})], verify: [{ action: "verify", text: "x" }] },
    { steps: [step({})], verify: [null] },
    { steps: [step({})], verify: ["x"] },
    { steps: [step({})], verify: "x" },
    { steps: [step({})], verify: Array.from({ length: 16 }, () => ({ text: "x" })) },
    { steps: [step({})], verify: Array.from({ length: 15 }, () => ({ text: "x" })) },
    { steps: [step({})], verify: [{ bogus: 1 }] },
    { steps: [step({})], tabId: 3, note: "kept", verify: [{ urlContains: "/ok" }] },
    { steps: [] }, {}, { verify: [] },
  ];
  for (const args of batches) cases.push({ fn: "prepareBatch", input: { args }, out: attempt(() => keep(execution.prepareBatch(args))) });
  for (const method of [
    "Page.navigate", "Page.getFrameTree", "Runtime.evaluate", "Network.getCookies", "Storage.clearDataForOrigin", "Browser.close", "Target.createTarget", "Fetch.enable",
    "Emulation.setUserAgentOverride", "DOM.getDocument", "Input.dispatchMouseEvent", "", "  ", "NoDot", "page.navigate", " Page.navigate ", "Security.setIgnoreCertificateErrors",
    "Page.getLayoutMetrics", "DOM.querySelector", "Network.enable", "Network.setCookie", "Storage.getCookies", "Page.printToPDF", "Page.captureScreenshot", "Debugger.enable",
  ]) {
    cases.push({ fn: "isBlockedCdpMethod", input: { method }, out: attempt(() => engine.isBlockedCdpMethod(method)) });
  }
  for (const selector of ["native", " Native ", "BUILTIN", "built-in", "builtin", "chromium", "dev1", "", null, 5, undefined, "native browser", "botkins"]) {
    cases.push({ fn: "isNativeSelector", input: { selector }, out: router.isNativeSelector(selector) });
  }
  write("execution", cases);
}

// ---- readiness ---------------------------------------------------------------------------------
{
  const cases = [];
  const base = { browser: "native", tabId: 11 };
  const wall = { ...base, title: "Just a moment...", text: "store.example\nPerforming security verification" };
  const ready = { ...base, title: "Store", text: "Search for products", elements: [{ role: "searchbox" }] };
  const pages = [
    wall, ready, { ...wall, dialog: { type: "alert" } }, { ...wall, elements: [{ role: "textbox" }] }, { ...wall, elements: [{ role: "button" }] },
    { ...base, title: "Access Denied", text: "x" }, { ...base, title: "  403 Forbidden  ", text: "" }, { ...base, title: "Request blocked", text: "" }, { ...base, title: "Access denied page", text: "" },
    { ...base, title: "Access deniedx", text: "" }, { ...base, title: "Security Check", text: "Checking your browser before accessing" }, { ...base, title: "Attention Required! | Cloudflare", text: "Please verify that you are human" },
    { ...base, title: "Are you human?", text: "Human verification" }, { ...base, title: "Are you a human", text: "nothing relevant" }, { ...base, title: "Just a moment", text: "x".repeat(1501) + "security check" },
    { ...base, title: "Just a moment", text: "x".repeat(1480) + "security check" }, { ...base, title: "Verify you're human", text: "Verify that you are human" }, { ...base, title: "Verify you’re human", text: "verify you are human" },
    { ...base, title: "Welcome", text: "Security check" }, { ...base, title: null, text: null }, { ...base }, { ...base, title: 5, text: 5 }, { ...wall, tabId: 1.5 }, { ...wall, tabId: "11" }, { ...wall, browser: "" }, { tabId: 11, title: "Just a moment", text: "security check" },
    { ...wall, snapshot: { ...wall } }, { ...ready, snapshot: { ...ready } }, { ...base, snapshot: wall, title: "T", url: "https://u/" }, { ...base, snapshot: { ...base, title: "Access Denied", url: "https://d/" } },
    { ...base, navigated: true, ...wall }, { ...base, navigated: true, ...ready }, { ...base, navigated: "yes", ...wall },
  ];
  for (const result of pages) {
    for (const name of ["browser_open", "browser_snapshot", "browser_click"]) {
      cases.push({ fn: "classify", input: { name, result, reads: [] }, out: await attemptAsync(async () => keep(await readiness.pageReadiness(name, result, undefined, undefined, async () => {}))) });
    }
  }
  const readSets = [
    [wall, ready], [wall, wall], [wall, { ...wall, text: "" }], [{ ...wall, title: "Access Denied" }], [ready], [{ ...ready, tabId: 99 }], [{ ...ready, browser: "other" }], [wall, { ...wall, tabId: 2 }],
    [{ ...base, title: "Store", text: "", elements: [] }, ready], [{ ...base, title: "Store", text: "x" }], [{ ...base, title: "Store", dialog: { type: "alert" } }], [{ ...base, title: "Store", text: "   " }, ready],
    [{ ...wall, title: "Access Denied" }, ready], [null], [undefined, ready],
  ];
  const opened = [wall, { ...wall, snapshot: wall }];
  for (const readsIn of readSets) {
    for (const result of opened) {
      for (const name of ["browser_open", "browser_snapshot"]) {
        const reads = [...readsIn];
        const waits = [];
        const out = await attemptAsync(async () => keep(await readiness.pageReadiness(name, result, () => reads.shift(), undefined, async (ms) => void waits.push(ms))));
        cases.push({ fn: "pageReadiness", input: { name, result, reads: readsIn }, out, waits });
      }
    }
  }
  write("readiness", cases);
}

// ---- accessibility tree -----------------------------------------------------------------------------
{
  const cases = [];
  const node = (role, name, id, extra = {}) => ({ role: { value: role }, name: { value: name }, backendDOMNodeId: id, ...extra });
  const props = (map) => Object.entries(map).map(([name, value]) => ({ name, value: { value } }));
  const nodeSets = [
    [],
    [node("button", "Save", 1), node("link", "Docs", 2), node("textbox", "Email", 3, { value: { value: "a@b.c" } }), node("heading", "Skip", 4)],
    [node("checkbox", "Agree", 5, { properties: props({ checked: "true" }) }), node("checkbox", "Off", 6, { properties: props({ checked: "false" }) }), node("checkbox", "Mixed", 7, { properties: props({ checked: "mixed" }) }),
      node("checkbox", "Bool", 8, { properties: props({ checked: true }) }), node("checkbox", "BoolOff", 9, { properties: props({ checked: false }) })],
    [node("combobox", "Country", 10, { properties: props({ expanded: false, focused: true, required: true }) }), node("option", "", 11), node("option", "DE", 12, { properties: props({ selected: true }) }),
      node("menuitem", "", 13), node("link", "", 14, { value: { value: "x" } }), node("button", "Disabled", 15, { properties: props({ disabled: true }) }), node("tab", "T", 16, { properties: props({ expanded: true }) })],
    [node("textbox", "Password", 20, { value: { value: "hunter2" }, properties: props({ protected: true }) }), node("password", "Pin", 21, { value: { value: "1234" } }), node("textbox", "Card", 22, { value: { value: "4111" }, domMeta: { tag: "input", inputType: "password" } }),
      node("textbox", "Empty secret", 23, { value: { value: "" }, properties: props({ protected: true }), domMeta: { tag: "input", hasValue: true } })],
    [node("textbox", "Name", 30, { domMeta: { tag: "input", inputType: "text", inputName: "full_name", id: "name-1", autocomplete: "section-billing shipping name" } }),
      node("textbox", "Mail", 31, { domMeta: { tag: "input", type: "email", name: "email", id: "_x", autocomplete: "work email" } }),
      node("textbox", "Anon", 32, { domMeta: { tag: "textarea", id: "_gen" } }), node("textbox", "Anon2", 33, { domMeta: { tag: "input" } }), node("textbox", "Anon3", 34, { domMeta: { tag: "select", id: "sel" } }),
      node("textbox", "Auto", 35, { domMeta: { tag: "input", autocomplete: "cc-number" } }), node("combobox", "NoMeta", 36), node("searchbox", "Search", 37, { properties: props({ name: "q", id: "s", autocomplete: "off" }) }),
      node("textbox", "Weird", 38, { domMeta: { tag: " INPUT ", inputType: " Text ", inputName: "  n  ", id: "  i  ", autocomplete: "  BILLING   Postal-Code " } })],
    [node("button", "A", 40), node("button", "A", 41), node("button", "A", 42), node("button", "B", 43), node("button", "A", 44)],
    [node("button", "  spaced \n out\t name ", 50), node("button", "x".repeat(200), 51), node("textbox", "T", 52, { value: { value: "v".repeat(300) } }), node("textbox", "Num", 53, { value: { value: 42 } }), node("textbox", "Obj", 54, { value: { value: { a: 1 } } }),
      node("button", "Desc", 55, { description: { value: "  a   long \n description " + "d".repeat(100) } }), node("button", "日本語 ".repeat(50), 56), node("button", "emoji 😀".repeat(40), 57)],
    [node("button", "Ignored", 60, { ignored: true }), node("button", "Hidden", 61, { properties: props({ hidden: true }) }), node("button", "NoId", undefined), node("button", "Zero", 0), node("button", "Neg", -3), node("button", "Frac", 1.5), node("button", "Str", "7"),
      null, "x", 5, node("generic", "G", 62), node("BUTTON", "Upper", 63), { role: {}, backendDOMNodeId: 64 }, { backendDOMNodeId: 65 }, node("button", 5, 66), node("button", null, 67)],
    Array.from({ length: 185 }, (_, i) => node("button", `B${i}`, i + 1)),
  ];
  const optionSets = [
    {}, { maxElements: 3 }, { secretLocked: true }, { prevRefKeys: ["button|Save#1", "link|Docs#1"] },
    { secretLocked: true, domMeta: { 3: { tag: "input", inputType: "text", secretConfirmed: false }, 30: { tag: "input", secretConfirmed: true, inputName: "n" }, 31: { tag: "input", isSecret: true } } },
    { domMeta: { 1: { tag: "input", inputType: "tel", inputName: "phone", id: "p", autocomplete: "tel" }, 3: { tag: "input", isSecret: true, hasValue: true } } },
  ];
  for (const nodes of nodeSets) {
    const runs = [];
    for (const options of nodes.length > 100 ? [{}] : optionSets) {
      const call = { ...options };
      if (options.prevRefKeys) call.prevRefKeys = new Set(options.prevRefKeys);
      if (options.domMeta) call.domMeta = new Map(Object.entries(options.domMeta).map(([id, meta]) => [Number(id), meta]));
      const state = ax.buildCompactAxState(JSON.parse(JSON.stringify(nodes)), call);
      runs.push({ options, out: { elements: keep(state.elements), refMap: [...state.refMap.values()].map(keep), refKeys: [...state.refKeys], compactLines: state.compactLines } });
    }
    cases.push({ fn: "buildCompactAxState", nodes: keep(nodes), runs });
  }
  const tokens = ["", "name", "Section-Blue shipping Postal-Code", "off", "on", "billing cc-number", "work email", "section-x", "home tel-national", "webauthn", "username webauthn", "  CC-EXP  ", "x".repeat(200), "1abc", "_ok", "a b c d",
    "shipping", "mobile", "fax pager", "street-address-line1", "a.b-c_d", "über", "ａｂｃ"];
  for (const raw of tokens) cases.push({ fn: "parseAutocompleteToken", input: { raw }, out: ax.parseAutocompleteToken(raw) });
  write("ax", cases);
}

// ---- the tools of a browser, the listing, the state of a paired browser --------------------------------
{
  const cases = [];
  const good = { name: "browser_x", description: "Does x.", parameters: { type: "object", properties: {} } };
  const lists = [
    [good], [good, good], [good, { ...good, name: "browser_y" }], [{ ...good, name: "Browser_x" }], [{ ...good, name: "browser_" }], [{ ...good, name: "browser_" + "a".repeat(42) }], [{ ...good, name: "browser_" + "a".repeat(43) }],
    [{ ...good, name: "browser_a1" }], [{ ...good, name: "browser_a-b" }], [{ ...good, description: "  " }], [{ ...good, description: 5 }], [{ ...good, parameters: [] }], [{ ...good, parameters: null }],
    [{ ...good, parameters: { type: "array" } }], [{ ...good, parameters: { properties: {} } }], [null, 5, "x", good], "x", null, {}, [], [{ ...good, extra: 1 }],
  ];
  for (const list of lists) cases.push({ fn: "listedBrowserTools", input: { list }, out: keep(tools.listedBrowserTools(list)) });
  const states = [
    null, 5, "x", [], {}, { enabled: false }, { enabled: true, mode: "group" }, { mode: "bogus" }, { browser: "Chrome\u0000 120", profile: " Work\n", version: "1.2.3" }, { browser: "x".repeat(100), profile: "y".repeat(100), version: "z".repeat(100) },
    { pinnedFill: true, batchV1: true, tabViewV1: true }, { pinnedFill: "yes", batchV1: 1, tabViewV1: "true" }, { browser: 5, profile: null, version: [] }, { enabled: null }, { browser: "  \u007f ", profile: "\t" }, { mode: "all", extra: 1 },
  ];
  for (const input of states) cases.push({ fn: "cleanBrowserState", input: { value: input }, out: keep(phone.cleanBrowserState(input)) });
  write("tools", cases);
  writeFileSync(join(here, "../src/browser_tools.json"), JSON.stringify(phone.BROWSER_TOOLS));
}
console.log("golden written");
