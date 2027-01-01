//! Filling the saved contact and shipping details, ported from `desktop/test/profile-fill.test.mjs` and `profile-fill-frameworks.test.mjs`.
//! Every name, address and number here is made up.

mod common;

use std::{path::Path, sync::Arc};

use bk_base::{Json, json};
use bk_browser::{
    engine::{EngineOptions, NativeBrowserEngine},
    router::{BrowserRouter, Context},
};
use bk_checkout::{native::install, profile::fill_checkout_profile};
use common::*;
use tokio_util::sync::CancellationToken;

fn contact() -> bk_base::Value {
    json!({"name": "Test Buyer", "email": "buyer@example.invalid", "phone": "5550100"})
}

fn address() -> bk_base::Value {
    json!({"name": "Test Recipient", "line1": "1 Fixture Way", "line2": "Unit B", "city": "Testville", "region": "IL", "postalCode": "00001", "country": "US"})
}

async fn page(html: &str) -> Option<Fixture> {
    let body = format!("<!doctype html><script>let submits = 0; document.addEventListener('submit', e => {{ submits++; e.preventDefault() }})</script>{html}");
    Fixture::serving(move |_| Some(("text/html", body.clone())), "/checkout", None).await
}

async fn fill(page: &Fixture, extra: bk_base::Value, context: &Context) -> bk_base::Value {
    let mut payload = json!({"tabId": page.tab_id, "origin": page.origin, "contact": contact(), "address": address()});
    merge(&mut payload, &extra);
    fill_checkout_profile(&page.engine, &page.payments, &payload, context).await
}

