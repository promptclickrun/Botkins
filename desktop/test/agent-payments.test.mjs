// Tests for Stripe Link Agent Wallet & Agent Payments PR 1:
// - Device-flow OAuth connect, token sealing in Vault, refresh rotation + concurrent refresh coalescing,
//   revoke + wipe on disconnect, and zero client_secret anywhere.
// - Tool gating: offered ONLY in interactive private owner chats; withheld in routines, tasks,
//   workflows, helpers, subagents, panel refreshes, and member / shared chats.
// - Input validation: context >= 100 chars, amount <= 50,000 cents USD, spend-limit & verification
//   checks, idempotency key preservation and duplicate handling.
// - Status machine: all 10 statuses, requires_action with auto_resume (shown once per action_url/expires_at)
//   vs manual action, POLLING_TIMEOUT (not failure, no duplicate created).
// - Integration with fake Link HTTP API server + local checkout page exposing WebMCP tools & fake Stripe
//   DOM fallback: proves the model sees ONLY opaque handle + last4/metadata, final-submit guard refuses
//   total mismatch and succeeds on exact match, and grep across transcripts/audit/state/publicStatus/Link
//   surfaces finds ZERO PAN, CVC, Link Pay Token, or OAuth tokens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Vault } from "../desktop/vault.mjs";
import {
  CARD_VALIDITY_MS,
  DEFAULT_LINK_CLIENT_ID,
  LINK_APPROVAL_HOSTS,
  LINK_VERIFICATION_HOSTS,
  LPT_VALIDITY_MS,
  LinkWallet,
  MAX_USD_SPEND_CENTS,
  MIN_CONTEXT_LENGTH,
  checkSpendEligibility,
  normalizeCardBrand,
  redactPaymentSecrets,
  sanitizeSpendRequestForModel,
  shouldContinuePolling,
  validateLinkExternalUrl,
  validateSpendRequestInput,
} from "../desktop/link-wallet.mjs";
import { AgentPayments, buildPaymentApprovalA2uiMessages, isCardCheckoutTabAllowed, zeroCardObject } from "../desktop/agent-payments.mjs";
import { BrowserTools } from "../desktop/link/browser.mjs";
import { BrowserExtensionTools } from "../desktop/browsertools.mjs";
import { LinkHost } from "../desktop/link/server.mjs";
import { createRuntime, PAYMENTS } from "../desktop/runtime.mjs";
import { headlessHost } from "../desktop/host/headless.mjs";
import { seedBots } from "./starter.mjs";
import { policyFor } from "../desktop/tool-policy.mjs";
import { main as cliMain } from "../cli/main.mjs";
import { paymentsApi } from "../desktop/terminal/control-payments.mjs";
import { fakeClient } from "./fake-copilot.mjs";

const LONG_CONTEXT =
  "Purchasing the book 'Working in Public' from Stripe Press as requested by the user during this interactive checkout session.";

// Unique sentinel secrets that MUST NEVER leak into model context, tool outputs, audit log,
// link-wallet.json, A2UI surfaces, or Link public status.
const SENTINEL_ACCESS = "liwltoken_SUPER_SECRET_ACCESS_99887766";
const SENTINEL_ACCESS_2 = "liwltoken_SUPER_SECRET_ACCESS_ROTATED_223344";
const SENTINEL_REFRESH = "liwlrefresh_SUPER_SECRET_REFRESH_55443322";
const SENTINEL_REFRESH_2 = "liwlrefresh_SUPER_SECRET_REFRESH_ROTATED_112233";
const SENTINEL_DEVICE = "devcode_SUPER_SECRET_DEVICE_776655";
const SENTINEL_LPT = "lpt_SUPER_SECRET_LINK_PAY_TOKEN_4455667788";
const SENTINEL_PAN = "4242424242429876";
const SENTINEL_CVC = "847";
const ALL_SENTINELS = [
  SENTINEL_ACCESS,
  SENTINEL_ACCESS_2,
  SENTINEL_REFRESH,
  SENTINEL_REFRESH_2,
  SENTINEL_DEVICE,
  SENTINEL_LPT,
  SENTINEL_PAN,
];

function startFakeLinkServer(state) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const url = new URL(req.url, "http://127.0.0.1");
        state.calls.push({ method: req.method, path: url.pathname, query: url.search, body: rawBody, auth: req.headers.authorization });

        const send = (status, data) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data));
        };

        // OAuth Device Flow endpoints (login.link.com)
        if (req.method === "POST" && url.pathname === "/device/code") {
          const params = new URLSearchParams(rawBody);
          assert.equal(params.get("client_id"), DEFAULT_LINK_CLIENT_ID);
          assert.equal(params.has("client_secret"), false, "device flow must never send client_secret");
          const verificationBase = state.verificationBaseUrl || "https://app.link.com/device";
          return send(200, {
            device_code: SENTINEL_DEVICE,
            user_code: "BOTK-1234",
            verification_uri: verificationBase,
            verification_uri_complete: `${verificationBase}?user_code=BOTK-1234`,
            expires_in: 600,
            interval: 1,
          });
        }

        if (req.method === "POST" && url.pathname === "/device/token") {
          const params = new URLSearchParams(rawBody);
          assert.equal(params.has("client_secret"), false, "token exchange/refresh must never send client_secret");
          const grant = params.get("grant_type");
          if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
            state.devicePollCount = (state.devicePollCount || 0) + 1;
            if (state.devicePollCount === 1 && state.requireSecondPoll) {
              return send(400, { error: "authorization_pending" });
            }
            return send(200, {
              access_token: SENTINEL_ACCESS,
              refresh_token: SENTINEL_REFRESH,
              token_type: "Bearer",
              expires_in: state.expiresIn ?? 3600,
              scope: "userinfo:read payment_methods.agentic",
            });
          }
          if (grant === "refresh_token") {
            state.refreshCount = (state.refreshCount || 0) + 1;
            if (params.get("refresh_token") !== state.expectedRefreshToken) {
              return send(400, { error: "invalid_grant", error_description: "Refresh token already rotated" });
            }
            state.expectedRefreshToken = SENTINEL_REFRESH_2;
            return send(200, {
              access_token: SENTINEL_ACCESS_2,
              refresh_token: SENTINEL_REFRESH_2,
              token_type: "Bearer",
              expires_in: 3600,
              scope: "userinfo:read payment_methods.agentic",
            });
          }
          return send(400, { error: "unsupported_grant_type" });
        }

        if (req.method === "POST" && url.pathname === "/device/revoke") {
          state.revokedCount = (state.revokedCount || 0) + 1;
          return send(200, { revoked: true });
        }

        // Link API endpoints (api.link.com)
        if (!req.headers.authorization?.startsWith("Bearer ")) {
          return send(401, { error: { message: "Missing token" } });
        }

        if (req.method === "GET" && url.pathname === "/userinfo") {
          return send(200, state.userInfo || {
            id: "usr_link_1",
            email: "colt@example.com",
            name: "Colt",
            default_spend_request_currency: "usd",
            agent_wallet_spend_limits: {
              per_transaction: { limit: 50000 },
              daily: { limit: 500000, used: 0, remaining: 500000 },
              thirty_day: { limit: 2000000, used: 0, remaining: 2000000 },
            },
            agent_wallet_step_up: { status: "complete", action_url: null },
          });
        }

        if (req.method === "POST" && url.pathname === "/spend_requests") {
          const body = JSON.parse(rawBody || "{}");
          const existing = body.idempotency_key ? state.byIdempotency?.get(body.idempotency_key) : null;
          if (existing) return send(200, existing);
          const id = `lsrq_${++state.seq}`;
          const rec = {
            id,
            status: state.initialStatus || "created",
            credential_type: body.credential_type,
            amount: body.amount,
            currency: body.currency || "usd",
            merchant_name: body.merchant_name,
            merchant_url: body.merchant_url,
            merchant_account_id: body.merchant_account_id,
            network_id: body.network_id,
            test: body.test === true,
            context: body.context,
            line_items: body.line_items,
            totals: body.totals,
            created_at: "2026-11-30T19:00:00Z",
            updated_at: "2026-11-30T19:00:00Z",
            expires_at: Math.floor(Date.now() / 1000) + 1800,
          };
          state.requests.set(id, rec);
          if (body.idempotency_key) {
            state.byIdempotency ??= new Map();
            state.byIdempotency.set(body.idempotency_key, rec);
          }
          return send(200, rec);
        }

        const reqApprovalMatch = url.pathname.match(/^\/spend_requests\/([^/]+)\/request_approval$/);
        if (req.method === "POST" && reqApprovalMatch) {
          const id = reqApprovalMatch[1];
          const rec = state.requests.get(id);
          if (!rec) return send(404, { error: "not_found" });
          if (rec.status === "created") rec.status = "pending_approval";
          return send(200, { id, approval_link: `https://link.com/approve/${id}` });
        }

        const cancelMatch = url.pathname.match(/^\/spend_requests\/([^/]+)\/cancel$/);
        if (req.method === "POST" && cancelMatch) {
          const id = cancelMatch[1];
          const rec = state.requests.get(id);
          if (!rec) return send(404, { error: "not_found" });
          rec.status = "canceled";
          return send(200, rec);
        }

        const singleMatch = url.pathname.match(/^\/spend_requests\/([^/]+)$/);
        if (req.method === "POST" && singleMatch) {
          const id = singleMatch[1];
          const rec = state.requests.get(id);
          if (!rec) return send(404, { error: "not_found" });
          const patch = JSON.parse(rawBody || "{}");
          if (patch.amount !== undefined) rec.amount = patch.amount;
          rec.status = "pending_approval";
          return send(200, rec);
        }

        if (req.method === "GET" && singleMatch) {
          if (state.forceRetrieveError) {
            const errSpec = state.forceRetrieveError;
            state.forceRetrieveError = null;
            return send(errSpec.status || 500, errSpec.body || { error: { message: "upstream failure" } });
          }
          const id = singleMatch[1];
          const rec = state.requests.get(id);
          if (!rec) return send(404, { error: "not_found" });
          if (Array.isArray(state.pollSequence) && state.pollSequence.length > 0) {
            const next = state.pollSequence.shift();
            Object.assign(rec, next);
          }
          const include = (url.searchParams.get("include") || "").split(",").filter(Boolean);
          const payload = { ...rec };
          if (include.includes("shared_payment_token") && rec.status === "approved") {
            payload.shared_payment_token = { id: "spt_onlyForLocalTest" };
          }
          if (include.includes("link_pay_token") && rec.status === "approved") {
            payload.link_pay_token = SENTINEL_LPT;
          }
          if (include.includes("card") && rec.status === "approved") {
            payload.card = {
              id: "card_123",
              brand: "visa",
              number: SENTINEL_PAN,
              cvc: SENTINEL_CVC,
              last4: "9876",
              exp_month: 12,
              exp_year: 2028,
              billing_address: {
                name: "Colt Coan",
                postal_code: "78701",
              },
            };
          }
          return send(200, payload);
        }

        if (req.method === "GET" && url.pathname === "/spend_requests") {
          return send(200, { data: [...state.requests.values()] });
        }

        return send(404, { error: "not_found" });
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function guardedCart(merchantName, amount, checkoutId = "cart-1") {
  return {
    supportsOrderGuard: true,
    checkout: { merchantName, amount, checkoutId, currency: "usd", delivery: "Pickup",
      lineItems: [{ name: "Book", quantity: 1, unitAmount: amount, variant: null }] },
  };
}

// Simulate the host's owner action without opening a real browser or account.
async function reviewPurchase(payments, chat, run) {
  const surface = run.a2uiSurfaces.at(-1);
  const button = surface.components.find((c) => c.id === "payment_review");
  const opened = [];
  payments.openReview = (url) => opened.push(url);
  await payments.reviewAction(chat, surface, { name: button.action.event.name, sourceComponentId: button.id }).turn;
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^https:\/\/(?:app\.)?link\.com\//);
}

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-payments-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertNoSentinelLeaks(haystack, label) {
  const text = typeof haystack === "string" ? haystack : JSON.stringify(haystack);
  for (const secret of ALL_SENTINELS) {
    assert.equal(text.includes(secret), false, `Secret "${secret.slice(0, 12)}..." leaked in ${label}!`);
  }
  assert.equal(text.includes(`"cvc":"${SENTINEL_CVC}"`), false, `CVC leaked in ${label}!`);
  assert.equal(text.includes("client_secret"), false, `client_secret appeared in ${label}!`);
}

test("LinkWallet OAuth device flow seals tokens in vault, rotates refresh tokens atomically with coalescing, and revokes on disconnect", async (t) => {
  const dir = makeTempDir(t);
  const vault = new Vault(dir);
  const state = { calls: [], requests: new Map(), seq: 0, requireSecondPoll: true, expectedRefreshToken: SENTINEL_REFRESH, expiresIn: 30 };
  const server = await startFakeLinkServer(state);
  t.after(() => server.close());

  let now = 1_700_000_000_000;
  const wallet = new LinkWallet({
    dir,
    vault,
    authBaseUrl: server.url,
    apiBaseUrl: server.url,
    now: () => now,
  });

  assert.equal(wallet.isConnected(), false);
  const started = await wallet.startConnect();
  assert.equal(started.userCode, "BOTK-1234");
  assert.equal(started.deviceCode, undefined, "device_code must not be exposed to callers");
  assertNoSentinelLeaks(started, "startConnect response");

  // First poll: authorization_pending
  const p1 = await wallet.pollConnect(started.id);
  assert.equal(p1.status, "pending");

  // Second poll: connected
  const p2 = await wallet.pollConnect(started.id);
  assert.equal(p2.status, "connected");
  assert.equal(wallet.isConnected(), true);
  assert.equal(p2.wallet.email, "colt@example.com");
  assertNoSentinelLeaks(p2, "pollConnect response");
  assertNoSentinelLeaks(wallet.publicStatus(), "publicStatus");
  assertNoSentinelLeaks(readFileSync(join(dir, "link-wallet.json"), "utf8"), "link-wallet.json");

  // Concurrent refresh coalescing: expiresIn=30s < 60s expiry buffer triggers refresh once
  const [tok1, tok2, tok3] = await Promise.all([
    wallet.getAccessToken(),
    wallet.getAccessToken(),
    wallet.getAccessToken(),
  ]);
  assert.equal(tok1, SENTINEL_ACCESS_2);
  assert.equal(tok2, SENTINEL_ACCESS_2);
  assert.equal(tok3, SENTINEL_ACCESS_2);
  assert.equal(state.refreshCount, 1, "concurrent refreshes must coalesce into one rotation call");

  // Disconnect revokes remote token and wipes local vault entry
  const disc = await wallet.disconnect();
  assert.equal(disc.disconnected, true);
  assert.equal(disc.revoked, true);
  assert.equal(state.revokedCount, 1);
  assert.equal(wallet.isConnected(), false);
  assert.equal(vault.list().filter((e) => e.owner === "link-wallet").length, 0);
});

