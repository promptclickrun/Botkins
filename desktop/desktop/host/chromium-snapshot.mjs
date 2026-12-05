// A picture of a self-contained page, made by the computer's Chromium where there is no Electron
// window (the terminal host and Docker). One private profile per picture, removed after; the
// debugging connection is a pipe, never a port; scripts are off and the page may load only itself.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildChromiumArgs, buildChromiumEnv, createPrivateProfileDir, findChromiumExecutable, removePrivateProfileDir } from "../browser/chromium.mjs";
import { attachPipeClient } from "../browser/cdp-pipe.mjs";

const WAIT_MS = 30_000;

/** A PNG of `html` at a CSS width (twice the pixels), its whole height. Throws a sentence when there is no Chromium. */
export async function chromiumSnapshot(html, { width = 1120, scale = 2, env = process.env, platform = process.platform } = {}) {
  const binary = findChromiumExecutable({ platform, env });
  if (!binary) throw new Error("Saving a picture needs Chromium or Google Chrome on this computer. Export HTML or CSV instead.");
  const w = Math.max(320, Math.min(2000, Math.round(width)));
  const profileDir = createPrivateProfileDir("botkins-snapshot-");
  const file = join(tmpdir(), "botkins-snapshot-" + randomUUID() + ".html");
  await writeFile(file, html, { mode: 0o600 });
  const own = pathToFileURL(file).href;
  const args = buildChromiumArgs({ profileDir, headless: true, displayMode: "headless", platform, env, extraArgs: ["--blink-settings=scriptEnabled=false", "--disable-javascript"] });
  const child = spawn(binary, args, { env: buildChromiumEnv({ env, platform }), stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true });
  const cdp = attachPipeClient(child);
  const timer = setTimeout(() => child.kill("SIGKILL"), WAIT_MS);
  try {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const call = (method, params) => cdp.send(method, params, { sessionId });
    // Nothing but the page itself loads.
    await call("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    cdp.onEvent((method, params) => {
      if (method !== "Fetch.requestPaused") return;
      const allowed = params.request.url === own || /^(data|blob|about):/i.test(params.request.url);
      void (allowed ? call("Fetch.continueRequest", { requestId: params.requestId }) : call("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" })).catch(() => {});
    }, { sessionId });
    await call("Emulation.setScriptExecutionDisabled", { value: true });
    await call("Emulation.setDeviceMetricsOverride", { width: w, height: 800, deviceScaleFactor: scale === 1 ? 1 : 2, mobile: false });
    await call("Page.enable");
    const loaded = new Promise((resolve) => cdp.onEvent((method) => method === "Page.loadEventFired" && resolve(), { sessionId }));
    await call("Page.navigate", { url: own });
    await loaded;
    const { cssContentSize } = await call("Page.getLayoutMetrics");
    const height = Math.min(30000, Math.ceil(cssContentSize.height));
    const shot = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: w, height, scale: 1 } });
    return Buffer.from(shot.data, "base64");
  } finally {
    clearTimeout(timer);
    cdp.close?.("done");
    child.kill("SIGKILL");
    await rm(file, { force: true });
    removePrivateProfileDir(profileDir);
  }
}
