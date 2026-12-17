import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import dns from "node:dns/promises";
import https from "node:https";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentPayments } from "../desktop/agent-payments.mjs";
import { MerchantTools } from "../desktop/merchant-tools.mjs";
import { paymentsApi } from "../desktop/terminal/control-payments.mjs";
import { paymentsCommands } from "../cli/commands/payments.mjs";

const profile = JSON.parse(readFileSync(new URL("../desktop/merchant-ucp.json", import.meta.url)));
const version = "2026-08-25";
const shop = "coffee.myshopify.com";
const store = "coffee.example.com";
const productId = "gid://shopify/Product/1001";
const variantId = "gid://shopify/ProductVariant/2001";
const cartId = "gid://shopify/Cart/abc?key=privateCart";
const checkoutId = "gid://shopify/Checkout/abc?key=privateCheckout";
const url = `https://${store}/checkouts/c/abc?key=privateCheckout`;
const selected = [{ name: "Size", label: "12 oz" }];
const line = { variantId, quantity: 2 };
const secret = /privateCart|privateCheckout|privateBuyer|https?:\/\/[^"/]+\/|secret@example|CartLine|access_token/;
const ucp = (...caps) => ({ version, capabilities: Object.fromEntries(caps.map((c) => [`dev.ucp.shopping.${c}`, [{ version }]])) });

test("Shopify agent profile declares an empty handler map for catalog negotiation", () => {
  // Shopify rejects even search_catalog with 422 profile_malformed if this key is absent.
  assert.deepEqual(profile.ucp.payment_handlers, {});
});

// Wire fixtures use Shopify's Storefront Catalog, Cart MCP and Checkout MCP
// envelopes, including the two simultaneous messages in checkout-errors.md.
function fixture(t) {
  const bot = { id: "b" }, chat = { id: "c", botId: bot.id }, run = {}, task = {};
  const requests = [], rpc = [], browserCalls = [], hidden = [];
  const normal = { createdBy: "owner", invited: [] };
  const server = {
    endpoint: `https://${shop}/api/ucp/mcp`, addresses: ["23.227.38.74"],
    code: 200, status: "requires_escalation", url,
    messages: [
      { type: "error", severity: "requires_buyer_input", code: "redirect_to_checkout_required", content: "privateBuyer" },
      { type: "error", severity: "recoverable", code: "delivery_phone_number_required" },
    ],
    respond(name, args) {
      if (!name) return { ucp: { ...ucp("catalog.search", "catalog.lookup", "cart", "checkout"),
        services: { "dev.ucp.shopping": [{ version, transport: "mcp", endpoint: this.endpoint }] } } };
      const product = { id: productId, title: "Coffee", description: { html: "privateBuyer" }, url,
        options: [{ name: "Size", values: [{ label: "12 oz", available: true }] }],
        variants: [{ id: variantId, title: "12 oz", options: selected, price: { amount: 1899, currency: "USD" }, availability: { available: true } }] };
      if (name === "search_catalog") return { ucp: ucp("catalog.search"), products: [product], pagination: { has_next_page: false } };
      if (name === "get_product") return { ucp: ucp("catalog.lookup"), product };
      if (args.cart) this.lines = args.cart.line_items.map(({ item, quantity }) => ({ id: "gid://shopify/CartLine/1?cart=privateCart",
        item: { ...item, title: "privateBuyer", price: 1899 }, quantity }));
      const subtotal = this.lines.reduce((n, l) => n + l.item.price * l.quantity, 0);
      const resource = { currency: "USD", line_items: structuredClone(this.lines), messages: [], buyer: { email: "secret@example.com" },
        totals: [{ type: "subtotal", amount: subtotal }, { type: "total", amount: subtotal }], continue_url: this.url };
      if (name.endsWith("_cart")) return { cart: { ...resource, ucp: ucp("cart"), id: cartId } };
      return { ...resource, ucp: { ...ucp("checkout"), status: "success" }, status: this.status, id: checkoutId,
        messages: this.messages, payment: { instruments: [{ access_token: "privateBuyer" }] },
        totals: [{ type: "subtotal", amount: subtotal }, { type: "fulfillment", amount: 300 }, { type: "tax", amount: 120 }, { type: "total", amount: subtotal + 420 }] };
    },
  };
  t.mock.method(dns, "lookup", async () => server.addresses.map((address) => ({ address, family: 4 })));
  t.mock.method(https, "request", (options, callback) => {
    requests.push(options);
    const req = new EventEmitter();
    req.end = (body) => {
      const msg = body && JSON.parse(body);
      if (server.acp) {
        const response = structuredClone(server.acp);
        server.change?.(options, response);
        const stream = Readable.from([Buffer.from(JSON.stringify(response))]);
        stream.statusCode = server.fail ?? (options.path === "/checkout_sessions" ? 201 : 200);
        stream.headers = { "content-type": "application/json" };
        if (body) rpc.push(msg);
        if (server.loseReply && msg?.payment_data) return req.emit("error", Error("Lost response"));
        void callback(stream);
        return;
      }
      if (msg) rpc.push(msg);
      const name = msg?.params.name;
      const data = server.respond(name, msg?.params.arguments);
      server.modify?.(name, data);
      const payload = msg ? { jsonrpc: "2.0", id: msg.id, result: { structuredContent: data, content: [{ text: "privateBuyer" }] } } : data;
      const stream = Readable.from([Buffer.from(JSON.stringify(payload))]);
      stream.statusCode = server.code;
      stream.headers = { "content-type": "application/json; charset=utf-8", location: "https://elsewhere.example.org", "retry-after": "15" };
      void callback(stream);
    };
    return req;
  });
  const bridge = { async call(name, args, ctx) {
    browserCalls.push({ name, args, ctx });
    if (name === "browser_list") return { browsers: [{ id: "device", connected: true, visible: true }] };
    if (name === "browser_open") return { tabId: 9, title: "privateBuyer", url };
    if (name === "browser_tabs") return { tabs: [{ id: 9, url: server.live ?? url, title: "privateBuyer" }] };
    throw new Error("privateBuyer");
  } };
  const ws = { accessForTurn: () => ({ member: false }), peopleOf: () => normal, policyFor: () => "deferred",
    active: new Map([[chat.id, task]]), browser: { source: () => bridge }, secureInputs: { rememberSecrets: (values) => hidden.push(...values) } };
  const host = new MerchantTools(ws);
  const tools = () => host.tools(bot, chat, run, task);
  const handlers = new Map(tools().map((t) => [t.name, t.handler]));
  let merchant;
  const use = async (name, args = {}) => {
    const result = await handlers.get(`merchant_${name}`)(name === "discover" || name.startsWith("global_") ? args : { merchant, ...args });
    assert.doesNotMatch(result, secret);
    const parsed = JSON.parse(result);
    if (parsed.merchant) merchant = parsed.merchant;
    return parsed;
  };
  const search = async () => { await use("discover", { store }); return use("search", { query: "coffee" }); };
  const set = (quantity = 2) => use("cart", { action: "set", lines: [{ ...line, quantity }] });
  const prepare = async () => { await search(); await set(); };
  return { bot, chat, task, run, host, normal, ws, tools, server, handlers, use, requests, rpc, browserCalls, hidden, search, set, prepare };
}

const upid = "gid://shopify/p/7f3a2b8c1d9e";
function globalFixture(t) {
  const f = fixture(t);
  f.server.addresses = ["34.120.1.2"];
  f.server.modify = (name, data) => {
    const p = data.products?.[0] ?? data.product;
    p.id = upid;
    Object.assign(p.variants[0], { seller_product_id: productId, seller: { name: "Coffee", domain: shop }, checkout_url: url });
    p.variants.push({ ...p.variants[0], id: "gid://shopify/ProductVariant/2002", price: { amount: 1500, currency: "USD" },
      seller: { domain: "beans.myshopify.com" } });
    data.messages = [{ type: "info", content: "privateBuyer" }];
    data.pagination = { has_next_page: true, cursor: "abc+/==" };
  };
  return f;
}

test("global catalog compares sellers, pages unchanged and rechecks the keyed offer at its own storefront", async t => {
  const f = globalFixture(t);
  const page = await f.use("global_search", { query: "coffee", minPrice: 0, maxPrice: 2000, country: "US", limit: 2 });
  assert.equal(f.requests[0].hostname, "catalog.shopify.com");
  assert.equal(f.requests[0].path, "/api/ucp/mcp");
  assert.equal(f.requests[0].headers.Authorization, undefined);
  assert.deepEqual(f.rpc[0].params, { name: "search_catalog", arguments: {
    meta: { "ucp-agent": { profile: "https://botkins.app/.well-known/ucp" } },
    catalog: { query: "coffee", filters: { price: { min: 0, max: 2000 }, ships_to: { country: "US" } },
      context: { address_country: "US" }, pagination: { limit: 2 } },
  } });
  assert.equal(page.products[0].productId, upid);
  const [a, b] = page.products[0].offers;
  assert.deepEqual([a.domain, a.price, a.variantId, a.productId, b.domain, b.price], [shop, 1899, variantId, productId, "beans.myshopify.com", 1500]);
  assert.ok(a.offerKey && a.offerKey !== b.offerKey);
  await f.use("global_search", { query: "coffee", cursor: page.cursor, likeId: upid });
  assert.equal(f.rpc[1].params.arguments.catalog.pagination.cursor, "abc+/==");
  assert.deepEqual(f.rpc[1].params.arguments.catalog.like, [{ id: upid }]);
  const detail = await f.use("global_product", { id: variantId, selected });
  assert.deepEqual(f.rpc[2].params.arguments.catalog, { id: variantId, selected });
  assert.equal(detail.productId, upid);
  f.server.modify = null;
  const { merchant } = await f.use("discover", { store: a.domain, protocol: "ucp" });
  await assert.rejects(f.set());
  await assert.rejects(f.use("product", { merchant, productId, offerKey: b.offerKey }));
  assert.equal(f.rpc.length, 3);
  const fresh = await f.use("product", { merchant, productId, offerKey: a.offerKey });
  assert.equal(f.requests.at(-1).hostname, shop);
  // A product lookup returns only the default size, not necessarily the chosen variant.
  assert.deepEqual(f.rpc.at(-1).params.arguments.catalog, { id: a.variantId });
  assert.equal(fresh.variants[0].variantId, variantId);
});

test("keyed seller IDs never expose query keys and a missing variant never enters storefront inventory", async t => {
  const f = globalFixture(t);
  const modify = f.server.modify;
  f.server.modify = (name, data) => {
    modify(name, data);
    const v = data.products[0].variants[0];
    v.seller_product_id += "?key=privateBuyer";
    v.id += "?key=privateBuyer";
    v.availability.available = { text: "privateBuyer" };
  };
  const page = await f.use("global_search", { query: "beans" });
  const offer = page.products[0].offers[0];
  assert.deepEqual([offer.productId, offer.variantId, offer.available], [productId, variantId, null]);
  f.server.modify = (name, data) => { if (name) data.product.variants[0].id = `${variantId}1`; };
  await f.use("discover", { store: shop });
  await assert.rejects(f.use("product", { productId, offerKey: offer.offerKey }), /no longer lists/);
  await assert.rejects(f.use("product", { productId }), /search results/);
  assert.doesNotMatch(JSON.stringify(f.rpc.map(r => r.params.arguments.catalog)), secret);
});

test("global similarity sends only explicit public image bytes; invalid input never leaves the host", async t => {
  const f = globalFixture(t);
  for (const args of [{}, { query: "secret@example.com" }, { query: "a", country: "usa" }, { query: "a", minPrice: 3, maxPrice: 1 },
    { query: "a", limit: 51 }, { likeId: cartId }, { image: { contentType: "image/jpeg", data: url } }, { query: "a", meta: {} }]) {
    await assert.rejects(f.use("global_search", args));
  }
  await assert.rejects(f.use("global_product", { id: checkoutId }));
  assert.equal(f.requests.length, 0);
  await f.use("global_search", { query: "coffee", image: { contentType: "image/jpeg", data: "/9j/2Q==" } });
  assert.deepEqual(f.rpc[0].params.arguments.catalog.like, [{ image: { content_type: "image/jpeg", data: "/9j/2Q==" } }]);
  f.server.modify = (_, d) => { d.messages = [{ type: "error", content: "privateBuyer" }]; };
  await assert.rejects(f.use("global_search", { query: "coffee" }), /verifiable/);
});

test('Shop MCP pays with an active matching store allowance and reconciles a lost response after restart',async t=>{
  const f=fixture(t); await f.prepare();
  const {merchant}=await f.use('discover',{store});
  const {ShopWallet}=await import('../desktop/shop-wallet.mjs');
  const {Vault}=await import('../desktop/vault.mjs');
  const dir=mkdtempSync(join(tmpdir(),'shop-direct-'));
  let now=Date.now(),writes=0,confirmed=false,grant;
  const intent='Order the two twelve ounce coffees from the coffee store for our break room for a total of 42.18 USD including shipping and tax.';
  f.server.status='ready_for_complete';f.server.messages=[{type:'warning',code:'checkout_summary',content:'Pay **$42.18** for two coffees?'}];
  const client={status:async()=>({connected:true,canGrant:true,canPay:true,canConnect:true}),call:async(name,args)=>{
    if(name==='create_spend_permission'){
      grant={...args.spend_permission,id:'permission',status:'pending',instrument_ids:['card'],remaining:6000};
      return {...grant,continue_url:'https://shop.app/approve'};
    }
    if(name==='get_account')return {spend_permissions:[grant]};
    assert.equal(args.shop,shop);
    if(name==='create_checkout') assert.equal(args.checkout.context.reviewer,'agent');
    else assert.equal(args.id,checkoutId);
    if(name==='complete_checkout'){
      writes++;assert.equal(args.checkout.payment.instruments[0].selected,true);throw new Error('lost');
    }
    const doc=f.server.respond('get_checkout',{});
    doc.payment.instruments=[{id:'card',type:'shop_pay',handler_id:'shop_pay',display:{brand:'Visa',last_digits:'1111'}}];
    if(confirmed)Object.assign(doc,{status:'completed',order:{id:'gid://shopify/Order/42'}});
    return doc;
  }};
  Object.assign(f.ws,{dir,vault:new Vault(dir),merchant:f.host,state:{chats:[],runs:[]},save(){}});
  let s=f.ws.shopWallet=new ShopWallet(f.ws,client,()=>now);
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true});});
  const input={action:'grant',shop,currency:'USD',perOrder:4500,limit:6000,period:'month',intent};
  const pending=await s.action(input);
  assert.equal(pending.permissions[0].active,false);
  grant.status='active';
  const q=await f.use('quote',{shopIntent:intent,useAllowance:true});
  assert.equal(q.credentialType,'shop_pay');
  const pay=new AgentPayments(f.ws,{}).tools(f.bot,f.chat,f.run,f.task).find(t=>t.name==='payment_request');
  const args={intent:'purchase',context:intent,credentialType:'shop_pay',merchant,amount:4218,currency:'USD'};
  const res=JSON.parse(await pay.handler(args));
  assert.equal(res.status,'uncertain'); assert.equal(writes,1);
  assert.equal((await s.status()).permissions[0].pending,4218);
  await assert.rejects(pay.handler(args));
  s.close();s=f.ws.shopWallet=new ShopWallet(f.ws,client,()=>now);
  now+=600001;confirmed=true;await s.scan();
  assert.equal(s.outcome(res.id).orderId,'42');assert.equal(writes,1);
  const state=await s.status(); assert.equal(state.permissions[0].used,4218);
  assert.equal(await s.permission(shop,'USD',2000),undefined);
  await s.action({action:'revoke',id:state.permissions[0].id});
  assert.equal(await s.permission(shop,'USD',1),undefined);
});