fn counts(code: &str, filled: u64, contact: u64, address: u64) -> bk_base::Value {
    json!({"code": code, "filled": filled, "contactFilled": contact, "addressFilled": address})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_empty_checkout_contact_and_shipping_controls_are_filled_and_the_result_is_protected() {
    let html = r#"<form id="checkout"><fieldset><legend>Contact</legend><input autocomplete="email"><input type="tel" value="existing"></fieldset>
      <fieldset><legend>Shipping address</legend><input autocomplete="shipping name"><input autocomplete="address-line1">
        <input name="city"><select autocomplete="shipping address-level1"><option></option><option value="IL">Illinois</option></select>
        <input autocomplete="shipping postal-code"><input autocomplete="shipping country" readonly></fieldset>
      <fieldset><legend>Billing</legend><input autocomplete="email"><input autocomplete="billing postal-code"></fieldset>
      <fieldset><legend>Payment</legend><input autocomplete="name"><input autocomplete="cc-number"></fieldset>
      <button>Place order</button></form>
    <form><input autocomplete="email"><input type="password"></form><form id="newsletter"><input type="email"></form>"#;
    let Some(page) = page(html).await else { return };
    let context = Context::default();
    assert_eq!(fill(&page, json!({}), &context).await, counts("filled", 6, 1, 5));
    assert_eq!(
        page.observe("submits === 0 && [...document.querySelectorAll('input,select')].every((e,i) => e.value === (['buyer@example.invalid','existing','Test Recipient','1 Fixture Way','Testville','IL','00001'][i] ?? ''))").await,
        json!(true)
    );
    assert_eq!(fill(&page, json!({}), &context).await.at("filled"), &json!(0));
    assert!(page.call("browser_eval", json!({"tabId": page.tab_id, "expression": "1"})).await.is_err(), "the tab holds private values");
    assert!(page.engine.tab(page.tab_id).and_then(|tab| tab.secret_lock()).is_some_and(|lock| lock.has_visible_secret));
    let snapshot = page.call("browser_snapshot", json!({"tabId": page.tab_id})).await.expect("a snapshot");
    let text = snapshot.to_string();
    for private in ["buyer@example", "Test Recipient", "Fixture Way", "Testville", "00001"] {
        assert!(!text.contains(private), "the snapshot shows {private}");
    }
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn owner_data_stays_off_extensions_and_unavailable_native_engines() {
    let dir = tempfile::tempdir().expect("a folder");
    let engine: Arc<NativeBrowserEngine> = NativeBrowserEngine::new(EngineOptions { data_dir: Some(dir.path().to_path_buf()), ..EngineOptions::default() });
    let router = BrowserRouter::new(Arc::new(|| None), Some(engine.clone()), Arc::new(|| true));
    install(&engine, &router, None);
    for device in [json!("builtin"), json!("extension"), json!(null)] {
        let error = router.payment_profile_fill(&device, &json!({"contact": contact()}), &Context::default()).await.expect_err("only the native browser");
        assert!(error.message().contains("native"), "{}", error.message());
    }
    for context in [Context { member: true, ..Context::default() }, Context { unattended: true, ..Context::default() }] {
        let error = router.payment_profile_fill(&json!("native"), &json!({"contact": contact()}), &context).await.expect_err("owner only");
        assert!(error.message().to_lowercase().contains("owner") || error.message().contains("interactive"), "{}", error.message());
    }
    let off = BrowserRouter::new(Arc::new(|| None), Some(engine.clone()), Arc::new(|| false));
    install(&engine, &off, None);
    let error = off.payment_profile_fill(&json!("native"), &json!({"contact": contact()}), &Context::default()).await.expect_err("turned off");
    assert!(error.message().contains("turned off"), "{}", error.message());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn contact_is_filled_without_an_address_and_unrelated_or_reclassified_controls_are_left_alone() {
    let html = r#"<form id="checkout"><fieldset><legend>Contact information</legend>
      <input autocomplete="given-name"><input autocomplete="family-name">
      <input type="email" oninput="document.getElementById('phone').autocomplete='billing tel'"><input id="phone" type="tel">
    </fieldset><input autocomplete="shipping address-line1"></form>
    <form><input autocomplete="shipping name"><input type="email"></form>
    <form class="checkout" action="https://other.invalid"><input autocomplete="given-name"></form>
    <form class="checkout"><h2>Sign in</h2><input type="email"></form>"#;
    let Some(page) = page(html).await else { return };
    assert_eq!(fill(&page, json!({"address": null}), &Context::default()).await, counts("filled", 3, 3, 0));
    assert_eq!(
        page.observe(
            "submits === 0 && [...document.querySelectorAll('input')].every((e,i) => e.value === (['Test','Buyer','buyer@example.invalid'][i] ?? ''))"
        )
        .await,
        json!(true)
    );
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn scoped_checkout_evidence_and_unambiguous_fields_are_required() {
    let html = r#"<form><input autocomplete="shipping name"></form>
    <form id="checkout"><input autocomplete="email"><input type="email"><input autocomplete="shipping city" hidden>
      <input name="billingPostalCode" autocomplete="shipping postal-code"><input name="cardholderName" autocomplete="shipping name">
      <input name="number" type="tel"><input autocomplete="shipping address-line1" style="opacity:0">
      <fieldset><legend>Payment</legend><input autocomplete="shipping address-line2"></fieldset></form>"#;
    let Some(page) = page(html).await else { return };
    assert_eq!(fill(&page, json!({}), &Context::default()).await.at("code"), &json!("no_fields"));
    assert_eq!(page.observe("submits === 0 && [...document.querySelectorAll('input')].every(el => !el.value)").await, json!(true));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_busy_payment_blocks_the_fill_and_the_busy_guard_is_released_after_one() {
    let html = r#"<form id="checkout"><input autocomplete="email"><input autocomplete="shipping tel" aria-label="Security code"></form>"#;
    let Some(page) = page(html).await else { return };
    let held = page.payments.admit(&page.engine).expect("the browser is free");
    assert_eq!(fill(&page, json!({}), &Context::default()).await, counts("busy", 0, 0, 0));
    drop(held);
    assert_eq!(fill(&page, json!({}), &Context::default()).await.at("filled"), &json!(1));
    assert!(!page.payments.is_busy(), "the guard is released");
    assert_eq!(page.observe("document.querySelector('[aria-label]').value === ''").await, json!(true));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_origin_change_a_cancellation_and_a_scripted_page_are_refused_without_echoing_private_details() {
    let Some(page) = page("<form id=\"checkout\"><input type=\"email\"></form>").await else { return };
    let refused = counts("checkout_changed", 0, 0, 0);
    assert_eq!(fill(&page, json!({"origin": "https://other.invalid"}), &Context::default()).await, refused);
    let stopped = CancellationToken::new();
    stopped.cancel();
    assert_eq!(fill(&page, json!({}), &Context { cancel: Some(stopped), ..Context::default() }).await, counts("stopped", 0, 0, 0));
    page.call("browser_eval", json!({"tabId": page.tab_id, "expression": "1"})).await.expect("script ran");
    assert_eq!(fill(&page, json!({}), &Context::default()).await, refused);
    assert_eq!(page.observe("document.querySelector('input').value === ''").await, json!(true));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_country_select_that_lists_names_instead_of_codes_is_matched() {
    let html = r#"<form id="checkout"><fieldset><legend>Shipping address</legend>
    <select autocomplete="section-a shipping country"><option value="">Country</option><option>Canada</option><option>United States</option></select>
    <input autocomplete="shipping postal-code"></fieldset><button>Place order</button></form>"#;
    let Some(page) = page(html).await else { return };
    assert_eq!(fill(&page, json!({}), &Context::default()).await, counts("filled", 2, 0, 2));
    assert_eq!(page.observe("submits === 0 && document.querySelector('select').value === 'United States'").await, json!(true));
    page.close().await;
}

/// The desktop's own React and Vue builds, as the JavaScript tests serve them. None on a checkout without `node_modules`.
fn frameworks() -> Option<(String, String)> {
    let modules = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/node_modules");
    let read = |file: &str| std::fs::read_to_string(modules.join(file)).ok();
    let defs = [
        ("scheduler", "scheduler/cjs/scheduler.production.js"),
        ("react", "react/cjs/react.production.js"),
        ("react-dom", "react-dom/cjs/react-dom.production.js"),
        ("react-dom/client", "react-dom/cjs/react-dom-client.production.js"),
    ]
    .iter()
    .map(|(name, file)| read(file).map(|text| format!("{}: function (module, exports, require) {{\n{text}\n}}", json!(name))))
    .collect::<Option<Vec<_>>>()?;
    let react = format!(
        "(() => {{ const defs = {{{}}}; const cache = {{}};
    const require = name => {{ if (!cache[name]) {{ cache[name] = {{ exports: {{}} }}; defs[name](cache[name], cache[name].exports, require); }} return cache[name].exports; }};
    window.React = require('react'); window.ReactDOMClient = require('react-dom/client'); }})();",
        defs.join(",\n")
    );
    Some((react, read("vue/dist/vue.global.prod.js")?))
}

async fn framework_page(html: &'static str) -> Option<Fixture> {
    let Some((react, vue)) = frameworks() else {
        eprintln!("skipped: no React and Vue builds in desktop/node_modules");
        return None;
    };
    let body = format!("<!doctype html><script>let submits = 0; document.addEventListener('submit', e => {{ submits++; e.preventDefault() }})</script>{html}");
    Fixture::serving(
        move |path| match path {
            "/react.js" => Some(("text/javascript", react.clone())),
            "/vue.js" => Some(("text/javascript", vue.clone())),
            _ => Some(("text/html", body.clone())),
        },
        "/checkout",
        None,
    )
    .await
}

const WOO_BLOCKS: &str = r#"<div id="root"></div><script src="/react.js"></script><script>
  const h = React.createElement;
  const countries = { CA: 'Canada', US: 'United States (US)' };
  const states = { US: { IL: 'Illinois', NY: 'New York' } };
  const field = (form, values, onChange, key, label, autocomplete, type = 'text') => h('div',
    { key, className: 'wc-block-components-text-input wc-block-components-address-form__' + key },
    h('input', { id: form + '-' + key, name: form + '_' + key, type, value: values[key], 'aria-label': label, autoComplete: autocomplete,
      onChange: e => onChange({ ...values, [key]: e.target.value }) }),
    h('label', { htmlFor: form + '-' + key }, label));
  const select = (form, key, label, autocomplete, value, options, onChange) => h('div', { key, className: 'wc-blocks-components-select' },
    h('label', { htmlFor: form + '-' + key }, label),
    h('select', { id: form + '-' + key, name: form + '_' + key, autoComplete: autocomplete, value, onChange: e => onChange(e.target.value) },
      h('option', { value: '', disabled: true }, 'Select a ' + label.toLowerCase()),
      ...Object.entries(options).map(([code, name]) => h('option', { key: code, value: code }, name))));
  const step = (id, title, ...children) => h('fieldset', { id, className: 'wc-block-components-checkout-step' },
    h('legend', { className: 'screen-reader-text' }, title),
    h('div', { className: 'wc-block-components-checkout-step__heading' }, h('h2', { className: 'wc-block-components-title' }, title)),
    h('div', { className: 'wc-block-components-checkout-step__content' }, ...children));
  function Checkout() {
    const [contact, setContact] = React.useState({ email: '' });
    const [shipping, setShipping] = React.useState({ country: '', first_name: '', last_name: '', address_1: '', city: '', state: '', postcode: '', phone: '' });
    const [same, setSame] = React.useState(true);
    window.checkoutState = { contact, shipping, same };
    const ship = (key, label, ...rest) => field('shipping', shipping, setShipping, key, label, ...rest);
    const ac = token => 'section-shipping shipping ' + token;
    const usStates = states[shipping.country];
    return h('div', { className: 'wp-block-woocommerce-checkout wc-block-checkout' },
      h('form', { 'aria-label': 'Checkout', className: 'wc-block-components-form wc-block-checkout__form' },
        step('contact-fields', 'Contact information', h('div', { id: 'contact', className: 'wc-block-components-address-form' },
          field('contact', contact, setContact, 'email', 'Email address', 'email', 'email'))),
        step('shipping-fields', 'Shipping address',
          h('div', { id: 'shipping', className: 'wc-block-components-address-form' },
            select('shipping', 'country', 'Country/Region', ac('country'), shipping.country, countries,
              country => setShipping({ ...shipping, country, state: '' })),
            ship('first_name', 'First name', ac('given-name')), ship('last_name', 'Last name', ac('family-name')),
            ship('address_1', 'Address', ac('address-line1')), ship('city', 'City', ac('address-level2')),
            usStates ? select('shipping', 'state', 'State', ac('address-level1'), shipping.state, usStates, state => setShipping({ ...shipping, state }))
              : ship('state', 'State/County', ac('address-level1')),
            ship('postcode', 'ZIP Code', ac('postal-code')), ship('phone', 'Phone (optional)', ac('tel'), 'tel')),
          h('div', { className: 'wc-block-checkout__use-address-for-billing' }, h('label', null,
            h('input', { type: 'checkbox', checked: same, onChange: e => setSame(e.target.checked) }), 'Use same address for billing'))),
        step('payment-method', 'Payment options', h('label', null, h('input', { type: 'radio', name: 'payment', defaultChecked: true }), 'Card')),
        h('button', { type: 'button' }, 'Place order')));
  }
  ReactDOMClient.createRoot(document.getElementById('root')).render(h(Checkout));
</script>"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_woocommerce_blocks_checkout_keeps_every_value_in_react() {
    let Some(page) = framework_page(WOO_BLOCKS).await else { return };
    assert_eq!(page.observe("document.querySelectorAll(\"input,select\").length").await, json!(11));
    assert_eq!(fill(&page, json!({}), &Context::default()).await, counts("filled", 9, 2, 7));
    let state = page.observe("new Promise(r => setTimeout(r, 50)).then(() => JSON.stringify(window.checkoutState))").await;
    let state: bk_base::Value = serde_json::from_str(state.as_str().expect("a state")).expect("JSON");
    assert_eq!(
        state,
        json!({"contact": {"email": "buyer@example.invalid"},
            "shipping": {"country": "US", "first_name": "Test", "last_name": "Recipient", "address_1": "1 Fixture Way", "city": "Testville", "state": "IL", "postcode": "00001", "phone": "5550100"},
            "same": true})
    );
    assert_eq!(
        page.observe(
            "submits === 0 && document.querySelector('#shipping-state').tagName === 'SELECT' && document.querySelector('#shipping-state').value === 'IL'"
        )
        .await,
        json!(true)
    );
    assert!(page.engine.tab(page.tab_id).and_then(|tab| tab.secret_lock()).is_some_and(|lock| lock.has_visible_secret));
    assert!(page.call("browser_eval", json!({"tabId": page.tab_id, "expression": "1"})).await.is_err());
    let snapshot = page.call("browser_snapshot", json!({"tabId": page.tab_id})).await.expect("a snapshot").to_string();
    for private in ["buyer@example", "Recipient", "Fixture Way", "Testville", "00001", "5550100"] {
        assert!(!snapshot.contains(private), "the snapshot shows {private}");
    }
    page.close().await;
}

const VUE_CHECKOUT: &str = r#"<div id="app"><form id="checkout" aria-label="Checkout">
  <fieldset><legend>Contact</legend><input type="email" aria-label="Email" autocomplete="section-ship shipping work email" v-model="email"></fieldset>
  <fieldset><legend>Shipping address</legend>
    <label for="country">Country/Region</label>
    <input id="country" role="combobox" aria-autocomplete="list" aria-controls="countries" autocomplete="section-ship shipping country"
      v-model="countryText" @input="open = true" @blur="commit">
    <ul id="countries" role="listbox" v-show="open && matches.length">
      <li v-for="c in matches" :key="c.code" role="option" :data-value="c.code" @mousedown.prevent="pick(c)">{{ c.name }}</li></ul>
    <input aria-label="Street" autocomplete="section-ship shipping address-line1 webauthn" v-model="line1">
    <input aria-label="Mobile" type="tel" autocomplete="section-ship shipping mobile tel" v-model="phone">
    <input aria-label="ZIP" autocomplete="section-ship shipping postal-code" v-model="zip">
    <input aria-label="Second ZIP" autocomplete="section-ship billing postal-code" v-model="otherZip">
  </fieldset><button type="button">Place order</button></form></div>
  <script src="/vue.js"></script><script>
  const countries = [{ code: 'CA', name: 'Canada' }, { code: 'GB', name: 'United Kingdom' }, { code: 'US', name: 'United States' }];
  Vue.createApp({
    data: () => ({ email: '', countryText: '', country: '', open: false, line1: '', phone: '', zip: '', otherZip: '' }),
    computed: { matches() { const q = this.countryText.trim().toLowerCase(); return q ? countries.filter(c => c.name.toLowerCase().startsWith(q)) : [] } },
    methods: {
      pick(c) { this.country = c.code; this.countryText = c.name; this.open = false },
      commit() { if (countries.find(c => c.code === this.country)?.name !== this.countryText) { this.country = ''; this.countryText = '' } this.open = false },
    },
    mounted() { window.app = this },
  }).mount('#app');
</script>"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_combobox_suggestion_is_chosen_and_section_mode_contact_type_and_webauthn_tokens_are_read() {
    let Some(page) = framework_page(VUE_CHECKOUT).await else { return };
    assert_eq!(fill(&page, json!({}), &Context::default()).await, counts("filled", 5, 2, 3));
    let state = page
        .observe("new Promise(r => setTimeout(r, 50)).then(() => JSON.stringify({ email: app.email, country: app.country, countryText: app.countryText, line1: app.line1, phone: app.phone, zip: app.zip, otherZip: app.otherZip }))")
        .await;
    let state: bk_base::Value = serde_json::from_str(state.as_str().expect("a state")).expect("JSON");
    assert_eq!(
        state,
        json!({"email": "buyer@example.invalid", "country": "US", "countryText": "United States", "line1": "1 Fixture Way", "phone": "5550100", "zip": "00001", "otherZip": ""})
    );
    assert_eq!(page.observe("submits === 0 && document.querySelector(\"#countries\").style.display === \"none\"").await, json!(true));
    page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn named_profile_fields_respect_checkout_scope_and_report_only_merchant_requirements() {
    let html = r#"<form id="checkout"><fieldset><legend>Contact</legend>
      <input name="buyer_mail"><input name="email"><input name="phone" required>
      <input name="card_number"><input id="existing" value="kept"><input name="ambiguous"><input name="ambiguous">
      </fieldset><fieldset><legend>Shipping</legend><input name="town" aria-required="true">
      <input autocomplete="shipping postal-code" required><input autocomplete="shipping address-line2"></fieldset>
      <fieldset><legend>Billing</legend><input name="other"></fieldset><button>Place order</button></form>"#;
    let Some(page) = page(html).await else { return };
    let result = fill(
        &page,
        json!({"fields":[{"name":"buyer_mail","source":"contact.email"},{"name":"town","source":"shipping.city"},
        {"name":"card_number","source":"contact.name"},{"id":"existing","source":"contact.phone"},{"name":"ambiguous","source":"contact.name"},
        {"name":"other","source":"contact.phone"}]}),
        &Context::default(),
    )
    .await;
    assert_eq!(result.at("filled"), &json!(2), "{result}");
    assert_eq!(result.at("missingFields"), &json!(["contact.phone", "shipping.postalCode"]));
    assert_eq!(page.observe("submits === 0 && [...document.querySelectorAll('input')].every((el,i) => el.value === (['buyer@example.invalid','','','','kept','','','Testville'][i] ?? ''))").await,json!(true));
    page.close().await;
}
