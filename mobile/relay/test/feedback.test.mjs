// The feedback route (src/feedback.ts) with a fake GitHub and a fake Turnstile. Node reads the TypeScript directly.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { beforeEach, describe, it } from "node:test";
const beforeEachFresh = () => beforeEach(() => forgetInstallationToken());
import { appJwt, appOf, corsFor, feedbackChallenge, forgetInstallationToken, handleFeedback, issueFor, parseReport, repoOf } from "../src/feedback.ts";

const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const APP_PEM = appKey.privateKey.export({ type: "pkcs8", format: "pem" });

const allow = { limit: async () => ({ success: true }) };
const deny = { limit: async () => ({ success: false }) };
const env = (change = {}) => ({ GITHUB_APP_ID: "5925905", GITHUB_APP_INSTALLATION_ID: "185878302", GITHUB_APP_KEY: APP_PEM, TURNSTILE_SECRET: "s", FEEDBACK_REPO: "promptclickrun/Botkins", REQUESTS: allow, FEEDBACK: allow, ...change });

function computer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "jwk" }).x;
  return {
    key,
    body(report, time = Math.floor(Date.now() / 1000), signer = privateKey) {
      const sig = sign(null, Buffer.from(feedbackChallenge(time, report), "utf8"), signer).toString("base64url");
      return JSON.stringify({ v: 1, key, time, sig, report });
    },
  };
}

function fakeFetch({ turnstile = true, github = 201 } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("turnstile")) return Response.json({ success: turnstile });
    if (String(url).endsWith("/access_tokens")) return Response.json({ token: "inst-token", expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 });
    if (github !== 201) return new Response("no", { status: github });
    return Response.json({ number: 42, html_url: "https://github.com/promptclickrun/Botkins/issues/42" }, { status: 201 });
  };
  return { calls, fetcher };
}

