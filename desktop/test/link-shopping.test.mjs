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
  await assert.rejects(f.tools.payment_request(f.args), /already attempted/);
  receiptReady = true;
  const final = JSON.parse(await f.tools.payment_status({handle:first.handle}));
  assert.equal(final.orderId, f.receipt.orderId);
  assert.equal(final.ordered, true);
  assert.equal(f.seen.fills.length, 1);
});

for (const wrote of [false,true]) test(`order mismatch allows fresh review only before a write (wrote=${wrote})`, async t => {
  const f = fixture(t);
  f.bridge.paymentCardFill = async () => ({ filled:wrote, submitted:false, secretTabProtected:wrote, submitRefused:"order_mismatch" });
  const purchase = f.tools.payment_request(f.args);
  await new Promise(resolve => setImmediate(resolve));
  f.act("payment_review");
  f.spend.status = "approved";
  const result = JSON.parse(await purchase);
  assert.equal(result.submitRefused,"order_mismatch");
  assert.equal(result.ordered,false);
  f.spend.id = "sr_fresh";
  f.spend.status = "pending_approval";
  const next = f.tools.payment_request({...f.args, waitForApproval:false});
  if (wrote) return assert.rejects(next, /already attempted/);
  assert.equal(JSON.parse(await next).status,"pending_approval");
  assert.notEqual(f.seen.created[0].idempotencyKey, f.seen.created[1].idempotencyKey);
  assert.equal(f.seen.credentials,1);
  assert.equal(f.seen.cancels.length,1);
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

async function planned(t, agent = false) {
  const f = fixture(t);
  const { open, approve, store, id } = await withWallet(f);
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
  approve(view);
  const result = JSON.parse(await pending);
  assert.equal(result.status, "scheduled"); assert.equal(result.ordered, false);
  assert.equal(f.seen.fills.length, 0);
  f.ws.active.clear();
  return { ...f, plans, result, principal, store, id, advance: ms => { now += ms; } };
}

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

test("merchant-saved card refusal opens the existing tab and never starts a spend", async t => {
  const f = fixture(t);
  const panel = { id: "screen1", kind: "screen" };
  f.ws.sidepane = { pane: () => ({panels:[]}), add: () => panel, front: () => ({opened:true}) };
  f.ws.canControlBrowser = () => true;
  f.ws.policyFor = () => "always";
  f.ws.workingTab = { target(browser,tabId){this.source={browser,tabId,page:{live:()=>true}};}, pause: async target => target };
  f.bridge.paymentInspect = async () => ({supported:false,refusalCode:"saved_card_only",tabId:7});
  const result = JSON.parse(await f.tools.payment_request(f.args));
  assert.equal(result.status,"manual_step"); assert.equal(result.handoff.tabId,7);
  assert.equal(f.seen.created.length,0); assert.equal(f.seen.fills.length,0);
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
    assert.equal(result.ordered, scenario === "confirmed");
    assert.equal(f.seen.fills.length, ["confirmed", "uncertain"].includes(scenario) ? 1 : 0);
    assert.doesNotMatch(JSON.stringify([view, f.run, result]), /4242424242429876|4111111111119876|cred-/);
    assert.doesNotMatch(JSON.stringify([f.run, result]), /Selected/);
    if (scenario === "uncertain") {
      assert.equal(result.status, "uncertain");
      await assert.rejects(f.tools.payment_request(f.args), /already attempted/);
    }
  });
}

for (const method of ["Link", "Wallet"]) test(`real browser through owner ${method} action and receipt, exactly one local order`, { skip: !findChromiumExecutable(), timeout: 20000 }, async t => {
  const f = fixture(t);
  const local = method === "Wallet" ? await withWallet(f) : null;
  const listen = (handler) => {
    if (!local) return createServer(handler);
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", "key.pem", "-out", "cert.pem"], { cwd: f.dir, stdio: "pipe" });
    return secureServer({ key: readFileSync(join(f.dir, "key.pem")), cert: readFileSync(join(f.dir, "cert.pem")) }, handler);
  };
  let submissions = 0;
  const server = listen((req, res) => {
    if (req.url === "/placed") { submissions++; return res.end(); }
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><form method="post" data-checkout-id="cart-7" data-currency="USD" data-merchant-name="Bookshop" data-one-time="true">
      <div data-line-item data-quantity="2" data-unit-amount="1500"><span class="item-name">Working in Public</span>
      <span class="item-variant">Hardcover</span></div><div class="shipping-total">Shipping $5.00</div>
      <div class="delivery-summary">Standard, Friday to Home</div><div id="order-total">Total $35.00</div>
      <input autocomplete="cc-number">${local ? '<input autocomplete="cc-csc" required>' : ''}<button type="button">Pay now</button></form>
      <script>document.querySelector('button').onclick=async()=>{await fetch('/placed');document.forms[0].innerHTML=
        '<h1 data-order-id="order-17">Order confirmed</h1><div id="order-total">Total $35.00</div>'}</script>`);
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  const origin = `${local ? "https" : "http"}://127.0.0.1:${server.address().port}`;
  const engine = new NativeBrowserEngine({ persist: false, displayMode: "headless", allowPrivate: true, extraArgs: local ? ["--ignore-certificate-errors"] : [] });
  t.after(async () => { await engine.close(); server.closeAllConnections(); server.close(); });
  const router = new BrowserRouter({ nativeEngine: engine, nativeEnabled: () => true });
  guardWorkingTools(f.ws, new WorkingTab(engine), router);
  const {tabId} = await router.call("browser_open", {browser:"native",url:origin+"/"});
  f.ws.workingTab.target("native", tabId);
  f.spend.merchant_url = origin;
  const agent = f.ws.agentPayments = new AgentPayments(f.ws, { linkWallet: f.wallet, browserTools: router, pollIntervalMs: 15, pollTimeoutMs: 6000 });
  const request = agent.tools(f.bot,f.chat,f.run,f.task).find(tool => tool.name === "payment_request");
  const purchase = request.handler({ ...f.args, merchantUrl:origin, tabId });
  const deadline = Date.now()+3500;
  while (!f.run.a2uiSurfaces.length && Date.now()<deadline) {
    await Promise.race([purchase, new Promise(r=>setTimeout(r,20))]);
  }
  assert.equal(submissions,0);
  assert.match(JSON.stringify(f.surface()), /Working in Public/);
  if (local) {
    t.after(() => agent.cancel(f.chat.id));
    const view = local.open();
    assert.match(view.cards[0].unavailable, /security code/i);
    assert.throws(() => local.event({ review: view.review, decision: "approve", card: view.cards[0].key }), /security code/i);
    assert.equal(submissions, 0);
    local.approve(view);
  }
  else {
    const reply = f.act("payment_review", "owner", {context:{openOnDevice:true}});
    assert.equal(reply.reviewUrl,f.spend.approval_url);
    f.spend.status = "approved";
  }
  const result = JSON.parse(await purchase);
  assert.equal(result.ordered,true,JSON.stringify(result));
  assert.equal(result.orderId,"order-17");
  assert.equal(submissions,1);
  assert.equal(f.seen.credentials,local ? 0 : 1);
  assert.throws(()=>f.act("payment_review"));
  assert.doesNotMatch(JSON.stringify([f.run,result]), /4242424242429876|app\.link\.com/);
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