test("Validation & eligibility enforce 100-char context, 50,000 cent USD cap, spend limits, and verification", () => {
  assert.throws(
    () => validateSpendRequestInput({ credentialType: "card", amount: 1000, merchantName: "Shop", merchantUrl: "https://shop.test", context: "Too short" }),
    (err) => err.code === "context_too_short" && err.message.includes(String(MIN_CONTEXT_LENGTH)),
  );
  assert.throws(
    () => validateSpendRequestInput({ credentialType: "card", amount: MAX_USD_SPEND_CENTS + 1, currency: "usd", merchantName: "Shop", merchantUrl: "https://shop.test", context: LONG_CONTEXT }),
    (err) => err.code === "amount_exceeds_cap",
  );
  assert.throws(
    () => validateSpendRequestInput({ credentialType: "link_pay_token", amount: 1000, context: LONG_CONTEXT }),
    (err) => err.code === "missing_tab_id",
  );

  // Spend limits + verification checks
  assert.throws(
    () =>
      checkSpendEligibility(
        { agent_wallet_step_up: { status: "identity_verification", action_url: "https://link.com/verify" } },
        1000,
      ),
    (err) => err.code === "verification_required",
  );
  assert.throws(
    () =>
      checkSpendEligibility(
        {
          agent_wallet_step_up: { status: "complete", action_url: null },
          agent_wallet_spend_limits: {
            per_transaction: { limit: 2000 },
            daily: { limit: 50000, used: 0, remaining: 50000 },
            thirty_day: { limit: 100000, used: 0, remaining: 100000 },
          },
        },
        3500,
      ),
    (err) => err.code === "per_transaction_limit_exceeded",
  );
  assert.throws(
    () =>
      checkSpendEligibility(
        {
          agent_wallet_step_up: { status: "complete", action_url: null },
          agent_wallet_spend_limits: {
            per_transaction: { limit: 50000 },
            daily: { limit: 50000, used: 48000, remaining: 2000 },
            thirty_day: { limit: 100000, used: 48000, remaining: 52000 },
          },
        },
        3500,
      ),
    (err) => err.code === "daily_limit_exceeded",
  );
});

test("Status machine handles all 10 statuses, requires_action auto_resume deduplication, and POLLING_TIMEOUT without duplicates", async (t) => {
  assert.equal(shouldContinuePolling({ status: "created" }), true);
  assert.equal(shouldContinuePolling({ status: "pending_approval" }), true);
  assert.equal(
    shouldContinuePolling({ status: "requires_action", status_details: { requires_action: { next_action: { resolution: "auto_resume" } } } }),
    true,
  );
  assert.equal(
    shouldContinuePolling({ status: "requires_action", status_details: { requires_action: { next_action: { resolution: "manual" } } } }),
    false,
  );
  for (const terminal of ["approved", "denied", "expired", "canceled", "submitted", "succeeded", "failed"]) {
    assert.equal(shouldContinuePolling({ status: terminal }), false);
  }

  const dir = makeTempDir(t);
  const vault = new Vault(dir);
  const state = {
    calls: [],
    requests: new Map(),
    seq: 0,
    expectedRefreshToken: SENTINEL_REFRESH,
    pollSequence: [
      {
        status: "requires_action",
        status_details: { requires_action: { next_action: { resolution: "auto_resume", action_url: "https://link.com/3ds/1", expires_at: "2026-11-30T19:30:00Z" } } },
      },
      // Duplicate auto_resume payload — must NOT notify user a second time
      {
        status: "requires_action",
        status_details: { requires_action: { next_action: { resolution: "auto_resume", action_url: "https://link.com/3ds/1", expires_at: "2026-11-30T19:30:00Z" } } },
      },
      { status: "approved" },
    ],
  };
  const server = await startFakeLinkServer(state);
  t.after(() => server.close());

  const wallet = new LinkWallet({ dir, vault, authBaseUrl: server.url, apiBaseUrl: server.url });
  const started = await wallet.startConnect();
  await wallet.pollConnect(started.id);

  // Idempotency key returns same request without duplicate
  const first = await wallet.createSpendRequest({
    credentialType: "card",
    amount: 2500,
    merchantName: "Stripe Press",
    merchantUrl: "https://press.stripe.com",
    context: LONG_CONTEXT,
    idempotencyKey: "idem-order-42",
  });
  const second = await wallet.createSpendRequest({
    credentialType: "card",
    amount: 2500,
    merchantName: "Stripe Press",
    merchantUrl: "https://press.stripe.com",
    context: LONG_CONTEXT,
    idempotencyKey: "idem-order-42",
  });
  assert.equal(first.request.id, second.request.id);

  const shownActions = [];
  const res = await wallet.pollSpendRequest(first.request.id, {
    intervalMs: 1,
    maxAttempts: 5,
    sleep: async () => {},
    onAutoResumeAction: (na) => shownActions.push(na.action_url),
  });
  assert.equal(res.timedOut, false);
  assert.equal(res.request.status, "approved");
  assert.deepEqual(shownActions, ["https://link.com/3ds/1"], "auto_resume action must be shown once per action_url/expires_at");

  // POLLING_TIMEOUT returns timedOut=true with code=POLLING_TIMEOUT (not an exception)
  const pending = await wallet.createSpendRequest({
    credentialType: "card",
    amount: 1200,
    merchantName: "Bookshop",
    merchantUrl: "https://bookshop.test",
    context: LONG_CONTEXT,
  });
  const timed = await wallet.pollSpendRequest(pending.request.id, {
    intervalMs: 1,
    maxAttempts: 2,
    sleep: async () => {},
  });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.code, "POLLING_TIMEOUT");
  assert.equal(timed.request.status, "created");
});

test("Payment tools are strictly withheld in routines, tasks, workflows, helpers, subagents, panel refreshes, and member/shared chats", () => {
  const mockWs = {
    closing: false,
    active: new Map(),
    accessForTurn: (chat, task) => ({ member: Boolean(task?.member) }),
    peopleOf: (chatId) => ({ invited: chatId === "shared-chat" ? ["mem_1"] : [] }),
  };
  const payments = new AgentPayments(mockWs, {});
  const bot = { id: "bot_1", name: "Glory" };

  // Interactive private owner chat -> offered!
  const privateTask = { stopped: false, ended: false };
  const privateChat = { id: "priv-chat" };
  mockWs.active.set(privateChat.id, privateTask);
  const offered = payments.tools(bot, privateChat, {}, privateTask);
  assert.deepEqual(
    offered.map((t) => t.name).sort(),
    ["payment_cancel", "payment_fill", "payment_profile", "payment_request", "payment_status"],
  );

  // Withheld contexts
  assert.deepEqual(payments.tools(bot, { id: "c", helper: true }, {}, privateTask), [], "helper chat");
  assert.deepEqual(payments.tools(bot, { id: "c", subagent: true }, {}, privateTask), [], "subagent chat");
  assert.deepEqual(payments.tools(bot, privateChat, { scheduleId: "sched_1" }, privateTask), [], "routine run");
  assert.deepEqual(payments.tools(bot, privateChat, { taskId: "task_1" }, privateTask), [], "task board run");
  assert.deepEqual(payments.tools(bot, privateChat, { workflowRunId: "wfr_1" }, privateTask), [], "workflow run");
  assert.deepEqual(payments.tools(bot, privateChat, { panelId: "panel_1" }, privateTask), [], "panel refresh");
  assert.deepEqual(payments.tools(bot, privateChat, {}, { ...privateTask, unattended: true }), [], "unattended task");
  assert.deepEqual(payments.tools(bot, privateChat, {}, { ...privateTask, member: true }), [], "member turn");
  assert.deepEqual(payments.tools(bot, { id: "shared-chat" }, {}, privateTask), [], "shared owner chat with invited members");

  // Also verify single-source tool-policy enforcement
  const policyCtx = { accessForTurn: (chat, task) => ({ member: Boolean(task?.member) }) };
  assert.equal(policyFor(policyCtx, bot, privateChat, { scheduleId: "s1" }, privateTask, "payment_request"), "denied");
  assert.equal(policyFor(policyCtx, bot, privateChat, { taskId: "t1" }, privateTask, "payment_fill"), "denied");
  assert.equal(policyFor(policyCtx, bot, privateChat, {}, { ...privateTask, member: true }, "payment_request"), "denied");
});

test("Link SPT spend request binds to a Stripe profile, not a browser account", async t => {
  const dir = makeTempDir(t);
  const state = { calls: [], requests: new Map(), seq: 0, expectedRefreshToken: SENTINEL_REFRESH, pollSequence: [{ status: "approved" }] };
  const server = await startFakeLinkServer(state);
  t.after(() => server.close());
  const wallet = new LinkWallet({ dir, vault: new Vault(dir), authBaseUrl: server.url, apiBaseUrl: server.url });
  await wallet.pollConnect((await wallet.startConnect()).id);
  const input = { credentialType: "shared_payment_token", test: true, networkId: "profile_fixture", amount: 1299,
    currency: "usd", context: "Synthetic checkout for one identified item at the configured merchant with a verified total and explicit purchase request." };
  await assert.rejects(wallet.createSpendRequest({ ...input, networkId: "acct_invalid" }));
  const { request } = await wallet.createSpendRequest(input);
  assert.equal(request.network_id, input.networkId);
  assert.equal(request.merchant_account_id, undefined);
  const result = await wallet.retrieveSpendRequest(request.id, { include: [input.credentialType] });
  assert.equal(result.shared_payment_token.id, "spt_onlyForLocalTest");
  assert.ok(!JSON.stringify(wallet.listAudit()).includes("spt_onlyForLocalTest"));
});

test("End-to-end LPT flow: fake Link API + WebMCP checkout, final-submit total mismatch refused, exact match succeeds, zero secret leaks", async (t) => {
  const dir = makeTempDir(t);
  const vault = new Vault(dir);
  const state = {
    calls: [],
    requests: new Map(),
    seq: 0,
    expectedRefreshToken: SENTINEL_REFRESH,
    pollSequence: [{ status: "approved" }],
  };
  const server = await startFakeLinkServer(state);
  t.after(() => server.close());

  const wallet = new LinkWallet({ dir, vault, authBaseUrl: server.url, apiBaseUrl: server.url });
  const started = await wallet.startConnect();
  await wallet.pollConnect(started.id);

  // Simulated checkout page total (first mismatched at $42.00, then updated & matched at $35.00)
  let currentCheckoutTotal = 4200;
  const checkoutId = "cart-1";
  let protectedTab = false;
  let capturedLptToken = null;
  let submittedCheckout = false;

  const fakeBrowserBridge = {
    devices: () => [{ id: "ext_1", name: "Chrome", connected: true, enabled: true }],
    call: async (name) => {
      if (name === "browser_tabs") {
        return {
          tabs: [{ id: 101, ...(protectedTab ? { url:'',paymentLocked:true } : {url:'https://checkout.stripe.com/c/pay/cs_test_1'}) }],
        };
      }
      return {};
    },
    paymentInspect: async (_deviceId, args) => {
      assert.equal(args.tabId, 101);
      return {
        supported: true,
        method: "webmcp",
        merchantAccountId: "acct_1StripePressDemo",
        merchantName: "Stripe Press",
        ...guardedCart("Stripe Press", 3500, checkoutId),
      };
    },
    paymentLptFill: async (_deviceId, args) => {
      capturedLptToken = args.token;
      if (args.submit && currentCheckoutTotal !== args.expectedAmount) {
        return {
          filled: true,
          method: "webmcp",
          submitted: false,
          submitRefused: "amount_mismatch",
          pageTotal: currentCheckoutTotal,
        };
      }
      if (args.submit) submittedCheckout = true;
      return {
        filled: true,
        method: "webmcp",
        submitted: args.submit === true,
        pageTotal: currentCheckoutTotal,
      };
    },
  };

  const bot = { id: "bot_1", name: "Glory" };
  const chat = { id: "chat_priv_1", messages: [] };
  const run = { chatId: chat.id, a2uiSurfaces: [] };
  const task = { stopped: false, ended: false };
  const rememberedSecrets = [];
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    state: { runs: [run] },
    save: () => {},
    chat: () => chat,
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    secureInputs: { rememberSecrets: (list) => rememberedSecrets.push(...list) },
  };

  const payments = new AgentPayments(fakeWs, {
    linkWallet: () => wallet,
    browserTools: () => fakeBrowserBridge,
    pollIntervalMs: 1,
    pollTimeoutMs: 5000,
  });

  const tools = Object.fromEntries(payments.tools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // 1. Model requests LPT payment
  const requestPurchase = () => tools.payment_request.handler({
    intent: "purchase",
    credentialType: "link_pay_token",
    amount: 3500,
    currency: "usd",
    tabId: 101,
    context: LONG_CONTEXT,
    totals: [{ type: "total", displayText: "Total", amount: 3500 }],
  });
  const inspect = fakeBrowserBridge.paymentInspect;
  for (const [refusalCode, expected] of [["duplicate_fields", "duplicate_fields"], ["untrusted-value", "checkout_unverified"]]) {
    fakeBrowserBridge.paymentInspect = async () => ({ supported: false, refusalCode });
    await assert.rejects(requestPurchase(), err => err.code === expected && !err.message.includes("untrusted-value") &&
      !err.message.includes(expected) && (expected !== 'duplicate_fields' || err.message.includes('Close the extra payment form')));
    const rows = wallet.listAudit({ limit: 50 });
    assert.ok(rows.some(row => row.action === `refused_${expected}`));
    assert.ok(!JSON.stringify(rows).includes("untrusted-value"));
  }
  fakeBrowserBridge.paymentInspect = inspect;
  const reqOut = await requestPurchase();
  const parsedReq = JSON.parse(reqOut);
  assert.ok(parsedReq.handle.startsWith("pay_"));
  assert.equal(parsedReq.status, "approved");
  assert.equal(parsedReq.amount, 3500);
  assert.equal(parsedReq.merchantAccountId, "acct_1StripePressDemo");
  assert.equal(parsedReq.link_pay_token, undefined);
  assertNoSentinelLeaks(reqOut, "payment_request tool output");

  // Approval A2UI card was rendered in the run
  assert.equal(run.a2uiSurfaces.length, 1);
  assertNoSentinelLeaks(run.a2uiSurfaces, "A2UI approval surface");
  await reviewPurchase(payments, chat, run);

  // 2. Final-submit guard refuses when page total ($42.00) != approved amount ($35.00)
  const mismatchOut = await tools.payment_fill.handler({
    handle: parsedReq.handle,
    tabId: 101,
    submit: true,
  });
  const parsedMismatch = JSON.parse(mismatchOut);
  assert.equal(parsedMismatch.submitted, false);
  assert.equal(parsedMismatch.submitRefused, "amount_mismatch");
  assert.equal(parsedMismatch.pageTotal, 4200);
  assert.equal(parsedMismatch.approvedAmount, 3500);
  assert.equal(parsedMismatch.status, 'invalid');
  assert.match(parsedMismatch.message, /before submission/);
  assert.doesNotMatch(parsedMismatch.message, /check (with |the )?merchant|re-approval/i);
  assert.equal(submittedCheckout, false);
  assert.equal(capturedLptToken, SENTINEL_LPT, "extension received the LPT directly from host");
  assertNoSentinelLeaks(mismatchOut, "payment_fill mismatch output");

  // 3. When checkout page total equals approved amount ($35.00), final submit succeeds
  currentCheckoutTotal = 3500;
  protectedTab = true;
  await assert.rejects(() => tools.payment_fill.handler({ handle: parsedReq.handle, tabId: 101, submit: true }), /no longer active/);
  state.pollSequence.push({ status: "approved" });
  const fresh = JSON.parse(await requestPurchase());
  assert.notEqual(fresh.handle, parsedReq.handle);
  assert.notEqual(fresh.id, parsedReq.id);
  await reviewPurchase(payments, chat, run);
  const fillOut = await tools.payment_fill.handler({
    handle: fresh.handle,
    tabId: 101,
    submit: true,
  });
  const parsedFill = JSON.parse(fillOut);
  assert.equal(parsedFill.status, 'submitted');
  assert.equal(parsedFill.ordered, false);
  assert.equal(parsedFill.failureStage, undefined);
  assert.equal(parsedFill.applied, true);
  assert.equal(parsedFill.submitted, true);
  assert.equal(parsedFill.pageTotal, 3500);
  assert.equal(submittedCheckout, true);
  assertNoSentinelLeaks(fillOut, "payment_fill success output");

  // 4. Verify card response redaction keeps only brand + last4, never PAN or CVC
  const sanitizedCard = sanitizeSpendRequestForModel({
    id: "lsrq_card",
    status: "approved",
    credential_type: "card",
    amount: 2000,
    currency: "usd",
    card: { brand: "visa", number: SENTINEL_PAN, cvc: SENTINEL_CVC, last4: "9876" },
  }, { handle: "pay_card_1" });
  assert.deepEqual(sanitizedCard.card, { brand: "visa", last4: "9876" });
  assertNoSentinelLeaks(sanitizedCard, "sanitized card metadata");

  // 5. Grep audit log + wallet state file + A2UI surfaces for any leaked credential values
  const auditRows = wallet.listAudit({ limit: 50 });
  assert.ok(auditRows.length >= 3);
  assertNoSentinelLeaks(auditRows, "payments audit log API");
  assertNoSentinelLeaks(readFileSync(join(dir, "payments-audit.jsonl"), "utf8"), "payments-audit.jsonl file");
  assertNoSentinelLeaks(readFileSync(join(dir, "link-wallet.json"), "utf8"), "link-wallet.json file");
  assertNoSentinelLeaks(wallet.publicStatus(), "wallet.publicStatus()");
  assert.ok(rememberedSecrets.includes(SENTINEL_LPT), "host registered LPT with secret scrubber for defense-in-depth");

  // 6. The approval URL is opened only by the host, never embedded in the surface.
  const pendingCardMsgs = buildPaymentApprovalA2uiMessages({
    surfaceId: "pay_card_demo",
    canReview: true,
    merchant: "Stripe Press",
    amount: 3500,
    currency: "usd",
    context: LONG_CONTEXT,
    status: "pending_approval",
    approvalUrl: "https://link.com/approve/lsrq_1",
    spendRequestId: "lsrq_1",
    credentialType: "link_pay_token",
  });
  assertNoSentinelLeaks(pendingCardMsgs, "pending A2UI card");
  const openBtn = pendingCardMsgs[1].updateComponents.components.find((c) => c.id === "payment_review");
  assert.deepEqual(openBtn.action, { event: { name: "payment_review" } });
  assert.doesNotMatch(JSON.stringify(pendingCardMsgs), /openUrl|link\.com\/approve/);
});

