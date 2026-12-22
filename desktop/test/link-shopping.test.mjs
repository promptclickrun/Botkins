import { confirmedOrderId } from '../desktop/link-checkout.mjs';
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentPayments } from "../desktop/agent-payments.mjs";
import { Vault } from "../desktop/vault.mjs";
import { walletSaveProfile } from "../desktop/wallet-profile.mjs";
import { deviceCall } from "../desktop/device-call.mjs";
import { createServer } from "node:http";
import { Credentials } from "../desktop/link/credentials.mjs";
import { createServer as secureServer } from "node:https";
import { execFileSync } from "node:child_process";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";
import { BrowserRouter } from "../desktop/browser/router.mjs";
import { WorkingTab, guardWorkingTools } from "../desktop/browser/working-tab.mjs";
import { SidePane } from '../desktop/sidepane.mjs';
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
    cancelSpendRequest: async (id) => { seen.cancels.push(id); return { ...spend, id, status: "canceled" }; },
  });
  const receipt = { verified: true, status: "confirmed", orderId: "order-17", checkoutId: "cart-7", origin, merchantName: "Bookshop", amount: 3500, currency: "usd" };
  const bridge = {
    devices: () => [{ id: "native", kind: "native", connected: true, enabled: true }],
    call: async () => ({ tabs: [{ id: 7, url: `${origin}/checkout` }] }),
    paymentInspect: async (device, payload) => {
      assert.equal(device, "native");
      seen.inspections.push(payload.phase);
      return { supportsOrderGuard: true, requiredCardFields: [], checkout: structuredClone(checkout), ...(payload.phase === "receipt" && { receipt }) };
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
  assert.doesNotMatch(card, /\b9876\b|42424242|approval_url|app\.link\.com/);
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
  // A timestamp or random handle can contain the three digits of the test CVC.
  const exposed = JSON.stringify([result, f.surface()], (_, value) => typeof value === "string" ? value.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "id") : value);
  assert.doesNotMatch(exposed, /\b9876\b|42424242|\b847\b/);
});

test("explicit intents never downgrade to a legacy fill on an unguarded tab", async (t) => {
  const f = fixture(t);
  f.bridge.paymentInspect = async () => ({ supported: true });
  for (const intent of ["fill", "purchase"]) {
    await assert.rejects(() => f.tools.payment_request({ ...f.args, intent, tabId: undefined }), /concrete checkout browser tab/);
    await assert.rejects(() => f.tools.payment_request({ ...f.args, intent }), /Cannot verify/);
  }
  assert.equal(f.seen.created.length, 0);
  assert.equal(f.seen.credentials, 0);
});

test("legacy approval cannot auto-fill or submit, even after owner review", async (t) => {
  const f = fixture(t);
  const { intent, tabId, ...legacy } = f.args;
  const pending = f.tools.payment_request(legacy);
  await new Promise((resolve) => setImmediate(resolve));
  f.act("payment_review");
  f.spend.status = "approved";
  const { handle } = JSON.parse(await pending);
  await assert.rejects(() => f.tools.payment_fill({ handle, tabId, submit: true }), /explicit owner review/);
  assert.equal(f.seen.credentials, 0);
  assert.equal(f.seen.fills.length, 0);
  const result = JSON.parse(await f.tools.payment_fill({ handle, tabId }));
  assert.equal(result.status, "filled");
  assert.equal(f.seen.fills[0].submit, false);
  assert.equal(result.ordered, false);
});

test("a lost submit response can reconcile later without reusing the canceled fill signal", async t => {
  const f = fixture(t);
  let receiptReady = false;
  const inspect = f.bridge.paymentInspect;
  f.bridge.paymentInspect = async (device, payload, options) => {
    if (payload.phase === "receipt") {
      assert.equal(payload.currency, "usd");
      options.signal.throwIfAborted();
      if (!receiptReady) return {};
    }
    return inspect(device, payload);
  };
  f.bridge.paymentCardFill = async (_, payload) => { f.seen.fills.push(payload); throw new Error("Navigation closed the document"); };
  const purchase = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  f.act("payment_review");
  f.spend.status = "approved";
  const first = JSON.parse(await purchase);
  assert.equal(first.status, "uncertain");
  assert.equal(first.approval, "approved");
  assert.equal(first.submissionUnknown, true);
  await assert.rejects(f.tools.payment_fill({ handle:first.handle, tabId:7, submit:true }), /no longer active/);
  receiptReady = true;
  const final = JSON.parse(await f.tools.payment_status({handle:first.handle}));
  assert.equal(final.orderId, f.receipt.orderId);
  assert.equal(final.ordered, true);
  assert.equal(f.seen.fills.length, 1);
});

for (const outcome of ['refused', 'unknown', 'submitted', 'ordered']) for (const method of ['wallet', 'card']) {
  test(`${method}: a new purchase of an identical cart after ${outcome} gets its own approval`, async t => {
    const f = fixture(t);
    const local = method === 'wallet' && await withWallet(f);
    const fill = f.bridge.paymentCardFill;
    f.bridge.paymentCardFill = async (device, args) => {
      const normal = await fill(device, args);
      if (f.seen.fills.length > 1 || outcome === 'ordered' || outcome === 'submitted') return normal;
      if (outcome === 'unknown') throw new Error('lost response');
      return { filled: false, filledFields: ['number'], submitted: false, submitRefused: 'order_mismatch', secretTabProtected: true };
    };
    f.receipt.verified = outcome === 'ordered';
    const first = f.tools.payment_request(f.args);
    await waitForReview(f, first);
    if (local) local.approve(local.open());
    else { f.act('payment_review'); f.spend.status = 'approved'; }
    const previous = JSON.parse(await first);
    assert.equal(previous.status, { refused: 'invalid', unknown: 'uncertain', submitted: 'submitted', ordered: 'ordered' }[outcome]);
    if (outcome === 'submitted') {
      assert.equal(previous.ordered, false);
      assert.equal(previous.failureStage, undefined);
      assert.match(JSON.stringify(f.run), /Submitted/);
    }
    f.spend.id = 'sr_new_order';
    f.spend.status = 'pending_approval';
    const { run, tools } = nextTurn(f);
    t.after(() => f.payments.cancel(f.chat.id));
    const second = tools.payment_request(f.args);
    await Promise.race([second, new Promise(resolve => setImmediate(resolve))]);
    assert.equal(run.a2uiSurfaces.length, 1);
    assert.notEqual(run.a2uiSurfaces[0].surfaceId, f.surface().surfaceId);
    assert.equal(f.seen.fills.length, 1);
    const act = (name, context) => handleChatA2uiAction(f.ws, f.chat.id, {
      surfaceId: run.a2uiSurfaces[0].surfaceId, name, sourceComponentId: name, context,
    }, 'owner');
    f.receipt.verified = true;
    f.receipt.orderId = 'order-18';
    if (local) {
      const sheet = act('payment_wallet', { openWallet: true }).walletReview;
      const decision = { review: sheet.review, decision: 'approve', card: sheet.cards[1].key };
      act('payment_wallet', decision);
      assert.throws(() => act('payment_wallet', decision));
    } else {
      act('payment_review', {});
      f.spend.status = 'approved';
      assert.notEqual(f.seen.created[0].idempotencyKey, f.seen.created[1].idempotencyKey);
    }
    const result = JSON.parse(await second);
    assert.equal(result.orderId, 'order-18');
    assert.notEqual(result.handle, previous.handle);
    assert.equal(f.seen.fills.length, 2);
    assert.notEqual(f.seen.fills[0].idempotencyKey, f.seen.fills[1].idempotencyKey);
    const old = JSON.parse(await tools.payment_status({handle:previous.handle}));
    assert.equal(old.status, previous.status);
    assert.equal(old.orderId, previous.orderId);
    assert.doesNotMatch(JSON.stringify([previous, f.run]), /before buying again|do not order again|check (with |the )?merchant/i);
  });
}

test("an unchanged form after a Link refusal still gets a new review key", async t => {
  const f = fixture(t);
  const inspect = f.bridge.paymentInspect;
  f.bridge.paymentInspect = async (id, payload) => {
    if (payload.phase === "submit") return { supported: false, refusalCode: "checkout_changed" };
    return inspect(id, payload);
  };
  const buying = f.tools.payment_request(f.args);
  await waitForReview(f, buying);
  f.act("payment_review");
  f.spend.status = "approved";
  const failed = JSON.parse(await buying);
  assert.equal(failed.failureStage, "verify_submit");
  assert.equal(failed.approval, "approved");
  assert.equal(failed.submitted, false);
  const fresh = () => f.tools.payment_request({ ...f.args, waitForApproval: false });
  assert.equal(JSON.parse(await f.tools.payment_status({ handle: failed.handle })).status, 'invalid');
  f.spend.id = "sr_rebuilt";
  f.spend.status = "pending_approval";
  assert.equal(JSON.parse(await fresh()).status, "pending_approval");
  assert.equal(f.seen.created.length, 2);
  assert.notEqual(f.seen.created[0].idempotencyKey, f.seen.created[1].idempotencyKey);
  assert.equal(f.seen.fills.length, 0);
});