async function acpFixture(t) {
  const f = fixture(t);
  const entries = new Map();
  f.ws.merchant = f.host;
  f.ws.vault = { has: key => entries.has(key), get: key => entries.get(key),
    put: (value, meta, key) => entries.set(key, value), remove: key => entries.delete(key) };
  const api = paymentsApi({ workspace: f.ws });
  const cli = { args: [store], stdin: Readable.from(["fixture-only-key"]), options: { yes: true },
    client: { call: (name, ...args) => api[name](args) }, print: data => assert.doesNotMatch(JSON.stringify(data), /fixture-only-key/) };
  await paymentsCommands.payments.commands["acp-connect"].run(cli);
  f.disconnect = () => paymentsCommands.payments.commands["acp-disconnect"].run(cli);
  f.server.addresses = ["93.184.216.34"];
  const totals = [{ type: "total", amount: 1299 }];
  f.server.acp = { id: "privateCheckout", currency: "usd", status: "requires_escalation", continue_url: url,
    line_items: [{ id: "line1", item: { id: "mug", unit_amount: 1299 }, quantity: 1, totals }], totals,
    capabilities: { payment: { handlers: [{ name: "privateBuyer" }] } }, buyer: { email: "secret@example.com" } };
  assert.equal((await f.use("discover", { store })).protocol, "acp");
  f.quote = () => f.use("quote", { itemIds: ["mug"], currency: "USD" });
  return f;
}