test("Real LinkHost + createRuntime wire paymentInspect/paymentLptFill, advertise payments-v1, and sanitize+audit linkWalletCancel (Crit #1, High #8, Med #11)", async (t) => {
  const dir = makeTempDir(t);
  const state = {
    calls: [],
    requests: new Map(),
    seq: 0,
    expectedRefreshToken: SENTINEL_REFRESH,
    pollSequence: [{ status: "approved" }],
  };
  const server = await startFakeLinkServer(state);
  t.after(() => server.close());

  // 1. Verify LinkHost exposes paymentInspectBrowser & paymentLptFillBrowser delegating to link.browser
  const inspectCalls = [];
  const fillCalls = [];
  const hostProtoCheck = typeof LinkHost.prototype.paymentInspectBrowser === "function" &&
    typeof LinkHost.prototype.paymentLptFillBrowser === "function";
  assert.equal(hostProtoCheck, true, "LinkHost must implement paymentInspectBrowser and paymentLptFillBrowser");

  seedBots(dir);
  const host = headlessHost({ version: "9.9.9-test", platform: "linux", env: { ...process.env } });
  const rt = await createRuntime({
    host,
    dataDir: dir,
    trial: true,
    link: { port: 0, announce: false },
  });
  t.after(async () => {
    await rt.stop().catch(() => {});
  });
  await rt.listening;

  // Replace linkWallet with fake-server wallet using the runtime's real vault & dir
  const testWallet = new LinkWallet({ dir, vault: rt.workspace.vault, authBaseUrl: server.url, apiBaseUrl: server.url });
  rt.workspace.linkWallet = testWallet;

  // Verify capability advertisement (High #8)
  assert.equal(PAYMENTS, "payments-v1");
  assert.ok(rt.linkBackend.capabilities.includes("payments-v1"), "runtime must advertise payments-v1 capability");

  // Connect fake Link wallet
  const started = await testWallet.startConnect();
  await testWallet.pollConnect(started.id);

  // Stub the LinkHost browser controller's internal paymentInspect / paymentLptFill + call
  rt.link.browser.listDevices = () => [{ id: "ext_real", name: "Chrome", connected: true, enabled: true }];
  rt.link.browser.call = async (name) => {
    if (name === "browser_tabs") {
      return { tabs: [{ id: 77, url: "https://checkout.stripe.com/c/pay/cs_rt", title: "Runtime Store" }] };
    }
    return {};
  };
  rt.link.browser.paymentInspect = async (deviceId, args) => {
    inspectCalls.push({ deviceId, args });
    return { supported: true, method: "webmcp", merchantAccountId: "acct_1RuntimeDemo", merchantName: "Runtime Store", ...guardedCart("Runtime Store", 2500) };
  };
  rt.link.browser.paymentLptFill = async (deviceId, args) => {
    fillCalls.push({ deviceId, tokenSeen: Boolean(args.token), expectedAmount: args.expectedAmount, submit: args.submit });
    return { filled: true, method: "webmcp", submitted: true, pageTotal: 2500 };
  };

  // Run payment_request + payment_fill through the REAL runtime browserTools wiring -> LinkHost -> link.browser
  const bot = rt.workspace.state.bots[0];
  const chatId = rt.workspace.createChat(bot.id);
  const chat = rt.workspace.state.chats.find((c) => c.id === chatId);
  const run = { id: "r-rt", chatId: chat.id, botId: bot.id, a2uiSurfaces: [] };
  rt.workspace.state.runs.push(run);
  const task = { stopped: false, ended: false };
  rt.workspace.active.set(chat.id, task);

  const tools = Object.fromEntries(rt.workspace.agentPayments.tools(bot, chat, run, task).map((tool) => [tool.name, tool]));
  const reqOut = JSON.parse(await tools.payment_request.handler({
    intent: "purchase",
    credentialType: "link_pay_token",
    amount: 2500,
    currency: "usd",
    tabId: 77,
    context: LONG_CONTEXT,
  }));
  assert.equal(inspectCalls.length, 1, "payment_request must route through LinkHost.paymentInspectBrowser");
  assert.equal(inspectCalls[0].deviceId, "ext_real");
  assert.equal(reqOut.merchantAccountId, "acct_1RuntimeDemo");
  await reviewPurchase(rt.workspace.agentPayments, chat, run);

  const fillOut = JSON.parse(await tools.payment_fill.handler({
    handle: reqOut.handle,
    tabId: 77,
    submit: true,
  }));
  assert.equal(fillCalls.length, 1, "payment_fill must route through LinkHost.paymentLptFillBrowser");
  assert.equal(fillCalls[0].deviceId, "ext_real");
  assert.equal(fillCalls[0].tokenSeen, true);
  assert.equal(fillOut.applied, true);
  assert.equal(fillOut.submitted, true);

  // Verify runtime.linkWalletCancel sanitizes response and writes an audit entry (Med #11)
  const pendingReq = await testWallet.createSpendRequest({
    credentialType: "card",
    amount: 1500,
    merchantName: "Cancel Test Shop",
    merchantUrl: "https://shop.test",
    context: LONG_CONTEXT,
  });
  const auditBefore = testWallet.listAudit({ limit: 50 }).length;
  const cancelled = await rt.handlers.linkWalletCancel(pendingReq.request.id);
  assert.equal(cancelled.status, "canceled");
  assertNoSentinelLeaks(cancelled, "runtime linkWalletCancel response");
  assert.equal("link_pay_token" in cancelled, false);
  const auditAfter = testWallet.listAudit({ limit: 50 });
  assert.equal(auditAfter.length, auditBefore + 1, "linkWalletCancel must record an audit entry");
  assert.equal(auditAfter[0].status, "canceled");
});

test("URL host pinning rejects non-Link, lookalike, http, and javascript URLs everywhere (High #6)", () => {
  assert.equal(validateLinkExternalUrl("https://app.link.com/approve/1", LINK_APPROVAL_HOSTS), "https://app.link.com/approve/1");
  assert.equal(validateLinkExternalUrl("https://app.link.com/device?code=1", LINK_VERIFICATION_HOSTS), "https://app.link.com/device?code=1");
  assert.equal(validateLinkExternalUrl("https://login.link.com/device?code=1", LINK_VERIFICATION_HOSTS), "https://login.link.com/device?code=1");

  for (const bad of [
    "javascript:alert(1)",
    "http://app.link.com/approve/1",
    "https://evil.example.com/approve/1",
    "https://app.link.com.evil.example/approve/1",
    "https://notlink.com/approve/1",
    "file:///etc/passwd",
  ]) {
    assert.throws(
      () => validateLinkExternalUrl(bad, LINK_APPROVAL_HOSTS),
      { code: "untrusted_link_url" },
      `must reject ${bad}`,
    );
    assert.throws(
      () => validateLinkExternalUrl(bad, LINK_VERIFICATION_HOSTS),
      { code: "untrusted_link_url" },
      `verification must reject ${bad}`,
    );
  }

  // sanitizeSpendRequestForModel strips evil approval_url and next_action.action_url
  const sanitized = sanitizeSpendRequestForModel({
    id: "lsrq_evil",
    status: "requires_action",
    credential_type: "link_pay_token",
    amount: 2000,
    currency: "usd",
    approval_url: "https://evil.phish.test/steal",
    next_action: { type: "verify", action_url: "javascript:alert(1)", auto_resume: false },
  });
  assert.equal(sanitized.approvalUrl, undefined);
  assert.equal(sanitized.nextAction?.actionUrl, undefined);

  // buildPaymentApprovalA2uiMessages omits Open in Link button for evil/non-Link URLs
  const evilCard = buildPaymentApprovalA2uiMessages({
    surfaceId: "pay_evil",
    merchant: "Evil",
    amount: 2000,
    currency: "usd",
    context: LONG_CONTEXT,
    status: "pending_approval",
    approvalUrl: "https://evil.phish.test/steal",
    spendRequestId: "lsrq_evil",
    credentialType: "link_pay_token",
  });
  const btn = evilCard[1].updateComponents.components.find((c) => c.id === "open_btn");
  assert.equal(btn, undefined, "A2UI approval card must omit openUrl button when URL fails Link host allowlist");
});