for (const method of ['wallet', 'card']) test(`${method}: a failed recheck remains readable but cannot replace a new review`, async t => {
  const f = fixture(t);
  f.ws.vault = new Vault(f.dir);
  t.after(() => f.payments.receipts.close());
  const local = method === 'wallet' && await withWallet(f);
  const inspect = f.bridge.paymentInspect;
  f.bridge.paymentInspect = (id, payload) => {
    if (payload.phase !== 'fill') return inspect(id, payload);
    assert.equal(payload.currency, 'usd');
    assert.equal(payload.claimedOrder, undefined);
    return Promise.reject(Object.assign(new Error('private checkout URL 4242424242429876'), { code: 'order_mismatch' }));
  };
  const buying = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  if (local) local.approve(local.open());
  else {
    f.act('payment_review');
    f.spend.status = 'approved';
  }
  const failed = JSON.parse(await buying);
  assert.partialDeepStrictEqual(failed, { status: 'invalid', approval: 'approved', failureStage: 'verify_fill',
    reason: 'order_mismatch', applied: false, submitted: false, ordered: false, retry: false });
  assert.match(failed.message, /approved/i);
  assert.doesNotMatch(JSON.stringify([f.run, failed]), /private checkout|4242424242429876|Needs new approval/);
  const { run, tools } = nextTurn(f);
  const handle = failed.handle;
  assert.deepEqual(JSON.parse(await tools.payment_status({ handle })), failed);
  await assert.rejects(tools.payment_fill({ handle, tabId: 7, submit: true }), /different turn/);
  f.spend.id = 'sr_second';
  f.spend.status = 'pending_approval';
  const repeated = tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  if (run.a2uiSurfaces.length) f.payments.cancel(f.chat.id);
  assert.notEqual(JSON.parse(await repeated).handle, handle);
  assert.equal(run.a2uiSurfaces.length, 1);
  assert.equal(f.seen.created.length, local ? 0 : 2);
  assert.equal(f.seen.fills.length, 0);
  assert.equal(f.seen.credentials, 0);
  const restarted = new AgentPayments(f.ws, { linkWallet:f.wallet, browserTools:f.bridge });
  t.after(() => restarted.receipts.close());
  const recovered = nextTurn({ ...f, payments:restarted });
  const restored = JSON.parse(await recovered.tools.payment_status({handle}));
  assert.partialDeepStrictEqual(restored, { status:'invalid', approval:'approved', submitted:false, dispatched:false,
    failureStage:failed.failureStage, reason:failed.reason, submissionUnknown:false });
  assert.doesNotMatch(JSON.stringify(restored), /private-|checkoutId|merchantName/);
  f.chat.activeFork = 'different';
  await assert.rejects(recovered.tools.payment_status({ handle }), /different turn|Unknown or expired/);
});

for (const wrote of [false,true]) test(`order mismatch does not consume the next Link request (wrote=${wrote})`, async t => {
  const f = fixture(t);
  f.bridge.paymentCardFill = async () => ({ filled:wrote, submitted:false, secretTabProtected:wrote, submitRefused:"order_mismatch" });
  const purchase = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  f.act("payment_review");
  f.spend.status = "approved";
  const result = JSON.parse(await purchase);
  assert.equal(result.submitRefused,"order_mismatch");
  assert.equal(result.ordered,false);
  assert.equal(result.approval, 'approved');
  assert.equal(result.retry, false);
  f.spend.id = "sr_fresh";
  f.spend.status = "pending_approval";
  const next = f.tools.payment_request({...f.args, waitForApproval:false});
  const fresh = JSON.parse(await next);
  assert.notEqual(fresh.handle, result.handle);
  assert.equal(fresh.status, 'pending_approval');
  assert.equal(f.seen.created.length, 2);
  assert.notEqual(f.seen.created[0].idempotencyKey, f.seen.created[1].idempotencyKey);
  assert.equal(f.seen.credentials,1);
  await assert.rejects(f.tools.payment_fill({ handle:result.handle, tabId:7, submit:true }), /no longer active/);
});

test("sparse purchase responses reconcile only from a matching receipt, never a second dispatch", async (t) => {
  const f = fixture(t);
  f.bridge.paymentCardFill = async (_, payload) => { f.seen.fills.push(payload); return {}; };
  f.receipt.amount++;
  const pending = f.tools.payment_request(f.args);
  await new Promise((resolve) => setImmediate(resolve));
  f.act("payment_review");
  f.spend.status = "approved";
  const result = JSON.parse(await pending);
  assert.equal(result.status, "uncertain");
  assert.equal(result.ordered, false);
  assert.equal(f.seen.inspections.at(-1), "receipt");
  f.receipt.amount--;
  const confirmed = JSON.parse(await f.tools.payment_status({ handle: result.handle }));
  assert.equal(confirmed.orderId, f.receipt.orderId);
  assert.equal(confirmed.ordered, true);
  assert.equal(confirmed.submitted, true);
  assert.equal(f.seen.fills.length, 1);
  assert.equal(f.seen.credentials, 1);
});

test("only a uniquely identified eligible funding card supplies the mask, never the virtual card", () => {
  const eligible = { id: "pm_1", card: { brand: "visa", last4: "1234", number: "4242424242421234" } };
  const info = { eligible_payment_methods: [eligible, { id: "pm_2", brand: "amex", last4: "5555" }] };
  assert.deepEqual(link.maskedFundingSource(info, { payment_details: "pm_1" }), { brand: "visa", last4: "1234" });
  assert.equal(link.maskedFundingSource(info, { card: { brand: "visa", last4: "9876" } }), null);
  assert.equal(link.maskedFundingSource(info, { payment_details: "pm_other" }), null);
  assert.equal(link.maskedFundingSource({ eligible_payment_methods: [{ ...eligible, eligible: false }] }, { payment_details: "pm_1" }), null);
});

