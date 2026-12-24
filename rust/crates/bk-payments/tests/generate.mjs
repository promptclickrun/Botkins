// Writes tests/golden/*.json: what the JavaScript this crate follows answers for many inputs, with
// made-up values only. `cargo test` replays each input in Rust and compares. Run with
//   node tests/generate.mjs
// from this crate's folder. It reads the JavaScript and never changes it.
//
// Each file holds lists of cases. A case holds its inputs and what came back: { value } or
// { error, code? } (the words of a refusal, and the code a program reads).
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, "../../../../desktop/desktop");
const out = join(here, "golden");
mkdirSync(out, { recursive: true });
const load = (name) => import(pathToFileURL(join(desk, name)).href);

const attempt = (fn) => {
  try {
    const value = fn();
    return { value: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error), ...(error?.code !== undefined && { code: String(error.code) }) };
  }
};
const attemptAsync = async (fn) => {
  try {
    const value = await fn();
    return { value: value === undefined ? null : value };
  } catch (error) {
    return { error: String(error?.message ?? error), ...(error?.code !== undefined && { code: String(error.code) }) };
  }
};
const save = (name, body) => {
  const text = JSON.stringify(body);
  writeFileSync(join(out, name + ".json"), text);
  const count = Object.values(body).reduce((sum, part) => sum + (Array.isArray(part) ? part.length : 0), 0);
  console.log(name.padEnd(14), String(count).padStart(4), "cases", String(text.length).padStart(8), "bytes");
};

const wallet = await load("link-wallet.mjs");
const order = await load("link-checkout.mjs");

// ---- money and text ----
{
  const amounts = [0, 1, 5, 99, 100, 101, 1005, 1050, 12345, 50000, 50001, 123456789, -1, -250, 0.5, 1e15, 2 ** 53, 1e21, "250", "", null, true, "abc", [], {}, "1e3", " 7 "];
  const currencies = ["usd", "USD", "eur", "gbp", "jpy", "krw", "cad", "aud", "chf", "kwd", "bhd", "clp", "huf", "inr", "xaf", "xof", "xpf", "abc", "ZZZ", "us", "usdx", "", null, undefined, 0, "12", "ß", "idr", "vnd", "brl", "cny", "clf", "mga", "hk$", "ISK", "PKR"];
  const format = [];
  // Every amount for the first currencies, and a rotating share for the rest, so that the files stay small.
  for (const [i, currency] of currencies.entries()) for (const [j, amount] of amounts.entries()) {
    if (i >= 4 && (i + j) % 4 !== 0) continue;
    format.push({ amount, currency: currency === undefined ? { "@": "undefined" } : currency, ...attempt(() => wallet.formatMinorUnits(amount, currency)) });
  }
  const tokens = "liwltoken_abcdef12345 and lpt_secret.token-1234 spt_abc_DEF-123456 liwlrefresh_xxxxxx x_lpt_abcdefgh lpt_short spt_abcdef.";
  const redactions = [];
  const samples = ["", "nothing here", tokens, "card 4242424242424242 cvc 123 and 1234", "1234123 123 12345 123", "my secret-value-1 and secret-value-1 again", "short", "abcdef", "ab\u00e9cdef", "x".repeat(40)];
  const secretsets = [[], ["secret-value-1"], ["abcdef", "short"], ["", 5, null, "ab\u00e9cdef"], "notalist"];
  const cvcsets = [[], ["123"], ["1234", "12", "12345", "abc"], ["123", "456"], "x"];
  for (const [a, text] of samples.entries()) for (const [b, secrets] of secretsets.entries()) for (const [c, cvcs] of cvcsets.entries()) if ((a + b + c) % 3 === 0) redactions.push({ value: text, secrets, cvcs, ...attempt(() => wallet.redactPaymentSecrets(text, secrets, cvcs)) });
  const objects = [
    { access_token: "t", refresh_token: "r", device_code: "d", link_pay_token: "l", shared_payment_token: "s", keep: "ok lpt_abcdefghi", cvc: "123", CVV: "1", card_cvv: "1", security_code: "1", pan: "4", card_number: "4", number: "4242 4242 4242 4242", nested: { number: "123", Number: "4242424242424242", list: [{ cvc: 1, ok: 2 }, "spt_abcdefgh", null, 7, true] } },
    { number: 4242424242424242, a: [1, [2, { access_token: 1 }]] }, [1, "x", { Access_Token: 1, y: 2 }], null, 5, true, undefined, "lpt_zzzzzzzzzz",
  ];
  for (const value of objects) redactions.push({ value: value === undefined ? { "@": "undefined" } : value, secrets: ["zzzzzz"], cvcs: ["123"], ...attempt(() => wallet.redactPaymentSecrets(value, ["zzzzzz"], ["123"])) });
  const brands = ["visa", "Visa", " VISA ", "american express", "American-Express", "diners club", "diners-club", "Master Card", "master_card", "mastercard", "china unionpay", "unionpay", "amex", "discover", "jcb", "maestro", "unknown", "eftpos_au", "cartes bancaires", "cartes-bancaires", "", "   ", "foo", "a  b", "visa--", null, 5, {}, [], undefined, "\u00a0visa\u00a0", "--visa"].map((brand) => ({ brand: brand === undefined ? { "@": "undefined" } : brand, ...attempt(() => wallet.normalizeCardBrand(brand)) }));
  save("money", { format, redactions, brands });
}

