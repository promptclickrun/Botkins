import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentPayments } from "../desktop/agent-payments.mjs";
import * as link from "../desktop/link-wallet.mjs";
const { LinkWallet } = link;
import { applyBotA2uiMessages, handleChatA2uiAction, handleChatA2uiPatchData } from "../desktop/a2ui-host.mjs";

function fixture(t, dir = mkdtempSync(join(tmpdir(), "botkins-shop-"))) {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = "https://shop.example";
  const checkout = {
    checkoutId: "cart-7", merchantName: "Bookshop", amount: 3500, currency: "usd",
    lineItems: [{ name: "Working in Public", variant: "Hardcover", sku: "print", quantity: 2, unitAmount: 1500 }],
    totals: [{ type: "shipping", amount: 500, displayText: "Shipping" }], delivery: "Standard, Friday to Home",
  };
  const args = {
    intent: "purchase", credentialType: "card", merchantName: "Bookshop", merchantUrl: origin,
    amount: 3500, tabId: 7, browser: "native", context: "Buy two hardcover copies of Working in Public for the reading group, delivered to Home by standard shipping on Friday.",
  };
  const bot = { id: "bot", name: "Glory" };
  const chat = { id: "chat", messages: [] };
  const run = { id: "run", chatId: chat.id, a2uiSurfaces: [] };
  const task = { run };
  const seen = { opens: [], fills: [], inspections: [], created: [], cancels: [], credentials: 0 };
  const ws = {
    dir, active: new Map([[chat.id, task]]), state: { runs: [run] }, chat: () => chat,
    save() {}, accessForTurn: () => ({ member: false }), peopleOf: () => ({ invited: [] }),
    submit: () => assert.fail("No model turn for a checkout action"), openExternal: (url) => seen.opens.push(url),
  };
  const spend = {
    id: "lsrq_shop", status: "pending_approval", approval_url: "https://app.link.com/approve/lsrq_shop",
    amount: 3500, currency: "usd", merchant_name: "Bookshop", merchant_url: origin, credential_type: "card",
  };
  const wallet = new LinkWallet({ dir, vault: {}, fetch: () => assert.fail("No network") });
  Object.assign(wallet, {
    isConnected: () => true,
    createSpendRequest: async (input) => {
      seen.created.push(input);
      return { request: { ...spend }, fundingSource: { brand: "visa", last4: "1234" } };
    },
    retrieveSpendRequest: async (id, { include } = {}) => {
      assert.equal(id, spend.id);
      if (include) seen.credentials++;
      return {
        ...spend,
        card: include ? { brand: "visa", number: "4242424242429876", cvc: "847", exp_month: 12, exp_year: 2030 } : { last4: "9876" },
      };
    },
    cancelSpendRequest: async (id) => { seen.cancels.push(id); return { ...spend, status: "canceled" }; },
  });
  const receipt = { verified: true, status: "confirmed", orderId: "order-17", checkoutId: "cart-7", origin, merchantName: "Bookshop", amount: 3500, currency: "usd" };
  const bridge = {
    devices: () => [{ id: "native", kind: "native", connected: true, enabled: true }],
    call: async () => ({ tabs: [{ id: 7, url: `${origin}/checkout` }] }),
    paymentInspect: async (device, payload) => {
      assert.equal(device, "native");
      seen.inspections.push(payload.phase);
      return { supportsOrderGuard: true, checkout: structuredClone(checkout), ...(payload.phase === "receipt" && { receipt }) };
    },
    paymentCardFill: async (device, payload) => {
      assert.equal(device, "native");
      assert.equal(payload.card.number, "4242424242429876");
      seen.fills.push(payload);
      return { filled: true, submitted: payload.submit, secretTabProtected: true, pageTotal: 3500 };
    },
  };
  const payments = ws.agentPayments = new AgentPayments(ws, {
    linkWallet: wallet, browserTools: bridge, pollIntervalMs: 10, pollTimeoutMs: 1500,
    showBrowser: (device, tab) => { seen.shown = [device, tab]; },
  });
  const tools = Object.fromEntries(payments.tools(bot, chat, run, task).map((tool) => [tool.name, tool.handler]));
  const surface = () => run.a2uiSurfaces[0];
  const act = (name, actor = "owner", extra = {}) => handleChatA2uiAction(ws, chat.id, {
    surfaceId: surface().surfaceId, name, sourceComponentId: name, ...extra,
  }, actor);
  return { args, checkout, receipt, bot, chat, run, task, ws, wallet, bridge, seen, spend, payments, tools, surface, act, dir };
}

