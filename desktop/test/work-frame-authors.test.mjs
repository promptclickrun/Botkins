// A page several bots made marks its parts with data-author. The bridge in every frame
// (desktop/frames.mjs) tells the app whose part the person is on, and only once the app asks.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { framePage } from "../desktop/frames.mjs";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

const executablePath = findChromiumExecutable();
test("pointing and focus preview an author, a press pins, and the page's own controls keep their press", { skip: !executablePath && "Chromium is not installed" }, async () => {
  const browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    const html = framePage('<p id="a" data-author="Glory">One</p><p id="b" data-author="Proof">Two <button id="go">Go</button></p><p id="c">Nobody</p>', null);
    // Real addresses, as in the app: a srcdoc frame in about:blank crashes some Chrome builds.
    const shell = '<!doctype html><script>window.said=[];addEventListener("message",e=>{if(e.data&&e.data.type==="author")said.push([e.data.phase,e.data.author])})</script><iframe id="f" src="http://frame.test/" sandbox="allow-scripts" style="width:500px;height:300px"></iframe>';
    await page.route("**/*", (route) => {
      const { hostname, pathname } = new URL(route.request().url());
      return pathname === "/" ? route.fulfill({ contentType: "text/html", body: hostname === "frame.test" ? html : shell }) : route.fulfill({ status: 404 });
    });
    await page.goto("http://app.test/");
    const said = () => page.evaluate(() => said.splice(0));
    // A frame's message reaches the page a moment after what caused it.
    const heard = (phase) => page.waitForFunction((phase) => said.some(([p]) => p === phase), phase);
    const f = page.frameLocator("#f");
    await f.locator("#a").hover();
    assert.deepEqual(await said(), [], "nothing is said before the app asks");
    assert.equal(await f.locator("#a").getAttribute("tabindex"), null, "and the page is left as it is");
    const mark = (names, color) => page.locator("#f").evaluate((el, m) => el.contentWindow.postMessage({ botkins: 1, type: "authors", ...m }, "*"), { names, color });
    await mark([], "");
    await f.locator("#a[tabindex='0']").waitFor();
    await f.locator("#c").hover();
    await said();
    await f.locator("#a").hover();
    await f.locator("#c").hover();
    await heard("out");
    assert.deepEqual(await said(), [["over", "Glory"], ["out", null]]);
    await f.locator("#a").click();
    await f.locator("#go").click();
    await heard("pin");
    assert.deepEqual((await said()).filter(([p]) => p === "pin"), [["pin", "Glory"]]);
    await f.locator("#b").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await heard("clear");
    assert.deepEqual((await said()).filter(([p]) => p !== "out"), [["over", "Proof"], ["pin", "Proof"], ["clear", null]].slice(-2));
    // The app saw the pointer leave the frame: the same part is told again when it comes back.
    await f.locator("#a").hover();
    await said();
    await page.locator("#f").evaluate((el) => el.contentWindow.postMessage({ botkins: 1, type: "authorsLeft" }, "*"));
    await page.waitForTimeout(60);
    await f.locator("#a").hover({ position: { x: 3, y: 3 } });
    await f.locator("#a").dispatchEvent("pointerover", { bubbles: true });
    await heard("over");
    assert.deepEqual((await said()).filter(([p]) => p === "over"), [["over", "Glory"]]);
    await mark(["proof"], "#7ba6ff");
    await page.waitForTimeout(60);
    assert.match(await f.locator("#b").evaluate((el) => el.style.outline), /2px/);
    assert.equal(await f.locator("#a").evaluate((el) => el.style.outline), "");
  } finally {
    await browser.close();
  }
});