// ---- Link's rules ----
{
  const urls = [
    "https://app.link.com/approve/1", "https://link.com/", "https://LINK.com/x?y=1#z", "https://login.link.com/device", "https://evil.com/", "http://app.link.com/", "https://app.link.com:8443/x", "https://user@app.link.com/",
    "https://user:pw@app.link.com/", "https://app.link.com.evil.com/", "not a url", "", "   ", "  https://link.com/a  ", null, undefined, 5, {}, "http://localhost:8080/x", "https://localhost/x", "http://127.0.0.1:9/x", "http://[::1]:5/x", "ftp://localhost/x",
    "javascript:alert(1)", "https://app.link.com:443/x", "https://\u00e9.link.com/", "mailto:a@b.c", "file:///etc/passwd", "https://link.com/%zz", "https://xn--link.com/", "data:text/html,hi",
  ];
  const hostSets = { approval: [...wallet.LINK_APPROVAL_HOSTS], verification: [...wallet.LINK_VERIFICATION_HOSTS], external: [...wallet.LINK_EXTERNAL_HOSTS] };
  const external = [];
  for (const [i, url] of urls.entries()) for (const [k, [set, hosts]] of Object.entries(hostSets).entries()) for (const [m, allowLoopback] of [false, true].entries()) for (const [n, strict] of [true, false].entries()) {
    if ((i + k + m + n) % 5 !== 0) continue;
    external.push({ url: url === undefined ? { "@": "undefined" } : url, set, allowLoopback, strict, ...attempt(() => wallet.validateLinkExternalUrl(url, new Set(hosts), { allowLoopback, strict })) });
  }
  const long = "Buying a pair of running shoes for the owner as asked in chat. The shoes are size ten and the total is shown on the cart. ".repeat(1);
  const base = { credentialType: "card", amount: 4999, currency: "usd", context: long, merchantName: "Shoe Shop", merchantUrl: "https://shoes.example/cart" };
  const inputs = [
    base, {}, null, [], "x", 5, { ...base, credentialType: "bad" }, { ...base, credentialType: undefined, credential_type: "card" }, { ...base, credentialType: " card " },
    { ...base, amount: 0 }, { ...base, amount: -1 }, { ...base, amount: 1.5 }, { ...base, amount: "500" }, { ...base, amount: "abc" }, { ...base, amount: 50000 }, { ...base, amount: 50001 }, { ...base, amount: 50001, currency: "eur" }, { ...base, amount: 1e20, currency: "eur" },
    { ...base, currency: "EUR" }, { ...base, currency: "xx" }, { ...base, currency: "zzz" }, { ...base, currency: "" }, { ...base, currency: "  jpy " }, { ...base, currency: 5 }, { ...base, currency: undefined },
    { ...base, context: "short" }, { ...base, context: "x".repeat(99) }, { ...base, context: "x".repeat(100) }, { ...base, context: "x".repeat(2000) }, { ...base, context: "x".repeat(2001) }, { ...base, context: "  " + "y".repeat(100) + "  " }, { ...base, context: 5 }, { ...base, context: "\u00e9".repeat(100) }, { ...base, context: "\ud83d\ude00".repeat(50) }, { ...base, context: "\ud83d\ude00".repeat(49) },
    { ...base, test: true }, { ...base, test: "true" }, { ...base, credentialType: "link_pay_token", test: true, tabId: 3 },
    { ...base, merchantName: "" }, { ...base, merchantName: undefined }, { ...base, merchantName: undefined, merchant_name: "Snake" }, { ...base, merchantUrl: "" }, { ...base, merchantUrl: "nope" }, { ...base, merchantUrl: "http://shop.example/" }, { ...base, merchantUrl: "http://localhost:3000/c" }, { ...base, merchantUrl: "https://u:p@shop.example/" }, { ...base, merchantUrl: "https://shop.example", merchant_url: "x" },
    { ...base, merchantName: "A\u0000B\u0001\u0002C".repeat(40) }, { ...base, merchantName: "x".repeat(200) },
    { ...base, tabId: 5 }, { ...base, tabId: 0 }, { ...base, tabId: 1.5 }, { ...base, tabId: "5" }, { ...base, tabId: null }, { ...base, browser: " Chrome " }, { ...base, browser: "" }, { ...base, browser: 5 }, { ...base, browser: "b".repeat(300) },
    { ...base, credentialType: "shared_payment_token", networkId: "profile_abc123" }, { ...base, credentialType: "shared_payment_token", networkId: "profile_" }, { ...base, credentialType: "shared_payment_token", networkId: "acct_1" }, { ...base, credentialType: "shared_payment_token" }, { ...base, credentialType: "shared_payment_token", networkId: "profile_a".padEnd(118, "b") }, { ...base, credentialType: "shared_payment_token", networkId: "profile_ok", tabId: 1 }, { ...base, credentialType: "shared_payment_token", networkId: "profile_ok", browser: "x" }, { ...base, credentialType: "shared_payment_token", networkId: "profile_ok", tabId: null, browser: null },
    { ...base, credentialType: "link_pay_token" }, { ...base, credentialType: "link_pay_token", tabId: 2 }, { ...base, credentialType: "link_pay_token", tabId: 0 }, { ...base, credentialType: "link_pay_token", merchantAccountId: " acct_1 " }, { ...base, credentialType: "link_pay_token", merchant_account_id: "acct_2" }, { ...base, credentialType: "link_pay_token", tabId: 2, browser: "x", merchantAccountId: "a" },
    { ...base, lineItems: [{ name: "Shoe", quantity: 2, unitAmount: 2500, description: " Red ", sku: "S1", url: "https://x", imageUrl: "https://i", image_url: "https://j", productUrl: "p", product_url: "q" }] }, { ...base, line_items: [{ name: "Shoe", unit_amount: 5 }] }, { ...base, lineItems: [{ name: "Shoe", quantity: 0 }] }, { ...base, lineItems: [{ name: "Shoe", quantity: 1.5 }] }, { ...base, lineItems: [{ name: "Shoe", unitAmount: -1 }] }, { ...base, lineItems: [{ name: "  " }] }, { ...base, lineItems: [{ name: 5 }] }, { ...base, lineItems: ["x"] }, { ...base, lineItems: [null] }, { ...base, lineItems: "x" }, { ...base, lineItems: null }, { ...base, lineItems: new Array(51).fill({ name: "x" }) }, { ...base, lineItems: new Array(50).fill({ name: "x" }) }, { ...base, lineItems: [] }, { ...base, lineItems: [{ name: "x".repeat(300), description: "d".repeat(400), sku: " " }] }, { ...base, lineItems: [{ name: "x", unitAmount: undefined, unit_amount: 3 }] }, { ...base, lineItems: [{ name: "x", quantity: null }] }, { ...base, lineItems: [{ name: "x", unitAmount: null, unit_amount: 3 }] }, { ...base, lineItems: undefined, line_items: null },
    { ...base, totals: [{ type: "tax", displayText: "Tax", amount: 300 }] }, { ...base, totals: [{ type: "total", display_text: "Total", amount: 5299 }, { type: " shipping ", displayText: "Ship", amount: 0 }] }, { ...base, totals: [{ type: "bad", displayText: "x", amount: 1 }] }, { ...base, totals: [{ type: "tax", displayText: "", amount: 1 }] }, { ...base, totals: [{ type: "tax", displayText: "x", amount: 1.5 }] }, { ...base, totals: [{ type: "tax", displayText: "x", amount: "3" }] }, { ...base, totals: [{ type: "tax", displayText: "x" }] }, { ...base, totals: ["x"] }, { ...base, totals: "x" }, { ...base, totals: new Array(21).fill({ type: "tax", displayText: "x", amount: 1 }) }, { ...base, totals: [] }, { ...base, totals: null }, { ...base, totals: [{ type: "tax", displayText: "x".repeat(200), amount: -5 }] },
    { ...base, idempotencyKey: "k".repeat(255) }, { ...base, idempotencyKey: "k".repeat(256) }, { ...base, idempotencyKey: "\u00e9".repeat(128) }, { ...base, idempotencyKey: "" }, { ...base, idempotencyKey: null }, { ...base, idempotencyKey: 5 }, { ...base, idempotency_key: "snake" }, { ...base, idempotencyKey: "a", idempotency_key: "b" },
    { ...base, paymentDetails: " pm_1 " }, { ...base, payment_details: "pm_2" }, { ...base, paymentDetails: "" }, { ...base, paymentDetails: 5 },
  ];
  const validate = [];
  for (const [i, input] of inputs.entries()) for (const [k, localCard] of [false, true].entries()) if (i < 12 || (i + k) % 3 === 0) validate.push({ input: input === undefined ? { "@": "undefined" } : input, localCard, ...attempt(() => wallet.validateSpendRequestInput(input, { localCard })) });
  validate.push({ input: { "@": "undefined" }, localCard: false, ...attempt(() => wallet.validateSpendRequestInput(undefined)) });

  const info = (extra) => ({ eligible_payment_methods: [], ...extra });
  const limits = (l, extra) => ({ agent_wallet_spend_limits: l, default_spend_request_currency: "usd", ...extra });
  const infos = [
    undefined, null, "x", 5, [], {}, info({}), limits({}), limits({ per_transaction: { limit: 1000 } }), limits({ per_transaction: { limit: 5000, currency: "eur" } }), limits({ daily: { remaining: 100 } }), limits({ thirty_day: { remaining: 100 } }),
    limits({ per_transaction: { limit: 99999 }, daily: { remaining: 5000 }, thirty_day: { remaining: 3000 } }), limits({ per_transaction: { limit: "9" } }), limits({ currency: "eur", per_transaction: { limit: 1 } }), limits({ per_transaction: { limit: 1, currency: "USD" } }), limits({ per_transaction: null }), limits("x"), limits([]),
    { default_spend_request_currency: "eur", agent_wallet_spend_limits: { daily: { remaining: 1 } } },
    { agent_wallet_verification_requirement: { status: "required", action_url: "https://app.link.com/verify" } }, { agent_wallet_verification_requirement: { status: "required", action_url: "https://evil.com/verify" } }, { agent_wallet_verification_requirement: { status: "pending" } },
    { agent_wallet_verification_requirement: { status: "complete" } }, { agent_wallet_verification_requirement: { status: "not_required" } }, { agent_wallet_verification_requirement: { status: "" } }, { agent_wallet_verification_requirement: { status: 7 } },
    { agent_wallet_step_up: { status: "step", action_url: "http://localhost:1/x" } }, { agent_wallet_verification_requirement: null, agent_wallet_step_up: { status: "step" } },
  ];
  const eligibility = [];
  for (const [i, user] of infos.entries()) for (const [k, [amount, currency]] of [[500, "usd"], [5000, "usd"], [5000, "eur"], [100000, "usd"], [3001, "usd"], [101, "usd"], [1, "USD"]].entries()) for (const [m, allowLoopback] of [false, true].entries()) {
    if ((i + k + m) % 7 !== 0) continue;
    eligibility.push({ info: user === undefined ? { "@": "undefined" } : user, amount, currency, allowLoopback, ...attempt(() => wallet.checkSpendEligibility(user, amount, currency, { allowLoopback })) });
  }

  const good = { id: "lsrq_abc", amount: 4999, currency: "usd", credential_type: "card", merchant_url: "https://shoes.example/cart?x=1", test: false };
  const expectedCard = { amount: 4999, currency: "usd", credentialType: "card", merchantUrl: "https://shoes.example/other", test: false };
  const requests = [
    [good, expectedCard], [null, expectedCard], [[], expectedCard], ["x", expectedCard], [{ ...good, id: "" }, expectedCard], [{ ...good, id: 5 }, expectedCard], [{ ...good, id: "  " }, expectedCard],
    [{ ...good, amount: null }, expectedCard], [{ ...good, amount: undefined }, expectedCard], [{ ...good, amount: "" }, expectedCard], [{ ...good, amount: "4999" }, expectedCard], [{ ...good, amount: 4999.5 }, expectedCard], [{ ...good, amount: 5000 }, expectedCard], [{ ...good, amount: "x" }, expectedCard],
    [{ ...good, currency: "" }, expectedCard], [{ ...good, currency: 5 }, expectedCard], [{ ...good, currency: "EUR" }, expectedCard], [{ ...good, currency: " USD " }, expectedCard], [good, { ...expectedCard, currency: " USD " }], [good, { ...expectedCard, currency: undefined }],
    [{ ...good, credential_type: undefined }, expectedCard], [{ ...good, credential_type: "link_pay_token" }, expectedCard], [good, { ...expectedCard, credentialType: "" }], [good, { ...expectedCard, credentialType: "weird" }], [{ ...good, credential_type: "weird" }, { ...expectedCard, credentialType: "weird" }],
    [{ ...good, merchant_url: undefined }, expectedCard], [{ ...good, merchant_url: " " }, expectedCard], [good, { ...expectedCard, merchantUrl: undefined }], [{ ...good, merchant_url: "https://evil.example/cart" }, expectedCard], [{ ...good, merchant_url: "https://u:p@shoes.example/" }, expectedCard], [{ ...good, merchant_url: "nope" }, expectedCard], [{ ...good, merchant_url: "https://shoes.example:8443/" }, expectedCard], [{ ...good, merchant_url: "foo:bar" }, { ...expectedCard, merchantUrl: "baz:qux" }],
    [{ ...good, test: true }, expectedCard], [{ ...good, test: "yes" }, expectedCard], [{ ...good, livemode: true }, expectedCard], [{ ...good, test: undefined, livemode: false }, expectedCard], [{ ...good, test: undefined, livemode: true }, { ...expectedCard, test: true }], [{ ...good, test: true }, { ...expectedCard, test: true }], [{ ...good, test: undefined }, { ...expectedCard, test: true }], [{ ...good, test: undefined, livemode: "x" }, expectedCard], [{ ...good, test: null, livemode: null }, expectedCard], [{ ...good, test: undefined, livemode: false }, { ...expectedCard, test: true }],
  ];
  const spt = { id: "sr_1", amount: 700, currency: "usd", credential_type: "shared_payment_token", network_id: "profile_x" };
  const expectedSpt = { amount: 700, currency: "usd", credentialType: "shared_payment_token", networkId: "profile_x" };
  requests.push([spt, expectedSpt], [{ ...spt, buffer_amount: 0 }, expectedSpt], [{ ...spt, buffer_amount: 5 }, expectedSpt], [{ ...spt, buffer_amount: null }, expectedSpt], [{ ...spt, buffer_amount: "0" }, expectedSpt], [{ ...spt, network_id: "profile_y" }, expectedSpt], [spt, { ...expectedSpt, networkId: undefined }], [{ ...spt, recurring: {} }, expectedSpt], [{ ...spt, recurring: null }, expectedSpt], [{ ...spt, test: true }, { ...expectedSpt, test: true }]);
  const lpt = { id: "si_1", amount: 700, currency: "usd", credential_type: "link_pay_token", merchant_account_id: "acct_1" };
  const expectedLpt = { amount: 700, currency: "usd", credentialType: "link_pay_token", merchantAccountId: "acct_1" };
  requests.push([lpt, expectedLpt], [{ ...lpt, merchant_account_id: " acct_1 " }, expectedLpt], [{ ...lpt, merchant_account_id: "acct_2" }, expectedLpt], [{ ...lpt, merchant_account_id: "" }, expectedLpt], [lpt, { ...expectedLpt, merchantAccountId: undefined }], [lpt, { ...expectedLpt, merchantAccountId: " acct_1 " }], [{ ...lpt, merchant_account_id: 5 }, { ...expectedLpt, merchantAccountId: 5 }]);
  const terms = [];
  for (const [request, expected] of requests) for (const explicit of [false, true]) {
    const r = attempt(() => wallet.checkSpendRequestTerms(request, expected, { requireExplicitTestMode: explicit }));
    terms.push({ request: request === undefined ? { "@": "undefined" } : request, expected, explicit, ...r, ...(r.value ? { log: wallet.checkSpendRequestTerms(request, expected, { requireExplicitTestMode: explicit }).ok ? null : null } : {}) });
  }

  const requestsToClean = [
    { id: "lsrq_1", status: "approved", credential_type: "card", amount: 4999, currency: "USD", merchant_name: "Shoe", merchant_url: "https://shoes.example", card: { number: "4242 4242 4242 4242", cvc: "123", brand: "Visa", last4: "9999" }, expires_at: "2030-01-01T00:00:00Z", created_at: 1, updated_at: 2 },
    { id: "x", card: { last4: "1234", brand: "american express" } }, { id: "x", card: { last4: "12" } }, { id: "x", card: { number: "12", last4: "1234" } }, { id: "x", card: "str" }, {}, null, "x", [], { id: 5, status: 5, amount: "12", currency: 5 },
    { id: "a", amount: "x", merchant_account_id: "acct_9", currency: "" }, { id: "a", merchant_name: "N\u0000\u0001ame ".repeat(40), merchant_url: "u".repeat(400), merchant_account_id: "m".repeat(200) },
    { id: "a", status: "requires_action", amount: 100, status_details: { requires_action: { code: "c", message: "Please\nfinish this step " + "x".repeat(400), next_action: { type: "t", resolution: "auto_resume", action_url: "https://app.link.com/a", expires_at: 5 } } } },
    { id: "a", status: "requires_action", amount: 100, status_details: { requires_action: { next_action: { action_url: "https://evil.com/a" } } } }, { id: "a", status: "requires_action", amount: 100, status_details: { requires_action: { code: 5, next_action: "x" } } }, { id: "a", status: "requires_action", status_details: {} },
    { id: "a", status: "failed", status_details: { failed: { code: "declined", message: "no\u0000 " + "m".repeat(400), next_action: { link_pay_token: "t", url: "lpt_abcdefghij", keep: 1 } } } }, { id: "a", status: "failed", status_details: { failed: { next_action: "lpt_abcdefghij" } } },
    { id: "a", payment_status_details: { code: "c", decline_code: "d", extra: 1 } }, { id: "a", payment_status_details: [] }, { id: "a", payment_status_details: {} },
  ];
  const opts = [{}, { handle: "pay_1", merchantName: "Override", merchantUrl: "https://o.example", merchantAccountId: "acct_o" }, { allowLoopback: true, handle: "" }];
  const sanitize = [];
  for (const request of requestsToClean) for (const o of opts) sanitize.push({ request, options: o, ...attempt(() => wallet.sanitizeSpendRequestForModel(request, o)) });

  const methods = (list) => ({ eligible_payment_methods: list });
  const funding = [];
  const cards = [{ id: "pm_1", card: { brand: "visa", last4: "4242" }, is_default: true }, { id: "pm_2", card: { brand: "mastercard", last4: "5555" } }];
  const cases = [
    [methods(cards), {}, undefined], [methods(cards), { payment_details: "pm_2" }, undefined], [methods(cards), { payment_details: { id: "pm_2" } }, undefined], [methods(cards), {}, "pm_2"], [methods(cards), {}, "pm_9"], [methods([cards[1]]), {}, undefined], [methods([cards[1], { ...cards[1], id: "pm_3" }]), {}, undefined],
    [methods([{ id: "a", brand: "visa", last4: "1111", is_default: true }]), {}, undefined], [methods([{ ...cards[0], eligible: false }]), {}, undefined], [methods([{ ...cards[0], is_eligible: false }]), {}, undefined], [methods([{ id: "a", card: { brand: "unknown", last4: "1111" }, is_default: true }]), {}, undefined], [methods([{ id: "a", card: { brand: "visa", last4: "11" }, is_default: true }]), {}, undefined],
    [{ agent_wallet_eligible_payment_methods: cards }, {}, undefined], [{ eligible_payment_details: cards }, {}, undefined], [{ eligible_payment_methods: "x" }, {}, undefined], [{}, {}, undefined], [null, {}, undefined], [methods([null, cards[0]]), {}, undefined], [methods(cards), { payment_details: {} }, "pm_1"], [methods(cards), { payment_details: 5 }, undefined], [methods([{ id: 5, card: { brand: "visa", last4: "1111" } }]), { payment_details: 5 }, undefined],
  ];
  for (const [i, r, id] of cases) funding.push({ info: i, request: r, id: id === undefined ? { "@": "undefined" } : id, ...attempt(() => wallet.maskedFundingSource(i, r, id)) });

  const polling = [null, undefined, "x", {}, { status: "created" }, { status: "pending_approval" }, { status: "approved" }, { status: "requires_action" }, { status: "requires_action", status_details: { requires_action: { next_action: { resolution: "auto_resume" } } } }, { status: "requires_action", status_details: { requires_action: { next_action: { resolution: "manual" } } } }, { status: "failed" }].map((request) => ({ request: request === undefined ? { "@": "undefined" } : request, ...attempt(() => wallet.shouldContinuePolling(request)) }));
  save("link", { external, validate, eligibility, terms, sanitize, funding, polling });
}