test("Vault locked fails closed across pollConnect/disconnect/getAccessToken and concurrent 401 refreshes coalesce (High #7)", async (t) => {
  const dir = makeTempDir(t);
  const vault = new Vault(dir);
  let force401Once = true;
  let refreshCount = 0;

  const server = await new Promise((resolve) => {
    let activeAccess = SENTINEL_ACCESS;
    const s = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const url = new URL(req.url, "http://127.0.0.1");
        const bodyText = Buffer.concat(chunks).toString("utf8");
        const json = (code, obj) => {
          res.writeHead(code, { "content-type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        if (req.method === "POST" && url.pathname === "/device/code") {
          return json(200, {
            device_code: SENTINEL_DEVICE,
            user_code: "LOCK-1111",
            verification_uri: `http://127.0.0.1:${s.address().port}/device`,
            expires_in: 600,
            interval: 1,
          });
        }
        if (req.method === "POST" && url.pathname === "/device/token") {
          const p = new URLSearchParams(bodyText);
          if (p.get("grant_type") === "refresh_token") {
            refreshCount += 1;
            activeAccess = SENTINEL_ACCESS_2;
            setTimeout(() => {
              json(200, {
                access_token: SENTINEL_ACCESS_2,
                refresh_token: SENTINEL_REFRESH_2,
                expires_in: 3600,
                token_type: "Bearer",
              });
            }, 30);
            return;
          }
          return json(200, {
            access_token: SENTINEL_ACCESS,
            refresh_token: SENTINEL_REFRESH,
            expires_in: 3600,
            token_type: "Bearer",
          });
        }
        if (req.method === "GET" && url.pathname === "/userinfo") {
          const auth = req.headers.authorization || "";
          if (force401Once && auth === `Bearer ${SENTINEL_ACCESS}`) {
            // Reject BOTH concurrent calls with 401 so both race into 401 refresh!
            return json(401, { error: "invalid_token" });
          }
          return json(200, {
            email: "locked-test@example.com",
            default_spend_request_currency: "usd",
            agent_wallet_spend_limits: { per_transaction: { limit: 50000 }, daily: { limit: 100000, remaining: 100000 } },
            agent_wallet_step_up: { status: "complete", action_url: null },
          });
        }
        return json(404, { error: "not_found" });
      });
    });
    s.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${s.address().port}`, close: () => s.close() }));
  });
  t.after(() => server.close());

  const wallet = new LinkWallet({ dir, vault, authBaseUrl: server.url, apiBaseUrl: server.url });
  const started = await wallet.startConnect();

  // Simulate locked vault during pollConnect -> must throw vault_locked
  const origLocked = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(vault), "locked");
  let simulatedLocked = true;
  Object.defineProperty(vault, "locked", { configurable: true, get: () => simulatedLocked });
  await assert.rejects(() => wallet.pollConnect(started.id), (err) => err.code === "vault_locked");

  // Unlock and complete connect
  simulatedLocked = false;
  const conn = await wallet.pollConnect(started.id);
  assert.equal(conn.status, "connected");

  // Concurrent 401s on getUserInfo MUST coalesce into a SINGLE refresh call!
  const [u1, u2] = await Promise.all([
    wallet.getUserInfo({ force: true }),
    wallet.getUserInfo({ force: true }),
  ]);
  assert.equal(u1.email, "locked-test@example.com");
  assert.equal(u2.email, "locked-test@example.com");
  assert.equal(refreshCount, 1, "concurrent 401 responses must coalesce into exactly 1 refresh_token call");

  // Lock vault again -> getAccessToken and disconnect MUST fail closed with vault_locked
  simulatedLocked = true;
  await assert.rejects(() => wallet.getAccessToken(), (err) => err.code === "vault_locked");
  await assert.rejects(() => wallet.disconnect(), (err) => err.code === "vault_locked");
  if (origLocked) Object.defineProperty(vault, "locked", origLocked);
});

test("Secret scrubbing covers LPT 30m TTL, BrowserTools errors, payment tool errors, updateSpendRequest limits, and CLI connect --json (Med #9, #10, #11)", async (t) => {
  const dir = makeTempDir(t);
  const vault = new Vault(dir);
  const state = {
    calls: [],
    requests: new Map(),
    seq: 0,
    expectedRefreshToken: SENTINEL_REFRESH,
    pollSequence: [{ status: "approved" }],
    userInfo: {
      email: "cap@example.com",
      default_spend_request_currency: "usd",
      agent_wallet_spend_limits: { per_transaction: { limit: 4000 }, daily: { limit: 4000, remaining: 4000 } },
      agent_wallet_step_up: { status: "complete", action_url: null },
    },
  };
  const server = await startFakeLinkServer(state);
  t.after(() => server.close());

  const wallet = new LinkWallet({ dir, vault, authBaseUrl: server.url, apiBaseUrl: server.url });
  const started = await wallet.startConnect();
  await wallet.pollConnect(started.id);

  // Med #11: updateSpendRequest checks spend limits when amount increases beyond per-transaction limit ($40)
  const req = await wallet.createSpendRequest({
    credentialType: "card",
    amount: 2000,
    merchantName: "Limit Shop",
    merchantUrl: "https://limit.test",
    context: LONG_CONTEXT,
  });
  await assert.rejects(
    () => wallet.updateSpendRequest(req.request.id, { amount: 4500 }),
    /per-transaction limit/i,
    "updateSpendRequest must enforce spend limits on amount update",
  );

  // Med #9: rememberSecrets gets LPT_VALIDITY_MS (30 min) TTL & thrown errors from payment_fill/status/cancel are scrubbed
  const rememberCalls = [];
  const bot = { id: "bot_1", name: "Glory" };
  const chat = { id: "chat_scrub", messages: [] };
  const run = { chatId: chat.id, a2uiSurfaces: [] };
  const task = { stopped: false, ended: false };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    state: { runs: [run] },
    save: () => {},
    chat: () => chat,
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    secureInputs: {
      rememberSecrets: (list, ttl) => rememberCalls.push({ list, ttl }),
      scrubRecent: (text) => String(text).replaceAll(SENTINEL_LPT, "[REDACTED_RECENT]"),
    },
  };
  const failingBridge = {
    devices: () => [{ id: "ext_1", name: "Chrome", connected: true, enabled: true }],
    call: async (name) =>
      name === "browser_tabs"
        ? { tabs: [{ id: 101, url: "https://checkout.stripe.com/c/pay/1", title: "Shop" }] }
        : {},
    paymentInspect: async () => ({ supported: true, method: "webmcp", merchantAccountId: "acct_1Test", merchantName: "Shop" }),
    paymentLptFill: async () => {
      throw new Error(`Inject failed with token ${SENTINEL_LPT} and access ${SENTINEL_ACCESS}`);
    },
  };
  const payments = new AgentPayments(fakeWs, {
    linkWallet: () => wallet,
    browserTools: () => failingBridge,
    pollIntervalMs: 1,
    pollTimeoutMs: 5000,
  });
  const tools = Object.fromEntries(payments.tools(bot, chat, run, task).map((tool) => [tool.name, tool]));
  const created = JSON.parse(await tools.payment_request.handler({
    credentialType: "link_pay_token",
    amount: 2000,
    currency: "usd",
    tabId: 101,
    context: LONG_CONTEXT,
  }));

  await assert.rejects(
    () => tools.payment_fill.handler({ handle: created.handle, tabId: 101, submit: false }),
    (err) => {
      assertNoSentinelLeaks(err.message, "payment_fill thrown error");
      return true;
    },
  );
  assert.equal(rememberCalls.length, 1);
  assert.equal(rememberCalls[0].ttl, LPT_VALIDITY_MS, "rememberSecrets must use 30-minute LPT_VALIDITY_MS TTL");

  // Med #9: BrowserExtensionTools scrubs thrown errors from browser calls
  const bt = new BrowserExtensionTools(fakeWs, () => ({
    tools: () => [{ name: "browser_tabs", description: "List browser tabs", parameters: { type: "object", properties: {} } }],
    call: async () => {
      throw new Error(`CDP error leaked ${SENTINEL_LPT}`);
    },
  }));
  const btTools = Object.fromEntries(bt.tools(bot, chat, run, task).map((tool) => [tool.name, tool]));
  await assert.rejects(
    () => btTools.browser_tabs.handler({}),
    (err) => {
      assert.equal(err.message.includes(SENTINEL_LPT), false, "BrowserTools error must be scrubbed");
      assert.match(err.message, /\[REDACTED_RECENT\]/);
      return true;
    },
  );

  // Med #10: CLI `botkins payments connect --json` returns immediately with verification URL & code without hanging
  const ctrl = paymentsApi({
    handlers: {
      linkWalletConnectStart: async () => ({
        id: "conn_1",
        userCode: "JSON-9999",
        verificationUrl: "https://login.link.com/device",
        verificationUrlComplete: "https://login.link.com/device?user_code=JSON-9999",
        expiresAt: Date.now() + 600_000,
        intervalSec: 5,
      }),
      linkWalletConnectPoll: async () => {
        throw new Error("payments connect --json must NOT block polling!");
      },
    },
    log: () => {},
  });
  let out = "";
  let err = "";
  const exit = await cliMain(["payments", "connect", "--json"], {
    stdout: { write: (s) => void (out += s), isTTY: false },
    stderr: { write: (s) => void (err += s), isTTY: false },
    stdin: Readable.from([]),
    env: { BOTKINS_DATA_DIR: dir },
    client: {
      running: async () => true,
      hello: async () => ({ app: "botkins", api: 1, version: "9.9.9", pid: 1 }),
      call: async (method, ...args) => ctrl[method](args),
    },
  });
  assert.equal(exit, 0, err);
  const parsedCli = JSON.parse(out);
  assert.equal(parsedCli.userCode, "JSON-9999");
  assert.equal(parsedCli.verificationUrlComplete, "https://login.link.com/device?user_code=JSON-9999");
});

test("PR 2 virtual card flow: Link test mode, site/origin check, point-of-use retrieval, total guard, zeroing, and full PAN/CVC redaction", async (t) => {
  const dir = makeTempDir(t);
  const vault = new Vault(dir);
  const state = {
    calls: [],
    requests: new Map(),
    seq: 0,
    expectedRefreshToken: SENTINEL_REFRESH,
    pollSequence: [{ status: "approved" }],
  };
  const server = await startFakeLinkServer(state);
  t.after(() => server.close());

  const wallet = new LinkWallet({ dir, vault, authBaseUrl: server.url, apiBaseUrl: server.url });
  const started = await wallet.startConnect();
  await wallet.pollConnect(started.id);

  // 1. Validation: test: true is accepted for card and rejected for link_pay_token
  const validTestCard = validateSpendRequestInput({
    credentialType: "card",
    amount: 3500,
    currency: "usd",
    merchantName: "Stripe Press",
    merchantUrl: "https://press.stripe.com/working-in-public",
    test: true,
    context: LONG_CONTEXT,
  });
  assert.equal(validTestCard.test, true);

  assert.throws(
    () =>
      validateSpendRequestInput({
        credentialType: "link_pay_token",
        amount: 3500,
        currency: "usd",
        tabId: 10,
        test: true,
        context: LONG_CONTEXT,
      }),
    (err) => err.code === "test_mode_unsupported",
    "test: true must be rejected for link_pay_token",
  );

  // Exact-origin helper checks (Finding #1: sibling subdomains, different ports, credentials, non-loopback HTTP all refused)
  assert.equal(isCardCheckoutTabAllowed("https://press.stripe.com/checkout", "https://press.stripe.com/book"), true);
  assert.equal(isCardCheckoutTabAllowed("https://checkout.stripe.com/c/1", "https://press.stripe.com/book"), false);
  assert.equal(isCardCheckoutTabAllowed("https://checkout.stripe.com/c/1", "https://press.stripe.com/book", "https://checkout.stripe.com"), true);
  assert.equal(isCardCheckoutTabAllowed("https://press.stripe.com:8443/checkout", "https://press.stripe.com/book"), false);
  assert.equal(isCardCheckoutTabAllowed("https://user:pass@press.stripe.com/checkout", "https://press.stripe.com/book"), false);
  assert.equal(isCardCheckoutTabAllowed("https://evil.example/checkout", "https://press.stripe.com/book"), false);
  assert.equal(isCardCheckoutTabAllowed("http://press.stripe.com/checkout", "https://press.stripe.com/book"), false);
  assert.equal(isCardCheckoutTabAllowed("http://127.0.0.1:4100/checkout", "http://127.0.0.1:4100/cart"), true);
  assert.equal(isCardCheckoutTabAllowed("http://127.0.0.1:4101/checkout", "http://127.0.0.1:4100/cart"), false);
  assert.equal(isCardCheckoutTabAllowed("http://localhost:4100/checkout", "http://127.0.0.1:4100/cart"), false);

  // 2. Full AgentPayments virtual card checkout flow
  const rememberedSecrets = [];
  let rememberedTtl = null;
  const bot = { id: "bot_1", name: "Glory" };
  const chat = { id: "chat_card_pr2", messages: [] };
  const run = { chatId: chat.id, a2uiSurfaces: [] };
  const task = { stopped: false, ended: false };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    state: { runs: [run] },
    save: () => {},
    chat: () => chat,
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    secureInputs: {
      rememberSecrets: (list, ttl) => {
        rememberedSecrets.push(...list);
        rememberedTtl = ttl;
      },
      scrubRecent: (text) => {
        let out = String(text);
        for (const s of rememberedSecrets) out = out.replaceAll(s, "[REDACTED_RECENT]");
        return out;
      },
    },
  };

  let currentPageTotal = 4200; // Start mismatched ($42.00 vs approved $35.00)
  const cardFillCalls = [];
  let checkoutId = "cart-1";
  const fakeBridge = {
    paymentInspect: async () => guardedCart("Stripe Press", 3500, checkoutId),
    devices: () => [{ id: "ext_1", name: "Chrome", connected: true, enabled: true }],
    call: async (name) => {
      if (name === "browser_tabs") {
        return {
          tabs: [
            { id: 42, url: "https://press.stripe.com/checkout", title: "Stripe Press Checkout" },
            { id: 99, url: "https://evil-phish.example/checkout", title: "Evil Checkout" },
          ],
        };
      }
      return {};
    },
    paymentCardFill: async (deviceId, payload) => {
      cardFillCalls.push({
        deviceId,
        tabId: payload.tabId,
        origin: payload.origin,
        panSeen: payload.card?.number === SENTINEL_PAN,
        cvcSeen: payload.card?.cvc === SENTINEL_CVC,
        expMonth: payload.card?.expMonth,
        expYear: payload.card?.expYear,
        holder: payload.card?.cardholderName,
        postalCode: payload.card?.postalCode,
        expectedAmount: payload.expectedAmount,
        submit: payload.submit,
        cardRef: payload.card,
      });
      if (payload.submit && payload.expectedAmount !== currentPageTotal) {
        return {
          filled: false,
          filledFields: [],
          frameCount: 0,
          submitted: false,
          secretTabProtected: false,
          submitRefused: "amount_mismatch",
          pageTotal: currentPageTotal,
        };
      }
      return {
        filled: true,
        filledFields: ["number", "expiry", "cvc", "cardholderName", "postalCode"],
        frameCount: 2,
        submitted: payload.submit === true,
        secretTabProtected: true,
        pageTotal: currentPageTotal,
      };
    },
  };

  const payments = new AgentPayments(fakeWs, {
    linkWallet: () => wallet,
    browserTools: () => fakeBridge,
    pollIntervalMs: 1,
    pollTimeoutMs: 5000,
  });
  const tools = Object.fromEntries(payments.tools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  // Request a virtual card in Link test mode
  const requestPurchase = () => tools.payment_request.handler({
    intent: "purchase", tabId: 42,
    credentialType: "card",
    amount: 3500,
    currency: "usd",
    merchantName: "Stripe Press",
    merchantUrl: "https://press.stripe.com/working-in-public",
    test: true,
    context: LONG_CONTEXT,
  });
  const reqOut = JSON.parse(await requestPurchase());
  await reviewPurchase(payments, chat, run);
  assert.equal(reqOut.status, "approved");
  assert.ok(reqOut.handle.startsWith("pay_"));
  assertNoSentinelLeaks(reqOut, "card payment_request output");

  // Confirm POST /spend_requests forwarded test: true and never requested include=card at creation time
  const createCall = state.calls.find((c) => c.method === "POST" && c.path === "/spend_requests");
  assert.equal(JSON.parse(createCall.body).test, true, "POST /spend_requests must forward test: true");
  assert.equal(
    state.calls.some((c) => c.path.includes("include=card")),
    false,
    "card credentials must NOT be fetched until payment_fill",
  );

  // Refusal on unrelated merchant tab
  await assert.rejects(
    () => tools.payment_fill.handler({ handle: reqOut.handle, tabId: 99, submit: true }),
    /does not match the approved merchant/i,
  );
  assert.equal(cardFillCalls.length, 0);

  // Final-submit guard: mismatched page total ($42.00 vs $35.00) refuses submit
  const mismatchOut = JSON.parse(await tools.payment_fill.handler({
    handle: reqOut.handle,
    tabId: 42,
    submit: true,
  }));
  assert.equal(mismatchOut.applied, false);
  assert.equal(mismatchOut.submitted, false);
  assert.equal(mismatchOut.submitRefused, "amount_mismatch");
  assert.equal(mismatchOut.pageTotal, 4200);
  assertNoSentinelLeaks(mismatchOut, "card payment_fill mismatch output");

  // Matching total ($35.00): fills card, zeroes transient payload, returns ONLY safe brand + last4
  currentPageTotal = 3500;
  await assert.rejects(() => tools.payment_fill.handler({ handle: reqOut.handle, tabId: 42, submit: true }), /no longer active/);
  checkoutId = "cart-2";
  state.pollSequence.push({ status: "approved" });
  const fresh = JSON.parse(await requestPurchase());
  await reviewPurchase(payments, chat, run);
  const okOut = JSON.parse(await tools.payment_fill.handler({
    handle: fresh.handle,
    tabId: 42,
    submit: true,
  }));
  assert.equal(okOut.applied, true);
  assert.equal(okOut.credentialType, "card");
  assert.equal(okOut.submitted, true);
  assert.equal(okOut.secretTabProtected, true);
  assert.equal(okOut.card, undefined, "host-only purchase must not expose virtual card metadata");
  const audit = wallet.listAudit({ limit: 50 }).find((entry) => entry.action === "filled_and_submitted");
  assert.deepEqual({ brand: audit.cardBrand, last4: audit.cardLast4 }, { brand: "visa", last4: "9876" });
  assert.deepEqual(okOut.filledFields, ["number", "expiry", "cvc", "cardholderName", "postalCode"]);
  assertNoSentinelLeaks(okOut, "card payment_fill success output");

  // Verify extension received complete card data and host immediately zeroed the transient card object
  const lastCall = cardFillCalls[cardFillCalls.length - 1];
  assert.equal(lastCall.panSeen, true);
  assert.equal(lastCall.cvcSeen, true);
  assert.equal(lastCall.expMonth, 12);
  assert.equal(lastCall.expYear, 2028);
  assert.equal(lastCall.holder, "Colt Coan");
  assert.equal(lastCall.postalCode, "78701");
  assert.equal("number" in lastCall.cardRef, false, "host must zero and delete cardPayload.number in finally");
  assert.equal("cvc" in lastCall.cardRef, false, "host must zero and delete cardPayload.cvc in finally");

  // Verify secret scrubber registered PAN variants (raw, spaced, dashed) with CARD_VALIDITY_MS TTL;
  // 3-digit CVC is intentionally excluded from global substring scrubbing (< 4 chars) while never leaking in output/errors/disk.
  assert.equal(rememberedTtl, CARD_VALIDITY_MS);
  assert.ok(rememberedSecrets.includes(SENTINEL_PAN));
  assert.ok(rememberedSecrets.includes("4242 4242 4242 9876"));
  assert.ok(rememberedSecrets.includes("4242-4242-4242-9876"));
  assert.equal(rememberedSecrets.includes(SENTINEL_CVC), false);

  // Verify A2UI approval card displays Test mode and has zero secrets
  const testCardMsgs = buildPaymentApprovalA2uiMessages({
    surfaceId: "pay_test_card",
    merchant: "Stripe Press",
    amount: 3500,
    currency: "usd",
    context: LONG_CONTEXT,
    status: "pending_approval",
    approvalUrl: "https://link.com/approve/lsrq_1",
    spendRequestId: "lsrq_1",
    credentialType: "card",
    test: true,
    cardBrand: "visa",
    cardLast4: "9876",
  });
  const metricComp = testCardMsgs[1].updateComponents.components.find((c) => c.id === "amount_metric");
  assert.match(metricComp.label, /Test mode/);
  assertNoSentinelLeaks(testCardMsgs, "test mode A2UI card");

  // Grep audit log, wallet state file, and publicStatus for ZERO PAN / CVC / OAuth leaks
  const auditFile = readFileSync(join(dir, "payments-audit.jsonl"), "utf8");
  const walletFile = readFileSync(join(dir, "link-wallet.json"), "utf8");
  assertNoSentinelLeaks(auditFile, "payments-audit.jsonl after card fill");
  assertNoSentinelLeaks(walletFile, "link-wallet.json after card fill");
  assertNoSentinelLeaks(wallet.publicStatus(), "wallet.publicStatus() after card fill");
  assert.equal(auditFile.includes("4242 4242 4242 9876"), false);
  assert.equal(auditFile.includes("4242-4242-4242-9876"), false);
});

test("Real LinkHost + createRuntime wire paymentCardFillBrowser, zero wire card args, and sanitize/propagate secureCode", async (t) => {
  const dir = makeTempDir(t);
  const state = {
    calls: [],
    requests: new Map(),
    seq: 0,
    expectedRefreshToken: SENTINEL_REFRESH,
    pollSequence: [{ status: "approved" }],
  };
  const server = await startFakeLinkServer(state);
  t.after(() => server.close());

  assert.equal(typeof LinkHost.prototype.paymentCardFillBrowser, "function");

  // 1. Direct BrowserTools transport test: payment.cardFill zeroes args.card, evicts asks view, strips unknown fields, propagates secureCode
  const fakeDevice = { id: "ext_bh", kind: "browser", capabilities: ["browser-v1"], name: "Chrome" };
  const bh = new BrowserTools({
    store: { data: { devices: [fakeDevice] } },
    uploads: null,
    isLive: (id) => id === "ext_bh",
  });
  bh.views.set("ext_bh", new Map([["asks", { json: "[]", v: 1 }]]));

  const pendingFill = bh.paymentCardFill("ext_bh", {
    tabId: 12,
    origin: "https://shop.example",
    expectedAmount: 2500,
    currency: "usd",
    submit: true,
    card: { number: SENTINEL_PAN, expMonth: 4, expYear: 2028, cvc: SENTINEL_CVC },
  });
  const asks1 = bh.asksFor("ext_bh");
  assert.equal(asks1.length, 1);
  const wireAsk = asks1[0];
  assert.equal(wireAsk.tool, "payment.cardFill");
  assert.equal(wireAsk.args.card.number, SENTINEL_PAN);

  // Answer with extra unexpected secret field — BrowserTools must strip it, zero wireAsk.args.card, and evict cached asks view
  bh.answer("ext_bh", wireAsk.id, {
    ok: true,
    result: {
      filled: true,
      filledFields: ["number", "expiry", "cvc", "bogus_field"],
      frameCount: 2,
      submitted: true,
      secretTabProtected: true,
      pageTotal: 2500,
      leakedPan: SENTINEL_PAN,
    },
  });
  const bhOut = await pendingFill;
  assert.deepEqual(bhOut, {
    filled: true,
    filledFields: ["number", "expiry", "cvc"],
    frameCount: 2,
    submitted: true,
    secretTabProtected: true,
    pageTotal: 2500,
  });
  assert.equal("card" in wireAsk.args, false, "BrowserTools must zero and delete wireAsk.args.card on answer");
  assert.equal(bh.views.get("ext_bh")?.has("asks"), false, "BrowserTools must evict cached asks view");
  assertNoSentinelLeaks(bhOut, "BrowserTools paymentCardFill sanitized result");

  // Error with secureCode: disallowed_payment_iframe propagates safely
  const pendingErr = bh.paymentCardFill("ext_bh", {
    tabId: 12,
    origin: "https://shop.example",
    card: { number: SENTINEL_PAN, expMonth: 4, expYear: 2028 },
  });
  const errAsk = bh.asksFor("ext_bh")[0];
  bh.answer("ext_bh", errAsk.id, {
    ok: false,
    code: "disallowed_payment_iframe",
    error: "Frame origin is not allow-listed.",
  });
  await assert.rejects(
    () => pendingErr,
    (err) => err.secureCode === "disallowed_payment_iframe",
  );
  assert.equal("card" in errAsk.args, false, "BrowserTools must zero card on error too");

  // 2. Real createRuntime wiring -> LinkHost.paymentCardFillBrowser -> link.browser.paymentCardFill
  seedBots(dir);
  const host = headlessHost({ version: "9.9.9-test", platform: "linux", env: { ...process.env } });
  const rt = await createRuntime({
    host,
    dataDir: dir,
    trial: true,
    link: { port: 0, announce: false },
  });
  t.after(async () => {
    await rt.stop().catch(() => {});
  });
  await rt.listening;

  const testWallet = new LinkWallet({ dir, vault: rt.workspace.vault, authBaseUrl: server.url, apiBaseUrl: server.url });
  rt.workspace.linkWallet = testWallet;
  const connStart = await testWallet.startConnect();
  await testWallet.pollConnect(connStart.id);

  const rtCardCalls = [];
  rt.link.browser.listDevices = () => [{ id: "ext_rt", name: "Chrome", connected: true, enabled: true }];
  rt.link.browser.call = async (name) =>
    name === "browser_tabs"
      ? { tabs: [{ id: 88, url: "https://shop.example.com/checkout", title: "Shop" }] }
      : {};
  rt.link.browser.paymentInspect = async () => guardedCart("Shop", 2500);
  rt.link.browser.paymentCardFill = async (deviceId, args) => {
    rtCardCalls.push({ deviceId, panSeen: args.card?.number === SENTINEL_PAN, submit: args.submit });
    return {
      filled: true,
      filledFields: ["number", "expiry", "cvc"],
      frameCount: 2,
      submitted: true,
      secretTabProtected: true,
      pageTotal: 2500,
    };
  };

  const bot = rt.workspace.state.bots[0];
  const chatId = rt.workspace.createChat(bot.id);
  const chat = rt.workspace.state.chats.find((c) => c.id === chatId);
  const run = { id: "r-card-rt", chatId: chat.id, botId: bot.id, a2uiSurfaces: [] };
  rt.workspace.state.runs.push(run);
  const task = { stopped: false, ended: false };
  rt.workspace.active.set(chat.id, task);

  const tools = Object.fromEntries(rt.workspace.agentPayments.tools(bot, chat, run, task).map((tool) => [tool.name, tool]));
  const reqOut = JSON.parse(await tools.payment_request.handler({
    intent: "purchase", tabId: 88,
    credentialType: "card",
    amount: 2500,
    currency: "usd",
    merchantName: "Shop",
    merchantUrl: "https://shop.example.com/cart",
    test: true,
    context: LONG_CONTEXT,
  }));
  await reviewPurchase(rt.workspace.agentPayments, chat, run);
  const fillOut = JSON.parse(await tools.payment_fill.handler({
    handle: reqOut.handle,
    tabId: 88,
    submit: true,
  }));
  assert.equal(rtCardCalls.length, 1, "payment_fill(card) must route through LinkHost.paymentCardFillBrowser");
  assert.equal(rtCardCalls[0].deviceId, "ext_rt");
  assert.equal(rtCardCalls[0].panSeen, true);
  assert.equal(fillOut.applied, true);
  assert.equal(fillOut.submitted, true);
  assertNoSentinelLeaks(fillOut, "runtime card payment_fill output");
});

test("Sentinel/Alfie #1, #7, #8, #9 regressions: exact origin, safe error allow-list, brand/last4/CVC scrubbing, terms/duplicate/test audit, zeroing & asks view", async (t) => {
  const dir = makeTempDir(t);
  const vault = new Vault(dir);

  // --- #1: Exact parsed origin matching ---
  assert.equal(isCardCheckoutTabAllowed("https://shop.example/checkout", "https://shop.example/cart"), true);
  assert.equal(isCardCheckoutTabAllowed("https://pay.shop.example/checkout", "https://shop.example/cart"), false, "sibling subdomain must be rejected without approval binding");
  assert.equal(isCardCheckoutTabAllowed("https://pay.shop.example/checkout", "https://shop.example/cart", "https://pay.shop.example"), true, "explicitly bound checkout origin is allowed");
  assert.equal(isCardCheckoutTabAllowed("https://shop.example:8443/checkout", "https://shop.example/cart"), false, "different HTTPS port must be rejected");
  assert.equal(isCardCheckoutTabAllowed("https://user:pass@shop.example/checkout", "https://shop.example/cart"), false, "credentials in tab URL must be rejected");
  assert.equal(isCardCheckoutTabAllowed("https://shop.example/checkout", "https://user:pass@shop.example/cart"), false, "credentials in merchant URL must be rejected");
  assert.equal(isCardCheckoutTabAllowed("http://127.0.0.1:4100/pay", "http://127.0.0.1:4100/cart"), true, "exact loopback HTTP origin allowed when both loopback");
  assert.equal(isCardCheckoutTabAllowed("http://127.0.0.1:4100/pay", "https://shop.example/cart"), false, "loopback HTTP vs HTTPS non-loopback rejected");

  // --- #7: Brand enum, PAN-derived last4, 3- and 4-digit CVC scrubbing, fixed error messages ---
  assert.equal(normalizeCardBrand("VISA"), "visa");
  assert.equal(normalizeCardBrand("american_express"), "amex");
  assert.equal(normalizeCardBrand("evil-leak-4242424242429876"), null);
  const scrubbedErr = redactPaymentSecrets(
    "Upstream rejected card 4242424242429876 cvc 739 amex 8421 token lpt_secret_123456",
    ["4242424242429876"],
    ["739", "8421"],
  );
  assert.equal(scrubbedErr.includes("4242424242429876"), false);
  assert.equal(scrubbedErr.includes("739"), false, "3-digit CVC must be scrubbed");
  assert.equal(scrubbedErr.includes("8421"), false, "4-digit CVC must be scrubbed");
  assert.equal(scrubbedErr.includes("lpt_secret_123456"), false);

  // BrowserTools payment ask failures return fixed allow-listed error messages (no raw upstream text leakage)
  const fakeDevice = { id: "ext_s7", kind: "browser", capabilities: ["browser-v1"], name: "Chrome" };
  const bh = new BrowserTools({
    store: { data: { devices: [fakeDevice] } },
    uploads: null,
    isLive: (id) => id === "ext_s7",
  });
  const pendingLeak = bh.paymentCardFill("ext_s7", {
    tabId: 5,
    origin: "https://shop.example",
    card: { number: SENTINEL_PAN, expMonth: 4, expYear: 2028, cvc: "739" },
  });
  // #9: BrowserTools.view() must NOT cache serialized secret card ask in bh.views
  let viewVer = 0;
  const viewSnap = bh.view(fakeDevice, new Map([["meta", { json: "{}" }]]), () => ++viewVer);
  assert.equal(typeof viewSnap.get("asks")?.json, "string", "ephemeral view must still deliver asks to transport");
  assert.equal(bh.views.get("ext_s7")?.has("asks") ?? false, false, "secret asks must NOT be cached in BrowserTools.views");

  const leakAsk = bh.asksFor("ext_s7")[0];
  bh.answer("ext_s7", leakAsk.id, {
    ok: false,
    code: "disallowed_payment_iframe",
    error: `LEAKED_PAN=${SENTINEL_PAN} LEAKED_CVC=739 arbitrary attacker text`,
  });
  await assert.rejects(
    () => pendingLeak,
    (err) => {
      assert.equal(err.secureCode, "disallowed_payment_iframe");
      assert.equal(err.message.includes(SENTINEL_PAN), false, "raw extension error text must not leak PAN");
      assert.equal(err.message.includes("739"), false, "raw extension error text must not leak CVC");
      assert.equal(err.message.includes("arbitrary attacker text"), false, "must use fixed allow-listed error message");
      return true;
    },
  );

  // --- #9: zeroCardObject clears provider fields (exp_month, exp_year, nested billing_address) ---
  const rawCard = {
    number: SENTINEL_PAN,
    cvc: "739",
    expMonth: 12,
    expYear: 2028,
    exp_month: 12,
    exp_year: 2028,
    cardholderName: "Colt Coan",
    postalCode: "78701",
    billing_address: {
      line1: "123 Secret St",
      line2: "Apt 4",
      city: "Austin",
      state: "TX",
      postal_code: "78701",
      country: "US",
    },
  };
  const billingRef = rawCard.billing_address;
  zeroCardObject(rawCard);
  for (const k of ["number", "cvc", "expMonth", "expYear", "exp_month", "exp_year", "cardholderName", "postalCode", "billing_address"]) {
    assert.equal(k in rawCard, false, `zeroCardObject must remove ${k}`);
  }
  for (const k of ["line1", "line2", "city", "state", "postal_code", "country"]) {
    assert.equal(k in billingRef, false, `zeroCardObject must remove nested billing_address.${k}`);
  }

  // --- #7 & #8: Fake Link server tests for credential error scrubbing, duplicate spendRequestId,
  //              approved terms mismatch refusal, brand/last4 validation, and verified test audit flag ---
  let tamperRetrieve = null;
  const state = {
    calls: [],
    requests: new Map(),
    seq: 0,
    expectedRefreshToken: SENTINEL_REFRESH,
    pollSequence: [{ status: "approved" }],
  };
  const server = await startFakeLinkServer(state);
  t.after(() => server.close());

  const wallet = new LinkWallet({ dir, vault, authBaseUrl: server.url, apiBaseUrl: server.url });
  const started = await wallet.startConnect();
  await wallet.pollConnect(started.id);

  // #8: Conflicting duplicate idempotencyKey / spendRequestId rejected in wallet.createSpendRequest
  const firstReq = await wallet.createSpendRequest({
    credentialType: "card",
    amount: 2500,
    currency: "usd",
    merchantName: "Shop",
    merchantUrl: "https://shop.example/cart",
    test: true,
    idempotencyKey: "idem_conflict_1",
    context: LONG_CONTEXT,
  });
  assert.ok(firstReq.request?.id);
  await assert.rejects(
    () =>
      wallet.createSpendRequest({
        credentialType: "card",
        amount: 9900, // conflicting amount for same idempotencyKey!
        currency: "usd",
        merchantName: "Shop",
        merchantUrl: "https://shop.example/cart",
        test: true,
        idempotencyKey: "idem_conflict_1",
        context: LONG_CONTEXT,
      }),
    (err) => err.code === "duplicate_spend_request_conflict" || err.code === "spend_request_terms_mismatch",
    "conflicting duplicate spendRequestId must be rejected",
  );

  // #7: Credential retrieval HTTP 500 error returns fixed allow-listed error message (never leaks upstream body)
  state.forceRetrieveError = {
    status: 500,
    body: { error: { message: `LEAKED_PAN=${SENTINEL_PAN} LEAKED_CVC=739 upstream internal trace` } },
  };
  await assert.rejects(
    () => wallet.retrieveSpendRequest(firstReq.request.id, { include: ["card"] }),
    (err) => {
      assert.equal(err.code, "upstream_unavailable");
      assert.equal(err.message.includes(SENTINEL_PAN), false, "upstream PAN must not leak");
      assert.equal(err.message.includes("739"), false, "upstream 3-digit CVC must not leak");
      assert.equal(err.message.includes("upstream internal trace"), false, "must use fixed allow-listed error message");
      return true;
    },
  );

  // Intercept wallet.retrieveSpendRequest to test #8 (tampered approved terms) & #7 (brand/last4 normalization)
  const origRetrieve = wallet.retrieveSpendRequest.bind(wallet);
  wallet.retrieveSpendRequest = async (id, opts) => {
    const res = await origRetrieve(id, opts);
    if (tamperRetrieve && opts?.include) return tamperRetrieve(res);
    return res;
  };

  // Full AgentPayments flow testing #1 sibling refusal, #8 tampered approved terms refusal,
  // #7 invalid brand + PAN-derived last4 + non-redacted last4, and #8 verified test audit flag
  const bot = { id: "bot_s", name: "Glory" };
  const chat = { id: "chat_sentinel", messages: [] };
  const run = { chatId: chat.id, a2uiSurfaces: [] };
  const task = { stopped: false, ended: false };
  const remembered = [];
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    state: { runs: [run] },
    save: () => {},
    chat: () => chat,
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    secureInputs: {
      rememberSecrets: (list) => remembered.push(...list),
      scrubRecent: (text) => String(text),
    },
  };
  let cardFillCount = 0;
  const fakeBridge = {
    devices: () => [{ id: "ext_s", name: "Chrome", connected: true, enabled: true }],
    call: async (name) =>
      name === "browser_tabs"
        ? {
            tabs: [
              { id: 10, url: "https://shop.example/checkout", title: "Shop Checkout" },
              { id: 11, url: "https://checkout.shop.example/pay", title: "Sibling Subdomain" },
            ],
          }
        : {},
    paymentCardFill: async (_, payload) => {
      cardFillCount += 1;
      assert.equal(payload.submit, false);
      return {
        filled: true,
        filledFields: ["number", "expiry", "cvc"],
        frameCount: 1,
        submitted: false,
        secretTabProtected: true,
        pageTotal: 3500,
      };
    },
  };
  const payments = new AgentPayments(fakeWs, {
    linkWallet: () => wallet,
    browserTools: () => fakeBridge,
    pollIntervalMs: 1,
    pollTimeoutMs: 5000,
  });
  const tools = Object.fromEntries(payments.tools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  const requestManual = async () => JSON.parse(await tools.payment_request.handler({
    credentialType: "card",
    amount: 3500,
    currency: "usd",
    merchantName: "Shop",
    merchantUrl: "https://shop.example/cart",
    test: true,
    context: LONG_CONTEXT,
  }));
  const reqOut = await requestManual();
  assert.equal(reqOut.status, "approved");
  await assert.rejects(() => tools.payment_fill.handler({ handle: reqOut.handle, tabId: 10, submit: true }), /explicit owner review/);

  // #1: Sibling subdomain tab MUST be rejected when not bound at approval time
  await assert.rejects(
    () => tools.payment_fill.handler({ handle: reqOut.handle, tabId: 11 }),
    /does not match the approved merchant/i,
  );
  assert.equal(cardFillCount, 0);

  // #8: Retrieved approved terms mismatch (amount / test flag tampered) refuses BEFORE releasing card
  state.initialStatus = "approved";
  const wrongAmount = await requestManual();
  tamperRetrieve = (res) => ({ ...res, amount: 9999 });
  await assert.rejects(
    () => tools.payment_fill.handler({ handle: wrongAmount.handle, tabId: 10 }),
    /does not match/i,
  );
  assert.equal(cardFillCount, 0);

  tamperRetrieve = (res) => ({ ...res, test: false });
  const wrongMode = await requestManual();
  await assert.rejects(
    () => tools.payment_fill.handler({ handle: wrongMode.handle, tabId: 10 }),
    /does not match/i,
  );
  assert.equal(cardFillCount, 0);

  // #7: Invalid brand becomes null, last4 derived strictly from PAN digits (ignores bogus card.last4),
  //     and standalone last4 is NOT added to global remembered secrets
  tamperRetrieve = (res) => ({
    ...res,
    test: true,
    card: {
      ...res.card,
      brand: "unknown_bogus_brand_xyz",
      last4: "0000",
    },
  });
  const fresh = await requestManual();
  const okOut = JSON.parse(await tools.payment_fill.handler({ handle: fresh.handle, tabId: 10 }));
  assert.equal(okOut.submitted, false);
  assert.equal(okOut.applied, true);
  assert.equal(okOut.card.brand, undefined, "unrecognized brand must be omitted");
  assert.equal(okOut.card.last4, "9876", "last4 must be derived from panDigits.slice(-4)");
  assert.equal(remembered.includes("9876"), false, "standalone last4 must not be globally redacted");
  assert.equal(okOut.secretTabProtected, true);

  // #8: Audit log records verified test: true boolean
  const auditLines = readFileSync(join(dir, "payments-audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const fillAudit = auditLines.find((e) => e.action === "filled" && e.credentialType === "card");
  assert.equal(auditLines.some((e) => e.action === "filled_and_submitted"), false);
  assert.ok(fillAudit, "payment_fill audit entry must exist");
  assert.equal(fillAudit.test, true, "audit entry must record verified test flag");
  assert.equal(fillAudit.cardLast4, "9876");
  assert.equal(fillAudit.cardBrand, undefined);
  assert.equal(fillAudit.providerModeConfirmed, true);
  assert.equal(fillAudit.mode, "test");
  assert.equal(okOut.secretTabProtected, true);
});

test("Round-2 #1, #5, #7 regressions: sparse duplicate retrieval, strict approved terms, providerModeConfirmed audit, fixed status/refresh errors, secretTabProtected error propagation", async (t) => {
  // ── #1: BrowserTools propagates payment_lock_failed fixed message + secretTabProtected: true ─
  {
    const fakeDevice = { id: "ext_r2", kind: "browser", browser: { enabled: true } };
    const bt = new BrowserTools({
      store: { data: { devices: [fakeDevice] } },
      uploads: null,
      isLive: (id) => id === "ext_r2",
    });
    const p1 = bt.paymentCardFill("ext_r2", {
      tabId: 10,
      origin: "https://shop.example",
      expectedAmount: 3500,
      currency: "usd",
      card: { number: "4242424242429876", expMonth: 4, expYear: 2028, cvc: "739" },
    });
    const ask1 = bt.asksFor("ext_r2")[0];
    bt.answer("ext_r2", ask1.id, {
      ok: false,
      code: "payment_lock_failed",
      error: "raw secret 4242424242429876",
    });
    await assert.rejects(
      () => p1,
      (err) =>
        err.secureCode === "payment_lock_failed" &&
        !err.message.includes("4242424242429876") &&
        /could not persist the payment tab lock/i.test(err.message),
    );

    const p2 = bt.paymentCardFill("ext_r2", {
      tabId: 10,
      origin: "https://shop.example",
      expectedAmount: 3500,
      currency: "usd",
      card: { number: "4242424242429876", expMonth: 4, expYear: 2028, cvc: "739" },
    });
    const ask2 = bt.asksFor("ext_r2")[0];
    bt.answer("ext_r2", ask2.id, {
      ok: false,
      code: "fill_failed",
      secretTabProtected: true,
      error: "raw frame 2 failure 4242424242429876",
    });
    await assert.rejects(
      () => p2,
      (err) => err.secretTabProtected === true && !err.message.includes("4242424242429876"),
    );
  }

  // ── #5 + #7: Sparse duplicate_spend_request, strict approved terms, mode audit, fixed errors ─
  let duplicateMode = "sparse_match"; // sparse_match | sparse_conflict | sparse_incomplete
  let retrieveOverride = null;
  let force401AndRefreshFail = false;

  const customServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/device/code") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          device_code: "dev_r2",
          user_code: "R2-1234",
          verification_uri: "https://login.link.com/device",
          verification_uri_complete: "https://login.link.com/device?user_code=R2-1234",
          expires_in: 600,
          interval: 1,
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/device/token") {
      const params = new URLSearchParams(bodyText);
      if (params.get("grant_type") === "refresh_token" && force401AndRefreshFail) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "refresh_failed", error_description: "UPSTREAM_LEAK_TOKEN_999" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "link_at_fresh",
          refresh_token: "link_rt_fresh",
          token_type: "Bearer",
          expires_in: 3600,
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/userinfo") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "usr_r2",
          email: "colt@example.com",
          name: "Colt",
          default_spend_request_currency: "usd",
          agent_wallet_spend_limits: {
            per_transaction: { limit: 50000 },
            daily: { limit: 500000, used: 0, remaining: 500000 },
            thirty_day: { limit: 2000000, used: 0, remaining: 2000000 },
          },
          agent_wallet_step_up: { status: "complete", action_url: null },
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/spend_requests") {
      if (duplicateMode) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "duplicate_spend_request",
              duplicate_spend_request: { id: "lsrq_sparse_1" },
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "lsrq_live_1",
          approval_url: "https://app.link.com/approve/lsrq_live_1",
          status: "approved",
          amount: 3500,
          currency: "usd",
          credential_type: "card",
          merchant_url: "https://shop.example/checkout",
          merchant_name: "Shop",
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/spend_requests/")) {
      if (force401AndRefreshFail) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "expired" } }));
        return;
      }
      const id = url.pathname.split("/").pop();
      if (retrieveOverride) {
        const out = retrieveOverride(id, url);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
        return;
      }
      if (duplicateMode === "sparse_match") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            status: "approved",
            amount: 3500,
            currency: "usd",
            credential_type: "card",
            merchant_url: "https://shop.example/checkout",
            test: true,
          }),
        );
        return;
      }
      if (duplicateMode === "sparse_conflict") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            status: "approved",
            amount: 9900,
            currency: "usd",
            credential_type: "card",
            merchant_url: "https://shop.example/checkout",
            test: true,
          }),
        );
        return;
      }
      if (duplicateMode === "sparse_incomplete") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id, status: "approved", amount: 3500, currency: "usd", test: true }));
        return;
      }
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => customServer.listen(0, "127.0.0.1", resolve));
  const { port } = customServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), "botkins-pay-r2-"));
  t.after(() => {
    customServer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const vault = new Vault(dir);
  const wallet = new LinkWallet({
    dir,
    vault,
    authBaseUrl: baseUrl,
    apiBaseUrl: baseUrl,
  });
  const conn = await wallet.startConnect();
  await wallet.pollConnect(conn.id);

  // #5a: Sparse duplicate_spend_request fetches authoritative terms and passes when matching
  duplicateMode = "sparse_match";
  const dupOk = await wallet.createSpendRequest({
    amount: 3500,
    currency: "usd",
    merchantName: "Shop",
    merchantUrl: "https://shop.example/checkout",
    credentialType: "card",
    test: true,
    context: LONG_CONTEXT,
  });
  assert.equal(dupOk.request?.id, "lsrq_sparse_1");
  assert.equal(dupOk.duplicate, true);

  // #5b: Sparse duplicate_spend_request rejects on conflict OR incomplete terms
  duplicateMode = "sparse_conflict";
  await assert.rejects(
    () =>
      wallet.createSpendRequest({
        amount: 3500,
        currency: "usd",
        merchantName: "Shop",
        merchantUrl: "https://shop.example/checkout",
        credentialType: "card",
        test: true,
        context: LONG_CONTEXT,
      }),
    (err) => err.code === "duplicate_spend_request_conflict",
  );

  duplicateMode = "sparse_incomplete";
  await assert.rejects(
    () =>
      wallet.createSpendRequest({
        amount: 3500,
        currency: "usd",
        merchantName: "Shop",
        merchantUrl: "https://shop.example/checkout",
        credentialType: "card",
        test: true,
        context: LONG_CONTEXT,
      }),
    (err) => err.code === "duplicate_spend_request_conflict",
  );

  // #7b: token_refresh_failed during credential retrieval uses fixed safe message (no upstream leak)
  force401AndRefreshFail = true;
  await assert.rejects(
    () => wallet.retrieveSpendRequest("lsrq_sparse_1", { include: ["card"] }),
    (err) =>
      err.code === "token_refresh_failed" &&
      !err.message.includes("UPSTREAM_LEAK_TOKEN_999") &&
      /could not be refreshed/i.test(err.message),
  );
  force401AndRefreshFail = false;

  // #5c + #5d + #7a: Test AgentPayments verifyApprovedSpendRequestMatchesState & unconfirmed_live audit
  duplicateMode = null;
  const bot = { id: "bot-r2", name: "Glory" };
  const chat = { id: "chat-r2", messages: [] };
  const run = { chatId: chat.id, a2uiSurfaces: [] };
  const task = { stopped: false, ended: false };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    state: { runs: [run] },
    save: () => {},
    chat: () => chat,
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    secureInputs: {
      rememberSecrets: () => {},
      scrubRecent: (text) => String(text),
    },
  };
  const fakeBridge = {
    paymentInspect: async () => guardedCart("Shop", 3500),
    devices: () => [{ id: "ext_r2", name: "Chrome", connected: true, enabled: true }],
    call: async (name) =>
      name === "browser_tabs"
        ? { tabs: [{ id: 10, url: "https://shop.example/checkout", title: "Shop Checkout" }] }
        : {},
    paymentCardFill: async () => ({
      filled: true,
      filledFields: ["number", "expiry", "cvc"],
      frameCount: 1,
      submitted: true,
      secretTabProtected: true,
      pageTotal: 3500,
    }),
  };
  // Each malformed response invalidates its handle. Replay the fixture in an
  // isolated host so every case actually exercises the point-of-use checks.
  const attempt = async () => {
    const payments = new AgentPayments(fakeWs, { linkWallet: wallet, browserTools: fakeBridge });
    const currentRun = { chatId: chat.id, a2uiSurfaces: [] };
    fakeWs.state.runs.push(currentRun);
    const tools = Object.fromEntries(payments.tools(bot, chat, currentRun, task).map((tool) => [tool.name, tool]));
    const { handle } = JSON.parse(await tools.payment_request.handler({
      intent: "purchase", tabId: 10,
      amount: 3500,
      currency: "usd",
      merchantName: "Shop",
      merchantUrl: "https://shop.example/checkout",
      credentialType: "card",
      test: false,
      context: LONG_CONTEXT,
    }));
    await reviewPurchase(payments, chat, currentRun);
    return tools.payment_fill.handler({ handle, tabId: 10, submit: true });
  };

  // #7a: non-approved status MUST use fixed message (never echo upstream retrieved.status)
  retrieveOverride = () => ({
    id: "lsrq_live_1",
    status: "denied: UPSTREAM_SECRET_STATUS_LEAK",
    amount: 3500,
    currency: "usd",
    credential_type: "card",
    merchant_url: "https://shop.example/checkout",
  });
  await assert.rejects(
    attempt,
    (err) =>
      err.message === "Cannot fill checkout: spend request is not approved." &&
      !err.message.includes("UPSTREAM_SECRET_STATUS_LEAK"),
  );

  // #5c: Missing id, missing credential_type, or missing merchant_url MUST reject
  for (const broken of [
    {
      status: "approved",
      amount: 3500,
      currency: "usd",
      credential_type: "card",
      merchant_url: "https://shop.example/checkout",
      card: { number: "4242424242429876", exp_month: 4, exp_year: 2028, cvc: "739" },
    },
    {
      id: "lsrq_live_1",
      status: "approved",
      amount: 3500,
      currency: "usd",
      merchant_url: "https://shop.example/checkout",
      card: { number: "4242424242429876", exp_month: 4, exp_year: 2028, cvc: "739" },
    },
    {
      id: "lsrq_live_1",
      status: "approved",
      amount: 3500,
      currency: "usd",
      credential_type: "card",
      card: { number: "4242424242429876", exp_month: 4, exp_year: 2028, cvc: "739" },
    },
  ]) {
    retrieveOverride = () => broken;
    await assert.rejects(
      attempt,
      /does not match/i,
    );
  }

  // #5d: Live request without provider livemode/test flag records providerModeConfirmed: false, mode: "unconfirmed_live"
  retrieveOverride = () => ({
    id: "lsrq_live_1",
    status: "approved",
    amount: 3500,
    currency: "usd",
    credential_type: "card",
    merchant_url: "https://shop.example/checkout",
    card: { number: "4242424242429876", exp_month: 4, exp_year: 2028, cvc: "739" },
  });
  const liveOut = JSON.parse(await attempt());
  assert.equal(liveOut.applied, true);

  const auditLines = readFileSync(join(dir, "payments-audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const liveAudit = auditLines.find(
    (e) => e.action === "filled_and_submitted" && e.spendRequestId === "lsrq_live_1",
  );
  assert.ok(liveAudit, "live audit entry must exist");
  assert.equal(liveAudit.test, false);
  assert.equal(liveAudit.providerModeConfirmed, false);
  assert.equal(liveAudit.mode, "unconfirmed_live");
});

test("Real Link test-mode SpendRequest fixture (no test/livemode fields) passes safely while preserving mode/terms guards and secret-free mismatch logs", async (t) => {
  // Real Link SpendRequest response shape (verified against stripe/link-cli TS/Python/Go SDKs,
  // Stripe docs, and live `botkins payments list` output): `test` is create-only and Link omits
  // both `test` and `livemode` from POST/GET SpendRequest responses.
  const REAL_LINK_TEST_CREATED = {
    id: "lsrq_1UhjSyFfmJsnibjxNKux9MOb",
    status: "created",
    amount: 100,
    currency: "usd",
    credential_type: "card",
    merchant_name: "Botkins test merchant",
    merchant_url: "https://botkins.app",
    expires_at: Math.floor(Date.now() / 1000) + 1800,
    created_at: "2026-12-01T05:19:00Z",
    updated_at: "2026-12-01T05:19:00Z",
  };
  const SECRET_CONTEXT =
    "Testing Link test-mode payment request for Botkins test merchant with secret marker CTX_SECRET_DO_NOT_LOG_9876543210.";
  const TEST_PAN = "4000009990001984";
  const TEST_CVC = "739";

  let postResponse = () => ({ status: 200, body: REAL_LINK_TEST_CREATED });
  let getResponse = () => ({
    status: 200,
    body: {
      ...REAL_LINK_TEST_CREATED,
      status: "approved",
      card: {
        id: "card_test_1",
        brand: "visa",
        number: TEST_PAN,
        exp_month: 12,
        exp_year: 2028,
        cvc: TEST_CVC,
      },
    },
  });

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/device/code") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          device_code: "dev_real_test",
          user_code: "TEST-1000",
          verification_uri: "https://login.link.com/device",
          verification_uri_complete: "https://login.link.com/device?user_code=TEST-1000",
          expires_in: 600,
          interval: 1,
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/device/token") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "link_at_real_test",
          refresh_token: "link_rt_real_test",
          token_type: "Bearer",
          expires_in: 3600,
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/userinfo") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "usr_real_test",
          email: "colt@example.com",
          name: "Colt",
          default_spend_request_currency: "usd",
          agent_wallet_spend_limits: {
            per_transaction: { limit: 50000 },
            daily: { limit: 500000, used: 0, remaining: 500000 },
            thirty_day: { limit: 2000000, used: 0, remaining: 2000000 },
          },
          agent_wallet_step_up: { status: "complete", action_url: null },
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/spend_requests") {
      const sentBody = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const out = postResponse(sentBody);
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/request_approval")) {
      const id = url.pathname.split("/")[2];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id, approval_url: `https://app.link.com/activity/approve/${id}` }));
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/spend_requests/")) {
      const id = url.pathname.split("/").pop();
      const out = getResponse(id, url);
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), "botkins-pay-real-test-"));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const logs = [];
  const vault = new Vault(dir);
  const wallet = new LinkWallet({
    dir,
    vault,
    authBaseUrl: baseUrl,
    apiBaseUrl: baseUrl,
    log: (line) => logs.push(String(line)),
  });
  const conn = await wallet.startConnect();
  await wallet.pollConnect(conn.id);

  const baseInput = {
    credentialType: "card",
    test: true,
    amount: 100,
    currency: "usd",
    merchantName: "Botkins test merchant",
    merchantUrl: "https://botkins.app",
    context: SECRET_CONTEXT,
    idempotencyKey: "gordie-payments-test-2026-11-30",
  };

  // 1. Real Link test-mode response (no `test` / `livemode`) succeeds on fresh POST
  let capturedPostBody = null;
  postResponse = (sentBody) => {
    capturedPostBody = sentBody;
    return { status: 200, body: REAL_LINK_TEST_CREATED };
  };
  const created = await wallet.createSpendRequest(baseInput);
  assert.equal(capturedPostBody.test, true, "POST body must send test: true");
  assert.equal(created.request.id, REAL_LINK_TEST_CREATED.id);
  assert.equal(created.duplicate, false);
  assert.equal(created.providerModeConfirmed, false);
  assert.equal(logs.length, 0);

  // 2. Real live-mode indicators MUST STILL NEVER pass as test (and vice versa),
  //    and every mismatch must log the exact field without leaking any secrets.
  const mismatchCases = [
    {
      name: "explicit livemode: true on test request",
      input: baseInput,
      body: { ...REAL_LINK_TEST_CREATED, livemode: true, context: SECRET_CONTEXT },
      field: "test_mode",
      reason: "livemode_flag_mismatch",
    },
    {
      name: "explicit test: false on test request",
      input: baseInput,
      body: { ...REAL_LINK_TEST_CREATED, test: false },
      field: "test_mode",
      reason: "test_flag_mismatch",
    },
    {
      name: "non-boolean livemode on test request",
      input: baseInput,
      body: { ...REAL_LINK_TEST_CREATED, livemode: 1 },
      field: "test_mode",
      reason: "invalid_livemode_flag_type",
    },
    {
      name: "explicit test: true on live request",
      input: { ...baseInput, test: false },
      body: { ...REAL_LINK_TEST_CREATED, test: true },
      field: "test_mode",
      reason: "test_flag_mismatch",
    },
    {
      name: "amount mismatch",
      input: baseInput,
      body: { ...REAL_LINK_TEST_CREATED, amount: 250 },
      field: "amount",
      reason: "mismatch",
    },
    {
      name: "currency mismatch",
      input: baseInput,
      body: { ...REAL_LINK_TEST_CREATED, currency: "eur" },
      field: "currency",
      reason: "mismatch",
    },
    {
      name: "merchant_url origin mismatch (www subdomain)",
      input: baseInput,
      body: { ...REAL_LINK_TEST_CREATED, merchant_url: "https://www.botkins.app" },
      field: "merchant_url",
      reason: "origin_mismatch",
    },
    {
      name: "credential_type mismatch",
      input: baseInput,
      body: { ...REAL_LINK_TEST_CREATED, credential_type: "link_pay_token" },
      field: "credential_type",
      reason: "mismatch",
    },
  ];

  for (const tc of mismatchCases) {
    logs.length = 0;
    postResponse = () => ({ status: 200, body: { ...tc.body, card: { number: TEST_PAN, cvc: TEST_CVC } } });
    await assert.rejects(
      () => wallet.createSpendRequest(tc.input),
      (err) =>
        err.code === "spend_request_terms_mismatch" &&
        err.details?.field === tc.field &&
        err.details?.reason === tc.reason,
      `${tc.name} must fail with spend_request_terms_mismatch`,
    );
    assert.equal(logs.length, 1, `${tc.name} must log one diagnostic line`);
    assert.match(logs[0], new RegExp(`field=${tc.field}\\b`));
    assert.match(logs[0], new RegExp(`reason=${tc.reason}\\b`));
    assert.equal(logs[0].includes(TEST_PAN), false, "mismatch log must never leak PAN");
    assert.equal(logs[0].includes(TEST_CVC), false, "mismatch log must never leak CVC");
    assert.equal(logs[0].includes("CTX_SECRET_DO_NOT_LOG"), false, "mismatch log must never leak context");
  }

  // 3. Pre-existing 409 duplicate_spend_request for test: true WITHOUT explicit test/livemode
  //    must STILL fail closed so a pre-existing live spend request cannot be adopted as test.
  logs.length = 0;
  postResponse = () => ({
    status: 409,
    body: {
      error: {
        code: "duplicate_spend_request",
        duplicate_spend_request: REAL_LINK_TEST_CREATED,
      },
    },
  });
  await assert.rejects(
    () => wallet.createSpendRequest(baseInput),
    (err) =>
      err.code === "duplicate_spend_request_conflict" &&
      err.details?.field === "test_mode" &&
      err.details?.reason === "unconfirmed_duplicate_test_mode",
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0], /field=test_mode reason=unconfirmed_duplicate_test_mode duplicate=true/);

  // 4. End-to-end AgentPayments payment_request -> payment_fill with real Link test-mode fixture
  //    (no `test` or `livemode` on create OR retrieve) succeeds and logs mode="unconfirmed_test",
  //    while an explicit livemode: true on retrieve still refuses fill.
  logs.length = 0;
  postResponse = () => ({ status: 200, body: REAL_LINK_TEST_CREATED });
  const bot = { id: "bot-real-test", name: "Gordie" };
  const chat = { id: "chat-real-test", messages: [] };
  const run = { chatId: chat.id, a2uiSurfaces: [] };
  const task = { stopped: false, ended: false };
  const fakeWs = {
    closing: false,
    active: new Map([[chat.id, task]]),
    state: { runs: [run] },
    save: () => {},
    chat: () => chat,
    accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }),
    secureInputs: {
      rememberSecrets: () => {},
      scrubRecent: (text) => String(text),
    },
  };
  let cardFillCalls = 0;
  const fakeBridge = {
    paymentInspect: async () => guardedCart("Botkins test merchant", 100),
    devices: () => [{ id: "ext_real_test", name: "Chrome", connected: true, enabled: true }],
    call: async (name) =>
      name === "browser_tabs"
        ? { tabs: [{ id: 22, url: "https://botkins.app/checkout", title: "Botkins Test Checkout" }] }
        : {},
    paymentCardFill: async () => {
      cardFillCalls += 1;
      return {
        filled: true,
        filledFields: ["number", "expiry", "cvc"],
        frameCount: 1,
        submitted: true,
        secretTabProtected: true,
        pageTotal: 100,
      };
    },
  };
  const payments = new AgentPayments(fakeWs, {
    linkWallet: () => wallet,
    browserTools: () => fakeBridge,
    pollIntervalMs: 1,
    pollTimeoutMs: 5000,
  });
  const tools = Object.fromEntries(payments.tools(bot, chat, run, task).map((tool) => [tool.name, tool]));

  const purchase = { ...baseInput, intent: "purchase", tabId: 22 };
  const reqOut = JSON.parse(await tools.payment_request.handler(purchase));
  await reviewPurchase(payments, chat, run);
  assert.equal(reqOut.id, REAL_LINK_TEST_CREATED.id);
  assert.equal(reqOut.status, "approved");

  // Explicit livemode: true on retrieved spend request MUST refuse payment_fill and log field=test_mode
  getResponse = () => ({
    status: 200,
    body: {
      ...REAL_LINK_TEST_CREATED,
      status: "approved",
      livemode: true,
      card: { id: "card_live_bad", brand: "visa", number: TEST_PAN, exp_month: 12, exp_year: 2028, cvc: TEST_CVC },
    },
  });
  await assert.rejects(
    () => tools.payment_fill.handler({ handle: reqOut.handle, tabId: 22, submit: true }),
    /livemode flag does not match/i,
  );
  assert.equal(cardFillCalls, 0);
  assert.ok(logs.some((l) => l.includes("field=test_mode") && l.includes("reason=livemode_flag_mismatch")));
  assert.equal(logs.some((l) => l.includes(TEST_PAN) || l.includes(TEST_CVC)), false);

  // Real Link approved response (no `test`/`livemode`) succeeds on payment_fill and records unconfirmed_test
  const freshId = "lsrq_test_fresh";
  postResponse = () => ({ status: 200, body: { ...REAL_LINK_TEST_CREATED, id: freshId } });
  fakeBridge.paymentInspect = async () => guardedCart("Botkins test merchant", 100, "cart-2");
  getResponse = () => ({
    status: 200,
    body: {
      ...REAL_LINK_TEST_CREATED,
      id: freshId,
      status: "approved",
      card: { id: "card_test_1", brand: "visa", number: TEST_PAN, exp_month: 12, exp_year: 2028, cvc: TEST_CVC },
    },
  });
  const fresh = JSON.parse(await tools.payment_request.handler(purchase));
  await reviewPurchase(payments, chat, run);
  const fillOut = JSON.parse(await tools.payment_fill.handler({ handle: fresh.handle, tabId: 22, submit: true }));
  assert.equal(fillOut.applied, true);
  assert.equal(cardFillCalls, 1);

  const auditLines = readFileSync(join(dir, "payments-audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const createdAudit = auditLines.find(
    (e) => e.action === "created" && e.spendRequestId === REAL_LINK_TEST_CREATED.id,
  );
  assert.ok(createdAudit);
  assert.equal(createdAudit.test, true);
  assert.equal(createdAudit.providerModeConfirmed, false);
  assert.equal(createdAudit.mode, "unconfirmed_test");

  const fillAudit = auditLines.find(
    (e) => e.action === "filled_and_submitted" && e.spendRequestId === freshId,
  );
  assert.ok(fillAudit);
  assert.equal(fillAudit.test, true);
  assert.equal(fillAudit.providerModeConfirmed, false);
  assert.equal(fillAudit.mode, "unconfirmed_test");
});


