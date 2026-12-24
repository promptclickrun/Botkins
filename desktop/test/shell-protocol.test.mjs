// The app's own pages and the rules about what a page may load or ask for (desktop/shell/protocol.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import { FRAME_CSP } from "../desktop/frames.mjs";
import { VIEW_GUARD } from "../desktop/view-guard.mjs";
import { appProtocol, frameIdOf, isViewAddress, permissionHandlers, requestFilter, viewIdOf } from "../desktop/shell/protocol.mjs";

const SCHEME = "botkins-app";
const FRAME = "11111111-1111-4111-8111-111111111111";
const VIEW = "22222222-2222-4222-8222-222222222222";
const later = () => new Promise((resolve) => setImmediate(resolve));

test("the id of a frame or a view is read from its address, and only its address", () => {
  assert.equal(frameIdOf(`${SCHEME}://frame-${FRAME}/`, SCHEME), FRAME);
  assert.equal(frameIdOf(`https://frame-${FRAME}/`, SCHEME), null);
  assert.equal(frameIdOf(`${SCHEME}://frame-not-an-id/`, SCHEME), null);
  assert.equal(frameIdOf("garbage", SCHEME), null);
  assert.equal(viewIdOf(`${SCHEME}://mcpview-${VIEW}/index.html`, SCHEME), VIEW);
  assert.equal(viewIdOf(`${SCHEME}://frame-${FRAME}/`, SCHEME), null);
  assert.equal(isViewAddress(`${SCHEME}://pdf-editor/`, SCHEME), true);
  assert.equal(isViewAddress(`${SCHEME}://frame-${FRAME}/`, SCHEME), true);
  assert.equal(isViewAddress(`${SCHEME}://mcpview-${VIEW}/`, SCHEME), true);
  assert.equal(isViewAddress(`${SCHEME}://app/`, SCHEME), false);
  assert.equal(isViewAddress("https://example.com/", SCHEME), false);
});

function handler(extra = {}) {
  const asked = [];
  const host = {
    frame: async (id) => (asked.push(["frame", id]), { html: "<p>frame</p>", csp: "default-src *" }),
    view: async (id) => (asked.push(["view", id]), { html: "<p>view</p>", csp: "default-src 'self'" }),
  };
  const opened = [];
  const run = appProtocol({
    scheme: SCHEME,
    host: { ...host, ...extra.host },
    media: { response: async (request) => new Response("media for " + request.url) },
    filePages: { has: (id) => id === "file-page", page: () => "<p>a file</p>" },
    pdfEditor: async () => Buffer.from("<p>editor</p>"),
    viewOpened: (id) => opened.push(id),
  });
  return { run, asked, opened };
}
const get = (run, url) => run({ url });

test("media is the media's own answer", async () => {
  const { run } = handler();
  assert.match(await (await get(run, `${SCHEME}://media-abc/x`)).text(), /media for/);
});

test("the PDF editor is a sandboxed page", async () => {
  const { run } = handler();
  const response = await get(run, `${SCHEME}://pdf-editor/`);
  assert.equal(response.headers.get("content-security-policy"), "sandbox allow-scripts");
  assert.equal(await response.text(), "<p>editor</p>");
});

