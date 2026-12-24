// Makes the golden vectors from the JavaScript modules: what each pure function of the Shop checkout, and the checkout help, answers to a list of
// inputs. The Rust test (`golden.rs`) replays every input and compares every answer.
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-checkout/tests/generate.mjs
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { internals } from "./internals.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const browser = (name) => import(join(root, "desktop/desktop/browser", name));
const shopPublic = await browser("shop-webmcp.mjs");
const help = await browser("checkout-help.mjs");
const shop = await internals(root, "shop-webmcp.mjs", ["ERROR_MESSAGES", "validateArgs", "validateExpected", "validateCheckoutObject", "isShopifyEdgeIp"]);
const handoff = await internals(root, "checkout-handoff.mjs", ["NEXT_STEP"]);

const outcome = (run) => {
  try {
    return { ok: run() };
  } catch (error) {
    const out = { code: error.code ?? null, message: error.message };
    if (error.webmcp) out.webmcp = error.webmcp;
    if (error.uncertain) out.uncertain = true;
    return { error: out };
  }
};
const outcomeAsync = async (run) => {
  try {
    return { ok: await run() };
  } catch (error) {
    return { error: { code: error.code ?? null, message: error.message } };
  }
};

// A long string is written to the golden file as `{"$repeat": [unit, times]}`, so that the file stays small. The Rust test makes the string again.
const bigs = new Map();
const big = (unit, times) => {
  const text = unit.repeat(times);
  bigs.set(text, [unit, times]);
  return text;
};
const success = (extra = {}) => ({ ucp: { version: "2026-08-25", status: "success" }, id: "gid://shopify/Checkout/1", status: "ready_for_complete", currency: "USD", ...extra });
// The page cannot send an `undefined` through JSON, so a missing field is a missing key.
const without = (object, ...keys) => Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
const deep = (depth) => { let value = "x"; for (let i = 0; i < depth; i++) value = { a: value }; return value; };

// validateArgs: [operation, args] (a missing `args` is `undefined`)
const argsCases = [];
const operations = ["get_checkout", "update_checkout", "navigate_checkout", "complete_checkout", "search_catalog", "", "GET_CHECKOUT"];
const rawArgs = [
  { omit: true }, { value: {} }, { value: null }, { value: [] }, { value: "x" }, { value: 1 }, { value: { extra: 1 } },
  { value: { destination: "shipping" } }, { value: { destination: "nowhere" } }, { value: { destination: "review", extra: 1 } }, { value: { destination: 5 } },
  { value: { checkout: {} } }, { value: { checkout: null } }, { value: { checkout: [] } }, { value: { checkout: { buyer: { email: "a@b.invalid" } } } },
  { value: { checkout: { line_items: [] } } },
  { value: { checkout: { discounts: { codes: ["WELCOME10"] } } } },
  { value: { checkout: { payment: {} } } }, { value: { checkout: { payment: [] } } },
  { value: { checkout: { payment: { instruments: [] } } } },
  { value: { checkout: { payment: { instruments: [{ id: "saved_card_1" }] } } } },
  { value: { checkout: { payment: { instruments: [{ id: "a" }, { id: "b" }] } } } },
  { value: { checkout: { payment: { instruments: [{ id: "a", credential: "pan" }] } } } },
  { value: { checkout: { payment: { instruments: [null] } } } },
  { value: { checkout: { payment: { instruments: "x" } } } },
  { value: { checkout: { payment: { instruments: [{ id: "a", type: "card", selected: true, display: { brand: "visa" }, billing_address: { city: "x" } }] } } } },
  { json: '{"checkout":{"context":{"__proto__":{"x":1}}}}' }, { json: '{"checkout":{"buyer":{"constructor":1}}}' }, { json: '{"checkout":{"buyer":{"prototype":1}}}' },
  { value: { checkout: { buyer: deep(23) } } }, { value: { checkout: { buyer: deep(24) } } }, { value: { checkout: { buyer: deep(25) } } },
  { value: { checkout: { buyer: { note: big("é€𝄞", 30000) } } } },
  { value: { checkout: { buyer: { note: big("a", 262144) } } } },
  { value: { checkout: { buyer: { note: big("a", 262000) } } } },
];
for (const operation of operations) {
  for (const raw of rawArgs) {
    const args = raw.json !== undefined ? JSON.parse(raw.json) : raw.omit ? undefined : raw.value;
    const entry = { operation, outcome: outcome(() => shop.validateArgs(operation, args)) };
    // A long answer is written as its length (in UTF-16 units) and its hash.
    if (typeof entry.outcome.ok === "string" && entry.outcome.ok.length > 2000) {
      entry.outcome = { long: { length: entry.outcome.ok.length, sha256: createHash("sha256").update(entry.outcome.ok).digest("hex") } };
    }
    if (raw.json !== undefined) entry.json = raw.json;
    else if (!raw.omit) entry.args = args;
    argsCases.push(entry);
  }
}