// A changed order before dispatch replaces the pending Link approval.
function supersedeFixture(t, { status = "pending_approval" } = {}) {
  const dir = makeTempDir(t);
  const origin = "https://shop.example";
  const cart = { checkoutId: "cart-9", merchantName: "Bookshop", amount: 3500, currency: "usd", delivery: "Standard",
    lineItems: [{ name: "Book", quantity: 1, unitAmount: 3500, variant: null }] };
  const bot = { id: "bot-sup", name: "Gordie" };
  const make = (id) => {
    const chat = { id, messages: [] };
    const run = { chatId: id, a2uiSurfaces: [] };
    return { chat, run, task: { run } };
  };
  const one = make("chat-sup"), two = make("chat-sup-2");
  const ws = {
    dir, closing: false, active: new Map([[one.chat.id, one.task], [two.chat.id, two.task]]), state: { runs: [one.run, two.run] },
    save() {}, chat: (id) => [one.chat, two.chat].find((c) => c.id === id), accessForTurn: () => ({ member: false }),
    peopleOf: () => ({ invited: [] }), openExternal() {}, secureInputs: { rememberSecrets() {}, scrubRecent: (s) => String(s) },
  };
  const seen = { created: [], cancels: [], credentials: 0, fills: 0, audit: [] };
  const requests = new Map();
  let seq = 0;
  const wallet = {
    dir, cancelFails: false,
    isConnected: () => true,
    recordAudit: (entry) => seen.audit.push(entry),
    createSpendRequest: async (input) => {
      seen.created.push(input);
      const id = `lsrq_sup${++seq}`;
      const req = { id, status, approval_url: `https://app.link.com/approve/${id}`, amount: input.amount, currency: input.currency,
        merchant_name: input.merchantName, merchant_url: input.merchantUrl, credential_type: input.credentialType };
      requests.set(id, req);
      return { request: { ...req }, fundingSource: { brand: "visa", last4: "1234" } };
    },
    pollSpendRequest: async (id) => ({ request: { ...requests.get(id) } }),
    retrieveSpendRequest: async (id, { include } = {}) => {
      if (include) seen.credentials++;
      return { ...requests.get(id), ...(include && { card: { brand: "visa", number: "4242424242429876", cvc: "847", exp_month: 12, exp_year: 2030 } }) };
    },
    cancelSpendRequest: async (id) => {
      seen.cancels.push(id);
      if (wallet.cancelFails) throw new Error("Link is down");
      requests.get(id).status = "canceled";
      return { ...requests.get(id) };
    },
  };
  const bridge = {
    devices: () => [{ id: "native", kind: "native", connected: true, enabled: true }],
    call: async () => ({ tabs: [{ id: 7, url: `${origin}/checkout` }, { id: 8, url: `${origin}/checkout` }] }),
    paymentInspect: async () => ({ supportsOrderGuard: true, checkout: structuredClone(cart) }),
    paymentCardFill: async (_, payload) => { seen.fills++; return { filled: true, submitted: payload.submit, secretTabProtected: true, pageTotal: cart.amount }; },
  };
  const payments = new AgentPayments(ws, { linkWallet: wallet, browserTools: bridge, pollIntervalMs: 1, pollTimeoutMs: 1000 });
  const toolsFor = ({ chat, run, task }) => Object.fromEntries(payments.tools(bot, chat, run, task).map((tool) => [tool.name, tool.handler]));
  const tools = toolsFor(one);
  const args = (amount, extra = {}) => ({
    intent: "fill", credentialType: "card", merchantName: "Bookshop", merchantUrl: origin, amount, tabId: 7, browser: "native",
    waitForApproval: false, context: LONG_CONTEXT, ...extra,
  });
  const setCart = (amount, quantity = 1) => Object.assign(cart, { amount, lineItems: [{ name: "Book", quantity, unitAmount: amount / quantity, variant: null }] });
  return { one, two, ws, wallet, bridge, payments, tools, toolsFor, args, setCart, seen };
}