test("owner review resumes the same native checkout, with masked funding and a matching receipt", async (t) => {
  const f = fixture(t);
  const buying = f.tools.payment_request(f.args);
  await new Promise((resolve) => setImmediate(resolve));
  const card = JSON.stringify(f.surface());
  for (const label of ["Review in Link", "Show browser", "Cancel", "1234", "Working in Public", "Hardcover", "Standard, Friday", "$15.00", "$35.00"]) {
    assert.ok(card.includes(label), label);
  }
  assert.doesNotMatch(card, /9876|42424242|approval_url|app\.link\.com/);
  assert.equal(f.seen.credentials, 0);
  f.act("payment_show_browser");
  assert.deepEqual(f.seen.shown, ["native", 7]);
  assert.equal(f.act("payment_review").route, "payment");
  assert.deepEqual(f.seen.opens, [f.spend.approval_url]);
  f.spend.status = "approved";
  const result = JSON.parse(await buying);
  assert.equal(result.ordered, true);
  assert.equal(result.orderId, "order-17");
  assert.equal(f.seen.fills.length, 1);
  assert.equal(f.seen.fills[0].submit, true);
  assert.equal(f.seen.fills[0].expectedOrder.lineItems[0].variant, "Hardcover");
  assert.equal(f.seen.fills[0].card.number, undefined);
  assert.equal(f.run.a2uiSurfaces.length, 1);
  assert.doesNotMatch(JSON.stringify([result, f.surface()]), /9876|42424242|847/);
});

test("only a uniquely identified eligible funding card supplies the mask, never the virtual card", () => {
  const eligible = { id: "pm_1", card: { brand: "visa", last4: "1234", number: "4242424242421234" } };
  const info = { eligible_payment_methods: [eligible, { id: "pm_2", brand: "amex", last4: "5555" }] };
  assert.deepEqual(link.maskedFundingSource(info, { payment_details: "pm_1" }), { brand: "visa", last4: "1234" });
  assert.equal(link.maskedFundingSource(info, { card: { brand: "visa", last4: "9876" } }), null);
  assert.equal(link.maskedFundingSource(info, { payment_details: "pm_other" }), null);
  assert.equal(link.maskedFundingSource({ eligible_payment_methods: [{ ...eligible, eligible: false }] }, { payment_details: "pm_1" }), null);
});

test("review opens only on the tapping device without embedding a URL or implicitly paying", async t => {
  const f = fixture(t);
  const pending = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  const local = { context: { openOnDevice: true } };
  assert.throws(() => f.act("payment_review", "member:1", local));
  assert.throws(() => f.act("payment_review", "owner", { context: { openOnDevice: true, url: "https://other.example" } }));
  const reply = f.act("payment_review", "owner", local);
  assert.equal(reply.reviewUrl, f.spend.approval_url);
  assert.equal(f.seen.opens.length, 0);
  assert.doesNotMatch(JSON.stringify(f.surface()), /app\.link\.com/);
  await f.act("payment_cancel").turn;
  await pending;
  assert.equal(f.seen.credentials, 0);
  assert.equal(f.seen.fills.length, 0);
});

test("callback only wakes a matching poll to re-read Link; a callback is never approval", async (t) => {
  const f = fixture(t);
  const updates = [];
  const poll = f.wallet.pollSpendRequest(f.spend.id, {
    intervalMs: 5000, maxAttempts: 2, onUpdate: (request) => updates.push(request.status),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.wallet.notifySpendRequestChanged("other"), false);
  assert.equal(f.wallet.notifySpendRequestChanged(f.spend.id, { status: "approved" }), true);
  assert.equal((await poll).timedOut, true);
  assert.deepEqual(updates, ["pending_approval", "pending_approval"]);
  assert.equal(f.wallet.notifySpendRequestChanged(f.spend.id), false);
});