// validateCheckoutObject / validateExpected
const objects = [
  success(), without(success(), "status"), success({ status: "completed" }), success({ status: "complete_in_progress" }), success({ status: "navigation_started" }),
  success({ status: "nope" }), success({ status: 5 }), success({ id: "" }), success({ id: 5 }), success({ id: "x".repeat(2048) }), success({ id: "x".repeat(2049) }),
  success({ currency: "usd" }), success({ currency: "US" }), success({ currency: "USDD" }), success({ currency: 5 }),
  success({ totals: [{ type: "total", amount: 100 }] }), success({ totals: [{ type: "total", amount: 1.5 }] }), success({ totals: [{ type: "total", amount: 9007199254740992 }] }),
  success({ totals: [{ type: 1, amount: 1 }] }), success({ totals: "x" }), success({ totals: [null] }),
  success({ line_items: [{ id: "a" }] }), success({ line_items: [1] }), success({ line_items: {} }),
  success({ messages: [{ type: "error" }] }), success({ messages: ["x"] }), success({ messages: {} }),
  success({ order: { id: "gid://shopify/Order/1" } }), success({ order: { id: "" } }), success({ order: {} }), success({ order: "x" }),
  success({ webmcp: { step: { current: "information", all: ["information", "shipping"] } } }),
  success({ webmcp: { step: { current: null, all: [] } } }), success({ webmcp: { step: { current: "payment", all: ["information"] } } }),
  success({ webmcp: { step: { current: "weird", all: ["information"] } } }), success({ webmcp: { step: { current: "information", all: ["information", "information"] } } }),
  success({ webmcp: { step: { current: "information", all: "x" } } }), success({ webmcp: {} }), success({ webmcp: [] }), success({ webmcp: { step: [] } }),
  without(success({ webmcp: { step: { current: "review", all: ["information", "shipping", "payment", "review"] } } }), "id", "status"),
  { ucp: { version: "2026-08-25", status: "success" } }, { ucp: { version: "2026-08-25", status: "success" }, id: "x" },
  { ucp: { version: "2026-08-25", status: "success" }, webmcp: { step: { current: "review", all: ["review"] } } },
  { ucp: { version: "", status: "success" }, id: "x", status: "completed" }, { ucp: { version: "v".repeat(65), status: "success" }, status: "completed" },
  { ucp: { version: "v".repeat(64), status: "success" }, status: "completed" }, { ucp: { status: "success" }, status: "completed" }, { status: "completed" }, { ucp: "x" }, {},
  { ucp: { version: "1", status: "pending" }, status: "completed" },
  { ucp: { version: "1", status: "error" } }, { ucp: { version: "1", status: "error" }, error: {} }, { ucp: { version: "1", status: "error" }, error: { code: 5 } },
  ...["invalid_request", "rejected", "completion_failed", "internal_error", "update_failed", "buyer_action_required", "checkout_busy", "completion_in_progress", "navigation_failed", "weird"]
    .map((code) => ({ ucp: { version: "1", status: "error" }, error: { code, message: "SECRET" } })),
  { ucp: { version: "1", status: "error" }, error: { code: "navigation_failed" }, webmcp: { step: { current: "information", all: ["information"] } } },
  { ucp: { version: "1", status: "error" }, error: { code: "navigation_failed" }, webmcp: { step: "x" } },
  [], null, "x", 5, success({ extra: deep(24) }), success({ extra: deep(26) }), success({ note: big("é", 1100000) }),
];
const objectCases = [];
for (const value of objects) {
  for (const requireStatus of [true, false]) {
    objectCases.push({ value: value === undefined ? null : value, requireStatus, outcome: outcome(() => shop.validateCheckoutObject(value, { requireStatus })) });
  }
}
const expectedCases = objects.map((value) => ({ value, outcome: outcome(() => shop.validateExpected(value)) }));
expectedCases.push({ omit: true, outcome: outcome(() => shop.validateExpected(undefined)) });
expectedCases.push({ value: JSON.parse('{"ucp":{"version":"1","status":"success"},"status":"completed","__proto__":{"x":1}}'), outcome: outcome(() => shop.validateExpected(JSON.parse('{"ucp":{"version":"1","status":"success"},"status":"completed","__proto__":{"x":1}}'))) });