test("an MCP view is guarded and has the policy its server declared, and it is told the view opened", async () => {
  const { run, opened } = handler();
  const response = await get(run, `${SCHEME}://mcpview-${VIEW}/`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-security-policy"), "default-src 'self'");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  const html = await response.text();
  assert.ok(html.includes(VIEW_GUARD.slice(0, 40)), "the guard is in the page");
  assert.deepEqual(opened, [VIEW]);
});

test("a page the host has already guarded is not guarded twice", async () => {
  const guard = "<!doctype html><script>" + VIEW_GUARD;
  const { run } = handler({ host: { view: async () => ({ html: guard + "</script><p>x</p>", csp: "x" }) } });
  const html = await (await get(run, `${SCHEME}://mcpview-${VIEW}/`)).text();
  assert.equal(html.split(VIEW_GUARD).length - 1, 1);
});

test("a frame is always under a frame's own rules, whatever the host says", async () => {
  const { run, asked } = handler();
  const response = await get(run, `${SCHEME}://frame-${FRAME}/`);
  assert.equal(response.headers.get("content-security-policy"), FRAME_CSP);
  assert.deepEqual(asked, [["frame", FRAME]]);
  assert.match(await response.text(), /<p>frame<\/p>/);
});

test("a view or frame is only its home page, and a missing one is 404", async () => {
  const { run } = handler({ host: { frame: async () => Promise.reject(new Error("no such")), view: async () => Promise.reject(new Error("no such")) } });
  for (const url of [`${SCHEME}://mcpview-${VIEW}/`, `${SCHEME}://frame-${FRAME}/`, `${SCHEME}://frame-${FRAME}/other.html`, `${SCHEME}://mcpview-${VIEW}/other`, `${SCHEME}://nothing/`]) {
    assert.equal((await get(run, url)).status, 404, url);
  }
  const ok = handler();
  assert.equal((await get(ok.run, `${SCHEME}://frame-${FRAME}/other.html`)).status, 404);
  assert.deepEqual(ok.asked, [], "the host is not asked for a page that is not a home page");
});

// ── the request filter ─────────────────────────────────────────────────────────────────────────────

function filterWith({ reaches = async () => false } = {}) {
  const asked = [];
  const filter = requestFilter({
    scheme: SCHEME,
    reaches: async (view, url) => (asked.push(["reaches", view, url]), reaches(view, url)),
  });
  const decide = (details) => new Promise((resolve) => filter(details, resolve));
  return { filter, decide, asked };
}

test("a subframe that is not one of the app's views is cancelled", async () => {
  const { decide } = filterWith();
  assert.deepEqual(await decide({ url: "https://evil.example/", resourceType: "subFrame", frame: { url: "file:///app/index.html" } }), { cancel: true });
  assert.deepEqual(await decide({ url: `${SCHEME}://frame-${FRAME}/`, resourceType: "subFrame", frame: { url: "file:///app/index.html" } }), {});
});

test("a view reaches itself, inline data, and what the host says its server declared, and fails closed", async () => {
  const from = `${SCHEME}://mcpview-${VIEW}/`;
  const { decide, asked } = filterWith({ reaches: async (_view, url) => url.startsWith("https://good.example/") });
  assert.deepEqual(await decide({ url: from + "x.js", frame: { url: from } }), { cancel: false });
  assert.deepEqual(await decide({ url: "data:text/plain,x", frame: { url: from } }), { cancel: false });
  assert.deepEqual(await decide({ url: "blob:abc", frame: { url: from } }), { cancel: false });
  assert.deepEqual(asked, []);
  assert.deepEqual(await decide({ url: "https://good.example/a", frame: { url: from } }), { cancel: false });
  assert.deepEqual(await decide({ url: "https://bad.example/a", frame: { url: from } }), { cancel: true });
  const broken = filterWith({ reaches: async () => Promise.reject(new Error("host gone")) });
  assert.deepEqual(await broken.decide({ url: "https://good.example/a", frame: { url: from } }), { cancel: true });
});

test("what the host said is remembered, and asked again after the view opens again", async () => {
  const from = `${SCHEME}://mcpview-${VIEW}/`;
  const { filter, decide, asked } = filterWith({ reaches: async () => true });
  await decide({ url: "https://good.example/a", frame: { url: from } });
  await decide({ url: "https://good.example/a", frame: { url: from } });
  assert.equal(asked.length, 1);
  filter.forget(VIEW);
  await decide({ url: "https://good.example/a", frame: { url: from } });
  assert.equal(asked.length, 2);
});

test("a frame of the app loads itself and inline data, nothing else; any other page is not filtered", async () => {
  const { decide } = filterWith();
  const from = `${SCHEME}://frame-${FRAME}/`;
  assert.deepEqual(await decide({ url: from + "x", frame: { url: from } }), { cancel: false });
  assert.deepEqual(await decide({ url: "data:image/png;base64,AA", frame: { url: from } }), { cancel: false });
  assert.deepEqual(await decide({ url: "https://example.com/", frame: { url: from } }), { cancel: true });
  assert.deepEqual(await decide({ url: "https://example.com/", frame: { url: `${SCHEME}://app/` } }), { cancel: true });
  assert.deepEqual(await decide({ url: "https://example.com/", frame: { url: "https://other.example/" } }), {});
  assert.deepEqual(await decide({ url: "https://example.com/" }), {});
  await later();
});

// ── the permissions ───────────────────────────────────────────────────────────────────────────

test("the microphone is for the app's own pages, in the main frame, for sound only", () => {
  const handlers = permissionHandlers({ ownAudioPage: (contents, url) => contents.own === true && url === "ok" });
  const ask = (contents, permission, details) => {
    let answer;
    handlers.request(contents, permission, (value) => (answer = value), details);
    return answer;
  };
  const mine = { own: true, getURL: () => "ok" };
  assert.equal(ask(mine, "media", { requestingUrl: "ok", mediaTypes: ["audio"], isMainFrame: true }), true);
  assert.equal(ask(mine, "media", { requestingUrl: "ok", mediaTypes: ["audio", "video"], isMainFrame: true }), false);
  assert.equal(ask(mine, "media", { requestingUrl: "ok", mediaTypes: ["video"] }), false);
  assert.equal(ask(mine, "media", { requestingUrl: "ok", mediaTypes: [] }), false);
  assert.equal(ask(mine, "media", { requestingUrl: "ok", mediaTypes: ["audio"], isMainFrame: false }), false);
  assert.equal(ask(mine, "media", { requestingUrl: "elsewhere", mediaTypes: ["audio"] }), false);
  assert.equal(ask({ own: false }, "media", { requestingUrl: "ok", mediaTypes: ["audio"] }), false);
  assert.equal(ask(mine, "geolocation", {}), false);
  assert.equal(handlers.check(mine, "media", "", { requestingUrl: "ok", mediaType: "audio" }), true);
  assert.equal(handlers.check(mine, "media", "", { requestingUrl: "ok", mediaType: "video" }), false);
  assert.equal(handlers.check(mine, "media", "", { requestingUrl: "ok", isMainFrame: false }), false);
  assert.equal(handlers.check(null, "media", "", {}), false);
  assert.equal(handlers.check(mine, "geolocation", "", {}), false);
});