// ---- the order, and its journal ----
{
  const raw = (extra = {}) => ({
    checkoutId: "co_123", merchantName: "Shoe Shop", amount: 5299, currency: "USD", delivery: "Standard shipping, 3 days",
    lineItems: [{ name: "Red shoe", variant: "Size 10", sku: "S10", quantity: 2, unitAmount: 2250 }, { name: "Laces", variant: null, quantity: 1, unitAmount: 500 }],
    totals: [{ type: "subtotal", displayText: "Subtotal", amount: 5000 }, { type: "tax", displayText: "Tax", amount: 299 }, { type: "total", displayText: "Total", amount: 5299 }], ...extra,
  });
  const inspect = (checkout = raw(), extra = {}) => ({ supportsOrderGuard: true, supported: true, checkout, ...extra });
  const origin = "https://shoes.example";
  const cases = [
    ["ordinary", inspect()], ["no guard", inspect(raw(), { supportsOrderGuard: false })], ["no checkout", { supportsOrderGuard: true }], ["null", null], ["unverified", inspect(raw({ verified: false }))], ["verified", inspect(raw({ verified: true }))],
    ["other origin", inspect(raw({ origin: "https://other.example" }))], ["same origin", inspect(raw({ origin }))], ["null origin", inspect(raw({ origin: null }))],
    ["page total differs", inspect(raw({ pageTotal: 5300 }))], ["page total same", inspect(raw({ pageTotal: 5299 }))], ["only page total", inspect(raw({ amount: undefined, pageTotal: 5299 }))], ["amount null", inspect(raw({ amount: null, pageTotal: 5299 }))],
    ["no amount", inspect(raw({ amount: undefined }))], ["zero", inspect(raw({ amount: 0 }))], ["float", inspect(raw({ amount: 52.99 }))], ["string amount", inspect(raw({ amount: "5299" }))], ["unsafe", inspect(raw({ amount: 2 ** 53 }))],
    ["currency low", inspect(raw({ currency: "eur" }))], ["currency long", inspect(raw({ currency: "euro" }))], ["currency digits", inspect(raw({ currency: "e1r" }))], ["currency missing", inspect(raw({ currency: undefined }))],
    ["no items", inspect(raw({ lineItems: [] }))], ["items not list", inspect(raw({ lineItems: "x" }))], ["51 items", inspect(raw({ lineItems: new Array(51).fill({ name: "x", variant: null, quantity: 1, unitAmount: 0 }), totals: [{ type: "total", displayText: "T", amount: 5299 }] }))],
    ["variant missing", inspect(raw({ lineItems: [{ name: "x", quantity: 1, unitAmount: 5299 }] }))], ["variant empty", inspect(raw({ lineItems: [{ name: "x", variant: "", quantity: 1, unitAmount: 5299 }] }))], ["sku bad", inspect(raw({ lineItems: [{ name: "x", variant: null, sku: "", quantity: 1, unitAmount: 5299 }] }))],
    ["sku null", inspect(raw({ lineItems: [{ name: "x", variant: null, sku: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["snake unit", inspect(raw({ lineItems: [{ name: "x", variant: null, quantity: 1, unit_amount: 5299 }], totals: [] }))],
    ["quantity 0", inspect(raw({ lineItems: [{ name: "x", variant: null, quantity: 0, unitAmount: 5299 }] }))], ["unit negative", inspect(raw({ lineItems: [{ name: "x", variant: null, quantity: 1, unitAmount: -1 }] }))], ["item null", inspect(raw({ lineItems: [null] }))], ["item string", inspect(raw({ lineItems: ["x"] }))],
    ["name digits", inspect(raw({ lineItems: [{ name: "Card 4242 4242 4242 4242", variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["name dashes", inspect(raw({ lineItems: [{ name: "Part 1234-5678-9012-3456", variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["name 11 digits", inspect(raw({ lineItems: [{ name: "Part 12345678901", variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))],
    ["name control", inspect(raw({ lineItems: [{ name: "Bad\u0007name", variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["name format", inspect(raw({ lineItems: [{ name: "Zero\u200bwidth", variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["name line sep", inspect(raw({ lineItems: [{ name: "a\u2028b", variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))],
    ["name long", inspect(raw({ lineItems: [{ name: "n".repeat(161), variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["name 160", inspect(raw({ lineItems: [{ name: "n".repeat(160), variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["name blank", inspect(raw({ lineItems: [{ name: "   ", variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))],
    ["name trimmed", inspect(raw({ lineItems: [{ name: "  Padded  ", variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["name token", inspect(raw({ lineItems: [{ name: "Gift lpt_abcdefghij", variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["name emoji", inspect(raw({ lineItems: [{ name: "\ud83d\ude00".repeat(80), variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))], ["name emoji long", inspect(raw({ lineItems: [{ name: "\ud83d\ude00".repeat(81), variant: null, quantity: 1, unitAmount: 5299 }], totals: [] }))],
    ["totals none", inspect(raw({ totals: undefined, lineItems: [{ name: "x", variant: null, quantity: 1, unitAmount: 5299 }] }))], ["totals not list", inspect(raw({ totals: "x" }))], ["21 totals", inspect(raw({ totals: new Array(21).fill({ type: "fee", displayText: "f", amount: 0 }) }))], ["totals bad type", inspect(raw({ totals: [{ type: "bogus", displayText: "x", amount: 1 }] }))],
    ["total differs", inspect(raw({ totals: [{ type: "total", displayText: "T", amount: 5300 }] }))], ["subtotal differs", inspect(raw({ totals: [{ type: "subtotal", displayText: "S", amount: 4999 }, { type: "total", displayText: "T", amount: 5299 }] }))], ["items base differs", inspect(raw({ totals: [{ type: "items_base_amount", displayText: "S", amount: 1 }] }))],
    ["sum differs", inspect(raw({ totals: [{ type: "tax", displayText: "Tax", amount: 100 }] }))], ["discount ok", inspect(raw({ amount: 4800, totals: [{ type: "discount", displayText: "Off", amount: -200 }, { type: "tax", displayText: "Tax", amount: 0 }] }))], ["display snake", inspect(raw({ totals: [{ type: "tax", display_text: "Tax", amount: 299 }] }))], ["display missing", inspect(raw({ totals: [{ type: "tax", amount: 299 }] }))],
    ["total amount string", inspect(raw({ totals: [{ type: "tax", displayText: "Tax", amount: "299" }] }))], ["unsafe total", inspect(raw({ totals: [{ type: "tax", displayText: "Tax", amount: 2 ** 53 }] }))],
    ["account on page", inspect(raw({ merchantAccountId: "acct_1" }))], ["account on inspection", inspect(raw(), { merchantAccountId: "acct_1" })], ["accounts differ", inspect(raw({ merchantAccountId: "acct_1" }), { merchantAccountId: "acct_2" })], ["account long", inspect(raw({ merchantAccountId: "a".repeat(121) }))], ["names differ", inspect(raw(), { merchantName: "Other" })], ["names same", inspect(raw(), { merchantName: "Shoe Shop" })],
    ["name from inspection", inspect(raw({ merchantName: undefined }), { merchantName: "From Page" })], ["no name", inspect(raw({ merchantName: undefined }))], ["id long", inspect(raw({ checkoutId: "c".repeat(201) }))], ["id missing", inspect(raw({ checkoutId: undefined }))], ["delivery missing", inspect(raw({ delivery: undefined }))], ["delivery long", inspect(raw({ delivery: "d".repeat(241) }))],
    ["express link", inspect(raw({ expressCheckout: { provider: "link", protected: true } }))], ["express top", inspect(raw(), { expressCheckout: { provider: "link", protected: true } })], ["express other", inspect(raw(), { expressCheckout: { provider: "applepay", protected: true } })], ["express unprotected", inspect(raw(), { expressCheckout: { provider: "link", protected: false } })], ["express false", inspect(raw(), { expressCheckout: false })], ["express null", inspect(raw(), { expressCheckout: null })], ["express no guard", inspect(raw(), { expressCheckout: { provider: "link", protected: true }, supportsOrderGuard: false })], ["express true", inspect(raw(), { expressCheckout: true })],
  ];
  const types = ["card", "link_pay_token", "shared_payment_token"];
  const orders = [];
  for (const [i, [name, inspection]] of cases.entries()) for (const [k, type] of types.entries()) if (k === 0 || (i + k) % 14 === 0) orders.push({ name, inspection, origin, type, ...attempt(() => order.checkoutOrder(inspection, origin, type)) });
  orders.push({ name: "other origin arg", inspection: inspect(raw({ origin })), origin: "https://x.example", type: "card", ...attempt(() => order.checkoutOrder(inspect(raw({ origin })), "https://x.example", "card")) });
  const lpt = (extra) => inspect(raw({ merchantAccountId: "acct_1" }), extra);
  for (const [name, inspection] of [["lpt ok", lpt()], ["lpt unsupported", lpt({ supported: false })], ["lpt no account", inspect(raw())], ["lpt empty account", inspect(raw({ merchantAccountId: "" }))]]) orders.push({ name, inspection, origin, type: "link_pay_token", ...attempt(() => order.checkoutOrder(inspection, origin, "link_pay_token")) });
  const express = [null, undefined, {}, { expressCheckout: false }, { expressCheckout: { provider: "link", protected: true }, supportsOrderGuard: true }, { expressCheckout: { provider: "link", protected: true } }, { checkout: { expressCheckout: { provider: "link", protected: true } }, supportsOrderGuard: true }, { checkout: { expressCheckout: { provider: "x" } } }, { expressCheckout: 0 }, { expressCheckout: "link" }]
    .map((inspection) => ({ inspection: inspection === undefined ? { "@": "undefined" } : inspection, ...attempt(() => order.assertProtectedExpressCheckout(inspection)) }));

  const good = order.checkoutOrder(inspect(), origin, "card");
  const manual = [];
  const targets = [
    [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "card", merchantName: "Shop" }, undefined], [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "card", merchantName: "" }, undefined], [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "card", merchantName: "x".repeat(141) }, undefined],
    [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "card", merchantName: "Card 4242 4242 4242 4242" }, undefined],
    [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "link_pay_token" }, { supported: true, merchantAccountId: "acct_1", merchantName: "Named" }], [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "link_pay_token" }, { supported: true, merchantAccountId: "acct_1" }],
    [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "link_pay_token" }, { supported: false, merchantAccountId: "acct_1" }], [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "link_pay_token" }, { supported: true }], [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "link_pay_token" }, undefined],
    [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "link_pay_token" }, { supported: true, origin: "https://x.example", merchantAccountId: "a" }], [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "link_pay_token" }, { supported: true, origin, merchantAccountId: "a" }],
    [{ tabOrigin: origin, amount: 100, currency: "usd", credentialType: "link_pay_token" }, { supported: true, merchantAccountId: "a", expressCheckout: { provider: "link", protected: true }, supportsOrderGuard: true }],
  ];
  for (const [state, inspection] of targets) manual.push({ state, inspection: inspection === undefined ? { "@": "undefined" } : inspection, ...attempt(() => order.manualFillTarget(state, inspection)) });

  const compare = [];
  const mutated = (fn) => { const copy = structuredClone(good); fn(copy); return copy; };
  for (const [name, current] of [["same", structuredClone(good)], ["amount", mutated((o) => { o.amount += 1; })], ["name", mutated((o) => { o.lineItems[0].name = "Other"; })], ["reordered fields", { ...Object.fromEntries(Object.entries(good).reverse()) }], ["extra", { ...good, extra: 1 }], ["delivery", mutated((o) => { o.delivery = "Overnight"; })]]) compare.push({ name, order: good, current, ...attempt(() => order.compareOrder(good, current)) });

  const terms = [];
  const same = { amount: 5299, currency: "usd", merchantName: "Shoe Shop", delivery: "Standard shipping, 3 days" };
  const inputs = [
    same, { ...same, currency: "USD" }, { ...same, amount: 5300 }, { ...same, amount: "5299" }, { ...same, currency: "eur" }, { ...same, currency: undefined }, { ...same, currency: 5 }, { ...same, merchantName: "Other" }, { ...same, merchantName: undefined, merchant_name: "Other" }, { ...same, merchantName: null }, { ...same, delivery: "Overnight" }, { ...same, delivery: null },
    { ...same, lineItems: good.lineItems.map((i) => ({ name: i.name, quantity: i.quantity, unitAmount: i.unitAmount, variant: i.variant })) },
    { ...same, lineItems: [{ name: "Red shoe", quantity: 2, unit_amount: 2250, description: "Size 10", sku: "S10" }, { name: "Laces", quantity: 1, unitAmount: 500, variant: null }] },
    { ...same, lineItems: [{ name: "Red shoe", quantity: 2, unitAmount: 2250, variant: "Size 11" }, { name: "Laces", quantity: 1, unitAmount: 500, variant: null }] },
    { ...same, lineItems: [{ name: "Red shoe", quantity: 2, unitAmount: 2250, variant: "Size 10", sku: "OTHER" }, { name: "Laces", quantity: 1, unitAmount: 500, variant: null }] },
    { ...same, lineItems: [{ name: "Red shoe", quantity: 2, unitAmount: 2250, variant: "Size 10", sku: null }, { name: "Laces", quantity: 1, unitAmount: 500 }] }, { ...same, lineItems: [{ name: "Red shoe" }] }, { ...same, lineItems: "x" }, { ...same, lineItems: null }, { ...same, lineItems: [null, null] }, { ...same, line_items: [] }, { ...same, lineItems: null, line_items: [{ name: "Red shoe" }] },
    { ...same, lineItems: [{ name: "Red shoe", quantity: 2, unitAmount: 2250 }, { name: "Laces", quantity: 1, unitAmount: 500 }] },
    { ...same, totals: [{ type: "total", amount: 5299 }, { type: "tax", displayText: "Tax", amount: 299 }] }, { ...same, totals: [{ type: "total", amount: 5300 }] }, { ...same, totals: [{ type: "tax", display_text: "Tax", amount: 299 }] }, { ...same, totals: [{ type: "tax", displayText: "Tax", amount: 300 }] }, { ...same, totals: [{ type: "tax", displayText: "VAT", amount: 299 }] }, { ...same, totals: "x" }, { ...same, totals: null }, { ...same, totals: [null] }, { ...same, totals: [] },
  ];
  for (const input of inputs) terms.push({ input, ...attempt(() => order.checkOrderTerms(good, input)) });

  const receipt = (extra = {}) => ({ verified: true, status: "confirmed", checkoutId: good.checkoutId, origin: good.origin, merchantName: good.merchantName, amount: good.amount, currency: "usd", orderId: "ORD-12345", ...extra });
  const receipts = [
    receipt(), receipt({ status: "ordered" }), receipt({ status: "pending" }), receipt({ verified: false }), receipt({ verified: undefined }), receipt({ checkoutId: "other" }), receipt({ origin: "https://x.example" }), receipt({ merchantName: "Other" }), receipt({ merchantAccountId: "acct_1" }), receipt({ merchantAccountId: undefined }), receipt({ amount: 1 }), receipt({ currency: "eur" }), receipt({ currency: "USD" }), receipt({ currency: 5 }),
    receipt({ orderId: undefined }), receipt({ orderId: 5 }), receipt({ orderId: "" }), receipt({ orderId: "-bad" }), receipt({ orderId: "a".repeat(80) }), receipt({ orderId: "a".repeat(81) }), receipt({ orderId: "has space" }), receipt({ orderId: "ORD-123456789012" }), receipt({ orderId: "lpt_abcdefghij" }), receipt({ orderId: "A_b-9" }),
    receipt({ delivery: "Other" }), receipt({ delivery: good.delivery }), receipt({ lineItems: [] }), receipt({ totals: [{ type: "total", amount: 9 }] }), null, undefined, "x", [], {},
  ].map((r) => ({ receipt: r === undefined ? { "@": "undefined" } : r, ...attempt(() => order.confirmedOrderId(good, r)) }));
  const withAccount = { ...good, merchantAccountId: "acct_1" };
  receipts.push({ order: withAccount, receipt: receipt({ merchantAccountId: "acct_1" }), ...attempt(() => order.confirmedOrderId(withAccount, receipt({ merchantAccountId: "acct_1" }))) }, { order: withAccount, receipt: receipt(), ...attempt(() => order.confirmedOrderId(withAccount, receipt())) });
  const linkTerms = [good, withAccount, { ...good, lineItems: [{ name: "a", variant: null, quantity: 1, unitAmount: 5 }, { name: "b", variant: "v", sku: "s", quantity: 2, unitAmount: 6 }] }].map((o) => ({ order: o, ...attempt(() => order.linkOrderTerms(o)) }));
  save("order", { orders, express, manual, compare, terms, receipts, linkTerms });

  // The journal: one folder per scenario, so the marks it writes can be told by name.
  const journalFor = (dir, o, input) => order.checkoutJournal(dir, o, input);
  const scratch = mkdtempSync(join(tmpdir(), "bk-payments-journal-"));
  process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
  const orderOf = (extra = {}) => ({ ...good, ...extra });
  const dom = (suffix) => orderOf({ checkoutId: `dom_${"a".repeat(63)}${suffix}` });
  const scenarios = [];
  let n = 0;
  const run = (name, order0, steps) => {
    const dir = join(scratch, String(n++));
    mkdirSync(dir);
    const trace = [];
    const journals = new Map();
    const list = () => (readdirSync(join(dir, "link-checkouts"), { recursive: false }).sort());
    for (const step of steps) {
      const input = { credentialType: "card", test: false, intent: "purchase", handle: "handle-1", ...step.input };
      if (step.open) journals.set(step.open, { journal: journalFor(dir, step.order ?? order0, input), input });
      const j = journals.get(step.on ?? step.open)?.journal;
      const spend = journals.get(step.on ?? step.open)?.input.spendRequestId;
      let result;
      if (step.open) result = attempt(() => ({ idempotencyKey: j.idempotencyKey, termsKey: j.termsKey, checkoutKey: j.checkoutKey, dispatched: j.dispatched() }));
      else if (step.claim !== undefined) result = attempt(() => { j.claim(step.claim); return j.dispatched(step.claim); });
      else if (step.dispatched !== undefined) result = attempt(() => j.dispatched(step.dispatched || spend));
      else if (step.write) { writeFileSync(join(dir, "link-checkouts", step.write.file === "@proof" ? createHash("sha256").update(JSON.stringify([order0.origin, order0.checkoutId])).digest("hex") : step.write.file), step.write.text); result = { value: null }; }
      trace.push({ step, ...result, files: list().map((f) => f.replace(/^(request-|review-)?[0-9a-f]{64}$/, (m, p) => (p ?? "") + "@")).sort() });
    }
    scenarios.push({ name, order: order0, steps: trace });
  };
  run("claim then retry", good, [{ open: "a" }, { on: "a", dispatched: "" }, { on: "a", claim: "lsrq_1" }, { on: "a", claim: "lsrq_1" }, { open: "b" }, { on: "b", dispatched: "lsrq_1" }, { on: "b", dispatched: "lsrq_2" }, { on: "b", claim: "lsrq_2" }]);
  run("no request id", good, [{ open: "a" }, { on: "a", claim: "" }, { on: "a", dispatched: "" }]);
  run("the request the state names", good, [{ open: "a", input: { spendRequestId: "lsrq_1" } }, { on: "a", dispatched: "" }, { on: "a", claim: "lsrq_1" }, { on: "a", dispatched: "" }, { open: "b", input: { spendRequestId: "lsrq_1" } }]);
  run("a merchant session is spent once", good, [{ open: "a", input: { acp: true } }, { on: "a", claim: "lsrq_1" }, { open: "b", input: { acp: true } }, { on: "b", dispatched: "" }, { on: "b", claim: "lsrq_2" }, { open: "c" }, { on: "c", claim: "lsrq_3" }]);
  run("the key of a purchase", good, [{ open: "a" }, { open: "b", input: { handle: "handle-2" } }, { open: "c", input: { handle: "" } }, { open: "d", input: { handle: null } }, { open: "e", input: { handle: "handle-2", acp: true } }]);
  run("terms differ", good, [{ open: "a" }, { open: "b", input: { credentialType: "link_pay_token" } }, { open: "c", input: { test: true } }, { open: "d", input: { intent: "fill" } }, { open: "e", input: { test: "yes" } }]);
  run("a cart is not a spend record", dom("b"), [{ open: "a" }, { on: "a", claim: "lsrq_1" }, { open: "b", order: { ...dom("b"), lineItems: [...dom("b").lineItems].reverse() } }, { open: "c", order: { ...dom("b"), delivery: "Other" } }, { on: "c", claim: "lsrq_2" }]);
  run("a mark of an earlier version is left alone", dom("c"), [{ open: "a" }, { write: { file: "@proof", text: "x" } }, { open: "b" }, { on: "b", dispatched: "" }, { on: "b", claim: "lsrq_9" }]);
  save("journal", { scenarios, missing: [attempt(() => order.checkoutJournal(undefined, good, { credentialType: "card" })), attempt(() => order.checkoutJournal("", good, { credentialType: "card" }))] });
}

// ---- the wallet profile ----
{
  const { Vault } = await load("vault.mjs");
  const profile = await load("wallet-profile.mjs");
  const CONTACT = { name: "Avery Example", email: "avery@example.test", phone: "+1 (555) 010-0199" };
  const address = (fields = {}) => ({ id: "", label: "Home", name: "Avery Example", line1: "100 Fixture Lane", line2: "", city: "Testville", region: "TX", postalCode: "75001", country: "US", ...fields });
  const base = { revision: 0, contact: CONTACT, addresses: [address()], defaultAddressId: null };
  const fresh = () => ({ vault: new Vault(mkdtempSync(join(tmpdir(), "bk-payments-profile-"))) });
  const ids = (value) => JSON.parse(JSON.stringify(value, (key, v) => (key === "id" && typeof v === "string" && v ? "<id>" : key === "defaultAddressId" && typeof v === "string" ? "<id>" : v)));
  const saves = [];
  const dirs = [];
  const tryProfile = (input) => {
    const ws = fresh();
    dirs.push(ws.vault);
    return { input, ...attempt(() => ids(profile.walletSaveProfile(ws, input))) };
  };
  const inputs = {
    "no profile": null, "array profile": [], "string revision": { ...base, revision: "0" }, "negative revision": { ...base, revision: -1 }, "float revision": { ...base, revision: 0.5 }, "stale revision": { ...base, revision: 3 },
    "unknown top field": { ...base, cardNumber: "4242" }, "numeric unknown field": { ...base, 7: 1, 3: 2, zed: 3 }, "long unknown field": { ...base, ["x".repeat(60)]: 1 }, "contact missing": { ...base, contact: undefined }, "unknown contact field": { ...base, contact: { ...CONTACT, ssn: "x" } }, "contact not object": { ...base, contact: "Avery" }, "contact array": { ...base, contact: [] },
    "bad email": { ...base, contact: { ...CONTACT, email: "leaky-value@nowhere" } }, "email space": { ...base, contact: { ...CONTACT, email: "a b@c.d" } }, "email nbsp": { ...base, contact: { ...CONTACT, email: "a\u00a0b@c.d" } }, "email next line": { ...base, contact: { ...CONTACT, email: "a\u0085b@c.d" } }, "email feff": { ...base, contact: { ...CONTACT, email: "a\ufeffb@c.d" } }, "email ok": { ...base, contact: { ...CONTACT, email: "  a.b+c@d.example.co " } }, "email dot end": { ...base, contact: { ...CONTACT, email: "a@b.c." } },
    "bad phone": { ...base, contact: { ...CONTACT, phone: "call me 555" } }, "short phone": { ...base, contact: { ...CONTACT, phone: "123" } }, "long phone": { ...base, contact: { ...CONTACT, phone: "1".repeat(21) } }, "phone ok": { ...base, contact: { ...CONTACT, phone: "(555) 010-0199" } }, "phone nbsp": { ...base, contact: { ...CONTACT, phone: "555\u00a0010 0199" } }, "phone arabic digits": { ...base, contact: { ...CONTACT, phone: "\u0665\u0665\u0665\u0665\u0665" } },
    "control char": { ...base, contact: { ...CONTACT, name: "Avery\u202eExample" } }, "tab char": { ...base, contact: { ...CONTACT, name: "Av\tery" } }, "c1 char": { ...base, contact: { ...CONTACT, name: "Av\u0085ery" } }, "line sep": { ...base, contact: { ...CONTACT, name: "Av\u2028ery" } }, "too long": { ...base, contact: { ...CONTACT, name: "x".repeat(101) } }, "long emoji": { ...base, contact: { ...CONTACT, name: "\ud83d\ude00".repeat(51) } }, "name number": { ...base, contact: { ...CONTACT, name: 5 } }, "name null": { ...base, contact: { ...CONTACT, name: null } }, "contact empty": { ...base, contact: {} },
    "addresses not array": { ...base, addresses: {} }, "address not object": { ...base, addresses: ["100 Fixture Lane"] }, "address null": { ...base, addresses: [null] }, "missing id": { ...base, addresses: [{ ...address(), id: undefined }] }, "id number": { ...base, addresses: [address({ id: 5 })] }, "unknown address field": { ...base, addresses: [address({ lat: 1 })] },
    "missing name": { ...base, addresses: [address({ name: "" })] }, "missing line1": { ...base, addresses: [address({ line1: "  " })] }, "missing city": { ...base, addresses: [address({ city: undefined })] }, "missing country": { ...base, addresses: [address({ country: "" })] }, "lower country": { ...base, addresses: [address({ country: "gb" })] }, "sharp s country": { ...base, addresses: [address({ country: "\u00df" })] },
    "three letter country": { ...base, addresses: [address({ country: "USA" })] }, "unassigned country": { ...base, addresses: [address({ country: "ZZ" })] }, "numeric field": { ...base, addresses: [address({ postalCode: 75001 })] }, "bad postal code": { ...base, addresses: [address({ postalCode: "750/01" })] }, "postal ok": { ...base, addresses: [address({ postalCode: "SW1A 1AA" })] }, "postal edge space": { ...base, addresses: [address({ postalCode: " AB-12 " })] }, "postal dash end": { ...base, addresses: [address({ postalCode: "AB-" })] },
    "line too long": { ...base, addresses: [address({ line1: "x".repeat(121) })] }, "label too long": { ...base, addresses: [address({ label: "x".repeat(41) })] }, "second address bad": { ...base, addresses: [address(), address({ city: "" })] }, "no label": { ...base, addresses: [address({ label: undefined, region: undefined, postalCode: undefined, line2: undefined })] },
    "too many addresses": { ...base, addresses: Array.from({ length: 26 }, () => address()) }, "25 addresses": { ...base, addresses: Array.from({ length: 25 }, (_, i) => address({ label: `L${i}` })) }, "made-up id": { ...base, addresses: [address({ id: "made-up-id" })] },
    "default not text": { ...base, defaultAddressId: 7 }, "default object": { ...base, defaultAddressId: {} }, "default unknown": { ...base, defaultAddressId: "nope" }, "default empty id": { ...base, addresses: [address(), address({ label: "Office" })], defaultAddressId: "" }, "default without addresses": { ...base, addresses: [], defaultAddressId: "x" }, "default empty without addresses": { ...base, addresses: [], defaultAddressId: "" },
    "empty profile": { revision: 0, contact: { name: "", email: "", phone: "" }, addresses: [], defaultAddressId: null }, "default undefined": { revision: 0, contact: CONTACT, addresses: [address()] }, "padded": { revision: 0, contact: { name: "  Avery  ", email: "", phone: "" }, addresses: [address({ name: "  Pat  ", city: " Town " })], defaultAddressId: null },
  };
  for (const [name, input] of Object.entries(inputs)) saves.push({ name, ...tryProfile(input) });
  // Reading what is there: a vault entry written by someone else.
  const stored = [];
  const entries = {
    "not json": "not json", "array": "[]", "no revision": JSON.stringify({ contact: {} }), "revision zero": JSON.stringify({ revision: 0 }), "revision float": JSON.stringify({ revision: 1.5 }), "string revision": JSON.stringify({ revision: "1" }),
    "minimal": JSON.stringify({ revision: 2 }), "tolerant": JSON.stringify({ version: 9, revision: 4, extra: 1, contact: { name: "x".repeat(150), email: 5, phone: "1", other: "z" }, addresses: [null, { id: "" }, { id: 5 }, { id: "a", label: "H", name: 3, line1: "l".repeat(200), country: "usa", extra: 1 }, { id: "a", label: "dup" }, { id: "b", city: "c" }], defaultAddressId: "b" }),
    "default gone": JSON.stringify({ revision: 1, addresses: [{ id: "a" }, { id: "b" }], defaultAddressId: "zz" }), "default number": JSON.stringify({ revision: 1, addresses: [{ id: "a" }], defaultAddressId: 5 }), "contact string": JSON.stringify({ revision: 1, contact: "x", addresses: "y" }),
  };
  for (const [name, text] of Object.entries(entries)) {
    const ws = fresh();
    ws.vault.put(text, { label: "Wallet profile", kind: "wallet-profile", owner: "wallet-profile" }, "wallet-profile");
    stored.push({ name, text, read: attempt(() => profile.walletProfile(ws)), summary: attempt(() => profile.walletProfileSummary(ws)), save: attempt(() => ids(profile.walletSaveProfile(ws, { revision: 0, contact: CONTACT, addresses: [], defaultAddressId: null }))) });
  }
  save("profile", { saves, stored });
}

// ---- the card the person approves ----
{
  const review = await load("payment-review.mjs");
  const item = (name, extra = {}) => ({ name, variant: null, quantity: 1, unitAmount: 2500, ...extra });
  const orders = [
    undefined, null,
    { checkoutId: "co_1", origin: "https://shoes.example", merchantName: "Shoe Shop", amount: 5299, currency: "usd", lineItems: [item("Red shoe", { variant: "Size 10", sku: "S10", quantity: 2, unitAmount: 2250 }), item("Laces", { unitAmount: 500 })], totals: [{ type: "subtotal", displayText: "Subtotal", amount: 5000 }, { type: "tax", displayText: "Tax", amount: 299 }, { type: "total", displayText: "Total", amount: 5299 }], delivery: "Standard shipping, 3 days", expressCheckout: false },
    { checkoutId: "", origin: "https://b.example", lineItems: [item("One")], totals: [], delivery: "" },
    { lineItems: [item("Odd", { quantity: 3, unitAmount: 333 })], totals: [{ type: "fee", displayText: "Fee", amount: 1 }] },
  ];
  const fundings = [undefined, null, { brand: "visa", last4: "4242" }, { brand: "American Express", last4: 1234 }, { brand: "visa", last4: "12" }, { brand: "unknown", last4: "4242" }, { brand: "nope", last4: "4242" }, { last4: "4242" }, { brand: "diners club", last4: "4242\n" }];
  const base = { surfaceId: "pay_1", amount: 5299, currency: "usd", merchant: "Fallback Shop", intent: "purchase", status: "created" };
  const approvals = [];
  const statuses = ["created", "scheduled", "approved", "requires_action", "submitting", "submitted", "ordered", "filled", "uncertain", "denied", "failed", "invalid", "canceled", "expired", "superseded", "pending_approval", "weird"];
  for (const [i, status] of statuses.entries()) for (const [j, order] of orders.entries()) {
    if ((i + j) % 8 !== 0) continue;
    const flags = [{}, { canReview: true, canCancel: true }, { localCard: true, canCancel: true }, { localCard: true, reviewed: true, dispatched: true }, { canReview: true, test: true, intent: "fill" }, { approval: "approved", dispatched: false, acp: true }, { localCard: true, canCancel: true, plan: { notice: "Runs on Friday." } }, { orderId: "ORD-1", note: "Almost there." }][(i + j) % 8];
    approvals.push({ ...base, status, order, fundingSource: fundings[(i * 3 + j) % fundings.length], ...flags });
  }
  for (const extra of [{ isUpdate: true }, { currency: "eur", amount: 100 }, { currency: "jpy", amount: 5000, test: true }, { orderId: "ORD-9", localCard: true, status: "ordered" }, { orderId: "ORD-9", test: true, status: "ordered" }, { note: "" }, { orderId: "" }, { localCard: true, canCancel: true, status: "created", plan: {} }, { localCard: true, canCancel: true, status: "created", intent: "fill" }, { canReview: true, status: "approved", intent: "fill" }, { canCancel: true, status: "scheduled" }, { canCancel: true, localCard: true, status: "pending_approval" }, { localCard: true, reviewed: true, status: "invalid" }, { approval: "approved", dispatched: true, status: "invalid" }, { status: "invalid" }])
    approvals.push({ ...base, order: orders[2], fundingSource: fundings[2], ...extra });
  const cards = approvals.map((input) => ({ input, ...attempt(() => review.buildPaymentApprovalA2uiMessages(input)) }));

  const required = [[], ["cvc"], ["cardholderName"], ["postalCode"], ["cvc", "cardholderName", "postalCode"], ["postalCode", "cardholderName"]];
  const holders = [{ cvc: "123", cardholderName: "A", postalCode: "1" }, { cvc: "", cardholderName: "A", postalCode: "1" }, { cvc: undefined, cardholderName: "  ", postalCode: "1" }, { cvc: "1", cardholderName: undefined, postalCode: " " }, { cvc: "1", cardholderName: "A", postalCode: undefined }, { cvc: "1", cardholderName: "A", postalCode: "\u00a0" }, { cvc: null, cardholderName: null, postalCode: null }];
  const missing = [];
  for (const r of required) for (const h of holders) missing.push({ required: r, card: h, ...attempt(() => review.missingWalletField(r, h)) });

  const order = orders[2];
  const entry = (name, card = {}) => ({ name, card: { brand: "visa", last4: "4242", cardholderName: "Avery", billingZip: "75001", ...card } });
  const cardSets = [
    [], [{ key: "k1", entry: entry("Everyday"), cvv: "123" }],
    [{ key: "k1", entry: entry("Everyday"), cvv: "123" }, { key: "k2", entry: entry("Travel"), cvv: "456" }],
    [{ key: "k1", entry: entry("Everyday"), cvv: "123" }, { key: "k2", entry: entry("everyday"), cvv: "456" }],
    [{ key: "k1", entry: entry("Everyday"), cvv: "123" }, { key: "k2", entry: entry("Travel", { last4: "1111" }), cvv: "456" }, { key: "k3", entry: entry("Work"), cvv: "" }],
    [{ key: "k1", entry: entry("4242 4242 4242 4242"), cvv: "1" }, { key: "k2", entry: entry("4242 4242 4242 4242 "), cvv: "1" }],
    [{ key: "k1", entry: entry("Ｅveryday  ＆  Co"), cvv: "1" }, { key: "k2", entry: entry("Ｅveryday ＆ Co"), cvv: "1" }, { key: "k3", entry: entry("Sp\u00e9cial   Card"), cvv: "1" }],
    [{ key: "k1", entry: entry("It\u2019s mine", { brand: "Master Card", cardholderName: "", billingZip: undefined }), cvv: undefined }, { key: "k2", entry: entry("It\u2019s mine", { brand: "Master Card", cardholderName: "", billingZip: undefined }), cvv: undefined }],
    [{ key: "k1", entry: entry("A", { brand: "unknownbrand", last4: undefined }), cvv: "1" }, { key: "k2", entry: entry("A", { brand: undefined, last4: undefined }), cvv: "1" }],
    [{ key: "k1", entry: entry("x"), cvv: "1" }, { key: "k2", entry: entry("X"), cvv: "1" }, { key: "k3", entry: entry("x"), cvv: "1" }],
  ];
  const walletCases = [];
  for (const [i, cardsOf] of cardSets.entries()) for (const [j, extra] of [{}, { requiredCardFields: ["cvc", "postalCode"] }, { plan: { notice: "Runs on Friday." }, walletTarget: { processor: "pay.example" }, requiredCardFields: ["cardholderName"] }, { order: { ...order, delivery: undefined, merchantName: undefined }, currency: "jpy" }].entries()) {
    if ((i + j) % 3 === 1 && cardsOf.length > 1) continue;
    const args = { bot: { name: "Botty" }, order, currency: "usd", amount: 5299, requiredCardFields: [], ...extra };
    walletCases.push({ args, review: { id: "r1", n: 2 }, cards: cardsOf, ...attempt(() => review.walletReview(args, { id: "r1", n: 2 }, cardsOf)) });
  }
  save("review", { cards, missing, walletCases });
}

// ---- the shop ledger ----
{
  const { ShopLedger, periodStart, money, shopHost } = await load("shop-ledger.mjs");
  const stamps = ["2026-11-01T23:59:59Z", "2026-11-02T00:00:00Z", "2026-11-08T23:59:59.999Z", "2026-12-31T23:59:59Z", "2027-01-01T00:00:00Z", "2024-02-29T12:00:00Z", "2025-03-01T00:00:00Z", "2000-01-01T00:00:00Z", "1970-01-01T00:00:00Z", "1969-12-31T23:59:59Z", "1969-06-15T08:00:00Z", "2100-02-28T23:00:00Z", "2026-03-30T00:00:00Z", "2026-03-29T23:59:59Z", "2023-01-01T00:00:00Z", "2022-01-02T00:00:00Z", "2022-01-03T00:00:00Z", "1900-03-01T00:00:00Z", "3000-12-31T00:00:00Z"];
  const periods = stamps.flatMap((at) => ["week", "month", "total", "year", "", undefined].map((period) => ({ period: period === undefined ? { "@": "undefined" } : period, now: Date.parse(at), ...attempt(() => periodStart(period, Date.parse(at))) })));
  const moneyCases = [0, 1, 5, 1e9, 1e9 + 1, -1, 1.5, "5", null, undefined, NaN, 2 ** 53].map((amount) => ({ amount: amount === undefined ? { "@": "undefined" } : Number.isNaN(amount) ? { "@": "nan" } : amount, value: money(amount) }));
  const hosts = ["tea.myshopify.com", "a.myshopify.com", "-a.myshopify.com", "a-.myshopify.com", "A.myshopify.com", "a.myshopify.com.evil.com", "myshopify.com", ".myshopify.com", "a".repeat(63) + ".myshopify.com", "a".repeat(64) + ".myshopify.com", "a.b.myshopify.com", 5, null, undefined, "tea.myshopify.com\n"].map((shop) => ({ shop: shop === undefined ? { "@": "undefined" } : shop, value: shopHost(shop) }));

  const shop = "tea.myshopify.com";
  const grant = { id: "coffee", shop, currency: "USD", limit: 5000, perOrder: 3000, period: "week", active: true };
  const scenarios = [];
  const run = (name, grants, steps, start = "2026-11-01T23:59:59Z") => {
    const dir = mkdtempSync(join(tmpdir(), "bk-payments-ledger-"));
    let now = Date.parse(start);
    const ledger = new ShopLedger(dir, () => now);
    const names = new Map();
    const tag = (id) => (names.has(id) ? names.get(id) : (names.set(id, `#${names.size + 1}`), names.get(id)));
    for (const g of grants) ledger.saveGrant(g);
    const trace = [];
    for (const step of steps) {
      let result;
      const [op, ...args] = step;
      if (op === "clock") { now += args[0]; result = { value: now }; }
      else if (op === "reserve") result = attempt(() => tag(ledger.reserve(args[0], args[1])));
      else if (op === "finish") result = attempt(() => ledger.finish([...names].find(([, t]) => t === args[0])[0], args[1], args[2]));
      else if (op === "abandon") result = attempt(() => ledger.abandonBeforeDispatch([...names].find(([, t]) => t === args[0])[0]));
      else if (op === "checked") result = attempt(() => ledger.checked([...names].find(([, t]) => t === args[0])[0]));
      else if (op === "get") result = attempt(() => { const row = ledger.get([...names].find(([, t]) => t === args[0])[0]); return row && { ...row, id: tag(row.id) }; });
      else if (op === "balance") result = attempt(() => ledger.balance(args[0]));
      else if (op === "due") result = attempt(() => ledger.due().map((row) => ({ ...row, id: tag(row.id) })));
      else if (op === "list") result = attempt(() => ledger.list().map((row) => ({ ...row, id: tag(row.id) })));
      else if (op === "grants") result = attempt(() => ledger.grants());
      else if (op === "forget") result = attempt(() => ledger.forget(args[0]));
      else if (op === "clear") result = attempt(() => ledger.clearGrants());
      trace.push({ step, ...result });
    }
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
    scenarios.push({ name, start, grants, trace });
  };
  const row = { checkout: "a", owner: "owner", shop, currency: "USD", amount: 2600 };
  run("the tea shop test", [grant], [
    ["reserve", row, "coffee"], ["reserve", { ...row, checkout: "b" }, "coffee"], ["reserve", row], ["reserve", { ...row, currency: "EUR" }, "coffee"], ["reserve", { ...row, checkout: "c", amount: 3100 }, "coffee"],
    ["clock", 2000], ["balance", grant], ["finish", "#1", "declined"], ["balance", grant], ["reserve", { ...row, checkout: "b" }, "coffee"], ["finish", "#2", "ordered", "42"], ["finish", "#2", "refunded", "42"], ["balance", grant], ["get", "#2"],
    ["clock", 7 * 86400000], ["balance", grant], ["balance", { ...grant, period: "total" }], ["list"], ["due"],
  ]);
  run("what a finish may and may not change", [grant], [
    ["reserve", row, "coffee"], ["finish", "#1", "bogus"], ["finish", "#1", "ordered"], ["finish", "#1", "ordered", ""], ["finish", "#1", "uncertain"], ["get", "#1"], ["finish", "#1", "ordered", "7"], ["finish", "#1", "ordered", "8"], ["finish", "#1", "ordered"], ["finish", "#1", "partially_refunded", "7"], ["get", "#1"],
    ["balance", grant], ["finish", "#1", "canceled", "7"], ["finish", "#1", "refunded", "7"], ["finish", "#1", "ordered", "7"], ["get", "#1"], ["balance", { ...grant, active: false }], ["balance", { ...grant, available: 1000 }], ["balance", { ...grant, available: null, limit: 100 }], ["list"],
  ]);
  run("attempts that are not known", [grant], [
    ["reserve", { ...row, checkout: "x" }], ["reserve", { ...row, checkout: "y", amount: 100 }, "coffee"], ["checked", "#1"], ["get", "#1"], ["due"], ["clock", 1000000], ["due"], ["checked", "#1"], ["get", "#1"], ["clock", 1000000], ["due"], ["balance", grant], ["abandon", "#2"], ["get", "#2"], ["abandon", "#1"], ["get", "#1"], ["finish", "#1", "uncertain"], ["finish", "#1", "ordered", "9"], ["due"], ["list"],
    ["reserve", { ...row, checkout: "z", amount: 0 }], ["reserve", { ...row, checkout: "z", amount: 1.5 }], ["reserve", { ...row, checkout: "z", amount: 1e9 + 1 }], ["reserve", { ...row, checkout: "z", amount: "5" }], ["reserve", { ...row, checkout: "z", amount: 1e9 }],
  ]);
  run("permissions", [grant, { ...grant, id: "g2", shop: "other.myshopify.com" }, { ...grant, id: "off", shop: "off.myshopify.com", active: false }], [
    ["grants"], ["reserve", { ...row, shop: "off.myshopify.com" }, "off"], ["reserve", { ...row, shop: "other.myshopify.com" }, "coffee"], ["reserve", { ...row, shop: "other.myshopify.com", checkout: "o" }, "g2"], ["forget", "other.myshopify.com"], ["grants"], ["reserve", { ...row, shop: "other.myshopify.com", checkout: "p" }, "g2"], ["clear"], ["grants"], ["list"],
  ]);
  run("a month, from the first day", [{ ...grant, period: "month" }], [["reserve", row, "coffee"], ["finish", "#1", "ordered", "1"], ["balance", { ...grant, period: "month" }], ["clock", 86400000], ["balance", { ...grant, period: "month" }], ["clock", 30 * 86400000], ["balance", { ...grant, period: "month" }], ["balance", { ...grant, period: "year" }]]);
  save("ledger", { periods, moneyCases, hosts, scenarios });
}

// ---- a Shop checkout, quoted and confirmed ----
{
  const wallet = await load("shop-wallet.mjs");
  const source = { shop: "tea.myshopify.com", origin: "https://tea.myshopify.com", id: "gid://shopify/Checkout/example" };
  const tab = { ...source, tabId: 7 };
  const doc = {
    id: source.id, status: "ready_for_complete", currency: "USD", totals: [{ type: "subtotal", display_text: "Subtotal", amount: 2000 }, { type: "tax", amount: 100 }, { type: "total", amount: 2100 }],
    messages: [{ type: "warning", code: "checkout_summary", content: "**One bag**" }],
    line_items: [{ item: { id: "gid://shopify/ProductVariant/17", price: 2100, title: "Tea" }, quantity: 1 }],
    payment: { instruments: [{ id: "selected", type: "shop_pay", handler_id: "shop_pay", display: { last_digits: "1111", brand: "Visa" } }] },
  };
  const variants = {
    base: {}, "no summary": { messages: [] }, "two summaries": { messages: [{ code: "checkout_summary", content: "a" }, { code: "checkout_summary", content: "b" }] }, "blank summary": { messages: [{ code: "checkout_summary", content: "  " }] }, "long summary": { messages: [{ code: "checkout_summary", content: "x".repeat(8001) }] }, "summary number": { messages: [{ code: "checkout_summary", content: 5 }] },
    "error message": { messages: [{ code: "checkout_summary", content: "a" }, { type: "error", code: "oops", content: "bad" }] }, "messages not list": { messages: "x" }, "messages null": { messages: null }, "messages missing": { messages: undefined },
    "not ready": { status: "incomplete" }, escalated: { status: "requires_escalation", messages: [{ code: "buyer_review_required", type: "error", content: "Review" }] }, "escalated no review": { status: "requires_escalation" },
    "id wrong": { id: "gid://shopify/Cart/1" }, "id long": { id: "gid://shopify/Checkout/" + "x".repeat(4100) }, "id number": { id: 5 }, "currency lower": { currency: "usd" }, "currency unknown": { currency: "ZZZ" }, "currency eur": { currency: "EUR" },
    "no total": { totals: [] }, "two totals": { totals: [{ type: "total", amount: 1 }, { type: "total", amount: 1 }] }, "total zero": { totals: [{ type: "total", amount: 0 }] }, "total float": { totals: [{ type: "total", amount: 1.5 }] }, "total huge": { totals: [{ type: "total", amount: 1e9 + 1 }] }, "total max": { totals: [{ type: "total", amount: 1e9 }] }, "totals null": { totals: null },
    "cost unsafe": { totals: [{ type: "tax", amount: 1.5, display_text: "Tax" }, { type: "total", amount: 2100 }] }, "cost no label": { totals: [{ amount: 5 }, { type: "total", amount: 2100 }] }, "cost long label": { totals: [{ type: "tax", display_text: "x".repeat(241), amount: 5 }, { type: "total", amount: 2100 }] },
    "expires future": { expires_at: "2999-01-01T00:00:00Z" }, "expires past": { expires_at: "2000-01-01" }, "expires junk": { expires_at: "soon" }, "expires empty": { expires_at: "" },
    "no items": { line_items: [] }, "items not list": { line_items: "x" }, "51 items": { line_items: Array.from({ length: 51 }, (_, i) => ({ item: { id: `i${i}`, price: 1, title: "T" }, quantity: 1 })) }, "50 items": { line_items: Array.from({ length: 50 }, (_, i) => ({ item: { id: `i${i}`, price: 1, title: "T" }, quantity: 1 })) },
    "quantity 0": { line_items: [{ item: { id: "a", price: 1, title: "T" }, quantity: 0 }] }, "quantity 100": { line_items: [{ item: { id: "a", price: 1, title: "T" }, quantity: 100 }] }, "quantity 99": { line_items: [{ item: { id: "a", price: 1, title: "T" }, quantity: 99 }] }, "quantity float": { line_items: [{ item: { id: "a", price: 1, title: "T" }, quantity: 1.5 }] },
    "price negative": { line_items: [{ item: { id: "a", price: -1, title: "T" }, quantity: 1 }] }, "price zero": { line_items: [{ item: { id: "a", price: 0, title: "T" }, quantity: 1 }] }, "title control": { line_items: [{ item: { id: "a", price: 1, title: "T\u0007" }, quantity: 1 }] }, "title long": { line_items: [{ item: { id: "a", price: 1, title: "T".repeat(241) }, quantity: 1 }] }, "title delete": { line_items: [{ item: { id: "a", price: 1, title: "T\u007f" }, quantity: 1 }] }, "no item": { line_items: [{ quantity: 1 }] },
    "two lines": { line_items: [{ item: { id: "b", price: 5, title: "B" }, quantity: 2 }, { item: { id: "a", price: 6, title: "A" }, quantity: 1 }] }, "two lines swapped": { line_items: [{ item: { id: "a", price: 6, title: "A" }, quantity: 1 }, { item: { id: "b", price: 5, title: "B" }, quantity: 2 }] }, "sort digits": { line_items: [{ item: { id: "a", price: 10, title: "A" }, quantity: 1 }, { item: { id: "a", price: 9, title: "A" }, quantity: 1 }] },
    "no instruments": { payment: { instruments: [] } }, "payment missing": { payment: undefined }, "instrument card": { payment: { instruments: [{ id: "c", type: "card", handler_id: "shop_pay", display: { last4: "4242", brand: "Mastercard" } }] } }, "instrument wrong type": { payment: { instruments: [{ id: "c", type: "paypal", handler_id: "shop_pay", display: { last4: "4242" } }] } }, "instrument other handler": { payment: { instruments: [{ id: "c", type: "card", handler_id: "other", display: { last4: "4242" } }] } },
    "instrument card key": { payment: { instruments: [{ id: "c", type: "card", handler_id: "shop_pay", card: { last_four: "4242" } }] } }, "instrument digits number": { payment: { instruments: [{ id: "c", type: "card", handler_id: "shop_pay", display: { last4: 4242 } }] } }, "instrument short digits": { payment: { instruments: [{ id: "c", type: "card", handler_id: "shop_pay", display: { last4: "42" } }] } }, "instrument brand control": { payment: { instruments: [{ id: "c", type: "card", handler_id: "shop_pay", display: { last4: "4242", brand: "A\nB" } }] } },
    "two same cards": { payment: { instruments: [{ id: "a", type: "card", handler_id: "shop_pay", display: { last4: "4242" } }, { id: "b", type: "card", handler_id: "shop_pay", display: { last4: "4242" } }] } }, "two cards": { payment: { instruments: [{ id: "a", type: "card", handler_id: "shop_pay", display: { last4: "4242" } }, { id: "b", type: "shop_pay", handler_id: "shop_pay", display: { last4: "1111" } }] } }, "13 cards": { payment: { instruments: Array.from({ length: 13 }, (_, i) => ({ id: `i${i}`, type: "card", handler_id: "shop_pay", display: { last4: String(1000 + i), brand: `B${i}` } })) } },
    "selected only": { payment: { instruments: [{ id: "s", type: "card", selected: true, display: { last4: "4242" } }, { id: "n", type: "card", selected: false, display: { last4: "4343" } }] } },
    "link https": { links: [{ type: "terms", title: "Terms", url: "https://tea.example/terms?a=1" }] }, "link http": { links: [{ url: "http://tea.example/terms" }] }, "link login": { links: [{ url: "https://u:p@tea.example/terms" }] }, "link user": { links: [{ url: "https://u@tea.example/terms" }] }, "link junk": { links: [{ url: "not a url" }] }, "link no title": { links: [{ type: "privacy", url: "https://tea.example/" }, { url: "https://tea.example/B C" }] }, "links null": { links: null }, "link host case": { links: [{ title: "T", url: "HTTPS://TEA.Example:443/a/../b" }] },
    "content number": { messages: [{ code: "checkout_summary", content: "a" }, { type: "warning", content: 5 }] }, "content empty": { messages: [{ code: "checkout_summary", content: "a" }, { content: "" }, { content: "extra" }] }, "long disclosures": { messages: [{ code: "checkout_summary", content: "a" }, { content: "y".repeat(12001) }] },
    webmcp: { webmcp: { step: { current: "payment", all: ["cart", "payment"] } } }, "webmcp bad": { webmcp: { step: { current: "cart", all: ["cart"] } } }, "webmcp not last": { webmcp: { step: { current: "payment", all: ["payment", "review"] } } }, "webmcp all not list": { webmcp: { step: { current: "payment", all: "payment" } } },
    extras: { buyer: { email: "b@example.test" }, fulfillment: { method: "ship" }, discounts: [{ code: "X" }], continue_url: "https://tea.example/c" },
  };
  const marked = (patch) => Object.fromEntries(Object.entries(patch ?? {}).map(([key, value]) => [key, value === undefined ? { "@": "undefined" } : value]));
  const quotes = [];
  const shown = (quote) => quote && { ...quote, raw: undefined, cards: quote.cards.map(({ key, ...rest }) => ({ ...rest, key: key.length === 36 ? "<key>" : key })) };
  for (const [name, patch] of Object.entries(variants)) for (const [src, label] of [[source, "api"], [tab, "tab"]]) {
    const document = { ...doc, ...patch };
    if (name.startsWith("selected") && label === "api") continue;
    if (label === "tab" && !/^(base|webmcp|escalated|selected|no summary|not ready|two cards|expires future)/.test(name)) continue;
    quotes.push({ name, source: label, patch: marked(patch), ...attempt(() => shown(wallet.shopQuote(document, src))) });
  }
  const q = wallet.shopQuote(doc, source);
  const expected = { id: q.id, currency: q.currency, amount: q.amount, lines: q.lines };
  const receipt = { ...doc, status: "completed", order: { id: "gid://shopify/Order/58" } };
  const patches = {
    base: {}, "other id": { id: "other" }, "other currency": { currency: "CAD" }, "no order": { order: null }, "status ready": { status: "ready_for_complete" }, "no items": { line_items: [] }, "other total": { totals: [{ type: "total", amount: 2300 }] }, "order id junk": { order: { id: "gid://shopify/Order/x" } }, "order id long": { order: { id: "gid://shopify/Order/123456789012345678901" } }, "order id suffix": { order: { id: "gid://shopify/Order/5\n" } },
    "order id number": { order: { id: 58 } }, "checkout id other": { order: { id: "gid://shopify/Order/58", checkout_id: "other" } }, "checkout id same": { order: { id: "gid://shopify/Order/58", checkout_id: source.id } }, "order currency other": { order: { id: "gid://shopify/Order/58", currency: "CAD" } }, "order currency same": { order: { id: "gid://shopify/Order/58", currency: "USD" } },
    "order totals other": { order: { id: "gid://shopify/Order/58", totals: [{ type: "total", amount: 1 }] } }, "order totals same": { order: { id: "gid://shopify/Order/58", totals: [{ type: "total", amount: 2100 }] } }, "order status canceled": { order: { id: "gid://shopify/Order/58", status: "canceled" } }, "no line items": { line_items: undefined }, "other line items": { line_items: [{ item: { id: "z", price: 1, title: "Z" }, quantity: 1 }] }, "null doc": null,
  };
  const confirms = Object.entries(patches).map(([name, patch]) => { const d = patch === null ? null : { ...receipt, ...patch }; return { name, patch: patch === null ? { "@": "undefined" } : marked(patch), ...attempt(() => wallet.confirmShopOrder(d, expected)) }; });
  const intents = ["x".repeat(100), "x".repeat(99), "x".repeat(500), "x".repeat(501), " ".repeat(10) + "x".repeat(95), "x".repeat(100) + " see HTTP://a", "x".repeat(100) + " www.a.com", "x".repeat(100) + " a@b", "x".repeat(100) + " 123456789012", "x".repeat(100) + " 12345678901", "x".repeat(100) + " https", "x".repeat(100) + " HTTPS:", 5, null, undefined, "x".repeat(100) + " \u212a" + "ttps:", "x".repeat(99) + "\u017fttps:"].map((text) => ({ text: text === undefined ? { "@": "undefined" } : text, value: wallet.validIntent(text) }));
  save("quote", { base: doc, receipt, quotes, confirms, intents, expected });
}