// isVerifiedShopifyCheckoutPath
const paths = [
  "/checkouts/cn/abc123", "/checkouts/cn/abc123/en-us", "/checkouts/7f3a9e/review", "/checkouts/cn/abc123/thank-you", "/en-ca/checkouts/cn/abc123/shipping",
  "/12345678/checkouts/abc123/thank_you", "/checkout/7f3a9e", "/pay/checkouts/7f3a9e", "/en/pay/checkouts/x", "/EN-CA/CHECKOUTS/x", "/checkouts/x/", "/checkouts/x//y",
  "/orders/1042/status", "/12345678/orders/tok123", "/en-ca/orders/tok/status", "/orders/", "/orders", "/", "", "cart", "/cart", "/products/mug", "/checkout", "/checkouts",
  "/checkouts/", "/admin", "/checkouts/../admin", "/checkouts/./x", "/checkouts/%2e%2e/admin", "/checkouts/%2E/x", "/checkouts/a%2fb", "/checkouts/a%5Cb", "/checkouts/a\\b",
  "/checkouts/a\tb", "/checkouts/a\u007fb", "/checkouts/é", "/checkouts/a b", "/checkouts/a?b=1", "/checkouts/a#b", "/" + "a".repeat(2047), "/checkouts/" + "a".repeat(2037),
  "/checkouts/" + "a".repeat(2038), "/123456789012345678901/checkouts/x", "/1234567890123456789012/checkouts/x", "/e/checkouts/x", "/en-c/checkouts/x", "/en-ca-x/checkouts/x",
  "/a/b/checkouts/x", "/checkouts/x/y.z-w_q", 5, null, undefined,
];
const pathCases = [];
for (const path of paths) {
  for (const allowReceipt of [false, true]) {
    pathCases.push({ path: path === undefined ? null : path, allowReceipt, ok: shopPublic.isVerifiedShopifyCheckoutPath(path, { allowReceipt }) });
  }
}

// isShopifyEdgeIp
const addresses = [
  "23.227.38.0", "23.227.38.65", "23.227.38.255", "23.227.38.256", "23.227.39.1", "23.227.37.1", "23.227.38.01", "23.227.38", "2620:127:f00f:5::", "2620:127:f00f::", "2620:0127:f00f:1::1",
  "2620:127:f00e::", "2620:127::", "[2620:127:f00f:5::]", "2620:127:F00F:5::", "2620:127:f00f:5::%eth0", "23.227.38.65%x", " 23.227.38.65 ", "::ffff:23.227.38.65", "::1", "127.0.0.1", "93.184.216.34",
  "", "x", "2620:127:f00f:1:2:3:4:5", "::2620:127:f00f", "2620::127::f00f", "2620:127:f00f", "[23.227.38.65]", "2620:127:f00f:5::]",
];
const edgeCases = addresses.map((address) => ({ address, ok: shop.isShopifyEdgeIp(address) }));

// verifyShopifyCheckoutOrigin
const publicDns = ["93.184.216.34"];
const edge4 = ["23.227.38.65"];
const edge6 = ["2620:127:f00f:5::"];
const originCases = [];
const originInputs = [
  ["https://coffee.myshopify.com", publicDns], ["https://shop.app", publicDns], ["https://checkout.shopify.com", publicDns], ["https://pay.shopify.com", publicDns],
  ["https://brand-store.com", edge4], ["https://checkout.brand-store.com", edge6], ["https://brand-store.com", [...edge4, ...publicDns]], ["https://brand-store.com", publicDns],
  ["https://brand-store.com", []], ["https://brand-store.com", "throw"], ["https://coffee.myshopify.com", ["127.0.0.1"]], ["https://coffee.myshopify.com", ["10.0.0.1"]],
  ["https://coffee.myshopify.com", ["::1"]], ["https://coffee.myshopify.com", ["169.254.169.254"]], ["https://coffee.myshopify.com", [...publicDns, "192.168.1.1"]],
  ["http://coffee.myshopify.com", edge4], ["https://coffee.myshopify.com:8443", edge4], ["https://coffee.myshopify.com:443", edge4], ["https://a.b.myshopify.com", publicDns],
  ["https://coffee.myshopify.com.evil.com", publicDns], ["https://coffee.myshopify.com/", edge4], ["https://user:pass@coffee.myshopify.com", edge4], ["https://user@coffee.myshopify.com", edge4],
  ["https://23.227.38.65", edge4], ["https://[2620:127:f00f:5::]", edge6], ["https://evil.com", publicDns], ["https://localhost", edge4], ["https://shop.local", edge4], ["https://shop.test", edge4],
  ["https://shop.example", edge4], ["https://shop.invalid", edge4], ["https://shop.onion", edge4], ["https://x.com", edge4], ["https://xn--e1afmkfd.xn--p1ai", edge4], ["https://Coffee.myshopify.com", publicDns],
  ["https://-bad.myshopify.com", publicDns], ["https://" + "a".repeat(64) + ".myshopify.com", publicDns], ["https://" + "a".repeat(63) + ".myshopify.com", publicDns],
  ["http://127.0.0.1:4321", publicDns], ["http://localhost:4321", publicDns], ["https://127.0.0.1", publicDns], ["http://[::1]:80", publicDns], ["http://[::1]:4000", publicDns],
  ["http://127.0.0.2:4321", publicDns], ["ftp://127.0.0.1", publicDns], ["", publicDns], [" https://shop.app", publicDns], ["https://shop.app ", publicDns], ["https://shop.app?x=1", publicDns],
  ["https://shop.app#x", publicDns], ["not a url", publicDns], [null, publicDns], [5, publicDns], [{}, publicDns], ["https://" + "a".repeat(300) + ".com", edge4],
];
for (const [origin, records] of originInputs) {
  for (const allowPrivate of [false, true]) {
    const lookup = async () => {
      if (records === "throw") throw new Error("no such host");
      return records.map((address) => ({ address }));
    };
    originCases.push({ origin, records, allowPrivate, outcome: await outcomeAsync(() => shopPublic.verifyShopifyCheckoutOrigin(origin, { lookup, allowPrivate })) });
  }
}