const surfaceText = (run, i) => JSON.stringify(run.a2uiSurfaces[i]);

test('native card review passes merchant and currency even when the browser must read every item', async t => {
  const f = supersedeFixture(t);
  const inspect = f.bridge.paymentInspect;
  let claim;
  f.bridge.paymentInspect = async (_, args) => {
    claim = args.claimedOrder;
    return inspect();
  };
  await f.tools.payment_request(f.args(3500, { currency: 'USD' }));
  assert.deepEqual(claim, { merchantName: 'Bookshop', currency: 'usd' });
});

test('payment_request recovers once before review and pins the replacement tab', async t => {
  const f = supersedeFixture(t, { status: 'approved' });
  const inspect = f.bridge.paymentInspect;
  const phases = [];
  f.bridge.paymentInspect = async (_, args) => {
    phases.push([args.phase, args.tabId]);
    return { ...await inspect(), tabId: 8 };
  };
  const request = JSON.parse(await f.tools.payment_request(f.args(3500)));
  assert.equal(f.seen.created.length, 1);
  assert.equal(f.one.run.a2uiSurfaces.length, 1);
  assert.deepEqual(phases, [['review', 7]]);
  await reviewPurchase(f.payments, f.one.chat, f.one.run);
  await f.tools.payment_fill({ handle: request.handle, tabId: 8 });
  assert.equal(f.seen.fills, 1);
});