test("ACP sends a selected Wallet address only on checkout creation", async t => {
  const f = await acpFixture(t);
  const { walletSaveProfile } = await import("../desktop/wallet-profile.mjs");
  const { Vault } = await import("../desktop/vault.mjs");
  const { acpKey } = await import("../desktop/merchant-acp.mjs");
  const dir = mkdtempSync(join(tmpdir(), "acp-address-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  f.ws.vault = new Vault(dir);
  f.ws.vault.put("fixture-only-key", {}, acpKey(store));
  const p = walletSaveProfile(f.ws, {revision:0,contact:{ name:"Test Buyer",email:"customer@example.test",phone:"" },
    addresses:[{id:"",label:"Sample",name:"Test Buyer",line1:"123 Example St",line2:"",city:"Sample",region:"CA",postalCode:"90210",country:"US"}], defaultAddressId:null});
  f.server.acp.fulfillment_details = {address:{ name:"Test Buyer",line_one:"123 Example St",city:"Sample",state:"CA",postal_code:"90210",country:"US" }};
  const quote = await f.use("quote", {itemIds:["mug"],currency:"USD",addressId:p.defaultAddressId,profileRevision:p.revision});
  assert.deepEqual(f.rpc.at(-1).fulfillment_details, f.server.acp.fulfillment_details);
  assert.equal(f.rpc.at(-1).buyer.email, "customer@example.test");
  assert.doesNotMatch(JSON.stringify(quote), /customer@example|123 Example/);
});

async function buying(t) {
  const f = await acpFixture(t);
  const { server, ws, chat, bot, run, task } = f;
  const dir = mkdtempSync(join(tmpdir(), "acp-purchase-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  Object.assign(ws, { dir, save() {}, chat: () => chat, state: { runs: [run] } });
  Object.assign(run, { chatId: chat.id, a2uiSurfaces: [] });
  chat.messages = [];
  const session = server.acp;
  session.status = "ready_for_payment";
  session.line_items[0].item.name = "Coffee mug";
  session.fulfillment_options = [{ type: "pickup", id: "pickup", title: "Main Street store" }];
  session.selected_fulfillment_options = [{ type: "pickup", option_id: "pickup", item_ids: ["line1"] }];
  session.capabilities.payment.handlers = [{ id: "card_tokenized", name: "dev.acp.tokenized.card", psp: "stripe",
    requires_pci_compliance: false, requires_delegate_payment: false, config: { environment: "test", business_profile: "profile_shop" } }];
  const merchant = (await f.use("discover", { store })).merchant;
  const audit = [];
  const wallet = {
    dir, isConnected: () => true, recordAudit: row => audit.push(row),
    createSpendRequest: async input => {
      f.spend = input;
      f.request = { id: "lsrq_fixture", amount: input.amount, currency: input.currency, credential_type: input.credentialType,
        network_id: input.networkId, test: true, approval_url: "https://link.com/approve/fixture", status: "pending_approval" };
      return { request: f.request };
    },
    pollSpendRequest: async () => ({ request: { ...f.request, status: f.decision || "approved" } }),
    retrieveSpendRequest: async () => {
      f.onRetrieve?.();
      return { ...f.request, status: "approved", shared_payment_token: f.credential ?? { id: "spt_mockFixture" } };
    },
    cancelSpendRequest: async id => ({ id, status: "canceled" }),
  };
  const payments = new AgentPayments(ws, { linkWallet: wallet, openReview: () => undefined });
  const tools = Object.fromEntries(payments.tools(bot, chat, run, task).map(tool => [tool.name, tool.handler]));
  f.start = async overrides => {
    const result = JSON.parse(await tools.payment_request({ intent: "purchase", credentialType: "shared_payment_token", merchant,
      amount: 1299, currency: "usd", test: true, waitForApproval: false,
      context: "The buyer explicitly requested the identified coffee mug from the configured store for the quoted price with pickup.", ...overrides }));
    f.handle = result.handle;
    return result;
  };
  f.review = () => payments.reviewAction(chat, run.a2uiSurfaces.at(-1), { name: "payment_review", sourceComponentId: "payment_review" }).turn;
  f.status = async () => JSON.parse(await tools.payment_status({ handle: f.handle, waitForApproval: true }));
  f.cancel = async () => JSON.parse(await tools.payment_cancel({ handle: f.handle }));
  f.audit = audit;
  f.confirm = response => {
    response.status = "completed";
    response.order = { id: "order_42", checkout_session_id: session.id, status: "confirmed" };
  };
  server.change = (options, data) => { if (options.path.endsWith("/complete")) f.confirm(data); };
  return f;
}

test("ACP purchase goes through host review, Link approval and exactly one merchant completion", async t => {
  const f = await buying(t);
  const quote = await f.quote();
  assert.equal(quote.final, true);
  assert.equal(quote.paymentTool, "payment_request");
  await assert.rejects(f.start({ intent: "fill" }));
  await assert.rejects(f.start({ tabId: 1 }));
  await assert.rejects(f.start({ test: false }));
  await f.start();
  assert.equal(f.spend.networkId, "profile_shop");
  assert.equal(f.spend.lineItems[0].name, "Coffee mug");
  assert.equal(f.rpc.length, 1);
  await assert.rejects(f.use("continue"));
  await f.review();
  const result = await f.status();
  assert.equal(result.ordered, true);
  assert.equal(result.orderId, "order_42");
  assert.equal((await f.status()).ordered, true);
  await assert.rejects(f.start());
  assert.equal(f.rpc.length, 2);
  assert.deepEqual(f.rpc[1], { payment_data: { handler_id: "card_tokenized", instrument: { type: "card",
    credential: { type: "spt", token: "spt_mockFixture" } } } });
  assert.equal(f.requests.at(-1).headers["Idempotency-Key"], f.spend.idempotencyKey);
  assert.equal(f.browserCalls.length, 0);
  assert.doesNotMatch(JSON.stringify([result, f.audit, f.run]), /spt_mockFixture|privateCheckout|privateBuyer|secret@example|fixture-only-key|payment_show_browser/);
});

test("ACP lost completion response only reconciles by GET, including after an uncertain result", async t => {
  const f = await buying(t);
  f.server.loseReply = true;
  f.credential = "spt_stringFixture";
  await f.quote(); await f.start(); await f.review();
  assert.equal((await f.status()).status, "uncertain");
  f.confirm(f.server.acp);
  assert.equal((await f.status()).ordered, true);
  assert.equal(f.requests.at(-1).method, "GET");
  assert.equal(f.rpc.length, 2);
});

test("ACP cannot confirm another session's receipt", async t => {
  const f = await buying(t);
  f.server.change = (r, data) => {
    if (r.path.endsWith("/complete")) { f.confirm(data); data.order.checkout_session_id = "other"; }
  };
  await f.quote(); await f.start(); await f.review();
  assert.equal((await f.status()).ordered, false);
  assert.equal(f.rpc.length, 2);
});

test("ACP shipping quote binds exact catalog IDs, variant, delivery and fees", async t => {
  const f = await buying(t);
  const s = f.server.acp;
  s.line_items[0].item.unit_amount = 1099;
  s.line_items[0].custom_attributes = [{ display_name: "Finish", value: "Matte" }];
  s.totals = [{ type: "subtotal", amount: 1099 }, { type: "tax", amount: 100 }, { type: "fulfillment", amount: 100 }, { type: "total", amount: 1299 }];
  s.fulfillment_options = [{ id: "ground", title: "Ground", type: "shipping" }];
  s.selected_fulfillment_options = [{ type: "shipping", option_id: "ground", item_ids: ["mug"] }];
  s.fulfillment_details = { address: { line_one: "Private address", city: "Example", country: "US", postal_code: "12345" } };
  const quote = await f.quote();
  assert.equal(quote.final, true);
  assert.equal(quote.lineItems[0].variant, "Finish: Matte");
  assert.doesNotMatch(JSON.stringify(quote), /Private address/);
  await f.start(); await f.review();
  assert.equal((await f.status()).ordered, true);
});

test("ACP quotes do not promise checkout for unsupported delegation or conflicting handlers", async t => {
  const f = await buying(t);
  f.server.acp.capabilities.payment.handlers[0].requires_delegate_payment = true;
  assert.equal((await f.quote()).final, false);
  await assert.rejects(f.start());
  assert.equal(f.spend, undefined);
});

test("ACP conflicting order lines cannot establish success", async t => {
  const f = await buying(t);
  f.server.change = (r, data) => {
    if (!r.path.endsWith("/complete")) return;
    f.confirm(data);
    data.order.line_items = [{ title: "Another item", quantity: { ordered: 1, current: 1 } }];
  };
  await f.quote(); await f.start(); await f.review();
  assert.equal((await f.status()).status, "uncertain");
});

for (const outcome of ["denied", "cancel", "no review", "wrong network", "price", "handler", "delivery", "disconnect", "foreign token", "expired token", "spend buffer"]) {
  test(`ACP never submits after ${outcome}`, async t => {
    const f = await buying(t);
    await f.quote(); await f.start();
    if (outcome !== "no review") await f.review();
    if (outcome === "denied") f.decision = "denied";
    if (outcome === "foreign token") f.credential = "lpt_not_an_spt";
    if (outcome === "wrong network") f.request.network_id = "profile_other";
    if (outcome === "expired token") f.credential = { id: "spt_mockFixture", valid_until: "2000-01-01T00:00:00Z" };
    if (outcome === "spend buffer") f.request.buffer_amount = 20;
    if (outcome === "disconnect") await f.disconnect();
    f.onRetrieve = () => {
      if (outcome === "price") f.server.acp.totals[0].amount++;
      if (outcome === "handler") f.server.acp.capabilities.payment.handlers[0].id = "other";
      if (outcome === "delivery") f.server.acp.fulfillment_options[0].title = "Another store";
    };
    if (outcome === "cancel") assert.equal((await f.cancel()).status, "canceled");
    else if (outcome === "denied" || outcome === "no review") assert.equal((await f.status()).ordered, false);
    else await assert.rejects(f.status());
    assert.equal(f.rpc.length, 1);
  });
}

test("ACP creates once, compares fresh quotes and hands off to the buyer without ordering", async t => {
  const f = await acpFixture(t);
  await assert.rejects(f.use("cart", { action: "get" }));
  await assert.rejects(f.use("quote", { itemIds: ["mug", "mug"], currency: "USD" }));
  const quote = await f.quote();
  assert.deepEqual(quote.totals, [{ type: "total", amount: 1299 }]);
  assert.equal(quote.final, false);
  assert.equal(quote.paymentHandlers, 1);
  assert.deepEqual(await f.use("quote"), quote);
  assert.equal((await f.use("continue")).submitted, false);
  assert.deepEqual(f.rpc, [{ line_items: [{ id: "mug" }], currency: "usd", capabilities: {} }]);
  assert.deepEqual(f.requests.map(r => r.method), ["POST", "GET", "GET", "GET"]);
  assert.ok(f.requests[0].headers["Idempotency-Key"]);
  for (const r of f.requests) {
    assert.equal(r.hostname, store);
    assert.equal(r.path, r.method === "POST" ? "/checkout_sessions" : "/checkout_sessions/privateCheckout");
    assert.equal(r.headers["API-Version"], "2026-04-17");
    assert.equal(r.headers.Authorization, "Bearer fixture-only-key");
  }
  await assert.rejects(f.use("continue"));
});

for (const [name, change] of Object.entries({
  price: s => s.totals[0].amount++, substitution: s => s.line_items[0].item.id = "other",
  quantity: s => s.line_items[0].quantity++, closed: s => s.status = "completed", expired: s => s.expires_at = "2000-01-01",
  origin: s => s.continue_url = "https://shop.app/checkout/abc", identity: s => s.id = "another",
})) test(`ACP stops after ${name} changes during readback`, async t => {
  const f = await acpFixture(t);
  f.server.change = (r, data) => { if (r.method === "GET") change(data); };
  await assert.rejects(f.quote(), /ACP quote/);
  await assert.rejects(f.quote(), /stopped/);
  assert.equal(f.browserCalls.length, 0);
});

test("ACP never retries an uncertain create or follows a redirect", async t => {
  const f = await acpFixture(t);
  f.server.fail = 302;
  await assert.rejects(f.quote());
  await assert.rejects(f.quote(), /stopped/);
  assert.equal(f.requests.length, 1);
});

test("ACP never sends a key to a private address", async t => {
  const f = await acpFixture(t);
  f.server.addresses.push("127.0.0.1");
  await assert.rejects(f.quote());
  assert.equal(f.requests.length, 0);
});

test("ACP disconnect disables existing handles and does not enable other hosts", async t => {
  const f = await acpFixture(t);
  await assert.rejects(f.use("discover", { store: `other.${store}`, protocol: "acp" }));
  await f.disconnect();
  await assert.rejects(f.quote(), /Discover this merchant/);
  assert.equal(f.requests.length, 0);
});

test("only a private, live, interactive owner may use even a previously listed tool", async (t) => {
  const f = fixture(t);
  assert.equal(f.tools().length, 8);
  for (const [object, keys] of [[f.chat, ["createdBy", "group", "channel", "subagent", "temporary", "helper", "hostDispatch", "isolated"]],
    [f.run, ["scheduleId", "panelId", "taskId", "taskReviewId", "workflowRunId", "proactive", "reaction", "agentOrigin"]],
    [f.task, ["unattended", "stopped", "ended", "childId", "agentOrigin", "readOnlyWorker"]]]) {
    for (const key of keys) {
      object[key] = true;
      assert.deepEqual(f.tools(), [], key);
      delete object[key];
    }
  }
  const listed = f.host.tools(null, null, null, null, { catalog: true });
  assert.equal(listed.length, 8);
  await assert.rejects(listed[0].handler({ store }), /private/);
  f.normal.invited.push("someone");
  await assert.rejects(f.use("discover", { store }), /private/);
  f.normal.invited.length = 0;
  f.ws.active.clear();
  await assert.rejects(f.use("discover", { store }), /private/);
  f.ws.accessForTurn = () => ({ member: true });
  assert.deepEqual(f.tools(), []);
  assert.equal(f.requests.length, 0);
});

test("fixed HTTPS discovery, pinned Shopify edge and canonical RPC with hosted profile", async (t) => {
  const f = fixture(t);
  const result = await f.search();
  assert.equal(result.products[0].variants[0].price, 1899);
  assert.equal((await f.use("product", { productId, selected })).variants[0].variantId, variantId);
  assert.deepEqual(f.requests.map(({ hostname, method, path }) => [hostname, method, path]), [
    [store, "GET", "/.well-known/ucp"], [shop, "POST", "/api/ucp/mcp"], [shop, "POST", "/api/ucp/mcp"],
  ]);
  f.requests[0].lookup(store, {}, (_, ip) => assert.equal(ip, "23.227.38.74"));
  assert.deepEqual(f.rpc.map((r) => r.params.arguments.catalog), [{ query: "coffee", pagination: { limit: 8 } }, { id: productId, selected }]);
  for (const r of f.rpc) {
    assert.equal(r.method, "tools/call");
    assert.deepEqual(r.params.arguments.meta, { "ucp-agent": { profile: "https://botkins.app/.well-known/ucp" } });
  }
  const { "dev.shopify.catalog.global": global, ...base } = profile.ucp.capabilities;
  assert.deepEqual(base, ucp("catalog.search", "catalog.lookup", "cart", "checkout").capabilities);
  assert.equal(global[0].version, version);
  assert.deepEqual(global[0].extends, ["dev.ucp.shopping.catalog.lookup", "dev.ucp.shopping.catalog.search"]);
  await assert.rejects(f.use("product", { productId, selected: [{ name: "Size", label: "arbitrary" }] }));
  await assert.rejects(f.use("search", { query: "secret@example.com" }));
  await assert.rejects(f.use("cart", { action: "set", lines: [line, line] }));
  await assert.rejects(f.use("cart", { action: "set", lines: [{ ...line, variantId: `${variantId}1` }] }));
  assert.equal(f.rpc.length, 2);
});

test("reject arbitrary URLs, private or mixed DNS, foreign endpoints, redirects, and rate limits without retry", async (t) => {
  const f = fixture(t);
  for (const host of ["localhost", "https://coffee.myshopify.com", "127.0.0.1", "foo@coffee.myshopify.com", "foo.local", `${shop}:443`, `${shop}/other`, `${shop}?x=1`]) {
    await assert.rejects(f.use("discover", { store: host }));
  }
  f.server.addresses = ["8.8.8.8"];
  await assert.rejects(f.use("discover", { store }));
  f.server.addresses.push("192.168.0.1");
  await assert.rejects(f.use("discover", { store: shop }));
  assert.equal(f.requests.length, 0);
  f.server.addresses = ["23.227.38.74"];
  f.server.endpoint = "https://evil.example.org/api/ucp/mcp";
  await assert.rejects(f.use("discover", { store }));
  f.server.code = 302;
  await assert.rejects(f.use("discover", { store }));
  f.server.code = 429;
  await assert.rejects(f.use("discover", { store }), /15 seconds/);
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.rpc, []);
});

test("absolute replacement and readback make repeated cart sets idempotent", async (t) => {
  const f = fixture(t);
  await f.prepare();
  assert.equal((await f.set()).final, false);
  const result = await f.set(3);
  assert.equal(result.verified, true);
  assert.equal(result.lines[0].quantity, 3);
  assert.deepEqual(f.rpc.map((r) => r.params.name), ["search_catalog", "create_cart", "get_cart", "get_cart", "get_cart", "update_cart", "get_cart"]);
  assert.equal(f.rpc[5].params.arguments.id, cartId);
  assert.deepEqual(f.rpc[5].params.arguments.cart, { line_items: [{ item: { id: variantId }, quantity: 3 }] });
  await f.use("cart", { action: "set", lines: [] });
  assert.deepEqual(f.rpc.at(-2).params.arguments.cart.line_items, []);
  await assert.rejects(f.use("quote"), /empty/);
});

for (const [what, change] of [
  ["quantity", (c) => c.line_items[0].quantity--], ["price", (c) => c.line_items[0].item.price++],
  ["substitution", (c) => c.line_items[0].item.id += "1"], ["extra line", (c) => c.line_items.push(c.line_items[0])],
  ["warning", (c) => c.messages.push({ type: "warning", code: "out_of_stock", content: "privateBuyer" })],
]) test(`stop after a readback adjustment: ${what}`, async (t) => {
  const f = fixture(t);
  await f.search();
  f.server.modify = (name, data) => { if (name === "get_cart") change(data.cart); };
  await assert.rejects(f.set(), /adjusted/);
  await assert.rejects(f.set(), /stopped/);
  await assert.rejects(f.use("quote"), /stopped/);
  assert.equal(f.rpc.length, 3);
});

test("agent recovery: merchant continuation keeps a native checkout usable without pausing or opening Screen", async t => {
  const f = fixture(t);
  const bridge = f.ws.browser.source();
  const call = bridge.call;
  bridge.call = (name, args, ctx) => name === 'browser_list'
    ? { browsers: [{ id: 'native', kind: 'native', connected: true, visible: false }] } : call(name, args, ctx);
  let pauses = 0;
  f.ws.workingTab = { target(browser, tabId) { this.source = { browser, tabId }; }, async pause() { pauses++; } };
  f.ws.sidepane = { pane: () => ({ panels: [] }), add: () => ({}), front() {} };
  f.ws.save = () => {};
  f.ws.canControlBrowser = () => true;
  await f.prepare();
  await f.use('quote');
  const result = await f.use('continue', { browser: 'native' });
  assert.equal(pauses, 0);
  assert.equal(result.paused, false);
  assert.equal(result.tabId, 9);
  assert.match(result.next, /browser_snapshot/);
  assert.doesNotMatch(result.next, /take control|hand back|screen/i);
  await assert.rejects(f.use('continue'), /stopped|reopen/);
});

test("buyer-required conversion uses cart_id, checks again, and hands off once to the exact device and tab", async (t) => {
  const f = fixture(t);
  await f.prepare();
  const summary = await f.use("quote");
  assert.equal(summary.final, false);
  assert.equal(summary.buyerRequired, true);
  assert.deepEqual(f.rpc.at(-1).params.arguments.checkout, { cart_id: cartId, line_items: [] });
  const result = await f.use("continue", { browser: "device" });
  assert.equal(result.tabId, 9);
  assert.equal(result.origin, `https://${store}`);
  assert.equal(result.submitted, false);
  assert.equal(f.rpc.at(-1).params.arguments.id, checkoutId);
  assert.equal(f.rpc.at(-1).params.name, "get_checkout");
  assert.deepEqual(f.browserCalls.map((c) => c.name), ["browser_list", "browser_open", "browser_tabs"]);
  assert.deepEqual(f.browserCalls[1].args, { browser: "device", url, active: true, snapshot: false });
  assert.equal(f.browserCalls[2].args.browser, "device");
  assert.ok(f.hidden.includes(url));
  await assert.rejects(f.use("continue"), /stopped/);
});

test("merchant continuation needs browser permission, not Screen control", async t => {
  const f = fixture(t);
  await f.prepare();
  await f.use("quote");
  let target;
  f.ws.workingTab = { target: (browser, tabId) => { target = [browser, tabId]; }, pause: () => assert.fail('paused') };
  f.ws.canControlBrowser = () => false;
  assert.equal((await f.use('continue')).paused, false);
  assert.deepEqual(target, ['device', 9]);
  assert.equal(f.browserCalls.at(-1).name, "browser_tabs");
});

test("a ready checkout can quote a final total, but cannot continue after a change", async (t) => {
  const f = fixture(t);
  await f.prepare();
  f.server.messages = [{ type: "warning", code: "checkout_summary", content: "privateBuyer" }];
  f.server.status = "ready_for_complete";
  const quote = await f.use("quote");
  assert.equal(quote.final, true);
  assert.equal(quote.totals.at(-1).amount, 4218);
  f.server.modify = (name, data) => { if (name === "get_checkout") data.totals.at(-1).amount++; };
  await assert.rejects(f.use("continue"), /adjusted/);
  assert.equal(f.browserCalls.length, 1);
});

test("only merchant checkout paths are eligible, not arbitrary handoff destinations or changed tabs", async (t) => {
  const f = fixture(t);
  await f.prepare();
  for (const bad of ["http://coffee.example.com/checkout/a", "https://other.myshopify.com/checkout/a", `https://${store}/admin`,
    `https://user@${store}/checkout/a`, `https://${store}/checkout/a?return_url=evil`, "https://shop.app/profile/me"]) {
    f.server.url = bad;
    await assert.rejects(f.use("quote"), /verifiable/);
  }
  assert.equal(f.browserCalls.length, 0);
  f.server.url = url;
  await f.use("quote");
  f.server.live = `https://${store}/checkout/other`;
  await assert.rejects(f.use("continue"), /tab changed/);
});

test("deny browser policy changes and never return adapter errors or private response text", async (t) => {
  const f = fixture(t);
  await f.prepare();
  await f.use("quote");
  f.ws.policyFor = (_b, _c, _r, _t, name) => name === "browser_open" ? "off" : "always";
  await assert.rejects(f.use("continue"), /private/);
  assert.deepEqual(f.browserCalls, []);
  f.server.respond = () => { throw new Error(url); };
  await assert.rejects(f.use("discover", { store }), (e) => !secret.test(e.message));
});

test("merchant handles cannot cross owner chats and expired sessions cannot read a cart", async (t) => {
  const f = fixture(t);
  await f.prepare();
  const { merchant } = await f.use("discover", { store });
  const other = { id: "other", botId: f.bot.id };
  f.ws.active.set(other.id, f.task);
  const tool = f.host.tools(f.bot, other, f.run, f.task).find((t) => t.name === "merchant_cart");
  await assert.rejects(tool.handler({ merchant, action: "get" }), /Discover/);
  const afterExpiry = Date.now() + 31 * 60_000;
  t.mock.method(Date, "now", () => afterExpiry);
  await assert.rejects(f.use("cart", { action: "get" }), /Discover/);
  assert.equal(f.rpc.length, 3);
});

test("a competing set and a lost write response cannot multiply the guest cart", async (t) => {
  const f = fixture(t);
  await f.search();
  f.server.modify = (name) => { if (name === "create_cart") throw new Error(url); };
  const first = assert.rejects(f.set(), /verifiable/);
  await assert.rejects(f.set(), /Wait/);
  await first;
  await assert.rejects(f.set(), /stopped/);
  assert.equal(f.rpc.filter((r) => r.params.name === "create_cart").length, 1);
});

test("sharing the chat during cart verification prevents checkout creation", async (t) => {
  const f = fixture(t);
  await f.prepare();
  f.server.modify = (name) => { if (name === "get_cart") f.normal.invited.push("guest"); };
  await assert.rejects(f.use("quote"), /private/);
  assert.equal(f.rpc.at(-1).params.name, "get_cart");
});

test("a different continuation cannot replace the checkout URL between quote and handoff", async (t) => {
  const f = fixture(t);
  await f.prepare();
  await f.use("quote");
  f.server.url = `https://${store}/cart/c/another?key=new`;
  await assert.rejects(f.use("continue"), /adjusted/);
  assert.deepEqual(f.browserCalls.map((c) => c.name), ["browser_list"]);
});

test("an incomplete quote with missing shipping is never final, and a failed business result cannot be handed off", async (t) => {
  const f = fixture(t);
  await f.prepare();
  f.server.status = "incomplete";
  f.server.messages = [{ type: "warning", code: "missing_shipping_address", content: "privateBuyer" }];
  const result = await f.use("quote");
  assert.equal(result.final, false);
  assert.equal(result.buyerRequired, true);
  f.server.modify = (name, response) => { if (name === "get_checkout") response.ucp.status = "error"; };
  await assert.rejects(f.use("continue"), /verifiable/);
  assert.deepEqual(f.browserCalls.map((c) => c.name), ["browser_list"]);
});