test('simultaneous Link calls return the public handle while the first waits for approval', {timeout:3000}, async t => {
  const f = fixture(t);
  t.after(() => f.payments.cancel(f.chat.id));
  const first = f.tools.payment_request(f.args);
  const shared = JSON.parse(await f.tools.payment_request({...f.args}));
  assert.equal(shared.status,'pending_approval');
  assert.deepEqual(Object.keys(shared).filter(key => ['wallet','journal','controller','task','run','chat','order'].includes(key)), []);
  assert.equal(f.seen.created.length, 1);
  assert.equal(f.run.a2uiSurfaces.length, 1);
  await f.act('payment_cancel').turn;
  assert.equal(JSON.parse(await first).handle, shared.handle);
  assert.equal(f.seen.fills.length, 0);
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

test('Shopify native checkout waits for the Wallet sheet and submits exactly once',async t=>{
  const f=fixture(t);
  const {ShopWallet}=await import('../desktop/shop-wallet.mjs');
  const service=f.ws.shopWallet=new ShopWallet(f.ws);
  t.after(()=>service.close());
  f.ws.vault=new Vault(f.dir); f.ws.canControlBrowser=()=>false; f.ws.browser={source:()=>f.bridge};
  const ops=[];
  const doc={id:'gid://shopify/Checkout/456',status:'ready_for_complete',currency:'USD',totals:[{type:'total',amount:3500}],
    payment:{instruments:[{id:'chosen',type:'card',selected:true,display:{brand:'Visa',last_digits:'9876'}}]},
    line_items:[{item:{title:'Book',price:3500,id:'gid://shopify/ProductVariant/555'},quantity:1}]};
  f.bridge.paymentShopCheckout=async(device,p)=>{
    assert.equal(device,'native'); assert.equal(p.tabId,7);ops.push(p.operation);
    if(p.operation==='get_checkout')return doc;
    assert.deepEqual(p.expected,doc);
    return {...doc,status:'completed',order:{id:'gid://shopify/Order/17'}};
  };
  const request=f.tools.payment_request({...f.args,currency:'usd',credentialType:'shop_pay'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(ops,['get_checkout']);
  const second=await f.tools.payment_request({...f.args,currency:'usd',credentialType:'shop_pay'});
  assert.equal(JSON.parse(second).status,'review_in_progress');
  await assert.rejects(f.tools.payment_request(f.args),/current Shop review/);
  const event=context=>f.act('payment_wallet','owner',{context});
  const view=event({openWallet:true}).walletReview;
  assert.equal(view.cards[0].last4,'9876');
  const approval={review:view.review,decision:'approve',card:view.cards[0].key};
  event(approval);
  assert.throws(()=>event(approval));
  assert.equal(JSON.parse(await request).orderId,'17');
  assert.deepEqual(ops,['get_checkout','get_checkout','get_checkout','complete_checkout']);
  assert.equal((await service.status()).orders[0].status,'ordered');
});

async function withWallet(f) {
  const store = new Credentials({ dir: f.dir, searchPath: [] });
  const card = { brand: "Visa", expiryMonth: "12", expiryYear: "2099" };
  const other = await store.save({ kind: "payment-card", name: "Other", card, fields: { number: "4111111111119876" } });
  const id = await store.save({ kind: "payment-card", name: "Selected", card, fields: { number: "4242424242429876", cvv: "847" } });
  f.ws.secureInputs = { getCredentials: () => store, rememberSecrets() {} };
  f.wallet.isConnected = () => false;
  f.args.credentialType = "wallet";
  const event = (context, actor) => f.act("payment_wallet", actor, { context });
  const open = () => event({ openWallet: true }).walletReview;
  const approve = (view, actor) => event({ review: view.review, decision: "approve", card: view.cards[1].key }, actor);
  return { open, approve, event, store, id, other };
}

test('#1291 native card rechecks keep the reviewed currency without replaying the claimed cart', async t => {
  const f = fixture(t);
  const { open, approve } = await withWallet(f);
  const inspect = f.bridge.paymentInspect;
  const checks = [];
  f.bridge.paymentInspect = async (device, args) => {
    if (args.phase === 'fill' || args.phase === 'submit') {
      checks.push([args.phase, args.currency, args.claimedOrder]);
    }
    return inspect(device, args);
  };
  const buying = f.tools.payment_request({ ...f.args, currency: 'USD', lineItems: f.checkout.lineItems });
  await new Promise(resolve => setImmediate(resolve));
  approve(open());
  assert.equal(JSON.parse(await buying).ordered, true);
  assert.deepEqual(checks, [['fill', 'usd', undefined], ['submit', 'usd', undefined]]);
});

for (const phase of ['fill', 'submit']) test(`#1291 Wallet preserves approval when ${phase} verification fails`, async t => {
  const f = fixture(t);
  const { open, approve, store } = await withWallet(f);
  const inspect = f.bridge.paymentInspect;
  let reads = 0;
  store.readField = async () => { reads++; throw new Error('Unexpected card read'); };
  f.bridge.paymentInspect = async (device, args) => {
    if (args.phase !== phase) return inspect(device, args);
    if (phase === 'fill') return { supported: false, refusalCode: 'order_mismatch' };
    throw Object.assign(new Error('private fixture details'), { code: 'order_mismatch' });
  };
  const buying = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  approve(open());
  const result = JSON.parse(await buying);
  assert.equal(result.status, 'invalid');
  assert.equal(result.review, 'approved');
  assert.equal(result.failureStage, `verify_${phase}`);
  assert.equal(result.reason, 'order_mismatch');
  assert.equal(result.retry, false);
  assert.deepEqual([result.dispatched, result.applied, result.submitted, result.ordered], [false, false, false, false]);
  assert.match(result.message, /approved.*nothing was submitted.*items and delivery/i);
  assert.match(JSON.stringify(f.surface()), /Checkout stopped/);
  const refusal = f.wallet.listAudit().find(entry => entry.action === 'refused_order_mismatch');
  assert.equal(refusal.note, `wallet:approved:verify_${phase}`);
  assert.doesNotMatch(JSON.stringify([result, f.surface(), f.wallet.listAudit()]), /private fixture|Needs new approval/);
  assert.equal(reads + f.seen.fills.length, 0);
});

function nextTurn(f) {
  const run = { id: `next-${f.ws.state.runs.length}`, chatId: f.chat.id, a2uiSurfaces: [] };
  const task = { run };
  f.ws.state.runs.push(run);
  f.ws.active.set(f.chat.id, task);
  const tools = Object.fromEntries(f.payments.tools(f.bot, f.chat, run, task).map(tool => [tool.name, tool.handler]));
  return { run, tools };
}

for (const stage of ['verify_fill', 'browser_fill']) test(`#1291 status reads do not prompt; a new Wallet request after ${stage} opens a new review`, async t => {
  const f = fixture(t);
  const { open, approve } = await withWallet(f);
  const inspect = f.bridge.paymentInspect;
  let dispatches = 0;
  f.bridge.paymentInspect = async (device, args) => stage === 'verify_fill' && args.phase === 'fill'
    ? { supported: false, refusalCode: 'order_mismatch' } : inspect(device, args);
  f.bridge.paymentCardFill = async () => {
    dispatches++;
    return { submitRefused: 'order_mismatch', filled: false, submitted: false, secretTabProtected: false };
  };
  const buying = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  approve(open());
  const first = JSON.parse(await buying);
  assert.equal(first.dispatched, stage === 'browser_fill');
  const { run, tools } = nextTurn(f);
  t.after(() => f.payments.cancel(f.chat.id));
  const repeated = JSON.parse(await tools.payment_status({ handle: first.handle }));
  assert.equal(run.a2uiSurfaces.length, 0);
  assert.equal(repeated.handle, first.handle);
  assert.equal(repeated.review, 'approved');
  assert.equal(repeated.failureStage, stage);
  assert.equal(repeated.reason, 'order_mismatch');
  assert.equal(repeated.retry, false);
  assert.equal(dispatches, stage === 'verify_fill' ? 0 : 1);
  const changed = tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(run.a2uiSurfaces.length, 1);
  f.payments.cancel(f.chat.id);
  assert.notEqual(JSON.parse(await changed).handle, first.handle);
});

test('#1318 a partial Wallet fill stays refused after restart and schedules no receipt checks', async t => {
  const f = fixture(t);
  f.ws.vault = new Vault(f.dir);
  t.after(() => f.payments.receipts.close());
  const { open, approve } = await withWallet(f);
  f.bridge.paymentCardFill = async () => ({ filled: true, submitted: false, submitRefused: 'amount_mismatch' });
  const buying = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  approve(open());
  const { handle } = JSON.parse(await buying);
  const { tools } = nextTurn(f);
  const status = JSON.parse(await tools.payment_status({ handle }));
  assert.equal(status.review, 'approved');
  assert.equal(status.reason, 'amount_mismatch');
  assert.equal(status.failureStage, 'browser_fill');
  assert.deepEqual([status.dispatched, status.applied, status.submitted, status.ordered], [true, true, false, false]);
  assert.match(status.message, /nothing was submitted/i);
  assert.doesNotMatch(status.message, /retry|check the merchant/i);
  f.payments.receipts.close();
  const later = new AgentPayments(f.ws, { linkWallet: f.wallet, browserTools: f.bridge, now: () => Date.now() + 3600000 });
  t.after(() => later.receipts.close());
  later.receipts.recover();
  later.receipts.expire();
  const recovered = nextTurn({ ...f, payments: later });
  const record = JSON.parse(await recovered.tools.payment_status({ handle }));
  assert.partialDeepStrictEqual(record, { status:'invalid', review:'approved', reason:'amount_mismatch',
    failureStage:'browser_fill', dispatched:true, submitted:false, ordered:false, applied:true });
  assert.equal(record.nextReceiptCheck, undefined);
  assert.equal(f.seen.inspections.includes('receipt'), false);
  assert.equal(recovered.run.a2uiSurfaces.length, 0);
  assert.equal(later.receipts.get(handle).order, undefined);
  const fresh = recovered.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  later.cancel(f.chat.id);
  assert.notEqual(JSON.parse(await fresh).handle, handle);
  assert.equal(recovered.run.a2uiSurfaces.length, 1);
});

test('a fresh Link purchase after a stopped Wallet purchase uses its own result and does not check the old receipt', async t => {
  const f = fixture(t);
  const { open, approve } = await withWallet(f);
  const fill = f.bridge.paymentCardFill;
  f.bridge.paymentCardFill = async () => ({ submitted:false, filled:false, submitRefused:'order_mismatch', secretTabProtected:true });
  const attempt = f.tools.payment_request(f.args);
  await waitForReview(f, attempt);
  approve(open());
  const old = JSON.parse(await attempt);
  f.wallet.isConnected = () => true;
  f.bridge.paymentCardFill = fill;
  const { tools } = nextTurn(f);
  const link = JSON.parse(await tools.payment_request({ ...f.args, credentialType:'card', waitForApproval:false }));
  assert.equal(link.status, 'pending_approval');
  assert.notEqual(link.handle, old.handle);
  assert.equal(f.seen.inspections.includes('receipt'), false);
  assert.equal(f.seen.credentials, 0);
  assert.equal(f.seen.fills.length, 0);
});

test('#1291 a later turn can read a failed Wallet review without resuming it or exposing raw errors', async t => {
  const f = fixture(t);
  const { open, approve } = await withWallet(f);
  const buying = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  f.bridge.paymentInspect = async () => { throw Object.assign(new Error('private-page'), { code: 'private-code' }); };
  approve(open());
  const result = JSON.parse(await buying);
  const { tools } = nextTurn(f);
  const handle = result.handle;
  const status = JSON.parse(await tools.payment_status({ handle }));
  assert.deepEqual(status, result);
  assert.equal(status.reason, 'checkout_unverified');
  assert.doesNotMatch(JSON.stringify([status, f.surface()]), /private-/);
  await assert.rejects(tools.payment_fill({ handle, tabId: 7, submit: true }), /different turn/);
  f.chat.activeFork = 'elsewhere';
  await assert.rejects(tools.payment_status({ handle }));
  assert.equal(f.seen.fills.length, 0);
});

test('#1291 a saved receipt keeps Wallet approval across turns, even after the handle expires', async t => {
  const f = fixture(t);
  f.ws.vault = new Vault(f.dir);
  t.after(() => f.payments.receipts.close());
  const { open, approve } = await withWallet(f);
  const buying = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  approve(open());
  const { handle } = JSON.parse(await buying);
  f.payments.now = () => Date.now() + 3600000;
  const status = JSON.parse(await nextTurn(f).tools.payment_status({ handle }));
  assert.equal(status.ordered, true);
  assert.equal(status.review, 'approved');
  assert.equal(status.dispatched, true);
  assert.equal(f.seen.fills.length, 1);
});

async function planned(t, agent = false, walletTarget) {
  const f = fixture(t);
  const { open, approve, event, store, id } = await withWallet(f);
  if (walletTarget) {
    const inspect = f.bridge.paymentInspect;
    f.bridge.paymentInspect = async (browser, args) => ({ ...await inspect(browser, args), walletTarget });
  }
  f.ws.vault = new Vault(f.dir);
  f.chat.botId = f.bot.id;
  f.ws.state.chats = [f.chat]; f.ws.state.bots = [f.bot];
  f.ws.notify = () => {}; f.ws.policyFor = () => "always";
  const principal = { id: "agent1", status: "active", credentials: [{status:"active"}], profile: {name:"Courier"} };
  f.ws.inbox = { principals: { principal: () => principal, mayReceive: () => ({ ok:true }) }, service: {host: {canRequest: () => true}} };
  const plans = f.payments.plans;
  let now = Date.now(); plans.now = f.payments.now = () => now;
  t.after(() => { plans.close(); f.payments.receipts.close(); });
  const plan = { maxAmount: 3500, ...(agent ? { principalId: principal.id } : { executeAt: new Date(now + 60000).toISOString() }) };
  const pending = f.tools.payment_request({ ...f.args, plan });
  await new Promise(resolve => setImmediate(resolve));
  const view = open();
  assert.equal(view.scheduled, true);
  assert.match(view.delivery, agent ? /Courier/ : /Submit once/);
  if (walletTarget) event({ review: view.review, decision: 'approve', card: view.cards[1].key, processor: view.processor });
  else approve(view);
  const result = JSON.parse(await pending);
  assert.equal(result.status, "scheduled"); assert.equal(result.ordered, false);
  assert.equal(f.seen.fills.length, 0);
  f.ws.active.clear();
  return { ...f, plans, result, principal, store, id, advance: ms => { now += ms; } };
}

test('#1129 a planned Wallet purchase keeps the reviewed payment site and cannot change processors', async t => {
  const target = { id: 'a'.repeat(64), processor: 'https://fields.example' };
  const f = await planned(t, false, target);
  assert.deepEqual(f.plans.get(f.result.planId).walletTarget, target);
  target.processor = 'https://another.example';
  f.advance(60001);
  await f.plans.drain();
  assert.equal(f.plans.jobs.size, 0);
  assert.equal(f.seen.fills.length, 0);
});

for (const method of ['wallet','card']) test(`a scheduled plan does not block an immediate ${method} purchase`, async t => {
  const f = await planned(t);
  f.wallet.isConnected = () => true;
  const {run,tools} = nextTurn(f);
  const next = tools.payment_request({...f.args,credentialType:method, ...(method==='card' && {waitForApproval:false})});
  await Promise.race([next, new Promise(resolve => setImmediate(resolve))]);
  f.payments.cancel(f.chat.id);
  assert.notEqual(JSON.parse(await next).handle, f.result.handle);
  assert.equal(run.a2uiSurfaces.length, 1);
  assert.equal(f.plans.jobs.size, 1);
  assert.equal(f.seen.fills.length, 0);
});

test("Wallet executes only the exact scheduled purchase once after the requesting turn ends", async t => {
  const f = await planned(t);
  await f.plans.drain(); assert.equal(f.seen.fills.length, 0);
  f.advance(60001);
  await Promise.all([f.plans.drain(), f.plans.drain()]);
  assert.equal(f.seen.fills.length, 1);
  assert.match(f.chat.messages.at(-1).text, /order-17/);
  assert.equal(f.plans.jobs.size, 0);
  await assert.rejects(f.plans.run(f.result.planId));
});

test('a planned purchase reports a submitted order without scheduling receipt checks or labeling it failed', async t => {
  const f = await planned(t);
  f.receipt.verified = false;
  f.advance(60001);
  await f.plans.drain();
  assert.equal(f.seen.fills.length, 1);
  assert.match(f.chat.messages.at(-1).text, /submitted/i);
  assert.equal(f.payments.receipts.get(f.result.handle).status, 'submitted');
  assert.equal(f.payments.receipts.get(f.result.handle).next, undefined);
});

test("changed terms, card edits, cancellation and expiry stop a planned purchase", async t => {
  for (const change of ["order", "card", "cancel", "expire"]) {
    const f = await planned(t);
    if (change === "order") f.checkout.delivery = "Changed";
    if (change === "card") await f.store.save({ id: f.id, name: "Edited" });
    if (change === "cancel") f.act("payment_cancel");
    f.advance(change === "expire" ? 3600000 : 60001);
    await f.plans.drain();
    assert.equal(f.seen.fills.length, 0, change);
    assert.equal(f.plans.jobs.size, 0);
  }
});

test("only the named external principal may trigger the one reviewed order", async t => {
  const f = await planned(t, true);
  const api = { principalId: "agent1", authorize: () => ({ok:true}) };
  const other = { ...api, principalId: "agent2" };
  assert.deepEqual(f.plans.list(other).plans, []);
  assert.equal(f.plans.list(api).plans.length, 1);
  await assert.rejects(f.plans.run(f.result.planId, other));
  const result = await f.plans.run(f.result.planId, api);
  assert.equal(result.status, "ordered");
  await assert.rejects(f.plans.run(f.result.planId, api));
  assert.equal(f.seen.fills.length, 1);
});

test("agent recovery: a merchant-saved card suggests a full form without taking over the tab or starting a spend", async t => {
  const f = fixture(t);
  const panel = { id: "screen1", kind: "screen" };
  f.ws.sidepane = { pane: () => ({panels:[]}), add: () => panel, front: () => ({opened:true}) };
  f.ws.canControlBrowser = () => true;
  f.ws.policyFor = () => "always";
  f.ws.workingTab = { target(browser,tabId){this.source={browser,tabId,page:{live:()=>true}};}, pause: async target => target };
  f.bridge.paymentInspect = async () => ({supported:false,refusalCode:"saved_card_only",tabId:7});
  const result = JSON.parse(await f.tools.payment_request(f.args));
  assert.equal(result.status, 'checkout_recovery');
  assert.equal(result.tabId, 7);
  assert.equal(result.reason, 'saved_card_only');
  assert.match(result.next, /browser_snapshot.*Add (a )?new card/i);
  assert.equal(result.handle, undefined);
  assert.equal(result.handoff, undefined);
  assert.doesNotMatch(result.next, /screen|hand back/i);
  assert.equal(f.seen.created.length,0); assert.equal(f.seen.fills.length,0);
});

test('late review: native Link token checkout recovers a missing target without changing the method', async t => {
  const f = fixture(t);
  f.bridge.paymentInspect = async () => ({supported:false,refusalCode:'no_token_target'});
  const response = JSON.parse(await f.tools.payment_request({ ...f.args,credentialType:'link_pay_token' }));
  assert.equal(response.status,'checkout_recovery');
  assert.equal(response.reason,'no_token_target');
  assert.match(response.next,/Link/);
  assert.equal(response.tabId,7);
  assert.equal(f.seen.created.length,0);
});

test('late review: Wallet rechecks only the cleaned replacement tab before approval', async t => {
  const f = fixture(t);
  await withWallet(f);
  const reads = [];
  f.bridge.paymentInspect = async (device, args) => {
    assert.equal(device,'native');
    assert.equal(args.origin,'https://shop.example');
    reads.push(args.tabId);
    return reads.length === 1 ? {supported:false,refusalCode:'no_card_fields',tabId:9}
      : {supported:false,refusalCode:'saved_card_only'};
  };
  const response = JSON.parse(await f.tools.payment_request(f.args));
  assert.deepEqual(reads,[7,9]);
  assert.equal(response.tabId,9);
  assert.equal(response.reason,'saved_card_only');
  assert.equal(f.seen.fills.length+f.seen.credentials+f.seen.created.length,0);
});

test('agent recovery: a late card form reaches a single normal review with no duplicate approval or spend', async t => {
  const f = fixture(t);
  const { open, event } = await withWallet(f);
  const inspect = f.bridge.paymentInspect;
  let reads = 0;
  f.bridge.paymentInspect = async (device, args) => {
    assert.equal(device, 'native');
    assert.equal(args.tabId, 7);
    assert.equal(args.phase, 'review');
    if (++reads === 1) return { supported: false, refusalCode: 'no_card_fields' };
    return inspect(device, args);
  };
  const buying = f.tools.payment_request(f.args);
  const deadline = Date.now() + 3000;
  let settled = false;
  buying.then(() => { settled = true; }, () => { settled = true; });
  while (!f.surface() && !settled && Date.now() < deadline) await new Promise(r => setTimeout(r, 15));
  assert.equal(reads, 2);
  const view = open();
  event({ review: view.review, decision: 'deny' });
  assert.equal(JSON.parse(await buying).ordered, false);
  assert.equal(f.run.a2uiSurfaces.length, 1);
  assert.equal(f.seen.credentials + f.seen.fills.length + f.seen.created.length, 0);
});

test('agent recovery: a protected failure or an existing review cannot start another checkout route', async t => {
  const f = fixture(t);
  const { open, event } = await withWallet(f);
  const inspect = f.bridge.paymentInspect;
  const blocked = { supported: false, refusalCode: 'no_card_fields', secretTabProtected: true };
  for (const throws of [false, true]) {
    let reads = 0;
    f.bridge.paymentInspect = async () => {
      reads++;
      if (throws) throw Object.assign(new Error('private details'), { code: blocked.refusalCode, secretTabProtected: true });
      return blocked;
    };
    await assert.rejects(f.tools.payment_request(f.args), e => e.secretTabProtected && !e.message.includes('private details'));
    assert.equal(reads, 1);
  }
  f.bridge.paymentInspect = inspect;
  const buying = f.tools.payment_request(f.args);
  t.after(() => f.payments.cancel(f.chat.id));
  await new Promise(resolve => setImmediate(resolve));
  const view = open();
  f.bridge.paymentInspect = async () => ({ supported:false, refusalCode:'saved_card_only' });
  await assert.rejects(f.tools.payment_request(f.args), e => e.code === 'saved_card_only');
  event({ review: view.review, decision: 'deny' });
  assert.equal(JSON.parse(await buying).ordered, false);
  assert.equal(f.seen.fills.length, 0);
});

test('agent recovery: no repeat inspection after cancellation', async t => {
  const f = fixture(t);
  await withWallet(f);
  let reads = 0;
  f.bridge.paymentInspect = async () => { reads++; return { supported:false, refusalCode:'frame_unavailable' }; };
  const buying = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  f.payments.cancel(f.chat.id);
  await assert.rejects(buying);
  assert.equal(reads, 1);
  assert.equal(f.seen.fills.length, 0);
});

test('agent recovery: never recheck origin, order or amount failures, or turn an uncertain payment into another order', async t => {
  const f = fixture(t);
  await withWallet(f);
  for (const code of ['origin_changed', 'frame_origin', 'order_mismatch', 'amount_mismatch', 'cross_site_action']) {
    let reads = 0;
    f.bridge.paymentInspect = async () => { reads++; return { supported: false, refusalCode: code }; };
    await assert.rejects(f.tools.payment_request(f.args), err => err.code === code);
    assert.equal(reads, 1);
  }
  assert.equal(f.seen.credentials + f.seen.fills.length + f.seen.created.length, 0);
});

test("payment_profile uses only the selected contact, tab, origin and current revision", async t => {
  const f = fixture(t);
  f.ws.vault = new Vault(f.dir);
  const profile = walletSaveProfile(f.ws, { revision:0, contact:{name:"Example Buyer",email:"person@example.test",phone:""}, addresses:[],defaultAddressId:null });
  const check = JSON.parse(await f.tools.payment_profile({action:"check"}));
  assert.equal(check.revision, profile.revision);
  assert.doesNotMatch(JSON.stringify(check), /person@example/);
  let calls = 0;
  f.bridge.paymentProfileFill = async (id, payload) => {
    assert.equal(id,"native"); assert.equal(payload.contact.name, "Example Buyer"); assert.equal(payload.address,null);
    calls++; return { contactFilled:2, addressFilled:0 };
  };
  const args = {action:"fill",fields:"contact", origin:f.args.merchantUrl, tabId:7, revision:check.revision};
  await assert.rejects(f.tools.payment_profile({...args, revision:0}));
  await assert.rejects(f.tools.payment_profile({...args, origin:"https://other.example"}));
  const result = JSON.parse(await f.tools.payment_profile(args));
  assert.equal(result.contactFilled,2); assert.equal(result.submitted,false); assert.equal(calls,1);
});

test("scheduled plans survive recreation and revoked agents cannot purchase", async t => {
  const f = await planned(t);
  f.plans.close();
  const recovered = new AgentPayments(f.ws, { linkWallet: f.wallet, browserTools: f.bridge, now: f.payments.now });
  t.after(() => { recovered.plans.close(); recovered.receipts.close(); });
  recovered.plans.recover(); assert.equal(recovered.plans.jobs.size, 1);
  f.advance(61000); await recovered.plans.drain();
  assert.equal(f.seen.fills.length, 1);
  const delegated = await planned(t, true);
  delegated.principal.status = "revoked";
  const result = await delegated.plans.run(delegated.result.planId, { principalId: "agent1", authorize: () => ({ ok:true }) });
  assert.equal(result.ordered, false); assert.equal(delegated.seen.fills.length, 0);
});

test("Link preserves JPY minor units and only compares limits in the same currency", () => {
  const info = { agent_wallet_spend_limits: { currency: "USD", daily: { remaining: 100 } } };
  assert.doesNotThrow(() => link.checkSpendEligibility(info, 1000, "jpy"));
  assert.throws(() => link.checkSpendEligibility(info, 1000, "usd"), {code:"daily_limit_exceeded"});
  info.agent_wallet_spend_limits.daily.currency = "JPY";
  assert.throws(() => link.checkSpendEligibility(info, 1000, "jpy"), {code:"daily_limit_exceeded"});
});

test("Wallet blocks indistinguishable cards and keeps nicknames private", async t => {
  const f = fixture(t);
  const { open, approve, event, store, other } = await withWallet(f);
  t.after(() => f.payments.cancel(f.chat.id));
  await store.save({ id: other, name: "SELECTED" });
  const buying = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  const view = open();
  assert.ok(view.cards.every(card => /rename/i.test(card.unavailable)));
  assert.throws(() => approve(view), /rename/i);
  await store.save({ id: other, name: "4111111111119876" });
  const fresh = open();
  assert.doesNotMatch(JSON.stringify(fresh), /4111111111119876/);
  event({ review: fresh.review, decision: "deny" });
  assert.doesNotMatch(JSON.stringify([await buying, f.run]), /SELECTED/);
  assert.equal(f.seen.fills.length, 0);
});

test("only an owner phone or computer can open or answer a Wallet sheet over Link", async () => {
  const call = deviceCall({ handlers: { "chat.a2uiAction": () => true }, workspace: {}, folders: {} });
  const args = ["chat", { name: "payment_wallet", sourceComponentId: "payment_wallet", surfaceId: "payment_approval_test" }];
  const principal = { kind: "owner" };
  assert.equal(await call("chat.a2uiAction", args, { principal }), true);
  for (const context of [{ principal, gadget: true }, { principal, browser: true }, { principal: { kind: "member", memberId: "someone" } }]) {
    await assert.rejects(call("chat.a2uiAction", args, context), /owner/);
  }
});

test("Wallet refuses an expired sheet and never falls back to a manual fill", async t => {
  const f = fixture(t);
  const { open, approve } = await withWallet(f);
  for (const extra of [{ intent: "fill" }, { browser: "extension" }, { test: true }, { waitForApproval: false }]) {
    await assert.rejects(f.tools.payment_request({ ...f.args, ...extra }), /protected HTTPS purchase/);
  }
  const buying = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  const view = open();
  f.payments.now = () => Date.now() + link.APPROVAL_WINDOW_MS + 1;
  assert.throws(() => approve(view), /expired/);
  f.payments.cancel(f.chat.id);
  assert.equal(JSON.parse(await buying).ordered, false);
  assert.equal(f.seen.fills.length, 0);
});

for (const scenario of ["deny", "changed", "origin", "replaced card", "uncertain", "confirmed"]) {
  test(`Wallet owner decision: ${scenario}`, async t => {
    const f = fixture(t);
    const { open, approve, event, store, id } = await withWallet(f);
    const buying = f.tools.payment_request(f.args);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(JSON.stringify(f.surface()), /Yes, review/);
    assert.throws(() => event({}));
    const old = open();
    const view = open();
    assert.throws(() => approve(old));
    assert.throws(() => approve(view, "member:1"));
    assert.throws(() => event({ review: view.review, decision: "approve", card: id }));
    assert.deepEqual(view.cards.map(c => [c.brand, c.last4, c.nickname]), [["visa", "9876", "Other"], ["visa", "9876", "Selected"]]);
    assert.equal(f.seen.fills.length, 0);
    assert.equal(f.seen.created.length, 0);
    if (scenario === "changed") f.checkout.delivery = "Pickup";
    if (scenario === "origin") f.bridge.call = async () => ({ tabs: [{ id: 7, url: "https://other.example/" }] });
    if (scenario === "replaced card") await store.save({ id, name: "Replacement", fields: { number: "4000000000009876" } });
    if (scenario === "uncertain") {
      f.receipt.verified = false;
      f.bridge.paymentCardFill = async (_, payload) => {
        f.seen.fills.push(payload);
        throw new Error("Fixture response lost");
      };
    }
    if (scenario === "deny") event({ review: view.review, decision: "deny" });
    else approve(view);
    assert.throws(() => approve(view));
    const result = JSON.parse(await buying);
    assert.equal(result.credentialType, "wallet");
    assert.equal(result.review, scenario === 'deny' ? 'denied' : 'approved');
    assert.equal(result.approval, result.review);
    if (scenario === 'origin') assert.equal(result.failureStage, 'verify_tab');
    assert.equal(result.dispatched, ['confirmed', 'uncertain'].includes(scenario));
    if (scenario === 'deny') {
      assert.equal(result.failureStage, undefined);
      assert.deepEqual(JSON.parse(await nextTurn(f).tools.payment_status({ handle: result.handle })), result);
    }
    if (scenario === 'changed') assert.equal(result.reason, 'order_mismatch');
    if (scenario === 'replaced card') assert.equal(result.failureStage, 'wallet_card');
    if (scenario === 'origin') assert.equal(result.reason, 'origin_changed');
    assert.equal(result.ordered, scenario === "confirmed");
    assert.equal(f.seen.fills.length, ["confirmed", "uncertain"].includes(scenario) ? 1 : 0);
    assert.doesNotMatch(JSON.stringify([view, f.run, result]), /4242424242429876|4111111111119876|cred-/);
    assert.doesNotMatch(JSON.stringify([f.run, result]), /Selected/);
    if (scenario === "uncertain") {
      assert.equal(result.status, "uncertain");
      assert.equal(result.retry, false);
      assert.equal(result.failureStage, 'dispatch');
      await assert.rejects(f.tools.payment_fill({ handle:result.handle, tabId:7, submit:true }), /no longer active/);
      f.receipt.verified = true;
      const final = JSON.parse(await f.tools.payment_status({ handle: result.handle }));
      assert.equal(final.review, 'approved');
      assert.equal(final.ordered, true);
      assert.equal(final.failureStage, undefined);
      assert.equal(f.seen.fills.length, 1);
    }
  });
}

const realCheckout = { skip: !findChromiumExecutable(), timeout: 30000 };
async function browserCheckout(t, method, guest = false, { onFirstEdit = '', payLabel = 'Pay now', repeat = '', lateCvc = false } = {}) {
  const f = fixture(t);
  const local = method !== "Link" ? await withWallet(f) : null;
  const secure = local || repeat === 'switch';
  const hosted = guest || method === 'hosted Wallet' || method === 'split Wallet';
  const split = guest || method === 'split Wallet';
  let tls;
  const listen = (handler) => {
    if (!secure) return createServer(handler);
    if (!tls) {
      execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", "key.pem", "-out", "cert.pem"], { cwd: f.dir, stdio: "pipe" });
      tls = { key: readFileSync(join(f.dir, "key.pem")), cert: readFileSync(join(f.dir, "cert.pem")) };
    }
    return secureServer(tls, handler);
  };
  const counts = { submissions: 0, edits: 0 };
  let processor;
  const hostedFields = ['<input autocomplete="cc-number" required>', '<input autocomplete="cc-exp" required>', '<input autocomplete="cc-csc" required>'];
  if (hosted) {
    const fields = listen((req, res) => {
      res.setHeader('content-type', 'text/html');
      if (req.url === '/address') return res.end('<input autocomplete="postal-code" required>');
      if (req.url === '/wrap') return res.end(`<iframe src="${processor}/hosted/0"></iframe>`);
      const index = Number(req.url.split('/').at(-1));
      res.end(`<!doctype html><form>${split ? hostedFields[index] : hostedFields.join('')}</form>
        <script>const channel = new BroadcastChannel('card'), cvc = document.querySelector('[autocomplete=cc-csc]');
        // Shopify marks the security code required only once it has the number.
        if (${lateCvc} && cvc) { cvc.required = false; channel.onmessage = () => { cvc.required = true; }; }
        document.oninput = () => { channel.postMessage('typed'); parent.postMessage('edited', '*'); };</script>`);
    });
    await new Promise(resolve => fields.listen(0, '127.0.0.1', resolve));
    processor = `${local ? 'https://localhost' : 'http://127.0.0.1'}:${fields.address().port}`;
    t.after(() => { fields.closeAllConnections(); fields.close(); });
  }
  const server = listen((req, res) => {
    if (req.url === "/placed") { counts.submissions++; return res.end(); }
    if (req.url === '/edit') { counts.edits++; return res.end(); }
    if (req.url === '/early') { counts.early = true; return res.end(); }
    res.setHeader("content-type", "text/html");
    if (guest) return res.end(`<!doctype html><title>Checkout - Bookshop</title><main>
      <form method="post"><label><input type="radio" checked>Ground shipping (3-6 days) $5.00</label>
        <input autocomplete="billing postal-code" required value="00000" oninput="fetch('/edit')">
        ${[0, 1, 2].map(i => `<iframe src="${processor}/hosted/${i}"></iframe>`).join('')}
        <button>${payLabel}</button></form>
      <section role="table"><div role="row">Notebook / Blue 1 $29.99</div>
        <div role="row">Subtotal $29.99</div><div role="row">Shipping $5.00</div>
        <div role="row"><div role="rowheader">Total</div><div role="cell">USD
        <span aria-label="$34.99"><span>$34</span><span>.99</span></span></div></div></section>
      </main><script>
        let edits = 0;
        onmessage = e => {
          if (e.origin !== '${processor}' || e.data !== 'edited') return;
          fetch('/edit');
          const total = document.querySelector('[role=cell] > span');
          if (++edits === 1) { ${onFirstEdit} }
          else if (!total?.hasAttribute('aria-label')) fetch('/early');
        };
        document.forms[0].onsubmit = async e => { e.preventDefault(); await fetch('/placed');
          setTimeout(() => document.forms[0].innerHTML = '<h1>Order confirmed</h1><p>Confirmation #GB-7712</p>', 450) };
      </script>`);
    const inputs = method === 'manual' ? '<input autocomplete="billing postal-code">' : hosted ? `<div role="dialog" aria-label="Add card"><input autocomplete="billing postal-code" value="00000" required oninput="fetch('/edit')">
      ${(split ? [0, 1, 2] : [0]).map(i => `<iframe src="${processor}/hosted/${i}"></iframe>`).join('')}
      <iframe hidden src="${processor}/hosted/0"></iframe><iframe src="${processor}/address"></iframe></div>
      <script>onmessage = e => { if (e.origin === '${processor}' && e.data === 'edited') fetch('/edit') }</script>` :
      `<input autocomplete="cc-number">${local ? '<input autocomplete="cc-csc" required>' : ''}`;
    res.end(`<!doctype html><form method="post" data-checkout-id="cart-7" data-currency="USD" data-merchant-name="Bookshop" data-one-time="true">
      <div data-line-item data-quantity="2" data-unit-amount="1500"><span class="item-name">Working in Public</span>
      <span class="item-variant">Hardcover</span></div><div class="shipping-total">Shipping $5.00</div>
      <div class="delivery-summary">Standard, Friday to Home</div><div id="order-total">Total $35.00</div>
      ${inputs}<button type="button">Pay now</button></form>
      <script>${repeat ? `
        ${repeat === 'partial' ? `document.forms[0].addEventListener('input',()=>{
          document.getElementById('order-total').textContent='Total $36.00';
        }, {once:true});` : ''}
        document.querySelector('button').onclick=async()=>{await fetch('/placed')};` : `document.querySelector('button').onclick=async()=>{await fetch('/placed');document.forms[0].innerHTML=
        '<h1 data-order-id="order-17">Order confirmed</h1><div id="order-total">Total $35.00</div>'}`}</script>`);
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  const origin = `${secure ? "https" : "http"}://127.0.0.1:${server.address().port}`;
  const engine = new NativeBrowserEngine({ persist: false, displayMode: "headless", allowPrivate: true, extraArgs: secure ? ["--ignore-certificate-errors"] : [] });
  if (guest && !local) engine.payments.fixtureOrigin = processor;
  t.after(async () => { await engine.close(); server.closeAllConnections(); server.close(); });
  const router = new BrowserRouter({ nativeEngine: engine, nativeEnabled: () => true });
  guardWorkingTools(f.ws, new WorkingTab(engine), router);
  const {tabId} = await router.call("browser_open", {browser:"native",url:origin+(guest ? '/checkouts/cn/fixture-token/en-us' : '/')});
  f.ws.workingTab.target("native", tabId);
  f.spend.merchant_url = origin;
  const agent = f.ws.agentPayments = new AgentPayments(f.ws, { linkWallet: f.wallet, browserTools: router, pollIntervalMs: 15, pollTimeoutMs: 6000 });
  t.after(() => { agent.cancel(f.chat.id); agent.receipts.close(); agent.plans.close(); });
  const tools = Object.fromEntries(agent.tools(f.bot, f.chat, f.run, f.task).map(tool => [tool.name, tool.handler]));
  if (guest) {
    f.spend.amount = 3499;
    Object.assign(f.args, { amount: 3499, delivery: 'Ground shipping (3-6 days)',
      lineItems: [{ name: 'Notebook', variant: 'Blue', quantity: 1, unitAmount: 2999 }],
      totals: [{ type: 'shipping', displayText: 'Shipping', amount: 500 }] });
  }
  if (guest && local) f.args.context = 'One blue notebook for the reading group.';
  const buy = () => tools.payment_request({ ...f.args, merchantUrl:origin, tabId });
  return { f, engine, local, hosted, processor, origin, tabId, router, tools, buy, counts };
}

async function waitForReview(f, purchase) {
  const ended = purchase.then(result => assert.fail(result));
  const deadline = Date.now() + 8000;
  while (!f.surface() && Date.now() < deadline) {
    await Promise.race([ended, new Promise(r => setTimeout(r, 20))]);
  }
  assert.ok(f.surface(), 'expected a payment review');
}

for (const method of ['Wallet', 'Link']) test(`guest checkout: ${method} approval through split fields to a single delayed receipt`, realCheckout, async t => {
  const { f, local, processor, buy, counts } = await browserCheckout(t, method, true);
  const purchase = buy();
  await waitForReview(f, purchase);
  assert.deepEqual(counts, { submissions: 0, edits: 0 });
  if (local) {
    const view = local.open();
    assert.equal(view.processor, processor);
    local.event({ review: view.review, decision: 'approve', card: view.cards[1].key, processor });
  } else {
    assert.equal(f.act('payment_review', 'owner', { context: { openOnDevice: true } }).reviewUrl, f.spend.approval_url);
    f.spend.status = 'approved';
  }
  const result = JSON.parse(await purchase);
  assert.equal(result.ordered, true, JSON.stringify(result));
  assert.equal(result.orderId, 'GB-7712');
  assert.deepEqual(counts, { submissions: 1, edits: 3 });
  assert.doesNotMatch(JSON.stringify([result, f.run]), /fixture-token|4242424242429876|app\.link\.com/);
});

async function hostedRefresh(t, onFirstEdit, payLabel) {
  const { f, local, processor, router, buy, counts, tools, engine } = await browserCheckout(t, 'Wallet', true, { onFirstEdit, payLabel });
  let dispatches = 0;
  const fill = router.paymentCardFill.bind(router);
  router.paymentCardFill = (...args) => { dispatches++; return fill(...args); };
  const purchase = buy();
  await waitForReview(f, purchase);
  const view = local.open();
  assert.deepEqual([dispatches, counts.edits, counts.submissions], [0, 0, 0]);
  local.event({ review: view.review, decision: 'approve', card: view.cards[1].key, processor });
  const result = JSON.parse(await purchase);
  assert.equal(result.review, 'approved');
  assert.equal(result.dispatched, true);
  assert.equal(engine.payments.locked, true);
  assert.equal(f.run.a2uiSurfaces.length, 1);
  const status = JSON.parse(await tools.payment_status({ handle: result.handle }));
  assert.equal(dispatches, 1);
  assert.doesNotMatch(JSON.stringify([result, status, f.run]), /fixture-token|4242424242429876|PRIVATE-FIXTURE/);
  return { result, status, counts };
}

for (const label of ['Pay now', 'Pay $34.99']) test(`#1306 Wallet waits for the same accessible total between hosted fields: ${label}`, realCheckout, async t => {
  // The visible digits, variant and shipping never change. Only the accessible
  // amount used to read the animated digits disappears during a re-render.
  const { result, counts } = await hostedRefresh(t, `
    total.removeAttribute('aria-label');
    setTimeout(() => total.setAttribute('aria-label', '$34.99'), 200);
  `, label);
  assert.equal(result.ordered, true, JSON.stringify(result));
  assert.equal(result.orderId, 'GB-7712');
  assert.deepEqual(counts, { submissions: 1, edits: 3 });
});

for (const method of ['Wallet', 'Link']) test(`#1291 ${method}: a late-required security code and new field wording do not stop checkout`, realCheckout, async t => {
  const { f, local, processor, buy, counts } = await browserCheckout(t, method, true, { lateCvc: true,
    onFirstEdit: `document.querySelector('form').insertAdjacentHTML('beforeend', '<span>Card number</span>');
      document.querySelector('[role=cell] > span').innerHTML = '<span>$</span><span>34.99</span>'` });
  const purchase = buy();
  await waitForReview(f, purchase);
  if (local) {
    const view = local.open();
    local.event({ review: view.review, decision: 'approve', card: view.cards[1].key, processor });
  } else {
    f.act('payment_review', 'owner', { context: { openOnDevice: true } });
    f.spend.status = 'approved';
  }
  const result = JSON.parse(await purchase);
  assert.equal(result.ordered, true, JSON.stringify(result));
  assert.equal(counts.submissions, 1);
});

for (const [change, script, reason] of [
  ['missing total', `total.removeAttribute('aria-label')`, 'total_unreadable'],
  ['repriced total', `total.removeAttribute('aria-label');
    setTimeout(() => total.setAttribute('aria-label', '$39.99'), 100)`, 'amount_mismatch'],
  ['same-price variant change during refresh', `total.removeAttribute('aria-label');
    document.querySelector('[role=row]').textContent = 'Notebook / PRIVATE-FIXTURE 1 $29.99';
    setTimeout(() => { document.querySelector('[role=row]').textContent = 'Notebook / Blue 1 $29.99';
      total.setAttribute('aria-label', '$34.99'); }, 250)`, 'order_mismatch'],
  ['same-price shipping change', `document.querySelectorAll('[role=row]')[2].textContent = 'Pickup $5.00'`, 'order_mismatch'],
  ['changed currency', `document.querySelector('main').dataset.currency = 'CAD'`, 'order_mismatch'],
]) test(`#1306 Wallet stops after number: ${change}`, realCheckout, async t => {
  const { result, status, counts } = await hostedRefresh(t, script, 'Pay $34.99');
  const stopped = { status: 'invalid', failureStage: 'browser_fill', reason, retry: false,
    applied: false, submitted: false, ordered: false, secretTabProtected: true };
  assert.partialDeepStrictEqual(result, { ...stopped, submitRefused: reason, filledFields: ['number'], pageTotal: null });
  assert.partialDeepStrictEqual(status, stopped);
  assert.deepEqual(counts, { submissions: 0, edits: 1 });
});

test('#1306 a missing total before the first write still refuses without locking or filling', realCheckout, async t => {
  const { engine, router, tabId, origin, counts } = await browserCheckout(t, 'Wallet', true);
  const args = { tabId, origin, credentialType: 'card', wallet: true, currency: 'usd' };
  const review = await router.paymentInspect('native', { ...args, phase: 'review', claimedOrder: {
    currency: 'usd', lineItems: [{ name: 'Notebook', variant: 'Blue', quantity: 1, unitAmount: 2999 }],
    totals: [{ type: 'shipping', displayText: 'Shipping', amount: 500 }],
  } });
  assert.ok(review.supported);
  const { exceptionDetails } = await engine.cdp.send('Runtime.evaluate', {
    expression: `document.querySelector('[role=cell] > span').removeAttribute('aria-label')`,
  }, { sessionId: engine.tabsById.get(tabId).sessionId });
  assert.equal(exceptionDetails, undefined);
  const result = await router.paymentCardFill('native', { ...args, walletTarget: review.walletTarget,
    expectedOrder: review.checkout, expectedAmount: 3499, submit: true,
    card: { number: '0'.repeat(16), expMonth: 4, expYear: 2040, cvc: '0'.repeat(3) } });
  assert.partialDeepStrictEqual(result, { submitRefused: 'order_mismatch', secretTabProtected: false,
    filledFields: [], filled: false, submitted: false });
  assert.deepEqual(counts, { submissions: 0, edits: 0 });
});

test('guest checkout: a merchant switching currencies during review stops before any card entry', realCheckout, async t => {
  const { f, engine, tabId, local, processor, buy, counts } = await browserCheckout(t, 'Wallet', true);
  const purchase = buy();
  await waitForReview(f, purchase);
  const view = local.open();
  const { exceptionDetails } = await engine.cdp.send('Runtime.evaluate', {
    expression: 'document.querySelector("main").dataset.currency = "CAD"',
  }, { sessionId: engine.tabsById.get(tabId).sessionId });
  assert.equal(exceptionDetails, undefined);
  local.event({ review: view.review, decision: 'approve', card: view.cards[1].key, processor });
  assert.partialDeepStrictEqual(JSON.parse(await purchase), {
    approval: 'approved', failureStage: 'verify_fill', status: 'invalid', retry: false,
    applied: false, submitted: false, ordered: false,
  });
  assert.deepEqual(counts, { submissions: 0, edits: 0 });
});

for (const method of ['Link', 'Wallet', 'hosted Wallet', 'split Wallet']) test(`real browser through owner ${method} action and receipt, exactly one local order`, realCheckout, async t => {
  const { f, local, hosted, processor, origin, tabId, router, buy, counts } = await browserCheckout(t, method);
  if (hosted) {
    const inspect = { tabId, origin, credentialType: 'card', phase: 'review' };
    assert.equal((await router.paymentInspect('native', inspect)).refusalCode, 'no_card_fields', 'no ambient Link grant');
    const result = await router.paymentInspect('native', { ...inspect, wallet: true });
    assert.equal(result.supported, true, JSON.stringify(result));
    assert.equal(result.walletTarget.processor, processor);
    assert.deepEqual(result.requiredCardFields.sort(), ['cvc', 'expiry', 'number']);
  }
  const purchase = buy();
  const deadline = Date.now()+8000;
  while (!f.run.a2uiSurfaces.length && Date.now()<deadline) {
    await Promise.race([purchase, new Promise(r=>setTimeout(r,20))]);
  }
  assert.deepEqual(counts, { submissions: 0, edits: 0 });
  assert.match(JSON.stringify(f.surface()), /Working in Public/);
  if (local) {
    const view = local.open();
    assert.match(view.cards[0].unavailable, /security code/i);
    const approval = { review: view.review, decision: "approve", ...(hosted && { processor }) };
    assert.throws(() => local.event({ ...approval, card: view.cards[0].key }), /security code/i);
    assert.equal(counts.submissions, 0);
    if (hosted) {
      assert.equal(view.processor, processor);
      assert.ok(view.disclosures.some(line => line.includes(processor)));
      assert.throws(() => local.approve(view), /payment site/i);
      assert.throws(() => local.event({ ...approval, card: view.cards[1].key, processor: origin }), /payment site/i);
    }
    local.event({ ...approval, card: view.cards[1].key });
  }
  else {
    const reply = f.act("payment_review", "owner", {context:{openOnDevice:true}});
    assert.equal(reply.reviewUrl,f.spend.approval_url);
    f.spend.status = "approved";
  }
  const result = JSON.parse(await purchase);
  assert.equal(result.ordered,true,JSON.stringify(result));
  assert.equal(result.orderId,"order-17");
  assert.equal(counts.submissions,1);
  assert.equal(counts.edits, hosted ? 3 : 0);
  assert.equal(f.seen.credentials,local ? 0 : 1);
  assert.throws(()=>f.act("payment_review"));
  assert.doesNotMatch(JSON.stringify([f.run,result]), /4242424242429876|app\.link\.com/);
});

for (const method of ['Wallet','Link']) for (const repeat of ['partial','submitted','switch']) test(`same document: ${method} after ${repeat} without a reload, new tab or manual reset`, realCheckout, async t => {
  const {f, local, engine, origin, tabId, router, buy, counts} = await browserCheckout(t, method, false, {repeat});
  const tab = engine.tabsById.get(tabId);
  const version = tab.navigationVersion;
  const pipe = engine.cdp;
  const ids = [...engine.tabsById.keys()];
  const first = buy();
  await waitForReview(f, first);
  if (local) local.approve(local.open());
  else { f.act('payment_review'); f.spend.status = 'approved'; }
  const old = JSON.parse(await first);
  assert.equal(old.status, repeat === 'partial' ? 'invalid' : 'submitted');
  const sent = repeat === 'partial' ? 0 : 1;
  assert.equal(counts.submissions, sent);
  assert.equal(engine.payments.locked, true);
  if (repeat === 'partial') {
    // The store restores the quoted price. No navigation and no field reads.
    await pipe.send('Runtime.evaluate', {expression:`document.getElementById('order-total').textContent='Total $35.00'`}, {sessionId:tab.sessionId});
  }
  f.spend.id = 'sr_next';
  f.spend.status = 'pending_approval';
  const wallet = repeat === 'switch' ? !local : !!local;
  if (wallet && !local) await withWallet(f);
  if (!wallet) f.wallet.isConnected = () => true;
  const {run,tools} = nextTurn({...f,payments:f.ws.agentPayments});
  const next = tools.payment_request({...f.args,merchantUrl:origin,tabId,credentialType:wallet?'wallet':'card'});
  await waitForReview({surface:()=>run.a2uiSurfaces[0]}, next);
  assert.equal(counts.submissions, sent);
  await assert.rejects(router.call('browser_snapshot', {browser:'native',tabId}), /payment-locked/);
  const act = (name, context) => handleChatA2uiAction(f.ws, f.chat.id, {surfaceId:run.a2uiSurfaces[0].surfaceId,name,sourceComponentId:name,context}, 'owner');
  if (wallet) {
    const sheet = act('payment_wallet', {openWallet:true}).walletReview;
    act('payment_wallet', {review:sheet.review,decision:'approve',card:sheet.cards[1].key});
  } else { act('payment_review',{openOnDevice:true}); f.spend.status='approved'; }
  const fresh = JSON.parse(await next);
  assert.notEqual(fresh.handle, old.handle);
  assert.equal(fresh.status, 'submitted');
  assert.equal(counts.submissions, sent + 1);
  assert.equal(engine.cdp, pipe);
  assert.equal(engine.tabsById.get(tabId), tab);
  assert.equal(tab.navigationVersion, version);
  assert.deepEqual([...engine.tabsById.keys()], ids);
  assert.equal(engine.payments.locked, true);
  assert.equal(JSON.parse(await tools.payment_status({handle:old.handle})).status, old.status);
  assert.throws(() => act('payment_review',{}));
  assert.doesNotMatch(JSON.stringify([run,fresh]), /4242424242429876/);
});

for (const method of ['Wallet', 'Link']) test(`real Chromium: a new ${method} purchase of the same cart needs only its own approval`, realCheckout, async t => {
  const { f, local, engine, origin, router, buy, tools, counts } = await browserCheckout(t, method);
  const first = buy();
  await waitForReview(f, first);
  if (local) local.approve(local.open());
  else { f.act('payment_review'); f.spend.status = 'approved'; }
  const old = JSON.parse(await first);
  assert.equal(old.ordered, true);
  assert.equal(counts.submissions, 1);
  assert.equal(engine.payments.locked, true);
  // Card data stays protected in the old browser. A clean browser opening
  // the same URL, checkout ID, items and total must not inherit its history.
  await engine.close();
  const { tabId } = await router.call('browser_open', { browser:'native', url:origin + '/' });
  f.ws.workingTab.target('native', tabId);
  assert.equal(engine.payments.locked, false);
  f.spend.id = 'sr_new_checkout';
  f.spend.status = 'pending_approval';
  const second = tools.payment_request({ ...f.args, merchantUrl:origin, tabId });
  const end = Date.now() + 8000;
  while (f.run.a2uiSurfaces.length < 2 && Date.now() < end) {
    await Promise.race([second.then(result => assert.fail(result)), new Promise(r => setTimeout(r, 20))]);
  }
  assert.equal(f.run.a2uiSurfaces.length, 2);
  assert.equal(counts.submissions, 1);
  const act = (name, context) => handleChatA2uiAction(f.ws, f.chat.id, {
    surfaceId: f.run.a2uiSurfaces[1].surfaceId, name, sourceComponentId: name, context,
  }, 'owner');
  if (local) {
    const sheet = act('payment_wallet', { openWallet:true }).walletReview;
    act('payment_wallet', { review:sheet.review, decision:'approve', card:sheet.cards[1].key });
  } else {
    act('payment_review', { openOnDevice:true });
    f.spend.status = 'approved';
  }
  const fresh = JSON.parse(await second);
  assert.equal(fresh.ordered, true);
  assert.notEqual(fresh.handle, old.handle);
  assert.equal(counts.submissions, 2);
});

test('#1129 stale or mixed destinations and changed checkout terms refuse before any input', realCheckout, async t => {
  const { engine, processor, origin, tabId, router, counts } = await browserCheckout(t, 'hosted Wallet');
  const inspect = (phase = 'review', walletTarget) => router.paymentInspect('native', { tabId, origin, phase, wallet: true, credentialType: 'card', walletTarget });
  // Only fixture changes and counters cross the test boundary, never field contents.
  async function change(expression) {
    const { exceptionDetails } = await engine.cdp.send('Runtime.evaluate', { expression, awaitPromise: true }, { sessionId: engine.tabsById.get(tabId).sessionId });
    assert.ok(!exceptionDetails);
  }
  const replace = url => change(`new Promise(resolve => {
    const frame = document.querySelector('iframe');
    frame.onload = () => resolve(true); frame.src = ${JSON.stringify(url)};
  })`);
  const { walletTarget } = await inspect();
  assert.equal(walletTarget.processor, processor);
  assert.equal((await inspect('fill')).refusalCode, 'checkout_changed');
  assert.equal((await inspect('submit', { ...walletTarget, processor: origin })).refusalCode, 'checkout_changed');
  await change(`document.getElementById('order-total').textContent = 'Total $35.01'`);
  assert.equal((await inspect('fill', walletTarget)).supported, false);
  await change(`document.getElementById('order-total').textContent = 'Total $35.00'; document.querySelector('.item-variant').textContent = 'Paperback'`);
  assert.equal((await inspect('fill', walletTarget)).supported, false);
  await change(`document.querySelector('.item-variant').textContent = 'Hardcover'`);
  await replace(`${processor}/hosted/0`);
  assert.equal((await inspect('submit', walletTarget)).refusalCode, 'checkout_changed');
  const renewed = (await inspect()).walletTarget;
  assert.notEqual(renewed.id, walletTarget.id);
  assert.equal((await inspect('fill', walletTarget)).refusalCode, 'checkout_changed');
  const other = processor.replace('localhost', '127.0.0.1');
  await replace(`${other}/hosted/0`);
  const second = (await inspect()).walletTarget;
  assert.equal(second.processor, other);
  assert.equal((await inspect('fill', renewed)).refusalCode, 'checkout_changed');
  await replace(`${other}/wrap`);
  await assert.rejects(inspect(), e => e.code === 'frame_origin');
  await replace(`${processor}/hosted/0`);
  await change(`document.querySelector('iframe').hidden = true`);
  assert.equal((await inspect()).refusalCode, 'frame_unavailable');
  await change(`document.querySelectorAll('iframe').forEach(el => el.remove())`);
  assert.equal((await inspect()).refusalCode, 'no_card_fields');
  assert.deepEqual(counts, { submissions: 0, edits: 0 });
  assert.equal(engine.payments.locked, false);
});

test('#1130 agent recovery: a missing card form keeps this checkout and new tabs available without Screen', realCheckout, async t => {
  const { f, tabId, origin, router, buy, counts } = await browserCheckout(t, 'manual');
  f.ws.sidepane = new SidePane(f.ws);
  f.ws.canControlBrowser = () => true;
  f.ws.policyFor = () => 'always';
  const result = JSON.parse(await buy());
  assert.equal(result.status, 'checkout_recovery');
  assert.equal(result.reason, 'no_card_fields');
  assert.equal(result.tabId, tabId);
  assert.match(result.next, /browser_snapshot/);
  assert.match(result.next, /card form/i);
  assert.equal(result.submitted, false);
  assert.equal(result.ordered, false);
  assert.equal(result.handoff, undefined);
  assert.equal(f.ws.workingTab.paused, false);
  assert.ok(!f.chat.pane?.panels?.length);
  const call = (name, options) => router.call(name, { browser: 'native', ...options });
  assert.equal((await call('browser_snapshot', { tabId })).tabId, tabId);
  const next = await call('browser_open', { url: origin + '/other' });
  assert.notEqual(next.tabId, tabId);
  assert.equal((await call('browser_snapshot', { tabId: next.tabId })).tabId, next.tabId);
  assert.ok((await call('browser_tabs')).tabs.some(t => t.id === tabId));
  assert.equal((await call('browser_snapshot', { tabId })).tabId, tabId);
  assert.deepEqual(counts, { submissions: 0, edits: 0 });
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

test('#1291 approving in Link alone lets payment_fill place the order', realCheckout, async t => {
  const { f, buy, counts, tools, tabId } = await browserCheckout(t, 'Link', true);
  const purchase = buy();
  await waitForReview(f, purchase);
  f.spend.status = 'approved';
  const approved = JSON.parse(await purchase);
  assert.equal(approved.status, 'approved', JSON.stringify(approved));
  assert.equal(counts.submissions, 0);
  const result = JSON.parse(await tools.payment_fill({ handle: approved.handle, tabId, submit: true }));
  assert.equal(result.ordered, true, JSON.stringify(result));
  assert.equal(counts.submissions, 1);
});

for (const [name, summary, ordered] of [
  ['a matching item count', 'Subtotal (2 items) $30.00', true],
  ['a different item count', 'Subtotal (3 items) $30.00', false],
]) test(`summary-only checkout with two Confirm & Pay buttons: ${name}`, { skip: !findChromiumExecutable(), timeout: 30000 }, async t => {
  const f = fixture(t);
  let placed = 0;
  const server = createServer((req, res) => {
    if (req.url === '/placed') { placed++; return res.end(); }
    res.setHeader('content-type', 'text/html');
    // The card sits below the fold of a scrolling app shell, as on GameStop.
    res.end(`<!doctype html><style>html,body{margin:0;height:100%;overflow:hidden}#shell{height:100%;overflow:hidden}main{height:100%;overflow:auto}</style>
      <div id="shell"><main data-currency="USD"><h1>Bookshop</h1><div style="height:1600px"></div><div class="checkout-main">
      <input autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc">
      <button type="button">Confirm &amp; Pay</button></div>
      <aside><div>${summary}</div><div>Shipping $5.00</div><div><span>Total</span> <span>$35.00</span></div>
      <button type="button">Confirm &amp; Pay</button></aside></main></div>
      <script>for (const b of document.querySelectorAll('button')) b.onclick = async () => { await fetch('/placed');
        document.body.innerHTML = '<h1 data-order-id="order-17">Order confirmed</h1><div id="order-total">Total $35.00</div>'; };</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const engine = new NativeBrowserEngine({ persist: false, displayMode: 'headless', allowPrivate: true });
  t.after(async () => { await engine.close(); server.closeAllConnections(); server.close(); });
  const router = new BrowserRouter({ nativeEngine: engine, nativeEnabled: () => true });
  const { tabId } = await router.call('browser_open', { browser: 'native', url: origin });
  const review = await router.paymentInspect('native', { tabId, origin, phase: 'review', credentialType: 'card', currency: 'usd',
    claimedOrder: { merchantName: 'Bookshop', currency: 'usd',
      lineItems: [{ name: 'Working in Public', quantity: 2, unitAmount: 1500 }],
      totals: [{ type: 'shipping', displayText: 'Shipping', amount: 500 }] } });
  assert.equal(Boolean(review.supported), ordered, review.refusalCode);
  if (!ordered) return assert.equal(placed, 0);
  const result = await router.paymentCardFill('native', { tabId, origin, expectedOrder: review.checkout, expectedAmount: 3500,
    currency: 'usd', submit: true, idempotencyKey: 'summary-only', card: { number: '4242424242424242', expMonth: 4, expYear: 2040, cvc: '123' } });
  assert.equal(result.submitted, true, JSON.stringify(result));
});

for (const [name, number, total, confirmed] of [
  ['a 16 digit store order number', '1101000097759187', '$35.00', '1101000097759187'],
  ['a card-shaped order number', '4242424242424242', '$35.00', null],
  ['a different total', '1101000097759187', '$45.00', null],
]) test(`#1344 confirmation on a newly loaded page: ${name}`, { skip: !findChromiumExecutable(), timeout: 30000 }, async t => {
  const f = fixture(t);
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/thanks') return res.end(`<!doctype html><main><h4 class="order-thank-you-msg">Thank you for your order!</h4>
      <div><svg width="12" height="12"><circle r="6"/></svg><span>Account</span></div>
      <div><span>Order Number:</span> <span class="order-number">${number}</span></div><p class="tax-total">$1.00</p>
      <div class="grand-total"><div><p><span>Total</span></p></div><div><p><span>${total}</span></p></div></div></main>`);
    res.end(`<!doctype html><main data-currency="USD"><h1>Bookshop</h1><div class="checkout-main">
      <input autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc">
      <button type="button">Confirm &amp; Pay</button></div>
      <aside><div>Subtotal (2 items) $30.00</div><div>Shipping $5.00</div><div><span>Total</span> <span>$35.00</span></div>
      <button type="button">Confirm &amp; Pay</button></aside></main>
      <script>for (const b of document.querySelectorAll('button')) b.onclick = () => location.assign('/thanks');</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const engine = new NativeBrowserEngine({ persist: false, displayMode: 'headless', allowPrivate: true });
  t.after(async () => { await engine.close(); server.closeAllConnections(); server.close(); });
  const router = new BrowserRouter({ nativeEngine: engine, nativeEnabled: () => true });
  const { tabId } = await router.call('browser_open', { browser: 'native', url: origin });
  const review = await router.paymentInspect('native', { tabId, origin, phase: 'review', credentialType: 'card', currency: 'usd',
    claimedOrder: { merchantName: 'Bookshop', currency: 'usd', lineItems: [{ name: 'Working in Public', quantity: 2, unitAmount: 1500 }],
      totals: [{ type: 'shipping', displayText: 'Shipping', amount: 500 }] } });
  await router.paymentCardFill('native', { tabId, origin, expectedOrder: review.checkout, expectedAmount: 3500,
    currency: 'usd', submit: true, idempotencyKey: 'landed', card: { number: '4242424242424242', expMonth: 4, expYear: 2040, cvc: '123' } });
  let result;
  for (let i = 0; i < 20 && !result?.receipt; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    result = await router.paymentInspect('native', { tabId, origin, phase: 'receipt', credentialType: 'card', currency: 'usd',
      checkoutId: review.checkout.checkoutId }).catch(() => null);
  }
  assert.equal(result?.receipt ? confirmedOrderId(review.checkout, result.receipt) : null, confirmed);
});