test("changed order before approval supersedes the pending Link request", async (t) => {
  const f = supersedeFixture(t);
  const first = JSON.parse(await f.tools.payment_request(f.args(3500)));
  assert.equal(f.one.run.a2uiSurfaces.length, 1);
  f.setCart(7000, 2);
  const second = JSON.parse(await f.tools.payment_request(f.args(7000)));
  assert.notEqual(second.handle, first.handle);
  assert.notEqual(second.id, first.id);
  assert.equal(second.amount, 7000);
  assert.deepEqual(f.seen.cancels, [first.id]);
  assert.equal(f.seen.created.length, 2);
  assert.equal(f.seen.created[1].amount, 7000);
  assert.notEqual(f.seen.created[1].idempotencyKey, f.seen.created[0].idempotencyKey);
  // Old card reads as replaced at the new total and cannot be approved or canceled.
  assert.equal(f.one.run.a2uiSurfaces.length, 2);
  const old = f.one.run.a2uiSurfaces.find((s) => s.surfaceId !== f.one.run.a2uiSurfaces.at(-1).surfaceId);
  const oldText = JSON.stringify(old);
  assert.match(oldText, /Replaced/);
  assert.match(oldText, /\$70\.00/);
  assert.doesNotMatch(oldText, /payment_review|payment_cancel/);
  assert.match(surfaceText(f.one.run, 1), /payment_review/);
  assert.throws(() => f.payments.reviewAction(f.one.chat, old, { name: "payment_review", sourceComponentId: "payment_review" }), /no longer available/);
  assert.ok(f.seen.audit.some((e) => e.action === "superseded" && e.spendRequestId === first.id));
  const status = JSON.parse(await f.tools.payment_status({ handle: first.handle }));
  assert.equal(status.status, "superseded");
  assert.equal(status.supersededBy, second.handle);
  const cancel = JSON.parse(await f.tools.payment_cancel({ handle: first.handle }));
  assert.equal(cancel.status, "superseded");
  assert.equal(f.seen.cancels.length, 1);
  // Returning to the original cart is a fresh request, never the canceled one's key.
  f.setCart(3500);
  const third = JSON.parse(await f.tools.payment_request(f.args(3500)));
  assert.equal(third.amount, 3500);
  assert.notEqual(f.seen.created[2].idempotencyKey, f.seen.created[0].idempotencyKey);
  assert.equal(JSON.parse(await f.tools.payment_status({ handle: first.handle })).latestHandle, third.handle);
});

