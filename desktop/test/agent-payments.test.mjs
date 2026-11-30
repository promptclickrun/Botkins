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
import { Vault } from "../desktop/vault.mjs";
import {
  DEFAULT_LINK_CLIENT_ID,
  LinkWallet,
  MAX_USD_SPEND_CENTS,
  MIN_CONTEXT_LENGTH,
  checkSpendEligibility,
  sanitizeSpendRequestForModel,
  shouldContinuePolling,
  validateSpendRequestInput,
} from "../desktop/link-wallet.mjs";
import { AgentPayments, buildPaymentApprovalA2uiMessages } from "../desktop/agent-payments.mjs";
import { policyFor } from "../desktop/tool-policy.mjs";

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
          return send(200, {
            device_code: SENTINEL_DEVICE,
            user_code: "BOTK-1234",
            verification_uri: "https://login.link.com/device",
            verification_uri_complete: "https://login.link.com/device?user_code=BOTK-1234",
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
          const id = singleMatch[1];
          const rec = state.requests.get(id);
          if (!rec) return send(404, { error: "not_found" });
          if (Array.isArray(state.pollSequence) && state.pollSequence.length > 0) {
            const next = state.pollSequence.shift();
            Object.assign(rec, next);
          }
          const include = (url.searchParams.get("include") || "").split(",").filter(Boolean);
          const payload = { ...rec };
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
    ["payment_cancel", "payment_fill", "payment_request", "payment_status"],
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
  let capturedLptToken = null;
  let submittedCheckout = false;

  const fakeBrowserBridge = {
    devices: () => [{ id: "ext_1", name: "Chrome", connected: true, enabled: true }],
    call: async (name) => {
      if (name === "browser_tabs") {
        return {
          tabs: [{ id: 101, url: "https://checkout.stripe.com/c/pay/cs_test_1", title: "Stripe Press Checkout" }],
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
  const reqOut = await tools.payment_request.handler({
    credentialType: "link_pay_token",
    amount: 3500,
    currency: "usd",
    tabId: 101,
    context: LONG_CONTEXT,
    totals: [{ type: "total", displayText: "Total", amount: 3500 }],
  });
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
  assert.match(parsedMismatch.message, /updateAmount|re-approval/i);
  assert.equal(submittedCheckout, false);
  assert.equal(capturedLptToken, SENTINEL_LPT, "extension received the LPT directly from host");
  assertNoSentinelLeaks(mismatchOut, "payment_fill mismatch output");

  // 3. When checkout page total equals approved amount ($35.00), final submit succeeds
  currentCheckoutTotal = 3500;
  const fillOut = await tools.payment_fill.handler({
    handle: parsedReq.handle,
    tabId: 101,
    submit: true,
  });
  const parsedFill = JSON.parse(fillOut);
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

  // 6. Verify A2UI approval card builder produces valid messages with openUrl button while pending
  const pendingCardMsgs = buildPaymentApprovalA2uiMessages({
    surfaceId: "pay_card_demo",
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
  const openBtn = pendingCardMsgs[1].updateComponents.components.find((c) => c.id === "open_btn");
  assert.equal(openBtn.action.functionCall["@call"], "openUrl");
  assert.equal(openBtn.action.functionCall.args.url, "https://link.com/approve/lsrq_1");
});