// the sentence of every code, and of a code nobody knows
const messages = Object.fromEntries(shop.ERROR_MESSAGES);
const messageCases = [...Object.keys(messages), "weird", "", "checkout_error"].map((code) => ({
  code,
  message: outcome(() => { throw Object.assign(new Error(shop.ERROR_MESSAGES.get(code) || shop.ERROR_MESSAGES.get("checkout_error")), { code }); }).error.message,
}));

// checkout help
const helpCodes = [
  "duplicate_fields", "saved_card_only", "invalid_fields", "multiple_submit_buttons", "ambiguous_scope", "no_card_fields", "no_token_target", "no_submit_button", "checkout_changed",
  "order_mismatch", "amount_mismatch", "total_mismatch", "total_unreadable", "cross_site_action", "origin_changed", "frame_origin", "frame_unavailable", "verification_required", "3ds_required",
  "weird", "", "constructor", "__proto__", "toString",
];
const helpCases = [...helpCodes, null].map((code) => ({
  code,
  help: help.checkoutHelp(code === null ? undefined : code),
  handoff: help.checkoutHandoffHelp(code === null ? undefined : code),
  isHandoff: help.isCheckoutHandoffReason(code === null ? undefined : code),
}));
const recoveryBase = { browserDeviceId: "native", tabId: 3 };
const recoveryStates = [
  {}, { acp: true }, { manual: true }, { plannedCheck: true }, { dispatched: true }, { applied: true }, { submitted: true }, { secretTabProtected: true },
  { browserDeviceId: "ext" }, { tabId: 0 }, { tabId: 1.5 }, { tabId: "3" }, { tabId: 9007199254740992 }, { tabId: 9007199254740991 },
];
const recoveryCases = [];
for (const code of ["saved_card_only", "no_card_fields", "frame_unavailable", "invalid_fields", "duplicate_fields", "multiple_submit_buttons", "ambiguous_scope", "no_submit_button", "total_unreadable", "no_token_target", "order_mismatch", "weird"]) {
  for (const state of recoveryStates) {
    const merged = { ...recoveryBase, ...state };
    recoveryCases.push({ code, state: merged, out: help.checkoutRecovery(merged, code) });
  }
}

mkdirSync(join(here, "golden"), { recursive: true });
const write = (name, value) =>
  writeFileSync(join(here, "golden", `${name}.json`), JSON.stringify(value, (_, item) => (typeof item === "string" && bigs.has(item) ? { $repeat: bigs.get(item) } : item)));
write("shop", { args: argsCases, objects: objectCases, expected: expectedCases, paths: pathCases, edge: edgeCases, origins: originCases, messages: messageCases });
write("help", { help: helpCases, recovery: recoveryCases, nextStep: handoff.NEXT_STEP });
console.log(JSON.stringify({ args: argsCases.length, objects: objectCases.length, expected: expectedCases.length, paths: pathCases.length, edge: edgeCases.length, origins: originCases.length, messages: messageCases.length, help: helpCases.length, recovery: recoveryCases.length }));