test("changed order after Link approval but before fill voids the approval first", async (t) => {
  const f = supersedeFixture(t, { status: "approved" });
  const first = JSON.parse(await f.tools.payment_request(f.args(3500)));
  assert.equal(first.status, "approved");
  f.setCart(4200);
  const second = JSON.parse(await f.tools.payment_request(f.args(4200)));
  assert.deepEqual(f.seen.cancels, [first.id]);
  assert.equal(f.seen.created[1].amount, 4200);
  assert.equal(second.amount, 4200);
  assert.equal(f.seen.credentials, 0);
  assert.equal(f.seen.fills, 0);
  await assert.rejects(() => f.tools.payment_fill({ handle: first.handle, tabId: 7 }), /Unknown or expired/);
  assert.equal(f.seen.credentials, 0);
});

test("a finished fill permits a new Link review without reusing the old approval", async (t) => {
  const f = supersedeFixture(t, { status: "approved" });
  const first = JSON.parse(await f.tools.payment_request(f.args(3500)));
  await reviewPurchase(f.payments, f.one.chat, f.one.run);
  const filled = JSON.parse(await f.tools.payment_fill({ handle: first.handle, tabId: 7 }));
  assert.equal(filled.status, "filled");
  assert.equal(f.seen.fills, 1);
  f.setCart(4200);
  const fresh = JSON.parse(await f.tools.payment_request(f.args(4200)));
  assert.notEqual(fresh.id, first.id);
  assert.equal(f.seen.created.length, 2);
  assert.equal(f.seen.fills, 1);
  await assert.rejects(f.tools.payment_fill({ handle:first.handle, tabId:7 }), /no longer active/);
  assert.equal(f.seen.cancels.length, 0);
});

test("changed order from another chat or tab keeps the existing review", async (t) => {
  const f = supersedeFixture(t);
  const first = JSON.parse(await f.tools.payment_request(f.args(3500)));
  f.setCart(4200);
  await assert.rejects(() => f.tools.payment_request(f.args(4200, { tabId: 8 })), /already has a review/);
  await assert.rejects(() => f.toolsFor(f.two).payment_request(f.args(4200)), /already has a review/);
  assert.equal(f.seen.created.length, 1);
  assert.equal(f.seen.cancels.length, 0);
  assert.equal(JSON.parse(await f.tools.payment_status({ handle: first.handle })).status, "pending_approval");
});

test('simultaneous Link calls start one spend and release the creation guard on failure', async t => {
  const f = supersedeFixture(t);
  const create = f.wallet.createSpendRequest;
  const gate = Promise.withResolvers();
  let calls = 0;
  f.wallet.createSpendRequest = async () => { calls++; return gate.promise; };
  const first = f.tools.payment_request(f.args(3500));
  await new Promise(resolve => setImmediate(resolve));
  const second = f.tools.payment_request(f.args(3500));
  const stopped = Promise.allSettled([first,second]);
  await new Promise(resolve => setImmediate(resolve));
  gate.reject(new Error('connection closed'));
  const results = await stopped;
  assert.equal(results[1].reason.message, results[0].reason.message);
  assert.equal(calls, 1);
  f.wallet.createSpendRequest = create;
  const [one,two] = await Promise.all([f.tools.payment_request(f.args(3500)),f.tools.payment_request(f.args(3500))]);
  assert.equal(JSON.parse(one).status,'pending_approval');
  assert.equal(JSON.parse(one).handle, JSON.parse(two).handle);
  assert.equal(f.seen.created.length,1);
});

test("identical terms resent while active return the existing review", async (t) => {
  const f = supersedeFixture(t);
  const first = JSON.parse(await f.tools.payment_request(f.args(3500)));
  const again = JSON.parse(await f.tools.payment_request(f.args(3500)));
  assert.equal(again.handle, first.handle);
  assert.equal(f.seen.created.length, 1);
  assert.equal(f.seen.cancels.length, 0);
});

test("a failed Link cancel refuses the change without a second spend request", async (t) => {
  const f = supersedeFixture(t, { status: "approved" });
  const first = JSON.parse(await f.tools.payment_request(f.args(3500)));
  f.wallet.cancelFails = true;
  f.setCart(4200);
  await assert.rejects(() => f.tools.payment_request(f.args(4200)), /Could not cancel the earlier Link approval/);
  assert.equal(f.seen.created.length, 1);
  assert.deepEqual(f.seen.cancels, [first.id]);
  assert.match(surfaceText(f.one.run, 0), /Do not approve it/);
  await assert.rejects(() => f.tools.payment_fill({ handle: first.handle, tabId: 7 }), /no longer active/);
  assert.equal(f.seen.credentials, 0);
  // Once Link answers, the retry cancels the old request and then creates the new one.
  f.wallet.cancelFails = false;
  const second = JSON.parse(await f.tools.payment_request(f.args(4200)));
  assert.deepEqual(f.seen.cancels, [first.id, first.id]);
  assert.equal(second.amount, 4200);
  assert.equal(f.seen.created.length, 2);
});