const post = (body, headers = {}) => new Request("https://relay.test/v1/feedback", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
it('public clips require explicit approval, an enabled bucket, a signed report and validated MP4 bytes before any write', async()=>{
  const pc=computer();
  const external=fakeFetch();
  let writes=0;
  const mediaEnv=env({FEEDBACK_CLIPS:{put:()=>{writes++;}},FEEDBACK_CLIP_ORIGIN:'https://media.test'});
  for(const approve of [false,true]){
    const signed=JSON.parse(pc.body(report({publicClip:{publish:approve,sha256:'0'.repeat(64)}})));
    const payload={...signed,v:2,media:'bm90IHZpZGVv'};
    const request=()=>new Request('https://relay.test/v2/feedback',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
    assert.equal((await handleFeedback(request(),env(),true,'n',external.fetcher)).status,503);
    assert.equal((await handleFeedback(request(),mediaEnv,true,'n',external.fetcher)).status,400);
    payload.sig='invalid';
    assert.equal((await handleFeedback(request(),mediaEnv,true,'n',external.fetcher)).status,400);
    payload.sig='A'.repeat(86);
    assert.equal((await handleFeedback(request(),mediaEnv,true,'n',external.fetcher)).status,401);
  }
  assert.equal(writes,0);assert.equal(external.calls.length,0);
});
const report = (change = {}) => JSON.stringify({ kind: "bug", title: "Chat list jumps", body: "Opening a chat scrolls the list to the top.", app: "Botkins iOS", version: "0.17.16", platform: "iOS 26.1", ...change });

describe("reports", () => {
  it("accepts a good one and cleans it", () => {
    const parsed = parseReport(report({ title: "  Chat\nlist   jumps ", platform: "<script>" }));
    assert.equal(parsed.title, "Chat list jumps");
    assert.equal(parsed.platform, undefined, "a label with odd characters is dropped");
  });
  it("refuses bad ones", () => {
    for (const bad of ["nope", "[]", report({ kind: "rant" }), report({ title: "ok" }), report({ body: "" }), report({ body: "x".repeat(9000) })]) {
      assert.equal(parseReport(bad), null, bad.slice(0, 40));
    }
  });
  it("makes an issue that pings nobody and is labeled by kind and source", () => {
    const issue = issueFor(parseReport(report({ body: "cc @octocat please" })), "app");
    assert.deepEqual(issue.labels, ["bug", "from-app"]);
    assert.ok(!issue.body.includes("@octocat"));
    assert.match(issue.body, /Version: 0\.17\.16/);
    assert.deepEqual(issueFor(parseReport(report({ kind: "feature" })), "website").labels, ["enhancement", "from-website"]);
  });
  it("lists the diagnostics when sent, and only random v4 ids", () => {
    const ids = { objectId: "3f2b8c1e-9d4a-4e6b-8a1c-5d7e9f0a1b2c", deviceId: "7a1d5c2e-0b3f-4c8d-9e6a-2f4b6d8a0c1e" };
    const issue = issueFor(parseReport(report(ids)), "app");
    assert.match(issue.body, /Object ID: `3f2b8c1e-9d4a-4e6b-8a1c-5d7e9f0a1b2c`/);
    assert.match(issue.body, /Device ID: `7a1d5c2e-0b3f-4c8d-9e6a-2f4b6d8a0c1e`/);
    assert.match(issue.body, /Platform: iOS 26\.1/);
    const odd = parseReport(report({ objectId: "alice@example.com", deviceId: "7A1D5C2E-0B3F-4C8D-9E6A-2F4B6D8A0C1E" }));
    assert.equal(odd.objectId, undefined);
    assert.equal(odd.deviceId, undefined);
  });
  it("has no diagnostics section when the person left them out", () => {
    const issue = issueFor(parseReport(JSON.stringify({ kind: "bug", title: "Chat list jumps", body: "Opening a chat scrolls the list to the top." })), "app");
    assert.doesNotMatch(issue.body, /---|Version|Platform|Object ID|Device ID/);
  });
  it("signs a GitHub App JWT that verifies with the app's public key", async () => {
    const jwt = await appJwt("5925905", APP_PEM, 1_800_000_000_000);
    const [h, p, sig] = jwt.split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    assert.deepEqual(claims, { iat: 1_800_000_000 - 60, exp: 1_800_000_000 + 540, iss: "5925905" });
    assert.ok(verify("sha256", Buffer.from(h + "." + p), appKey.publicKey, Buffer.from(sig, "base64url")));
    assert.equal(await appJwt("1", "not a key"), null);
    assert.equal(appOf({ GITHUB_APP_ID: "x", GITHUB_APP_INSTALLATION_ID: "1", GITHUB_APP_KEY: "k" }), null);
  });
  it("only the site's own origins get CORS, and the repo must look like one", () => {
    assert.equal(corsFor("https://botkins.app")["access-control-allow-origin"], "https://botkins.app");
    assert.deepEqual(corsFor("https://evil.example"), {});
    assert.equal(repoOf({ FEEDBACK_REPO: "a/b; rm" }), null);
  });
});

describe("POST /v1/feedback", () => {
  beforeEachFresh();
  it("a computer's signed report opens an issue", async () => {
    const pc = computer();
    const { calls, fetcher } = fakeFetch();
    const answer = await handleFeedback(post(pc.body(report())), env(), true, "1.2.3.4", fetcher);
    assert.equal(answer.status, 201);
    assert.deepEqual(await answer.json(), { number: 42, url: "https://github.com/promptclickrun/Botkins/issues/42" });
    assert.equal(calls.length, 2, "one token exchange, one issue");
    assert.equal(calls[0].url, "https://api.github.com/app/installations/185878302/access_tokens");
    assert.match(calls[0].init.headers.authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    assert.equal(calls[1].url, "https://api.github.com/repos/promptclickrun/Botkins/issues");
    assert.equal(calls[1].init.headers.authorization, "token inst-token");
    assert.deepEqual(JSON.parse(calls[1].init.body).labels, ["bug", "from-app"]);
    // A second report reuses the installation token.
    await handleFeedback(post(pc.body(report())), env(), true, "1.2.3.4", fetcher);
    assert.equal(calls.length, 3);
  });
  it("tells botkins-telemetry how it went, through waitUntil, in words its validator keeps", async () => {
    const { ingestRelay } = await import("../../../telemetry/src/handler.ts");
    for (const [github, result, status] of [[201, "created", 201], [500, "github_failed", 500]]) {
      const pc = computer();
      const { fetcher } = fakeFetch({ github });
      const sent = [];
      const waited = [];
      const TELEMETRY = { relay: async (events) => (sent.push(events), 1) };
      await handleFeedback(post(pc.body(report())), env({ TELEMETRY }), true, "1.2.3.4", fetcher, (promise) => waited.push(promise));
      assert.equal(sent.length, 1);
      assert.equal(waited.length, 1, "the call is kept alive past the answer");
      await Promise.all(waited);
      assert.equal(sent[0][0].name, "feedback.sent");
      assert.deepEqual(sent[0][0].p, { result, source: "app", status });
      const points = [];
      assert.equal(ingestRelay({ ANALYTICS: { writeDataPoint: (point) => points.push(point) } }, sent[0]), 1);
      assert.ok(!JSON.stringify(points).includes("1.2.3.4"));
    }
    // A failing binding never touches the answer.
    const { fetcher } = fakeFetch();
    const broken = { relay: () => { throw new Error("down"); } };
    assert.equal((await handleFeedback(post(computer().body(report())), env({ TELEMETRY: broken }), true, "n", fetcher, () => {})).status, 201);
  });
  it("a bad or stale signature is refused before GitHub is called", async () => {
    const pc = computer();
    const other = generateKeyPairSync("ed25519").privateKey;
    const { calls, fetcher } = fakeFetch();
    assert.equal((await handleFeedback(post(pc.body(report(), undefined, other)), env(), true, "n", fetcher)).status, 401);
    assert.equal((await handleFeedback(post(pc.body(report(), Math.floor(Date.now() / 1000) - 3600)), env(), true, "n", fetcher)).status, 401);
    assert.equal(calls.length, 0);
  });
  it("a website report needs a Turnstile pass", async () => {
    const body = JSON.stringify({ v: 1, turnstile: "tok", report: report() });
    const ok = fakeFetch();
    const answer = await handleFeedback(post(body, { origin: "https://botkins.app" }), env(), true, "n", ok.fetcher);
    assert.equal(answer.status, 201);
    assert.equal(answer.headers.get("access-control-allow-origin"), "https://botkins.app");
    assert.deepEqual(JSON.parse(ok.calls.at(-1).init.body).labels, ["bug", "from-website"]);
    const no = fakeFetch({ turnstile: false });
    assert.equal((await handleFeedback(post(body), env(), true, "n", no.fetcher)).status, 401);
    assert.equal(no.calls.length, 1, "GitHub is not called");
  });
  it("is off without the token, limited, and reports GitHub failures plainly", async () => {
    const pc = computer();
    assert.equal((await handleFeedback(post(pc.body(report())), env({ GITHUB_APP_KEY: undefined }), true, "n", fakeFetch().fetcher)).status, 503);
    assert.equal((await handleFeedback(post(pc.body(report())), env({ FEEDBACK: deny }), true, "n", fakeFetch().fetcher)).status, 429);
    assert.equal((await handleFeedback(post(pc.body(report())), env(), true, "n", fakeFetch({ github: 403 }).fetcher)).status, 502);
    assert.equal((await handleFeedback(post(pc.body(report({ kind: "x" }))), env(), true, "n", fakeFetch().fetcher)).status, 400);
    const preflight = await handleFeedback(new Request("https://relay.test/v1/feedback", { method: "OPTIONS", headers: { origin: "https://botkins.app" } }), env(), true, "n");
    assert.equal(preflight.status, 204);
  });
});
