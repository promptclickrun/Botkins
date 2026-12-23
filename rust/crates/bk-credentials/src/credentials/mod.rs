//! Credentials: secrets a phone can save or point at, and a bot can use, without the phone (or a
//! chat) ever seeing the value (`mobile/link-host/credentials.mjs`).
//!
//! Two kinds of entry share one list:
//!
//! - **vault**: the value is kept here, encrypted, in `<dir>/credentials.json`
//! - **linked**: the value stays in a password manager (1Password, Bitwarden, Proton Pass) and is
//!   read from it each time it is used
//!
//! A phone sees the list (names and a "Work / GitHub / token" line) and never a value. To use one it
//! puts `{ "$credential": id }` where the value belongs in a call; the host swaps the value in on
//! the computer ([`Credentials::resolve`]).

mod card;
mod hidden;
mod manager_id;
mod refs;
mod scrub;
mod store;

use std::sync::{Arc, Mutex};

use bk_base::{Json, Map, Value, js, json, random_bytes};

use self::{
    card::{Change, clean_iso_date, clean_meta_text, clean_month, clean_year, structured, tail_last4},
    hidden::{Hiding, is_one_time_code},
    refs::{MAX_DEPTH, NOT_THERE, at, claims_ref, filled, is_ref, places, put_at},
    store::{LOCKED, Store},
};
pub use self::{
    card::{ID_CARD_FIELDS, ID_CARD_TYPES, KINDS, PAYMENT_CARD_FIELDS, PAYMENT_CARD_TYPES, available_fields_of, detect_card_brand},
    hidden::{Hidden, card_number_forms, secret_parts},
    manager_id::{MANAGER_IDS, ManagerRef, make_manager_credential_id, parse_manager_credential_id},
    scrub::{Scrubber, scrub, scrub_text, scrubber_for},
};
use crate::{
    collate::locale_compare,
    domain::{extract_site_list, site_match_score},
    encoding::b64u,
    keystore::KeyStore,
    managers::{Clock, Context, Driver, drivers, system_clock},
    proton::{
        install::{Fetch, ProtonInstaller},
        setup::{Finished, PROTON_CALLS, ProtonSetup, SetupHooks, SetupOptions, Timer, tokio_timer},
    },
    secret::Secret,
    tools::{Failure, search_dirs},
    totp::{Totp, generate_totp, parse_totp_spec},
    util::{js_keys, lock},
};

const MAX_ENTRIES: usize = 300;
const MAX_VALUE: usize = 16_000;
const MAX_READ: usize = 64 * 1024;
const STATUS_TTL: i64 = 10_000;
/// What a phone is shown of an entry, in this order.
const PUBLIC: [&str; 17] = [
    "id",
    "name",
    "kind",
    "username",
    "website",
    "aliases",
    "notes",
    "source",
    "reference",
    "copied",
    "copiedFrom",
    "hasTotp",
    "card",
    "idCard",
    "fields",
    "createdAt",
    "updatedAt",
];

/// How a set of saved credentials is opened.
pub struct CredentialsOptions {
    /// The folder of `credentials.json`.
    pub dir: std::path::PathBuf,
    /// Wraps the data key (a keychain). Without it the key sits in the file.
    pub wrap: Option<Arc<dyn KeyStore>>,
    /// The folders to find the password managers' tools in (a test passes its own).
    pub search_path: Option<Vec<std::path::PathBuf>>,
    /// Pretend to be another system.
    pub platform: Option<String>,
    /// The clock. The system's when none.
    pub now: Option<Clock>,
    /// Called after anything a phone shows has changed.
    pub on_change: Option<Arc<dyn Fn() + Send + Sync>>,
    /// Called when a Proton Pass job ends: its kind, and "succeeded", "failed" or "canceled".
    pub on_proton_finished: Option<Finished>,
    /// How the Proton Pass tool is downloaded.
    pub fetcher: Arc<dyn Fetch>,
    /// Runs a function later. A tokio timer when none.
    pub timer: Option<Timer>,
    /// A ready installer of the Proton Pass tool (a test's).
    pub installer: Option<ProtonInstaller>,
}

struct Shared {
    store: Mutex<Store>,
    on_change: Arc<dyn Fn() + Send + Sync>,
}

/// A call's arguments with the values put in, and every value that was, to be kept out of the answer.
pub struct Resolved {
    pub args: Value,
    pub secrets: Vec<Secret>,
}

impl std::fmt::Debug for Resolved {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Resolved(…)")
    }
}

/// What a direct password manager credential points at, without any secret value.
pub struct ManagerItem {
    pub reference: ManagerRef,
    pub vault: Value,
    pub detail: Value,
    pub password_field: Option<Value>,
    pub username_field: Option<Value>,
    pub totp_field: Option<Value>,
}

/// The saved credentials of one computer.
pub struct Credentials {
    shared: Arc<Shared>,
    now: Clock,
    drivers: Vec<Driver>,
    proton: Arc<ProtonSetup>,
    statuses: Mutex<Option<(i64, Vec<Value>)>>,
    hiding: Mutex<Hiding>,
}

/// Why a read failed, as a sentence. Only a [`Failure`]'s own words are used.
pub fn reason(error: &Failure) -> String {
    if error.is_plain() { "Something went wrong.".into() } else { error.message().to_owned() }
}

fn has_totp(entry: &Value) -> bool {
    let reference = entry.at("ref");
    json::truthy(entry.at("totpSecret"))
        || entry.text("kind") == Some("totp")
        || json::truthy(reference.at("totp"))
        || reference.text("fieldId") == Some("totp")
}

fn public_of(entry: &Value) -> Value {
    let mut out = Map::new();
    for key in PUBLIC {
        if entry.has(key) {
            out.insert(key.to_owned(), entry.at(key).clone());
        }
    }
    if has_totp(entry) {
        out.insert("hasTotp".into(), true.into());
    }
    if structured(entry.text("kind").unwrap_or_default()) {
        out.insert("fields".into(), available_fields_of(entry).into_iter().map(Value::from).collect::<Vec<_>>().into());
    }
    Value::Object(out)
}

/// `[a, b, c].join(" / ").slice(0, 300)`: what is missing joins as nothing.
fn describe(parts: &[&Value]) -> String {
    let text = parts.iter().map(|part| if part.is_null() { String::new() } else { js::string(part) }).collect::<Vec<_>>().join(" / ");
    js::head(&text, 300).to_owned()
}

/// `[a, b, …].filter(Boolean).join(" ").toLowerCase()`.
fn haystack(parts: &[&Value]) -> String {
    parts.iter().filter(|part| json::truthy(part)).map(|part| js::string(part)).collect::<Vec<_>>().join(" ").to_lowercase()
}

/// Sets `key` to the value, or takes it away when there is none.
fn set(entry: &mut Map, key: &str, value: Option<Value>) {
    match value {
        Some(value) => {
            entry.insert(key.to_owned(), value);
        }
        None => {
            entry.shift_remove(key);
        }
    }
}

/// `a ?? b`: the first present value that is not null, else the last one present.
fn either<'a>(first: &'a Map, second: &'a Map, key: &str) -> Option<&'a Value> {
    first.get(key).filter(|value| !value.is_null()).or_else(|| second.get(key))
}

/// An optional text field: absent keeps what there is, empty clears it.
fn optional(input: &Map, key: &str, before: Option<&Value>, limit: usize, label: &str) -> Result<Option<Value>, Failure> {
    let Some(value) = input.get(key) else { return Ok(before.cloned()) };
    if value.is_null() || value.as_str() == Some("") {
        return Ok(None);
    }
    match value.as_str() {
        Some(text) if js::len(js::trim(text)) <= limit => Ok(Some(js::trim(text).into())),
        _ => Err(Failure::new(format!("Use up to {limit} characters for the {label}."))),
    }
}

fn clean_aliases(input: &Value) -> Vec<Value> {
    extract_site_list(input).iter().take(20).map(|site| Value::from(js::head(site, 300))).collect()
}

fn new_id() -> String {
    format!("cred-{}", b64u(&random_bytes::<9>()))
}

/// Copies the fields the entry has (`undefined` is absent).
fn copy_defined(out: &mut Map, entry: &Value, keys: &[&str]) {
    for key in keys {
        if entry.has(key) {
            out.insert((*key).to_owned(), entry.at(key).clone());
        }
    }
}

fn gone() -> Failure {
    Failure::new("That credential no longer exists.")
}

fn guard<T>(driver: &Driver, result: Result<T, Failure>) -> Result<T, Failure> {
    result.map_err(|error| if error.is_plain() { Failure::new(format!("Couldn't read {}.", driver.name())) } else { error })
}

fn is_ready(status: &Value) -> bool {
    matches!(status.text("state"), Some("ready" | "expiring"))
}

impl Credentials {
    /// Opens the saved credentials of `options.dir` and starts the password managers' drivers. Needs
    /// a tokio runtime for the Proton Pass connection's background work.
    pub fn new(options: CredentialsOptions) -> Arc<Self> {
        let now = options.now.unwrap_or_else(system_clock);
        let on_change = options.on_change.unwrap_or_else(|| Arc::new(|| {}));
        let shared = Arc::new(Shared { store: Mutex::new(Store::load_from(&options.dir, options.wrap)), on_change });
        let ctx = Arc::new(Context::new(search_dirs(options.search_path), now.clone(), options.platform.as_deref()));
        let finished = options.on_proton_finished.unwrap_or_else(|| Box::new(|_, _| {}));
        let hooks = SetupHooks {
            record: Box::new({
                let shared = shared.clone();
                move |secret| {
                    let store = lock(&shared.store);
                    if !secret {
                        return Ok(store.proton.clone().unwrap_or(Value::Null));
                    }
                    let record = store.proton.as_ref().ok_or_else(|| Failure::plain("There is no record."))?;
                    let plain = store.open("proton-pass-agent", record.text("secret"), "")?;
                    serde_json::from_str(plain.expose()).map_err(|error| Failure::plain(error.to_string()))
                }
            }),
            update: Box::new({
                let shared = shared.clone();
                move |record, data| {
                    let mut store = lock(&shared.store);
                    let before = store.proton.clone();
                    let mut next = record.as_object().cloned().unwrap_or_default();
                    if let Some(data) = data {
                        let sealed = store.seal("proton-pass-agent", &js::stringify(&data))?;
                        next.insert("secret".into(), sealed.into());
                    }
                    store.proton = Some(Value::Object(next));
                    store.revision += 1;
                    store.persist().inspect_err(|_| store.proton = before)
                }
            }),
            writable: Box::new({
                let shared = shared.clone();
                move || Self::check_writable(&lock(&shared.store))
            }),
            linked: Box::new({
                let shared = shared.clone();
                move || {
                    let store = lock(&shared.store);
                    store
                        .entries
                        .iter()
                        .filter(|entry| entry.text("source") == Some("protonpass"))
                        .filter_map(|entry| entry.at("ref").text("vaultId").map(str::to_owned))
                        .collect()
                }
            }),
            changed: Box::new({
                let shared = shared.clone();
                move || (shared.on_change)()
            }),
            finished,
        };
        let proton = ProtonSetup::new(SetupOptions {
            dir: options.dir.join("proton-pass"),
            ctx: ctx.clone(),
            hooks,
            installer: options.installer,
            fetcher: options.fetcher,
            timer: options.timer.unwrap_or_else(tokio_timer),
        });
        let drivers = drivers(&ctx, Some(proton.clone()));
        Arc::new(Self { shared, now, drivers, proton, statuses: Mutex::new(None), hiding: Mutex::default() })
    }

    /// The connection to Proton Pass, for whoever has to stop it when the app quits.
    pub fn proton(&self) -> &Arc<ProtonSetup> {
        &self.proton
    }

    fn store(&self) -> std::sync::MutexGuard<'_, Store> {
        lock(&self.shared.store)
    }

    fn changed(&self) {
        (self.shared.on_change)();
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    /// One of the Proton Pass calls of a phone, by its call name.
    pub async fn proton_pass(&self, method: &str, input: &Value) -> Result<Value, Failure> {
        let Some(index) = PROTON_CALLS.iter().position(|call| *call == method) else { return Err(Failure::new("That Proton Pass action isn't supported.")) };
        let action = crate::proton::setup::ACTIONS[index];
        let driver = self.driver("protonpass")?;
        guard(driver, self.proton.call(action, input).await)
    }

    /// Whether the saved credentials are locked on this computer.
    pub fn locked(&self) -> bool {
        self.store().locked.is_some()
    }

    /// What every phone sees: no values, and no ids inside a password manager.
    pub fn list(&self) -> Vec<Value> {
        self.store()
            .entries
            .iter()
            .map(|entry| {
                let mut view = public_of(entry);
                // A phone displays wall time. An older host can edit this entry and
                // preserve unknown fields, so only use the clock for its own revision.
                let clock = entry.at("walletClock");
                if clock.at("revision") == entry.at("updatedAt")
                    && let Some(at) = clock.whole("at")
                {
                    view["updatedAt"] = at.into();
                }
                view
            })
            .collect()
    }

    /// The same non-secret fields, with the exact revision used to approve a card.
    pub fn wallet_cards(&self) -> Vec<Value> {
        self.store().entries.iter().filter(|entry| entry.text("kind") == Some("payment-card")).map(public_of).collect()
    }

    /// The saved entry (all of it, sealed values included), or "That credential no longer exists."
    pub fn find(&self, id: &str) -> Result<Value, Failure> {
        Self::find_in(&self.store(), id).map(|(_, entry)| entry)
    }

    fn find_in(store: &Store, id: &str) -> Result<(usize, Value), Failure> {
        store.entries.iter().position(|entry| entry.text("id") == Some(id)).map(|at| (at, store.entries[at].clone())).ok_or_else(gone)
    }

    fn check_writable(store: &Store) -> Result<(), Failure> {
        // Read on a phone and in the app's own window alike, so it names the app, not "your computer".
        if store.locked.is_some() { Err(Failure::new(format!("{LOCKED} Open Botkins on it to unlock them."))) } else { Ok(()) }
    }

    /// Fails with the words a phone is shown when the saved credentials can't be changed.
    pub fn writable(&self) -> Result<(), Failure> {
        Self::check_writable(&self.store())
    }

    // ── Saving ──────────────────────────────────────────────────────────────────────────────

    /// Creates or changes a vault entry. `value: null` or no value keeps the saved one. Returns the id.
    pub fn save(&self, input: &Value) -> Result<String, Failure> {
        let id = {
            let mut store = self.store();
            Self::check_writable(&store)?;
            let none = Map::new();
            let fields = match input {
                Value::Object(fields) => fields,
                Value::Array(_) => &none,
                _ => return Err(Failure::new("That credential can't be saved.")),
            };
            let before = match fields.get("id").filter(|id| !id.is_null()) {
                None => None,
                Some(id) => Some(Self::find_in(&store, id.as_str().ok_or_else(gone)?)?),
            };
            let before_entry = before.as_ref().map(|(_, entry)| entry);
            let name = fields.get("name").and_then(Value::as_str).map(js::trim).unwrap_or_default();
            if name.is_empty() || js::len(name) > 80 {
                return Err(Failure::new("Give the credential a name of up to 80 characters."));
            }
            let kind =
                match fields.get("kind").filter(|kind| !kind.is_null()).or_else(|| before_entry.map(|entry| entry.at("kind")).filter(|kind| !kind.is_null())) {
                    None => "api-key",
                    Some(kind) => kind.as_str().unwrap_or_default(),
                };
            if !KINDS.contains(&kind) {
                return Err(Failure::new("That kind of credential isn't supported."));
            }
            let value = fields.get("value").unwrap_or(&Value::Null);
            let now = self.now();
            let mut entry = before_entry.and_then(|entry| entry.as_object().cloned()).unwrap_or_default();
            let entry_id = before_entry.and_then(|entry| entry.text("id")).map_or_else(new_id, str::to_owned);
            entry.insert("id".into(), entry_id.clone().into());
            entry.insert("name".into(), name.into());
            entry.insert("kind".into(), kind.into());
            if entry.get("source").is_none_or(Value::is_null) {
                entry.insert("source".into(), "vault".into());
            }
            if entry.get("createdAt").is_none_or(Value::is_null) {
                entry.insert("createdAt".into(), now.into());
            }
            // Wallet plans, including plans saved by the JavaScript host, bind to updatedAt.
            // Two saves in the same clock tick must still invalidate the older approval.
            let updated = if kind == "payment-card" || before_entry.is_some_and(|entry| entry.text("kind") == Some("payment-card") || entry.has("walletClock"))
            {
                before_entry.and_then(|entry| entry.whole("updatedAt")).map_or(now, |previous| now.max(previous.saturating_add(1)))
            } else {
                now
            };
            entry.insert("updatedAt".into(), updated.into());
            // Keep the revision on disk in the field both hosts check. Only a
            // collision needs separate display metadata, never supplied by a client.
            set(&mut entry, "walletClock", (updated != now).then(|| json!({ "revision": updated, "at": now })));
            for (key, limit, label) in [("username", 200, "username"), ("website", 300, "website"), ("notes", 2000, "notes")] {
                let next = optional(fields, key, before_entry.and_then(|entry| entry.as_object()?.get(key)), limit, label)?;
                set(&mut entry, key, next);
            }
            if let Some(aliases) = fields.get("aliases") {
                let cleaned = clean_aliases(aliases);
                set(&mut entry, "aliases", (!cleaned.is_empty()).then(|| Value::Array(cleaned)));
            }
            let linked = before_entry.is_some_and(|entry| entry.text("source") != Some("vault"));
            if let Some(totp) = fields.get("totpSecret") {
                if linked {
                    return Err(Failure::new("A linked credential is read from its password manager. Change it there."));
                }
                match totp {
                    Value::Null => set(&mut entry, "totpSecret", None),
                    Value::String(text) if text.is_empty() => set(&mut entry, "totpSecret", None),
                    Value::String(text) => {
                        parse_totp_spec(text)
                            .map_err(|error| Failure::new(if error.message().is_empty() { "Invalid TOTP secret." } else { error.message() }))?;
                        let sealed = store.seal(&format!("{entry_id}:totp"), js::trim(text))?;
                        entry.insert("totpSecret".into(), sealed.into());
                    }
                    _ => return Err(Failure::new("That TOTP secret can't be saved.")),
                }
            }
            if linked {
                if !value.is_null() || fields.contains_key("card") || fields.contains_key("idCard") || fields.contains_key("fields") {
                    return Err(Failure::new("A linked credential is read from its password manager. Change it there."));
                }
            } else if kind == "payment-card" {
                Self::save_payment_card(&store, fields, value, before_entry, &entry_id, &mut entry)?;
            } else if kind == "id-card" {
                Self::save_id_card(&store, fields, value, before_entry, &entry_id, &mut entry)?;
            } else if let Value::String(text) = value {
                if js::trim(text).is_empty() || js::len(text) > MAX_VALUE {
                    return Err(Failure::new("A value is up to 16,000 characters."));
                }
                entry.insert("secret".into(), store.seal(&entry_id, text)?.into());
                for key in ["card", "idCard", "sealedFields"] {
                    entry.shift_remove(key);
                }
            } else if value.is_null() {
                if before.is_none() {
                    return Err(Failure::new("Enter the value to save."));
                }
            } else {
                return Err(Failure::new("That value can't be saved."));
            }
            if before.is_none() && store.entries.len() >= MAX_ENTRIES {
                return Err(Failure::new("Too many saved credentials. Remove one first."));
            }
            let mut entries = store.entries.clone();
            match &before {
                Some((at, _)) => entries[*at] = Value::Object(entry),
                None => entries.push(Value::Object(entry)),
            }
            store.commit(entries)?;
            entry_id
        };
        self.changed();
        Ok(id)
    }

    fn card_parts(entry: Option<&Value>, kind: &str, meta_key: &str) -> (Map, Map) {
        let same = entry.filter(|entry| entry.text("kind") == Some(kind));
        let object = |value: Option<&Value>| value.and_then(Value::as_object).cloned().unwrap_or_default();
        (object(same.map(|entry| entry.at(meta_key))), object(same.map(|entry| entry.at("sealedFields"))))
    }

    fn apply(meta: &mut Map, key: &str, change: Change) {
        match change {
            Change::Keep => {}
            Change::Clear => {
                meta.shift_remove(key);
            }
            Change::Set(text) => {
                meta.insert(key.to_owned(), text.into());
            }
        }
    }

    fn save_payment_card(store: &Store, input: &Map, value: &Value, before: Option<&Value>, id: &str, entry: &mut Map) -> Result<(), Failure> {
        let (prev_meta, mut sealed) = Self::card_parts(before, "payment-card", "card");
        let none = Map::new();
        let card = input.get("card").and_then(Value::as_object).unwrap_or(&none);
        let fields = input.get("fields").and_then(Value::as_object).unwrap_or(&none);

        let card_type: Option<String> = match either(card, fields, "cardType") {
            None => Some(
                prev_meta
                    .get("cardType")
                    .filter(|kind| !kind.is_null())
                    .map_or_else(|| "credit".to_owned(), |kind| kind.as_str().unwrap_or_default().to_owned()),
            ),
            Some(raw) if raw.is_null() || raw.as_str() == Some("") => Some("credit".into()),
            Some(raw) => Some(js::trim(&js::string(raw)).to_lowercase()),
        };
        let card_type = card_type.unwrap_or_default();
        if !PAYMENT_CARD_TYPES.contains(&card_type.as_str()) {
            return Err(Failure::new("Card type must be credit, debit, prepaid, or other."));
        }

        let mut meta = prev_meta;
        meta.insert("cardType".into(), card_type.into());
        Self::apply(&mut meta, "brand", clean_meta_text(either(card, fields, "brand"), 40, "card brand")?);
        Self::apply(&mut meta, "cardholderName", clean_meta_text(either(card, fields, "cardholderName"), 120, "cardholder name")?);
        Self::apply(&mut meta, "expiryMonth", clean_month(either(card, fields, "expiryMonth"))?);
        Self::apply(&mut meta, "expiryYear", clean_year(either(card, fields, "expiryYear"))?);
        Self::apply(&mut meta, "billingZip", clean_meta_text(either(card, fields, "billingZip"), 32, "billing ZIP / postal code")?);
        Self::apply(&mut meta, "billingAddress", clean_meta_text(either(card, fields, "billingAddress"), 300, "billing address")?);

        let from_value = value.is_string().then_some(value);
        let number = fields.get("number").filter(|raw| !raw.is_null()).or_else(|| card.get("number").filter(|raw| !raw.is_null())).or(from_value);
        let cvv = either(fields, card, "cvv");
        let pin = either(fields, card, "pin");

        match number {
            Some(Value::String(text)) if !js::trim(text).is_empty() => {
                let digits: String = text.chars().filter(|c| !(js::is_space(*c) || *c == '-')).collect();
                if !(12..=19).contains(&digits.len()) || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
                    return Err(Failure::new("Enter a valid payment card number (12 to 19 digits)."));
                }
                sealed.insert("number".into(), store.seal(&format!("{id}:field:number"), &digits)?.into());
                entry.insert("secret".into(), store.seal(id, &digits)?.into());
                meta.insert("last4".into(), digits[digits.len() - 4..].into());
                if !json::truthy(meta.at("brand"))
                    && let Some(brand) = detect_card_brand(&digits)
                {
                    meta.insert("brand".into(), brand.into());
                }
            }
            Some(raw) if !raw.is_null() && raw.as_str() != Some("") => return Err(Failure::new("That card number can't be saved.")),
            _ => {
                if !json::truthy(sealed.at("number")) && !before.is_some_and(|before| json::truthy(before.at("secret"))) {
                    return Err(Failure::new("Enter the card number to save."));
                }
            }
        }

        Self::seal_digits(store, &mut sealed, "cvv", cvv, id, (3, 4), "Enter a 3- or 4-digit security code (CVV/CVC).", "That security code can't be saved.")?;
        Self::seal_digits(store, &mut sealed, "pin", pin, id, (4, 12), "Enter a 4- to 12-digit card PIN.", "That card PIN can't be saved.")?;

        entry.insert("card".into(), Value::Object(meta));
        entry.insert("sealedFields".into(), Value::Object(sealed));
        entry.shift_remove("idCard");
        Ok(())
    }

    /// A security code or PIN: cleared by an empty value, sealed when it is the right number of digits.
    #[allow(clippy::too_many_arguments)]
    fn seal_digits(
        store: &Store,
        sealed: &mut Map,
        key: &str,
        raw: Option<&Value>,
        id: &str,
        (least, most): (usize, usize),
        invalid: &str,
        refused: &str,
    ) -> Result<(), Failure> {
        match raw {
            None => Ok(()),
            Some(raw) if raw.is_null() || raw.as_str() == Some("") => {
                sealed.shift_remove(key);
                Ok(())
            }
            Some(Value::String(text)) if !js::trim(text).is_empty() => {
                let clean = js::trim(text);
                if !(least..=most).contains(&clean.len()) || !clean.bytes().all(|byte| byte.is_ascii_digit()) {
                    return Err(Failure::new(invalid));
                }
                sealed.insert(key.to_owned(), store.seal(&format!("{id}:field:{key}"), clean)?.into());
                Ok(())
            }
            Some(_) => Err(Failure::new(refused)),
        }
    }

    fn save_id_card(store: &Store, input: &Map, value: &Value, before: Option<&Value>, id: &str, entry: &mut Map) -> Result<(), Failure> {
        let (prev_meta, mut sealed) = Self::card_parts(before, "id-card", "idCard");
        let none = Map::new();
        let card = input.get("idCard").and_then(Value::as_object).unwrap_or(&none);
        let fields = input.get("fields").and_then(Value::as_object).unwrap_or(&none);

        let id_type: String = match either(card, fields, "idType") {
            None => prev_meta
                .get("idType")
                .filter(|kind| !kind.is_null())
                .map_or_else(|| "drivers-license".to_owned(), |kind| kind.as_str().unwrap_or_default().to_owned()),
            Some(raw) if raw.is_null() || raw.as_str() == Some("") => "drivers-license".into(),
            Some(raw) => js::trim(&js::string(raw)).to_lowercase(),
        };
        if !ID_CARD_TYPES.contains(&id_type.as_str()) {
            return Err(Failure::new("ID type must be drivers-license, state-id, passport, national-id, or other."));
        }

        let mut meta = prev_meta;
        meta.insert("idType".into(), id_type.into());
        Self::apply(&mut meta, "holderName", clean_meta_text(either(card, fields, "holderName"), 120, "full name")?);
        Self::apply(&mut meta, "issuer", clean_meta_text(either(card, fields, "issuer"), 120, "issuing authority")?);
        Self::apply(&mut meta, "state", clean_meta_text(either(card, fields, "state"), 64, "state or province")?);
        Self::apply(&mut meta, "country", clean_meta_text(either(card, fields, "country"), 64, "country")?);
        Self::apply(&mut meta, "issueDate", clean_iso_date(either(card, fields, "issueDate"), "issue date")?);
        Self::apply(&mut meta, "expiryDate", clean_iso_date(either(card, fields, "expiryDate"), "expiry date")?);
        Self::apply(&mut meta, "dateOfBirth", clean_iso_date(either(card, fields, "dateOfBirth"), "date of birth")?);
        Self::apply(&mut meta, "address", clean_meta_text(either(card, fields, "address"), 300, "address")?);

        let from_value = value.is_string().then_some(value);
        let number = fields.get("number").filter(|raw| !raw.is_null()).or_else(|| card.get("number").filter(|raw| !raw.is_null())).or(from_value);
        let document = either(fields, card, "documentNumber");

        match number {
            Some(Value::String(text)) if !js::trim(text).is_empty() => {
                let clean = js::trim(text);
                if js::len(clean) > 120 {
                    return Err(Failure::new("Use up to 120 characters for the ID number."));
                }
                sealed.insert("number".into(), store.seal(&format!("{id}:field:number"), clean)?.into());
                entry.insert("secret".into(), store.seal(id, clean)?.into());
                match tail_last4(clean) {
                    Some(last4) => meta.insert("last4".into(), last4.into()),
                    None => meta.shift_remove("last4"),
                };
            }
            Some(raw) if !raw.is_null() && raw.as_str() != Some("") => return Err(Failure::new("That ID number can't be saved.")),
            _ => {
                if !json::truthy(sealed.at("number")) && !before.is_some_and(|before| json::truthy(before.at("secret"))) {
                    return Err(Failure::new("Enter the ID number to save."));
                }
            }
        }

        match document {
            None => {}
            Some(raw) if raw.is_null() || raw.as_str() == Some("") => {
                sealed.shift_remove("documentNumber");
            }
            Some(Value::String(text)) if !js::trim(text).is_empty() => {
                let clean = js::trim(text);
                if js::len(clean) > 120 {
                    return Err(Failure::new("Use up to 120 characters for the document number."));
                }
                sealed.insert("documentNumber".into(), store.seal(&format!("{id}:field:documentNumber"), clean)?.into());
            }
            Some(_) => return Err(Failure::new("That document number can't be saved.")),
        }

        entry.insert("idCard".into(), Value::Object(meta));
        entry.insert("sealedFields".into(), Value::Object(sealed));
        entry.shift_remove("card");
        Ok(())
    }

    /// Removes a saved credential.
    pub fn remove(&self, id: &str) -> Result<(), Failure> {
        {
            let mut store = self.store();
            Self::check_writable(&store)?;
            let (at, _) = Self::find_in(&store, id)?;
            let mut entries = store.entries.clone();
            entries.remove(at);
            store.commit(entries)?;
        }
        self.changed();
        Ok(())
    }

    // ── Direct password manager items ───────────────────────────────────────────────────────

    /// What a direct password manager credential id points at, without reading any secret value.
    /// Nothing for the ids of saved or linked credentials.
    pub async fn resolve_manager_item(&self, id: &str) -> Result<Option<ManagerItem>, Failure> {
        let Some(reference) = parse_manager_credential_id(id) else { return Ok(None) };
        if self.locked() {
            return Err(Failure::new(LOCKED));
        }
        let driver = self.driver(&reference.manager)?;
        let statuses = self.managers(false).await;
        let status = statuses.iter().find(|status| status.text("id") == Some(reference.manager.as_str()));
        if !status.is_some_and(is_ready) {
            let message = status.and_then(|status| status.filled("message")).map_or_else(|| format!("{} isn't ready right now.", driver.name()), str::to_owned);
            return Err(Failure::new(message));
        }
        let vaults = self.vaults(&reference.manager).await?;
        let vault = vaults
            .into_iter()
            .find(|vault| vault.text("id") == Some(reference.vault_id.as_str()))
            .ok_or_else(|| Failure::new("That vault isn't available to Botkins."))?;
        let detail = self.item(&reference.manager, &Value::from(reference.vault_id.as_str()), &Value::from(reference.item_id.as_str())).await?;
        let fields = detail.list("fields");
        let named = |name: &str| fields.iter().find(|field| field.text("id") == Some(name));
        let password_field = named("password")
            .or_else(|| fields.iter().find(|field| json::truthy(field.at("secret")) && !json::truthy(field.at("totp")) && field.text("id") != Some("totp")))
            .cloned();
        let username_field = named("username")
            .or_else(|| named("email"))
            .or_else(|| {
                fields.iter().find(|field| {
                    let label = if field.at("label").is_null() { String::new() } else { js::string(field.at("label")) };
                    !json::truthy(field.at("secret")) && ["username", "email", "login"].iter().any(|word| word.eq_ignore_ascii_case(js::trim(&label)))
                })
            })
            .cloned();
        let totp_field = fields.iter().find(|field| json::truthy(field.at("totp")) || field.text("id") == Some("totp")).cloned();
        Ok(Some(ManagerItem { reference, vault, detail, password_field, username_field, totp_field }))
    }

    /// Public facts of a saved, linked or direct password manager credential. Never a secret value.
    pub async fn resolve_entry(&self, id: &str) -> Result<Option<Value>, Failure> {
        if let Some(local) = self.list().into_iter().find(|item| item.text("id") == Some(id)) {
            return Ok(Some(local));
        }
        let Some(resolved) = self.resolve_manager_item(id).await? else { return Ok(None) };
        let urls = resolved.detail.list("urls");
        let title = resolved.detail.filled("title").unwrap_or("Untitled");
        let mut out = Map::new();
        out.insert("id".into(), id.into());
        out.insert("name".into(), title.into());
        out.insert("kind".into(), "login".into());
        out.insert("source".into(), resolved.reference.manager.as_str().into());
        out.insert("linked".into(), false.into());
        out.insert("reference".into(), describe(&[resolved.vault.at("name"), &Value::from(title)]).into());
        if let Some(first) = urls.first().filter(|url| json::truthy(url)) {
            out.insert("website".into(), first.clone());
        }
        if urls.len() > 1 {
            out.insert("aliases".into(), Value::Array(urls[1..].to_vec()));
        }
        if resolved.username_field.is_some() {
            out.insert("hasUsername".into(), true.into());
        }
        if resolved.totp_field.is_some() {
            out.insert("hasTotp".into(), true.into());
        }
        Ok(Some(Value::Object(out)))
    }

    /// The saved values to hide in what a tool prints: for the scrub in this process only. It never fails, and gives the same
    /// answer until something changes. While the store is being written, what was known before is given: who asks may have the
    /// workspace, and must not wait for a keychain.
    pub fn secrets_to_hide(&self) -> Arc<Hidden> {
        // The store first, then what is known of it, here and in `keep_hidden`.
        let store = match self.shared.store.try_lock() {
            Ok(store) => store,
            Err(_) => {
                let last = lock(&self.hiding).last();
                match last {
                    Some(last) => return last,
                    None => self.store(),
                }
            }
        };
        lock(&self.hiding).of(&store)
    }

    /// Remembers a value a password manager gave, so that a tool that prints it later has it hidden. In memory only.
    fn keep_hidden(&self, value: &Secret) {
        if lock(&self.hiding).keep(value) {
            self.changed();
        }
    }

    // ── Reading (on the computer only) ──────────────────────────────────────────────────────

    fn checked(value: Secret) -> Result<Secret, Failure> {
        if value.is_empty() {
            return Err(Failure::new("The value is empty."));
        }
        if value.len() > MAX_READ {
            return Err(Failure::new("The value is too long to use."));
        }
        Ok(value)
    }

    async fn read_manager(&self, resolved: &ManagerItem, field: &Value, totp: bool) -> Result<Secret, Failure> {
        let driver = self.driver(&resolved.reference.manager)?;
        let mut request = Map::new();
        request.insert("vaultId".into(), resolved.reference.vault_id.as_str().into());
        request.insert("itemId".into(), resolved.reference.item_id.as_str().into());
        request.insert("fieldId".into(), field.at("id").clone());
        if totp {
            request.insert("totp".into(), true.into());
        }
        guard(driver, driver.read(&Value::Object(request)).await)
    }

    /// The value of a credential, read now. Only the host's own code calls this; no answer to a phone holds it.
    pub async fn read(&self, id: &str) -> Result<Secret, Failure> {
        if parse_manager_credential_id(id).is_some() {
            let Some(resolved) = self.resolve_manager_item(id).await? else { return Err(gone()) };
            let Some(field) = resolved.password_field.as_ref() else { return Err(Failure::new("That credential does not have a secret field.")) };
            let value = Self::checked(self.read_manager(&resolved, field, false).await?)?;
            self.keep_hidden(&value);
            return Ok(value);
        }
        let entry = self.find(id)?;
        let value = if entry.text("source") == Some("vault") {
            let store = self.store();
            match entry.at("sealedFields").text("number").filter(|cipher| !cipher.is_empty()) {
                Some(cipher) => store.open(entry.text("id").unwrap_or_default(), Some(cipher), ":field:number")?,
                None => store.open(entry.text("id").unwrap_or_default(), entry.text("secret"), "")?,
            }
        } else {
            let driver = self.driver(entry.text("source").unwrap_or_default())?;
            let request = if entry.at("ref").is_null() { Value::Object(Map::new()) } else { entry.at("ref").clone() };
            driver.read(&request).await?
        };
        let value = Self::checked(value)?;
        if entry.text("source") != Some("vault") && !json::truthy(entry.at("ref").at("totp")) {
            self.keep_hidden(&value);
        }
        Ok(value)
    }

    /// Open exactly the saved Wallet entry approved by the person. A save or lock cannot
    /// intervene between checking the revision and reading the field.
    pub fn approved_card_field(&self, id: &str, updated_at: f64, field: &str) -> Result<Secret, Failure> {
        let store = self.store();
        let entry = store.entries.iter().find(|entry| entry.text("id") == Some(id)).ok_or_else(gone)?;
        if entry.text("source") != Some("vault") || entry.text("kind") != Some("payment-card") || entry.at("updatedAt").as_f64() != Some(updated_at) {
            return Err(Failure::new("Wallet card changed."));
        }
        let fields = entry.at("sealedFields");
        let (cipher, suffix) = match field {
            "number" => match fields.filled("number") {
                Some(number) => (Some(number), ":field:number"),
                None => (entry.text("secret"), ""),
            },
            "cvv" => (fields.filled("cvv"), ":field:cvv"),
            _ => return Err(Failure::new("That Wallet card field isn't available.")),
        };
        Self::checked(store.open(id, cipher, suffix)?)
    }

    /// One logical field of a credential, read on the computer (a card's fields, a username, a
    /// one-time code), never sent to a phone.
    pub async fn read_field(&self, id: &str, field: &Value) -> Result<Secret, Failure> {
        let key = js::trim(&if field.is_null() { "value".to_owned() } else { js::string(field) }).to_owned();
        if key.is_empty() || key == "value" {
            return self.read(id).await;
        }
        if key == "totp" {
            return Ok(Secret::new(self.read_totp(id, None).await?.code));
        }
        let unavailable = || Failure::new(format!("Field \"{key}\" is not available on this credential."));
        if parse_manager_credential_id(id).is_some() {
            if key != "username" {
                return Err(unavailable());
            }
            let Some(resolved) = self.resolve_manager_item(id).await? else { return Err(gone()) };
            let Some(field) = resolved.username_field.as_ref() else { return Err(Failure::new("That credential does not have a username saved.")) };
            return Self::checked(self.read_manager(&resolved, field, false).await?);
        }
        let entry = self.find(id)?;
        if key == "username" {
            if !json::truthy(entry.at("username")) {
                return Err(Failure::new("That credential does not have a username saved."));
            }
            return Ok(Secret::new(js::string(entry.at("username"))));
        }
        let sealed = |name: &str, suffix: &str| -> Result<Secret, Failure> {
            self.store().open(entry.text("id").unwrap_or_default(), entry.at("sealedFields").text(name), suffix)
        };
        let meta_text = |meta: &Value, name: &str, missing: String| -> Result<Secret, Failure> {
            meta.at(name).as_str().filter(|text| !text.is_empty()).map(Secret::new).ok_or_else(|| Failure::new(missing))
        };
        match entry.text("kind") {
            Some("payment-card") => {
                let meta = entry.at("card");
                match key.as_str() {
                    "number" if json::truthy(entry.at("sealedFields").at("number")) => sealed("number", ":field:number"),
                    "number" => self.read(id).await,
                    "cvv" | "pin" => {
                        if !json::truthy(entry.at("sealedFields").at(&key)) {
                            return Err(Failure::new(format!("That payment card does not have a {} saved.", key.to_uppercase())));
                        }
                        sealed(&key, &format!(":field:{key}"))
                    }
                    "expiry" => {
                        let (month, year) = (meta.at("expiryMonth"), meta.at("expiryYear"));
                        if !json::truthy(month) || !json::truthy(year) {
                            return Err(Failure::new("That payment card does not have an expiry date saved."));
                        }
                        Ok(Secret::new(format!("{}/{}", js::string(month), js::tail(&js::string(year), 2))))
                    }
                    "expiryYearShort" => {
                        if !json::truthy(meta.at("expiryYear")) {
                            return Err(Failure::new("That payment card does not have an expiry year saved."));
                        }
                        Ok(Secret::new(js::tail(&js::string(meta.at("expiryYear")), 2)))
                    }
                    name if PAYMENT_CARD_FIELDS.meta.contains(&name) => meta_text(meta, name, format!("That payment card does not have \"{name}\" saved.")),
                    _ => Err(Failure::new(format!("Unknown payment card field \"{key}\"."))),
                }
            }
            Some("id-card") => {
                let meta = entry.at("idCard");
                match key.as_str() {
                    "number" if json::truthy(entry.at("sealedFields").at("number")) => sealed("number", ":field:number"),
                    "number" => self.read(id).await,
                    "documentNumber" => {
                        if !json::truthy(entry.at("sealedFields").at("documentNumber")) {
                            return Err(Failure::new("That ID card does not have a document number saved."));
                        }
                        sealed("documentNumber", ":field:documentNumber")
                    }
                    name if ID_CARD_FIELDS.meta.contains(&name) => meta_text(meta, name, format!("That ID card does not have \"{name}\" saved.")),
                    _ => Err(Failure::new(format!("Unknown ID card field \"{key}\"."))),
                }
            }
            _ => Err(unavailable()),
        }
    }

    /// A live one-time code for a saved, linked or direct password manager credential. `now` is the
    /// time the code is for (now when none).
    pub async fn read_totp(&self, id: &str, now: Option<i64>) -> Result<Totp, Failure> {
        let now = now.unwrap_or_else(|| self.now());
        let code = |raw: Secret, passthrough: bool| generate_totp(raw.expose(), now, passthrough).map_err(|error| Failure::plain(error.message()));
        if parse_manager_credential_id(id).is_some() {
            let Some(resolved) = self.resolve_manager_item(id).await? else { return Err(gone()) };
            let Some(field) = resolved.totp_field.as_ref() else { return Err(Failure::new("That credential does not have a TOTP secret.")) };
            let raw = self.read_manager(&resolved, field, true).await?;
            if !is_one_time_code(raw.expose()) {
                self.keep_hidden(&raw);
            }
            return code(raw, true);
        }
        let entry = self.find(id)?;
        if entry.text("source") == Some("vault") {
            let entry_id = entry.text("id").unwrap_or_default();
            let secret = if json::truthy(entry.at("totpSecret")) {
                Some(self.store().open(entry_id, entry.text("totpSecret"), ":totp")?)
            } else if entry.text("kind") == Some("totp") {
                Some(self.store().open(entry_id, entry.text("secret"), "")?)
            } else {
                None
            };
            let Some(secret) = secret.filter(|secret| !secret.is_empty()) else { return Err(Failure::new("That credential does not have a TOTP secret.")) };
            return code(secret, false);
        }
        let driver = self.driver(entry.text("source").unwrap_or_default())?;
        let mut request = entry.at("ref").as_object().cloned().unwrap_or_default();
        request.insert("totp".into(), true.into());
        let raw = driver.read(&Value::Object(request)).await?;
        if !is_one_time_code(raw.expose()) {
            self.keep_hidden(&raw);
        }
        code(raw, true)
    }

    /// Whether a credential can be read right now. The value is dropped.
    pub async fn check(&self, id: &str) -> Value {
        match self.read(id).await {
            Ok(_) => json!({ "ok": true }),
            Err(error) => json!({ "ok": false, "message": reason(&error) }),
        }
    }

    // ── Finding ─────────────────────────────────────────────────────────────────────────────

    fn clean(input: &Value, key: &str) -> String {
        let value = input.at(key);
        js::trim(&if value.is_null() { String::new() } else { js::string(value) }).to_owned()
    }

    /// Metadata of the places a manager's vaults hold items: the first ten vaults of each ready
    /// manager, and their items for `query`.
    async fn ready_items(&self, status: &Value, query: &str) -> Vec<(Value, Vec<Value>)> {
        let Some(driver) = status.text("id").and_then(|id| self.drivers.iter().find(|driver| driver.id() == id)) else { return Vec::new() };
        let Ok(vaults) = guard(driver, driver.vaults().await) else { return Vec::new() };
        let mut found = Vec::new();
        for vault in vaults.into_iter().take(10) {
            let Ok(items) = guard(driver, driver.items(vault.at("id"), &Value::from(query)).await) else { continue };
            found.push((vault, items));
        }
        found
    }

    /// One unified resolver across the vault, linked manager entries and, when asked, the ready
    /// password managers. Matches by registrable domain, saved URL aliases and query text. Returns
    /// facts only, never a secret value.
    pub async fn find_for_site(&self, input: &Value) -> Vec<Value> {
        let url = Self::clean(input, "url");
        let query = Self::clean(input, "query").to_lowercase();
        let kind = Self::clean(input, "kind").to_lowercase();
        let include_managers = json::truthy(input.at("includeManagers"));
        let mut results: Vec<(i64, Value)> = Vec::new();
        let entries = self.store().entries.clone();

        for entry in &entries {
            if !kind.is_empty() && entry.text("kind") != Some(kind.as_str()) {
                continue;
            }
            let aliases = entry.at("aliases").as_array().map(Vec::as_slice).unwrap_or_default();
            let sites: Vec<Value> = std::iter::once(entry.at("website")).chain(aliases).filter(|site| json::truthy(site)).cloned().collect();
            let site_score = if url.is_empty() { 0 } else { i64::from(site_match_score(&url, &Value::Array(sites))) };
            let (card, id_card) = (entry.at("card"), entry.at("idCard"));
            let mut parts = vec![entry.at("name"), entry.at("kind"), entry.at("username"), entry.at("website")];
            parts.extend(aliases);
            parts.extend([
                entry.at("reference"),
                entry.at("notes"),
                card.at("brand"),
                card.at("cardType"),
                card.at("cardholderName"),
                card.at("last4"),
                id_card.at("idType"),
                id_card.at("holderName"),
                id_card.at("issuer"),
                id_card.at("state"),
                id_card.at("country"),
                id_card.at("last4"),
            ]);
            let query_hit = !query.is_empty() && haystack(&parts).contains(&query);
            let skip = match (url.is_empty(), query.is_empty()) {
                (false, false) => site_score == 0 && !query_hit,
                (false, true) => site_score == 0,
                (true, false) => !query_hit,
                (true, true) => false,
            };
            if skip {
                continue;
            }
            let mut out = Map::new();
            copy_defined(&mut out, entry, &["id", "name", "kind", "source"]);
            out.insert("linked".into(), (entry.text("source") != Some("vault")).into());
            if json::truthy(entry.at("copied")) {
                out.insert("copied".into(), true.into());
                if entry.has("copiedFrom") {
                    out.insert("copiedFrom".into(), entry.at("copiedFrom").clone());
                }
            }
            for key in ["username", "website"] {
                if json::truthy(entry.at(key)) {
                    out.insert(key.into(), entry.at(key).clone());
                }
            }
            if !entry.list("aliases").is_empty() {
                out.insert("aliases".into(), entry.at("aliases").clone());
            }
            if json::truthy(entry.at("reference")) {
                out.insert("reference".into(), entry.at("reference").clone());
            }
            if has_totp(entry) {
                out.insert("hasTotp".into(), true.into());
            }
            if json::truthy(card) {
                out.insert("card".into(), card.clone());
            }
            if json::truthy(id_card) {
                out.insert("idCard".into(), id_card.clone());
            }
            if structured(entry.text("kind").unwrap_or_default()) {
                out.insert("fields".into(), available_fields_of(entry).into_iter().map(Value::from).collect::<Vec<_>>().into());
            }
            results.push((site_score * 10 + if query_hit { 3 } else { 0 }, Value::Object(out)));
        }

        if include_managers && !structured(&kind) && (!url.is_empty() || !query.is_empty()) {
            let linked: Vec<String> = entries.iter().filter_map(Self::linked_key).collect();
            for status in self.managers(false).await.iter().filter(|status| is_ready(status)) {
                for (vault, items) in self.ready_items(status, "").await {
                    for item in items {
                        let urls = item.list("urls");
                        let site_score = if url.is_empty() { 0 } else { i64::from(site_match_score(&url, item.at("urls"))) };
                        let query_hit = !query.is_empty()
                            && haystack(&[item.at("title"), item.at("subtitle")].into_iter().chain(urls).collect::<Vec<_>>()).contains(&query);
                        if (!url.is_empty() && site_score == 0 && !query_hit) || (url.is_empty() && !query.is_empty() && !query_hit) {
                            continue;
                        }
                        let (manager, vault_id, item_id) = (status.at("id"), vault.at("id"), item.at("id"));
                        if linked.contains(&format!("{}:{}:{}", js::string(manager), js::string(vault_id), js::string(item_id))) {
                            continue;
                        }
                        let Some(direct) = [manager, vault_id, item_id]
                            .iter()
                            .map(|part| part.as_str())
                            .collect::<Option<Vec<_>>>()
                            .and_then(|parts| make_manager_credential_id(parts[0], parts[1], parts[2]).ok())
                        else {
                            continue;
                        };
                        let mut out = Map::new();
                        out.insert("id".into(), direct.into());
                        out.insert("name".into(), item.at("title").clone());
                        out.insert("kind".into(), "login".into());
                        out.insert("source".into(), manager.clone());
                        out.insert("linked".into(), false.into());
                        if json::truthy(item.at("subtitle")) {
                            out.insert("username".into(), item.at("subtitle").clone());
                        }
                        if let Some(first) = urls.first().filter(|first| json::truthy(first)) {
                            out.insert("website".into(), first.clone());
                        }
                        if urls.len() > 1 {
                            out.insert("aliases".into(), Value::Array(urls[1..].to_vec()));
                        }
                        out.insert("reference".into(), describe(&[vault.at("name"), item.at("title")]).into());
                        out.insert("managerRef".into(), json!({ "manager": manager, "vaultId": vault_id, "itemId": item_id }));
                        results.push((site_score * 10 + if query_hit { 2 } else { 0 } - 1, Value::Object(out)));
                    }
                }
            }
        }

        results.sort_by(|(a, left), (b, right)| b.cmp(a).then_with(|| locale_compare(&js::string(left.at("name")), &js::string(right.at("name")))));
        results.into_iter().map(|(_, entry)| entry).collect()
    }

    /// `manager:vault:item` of an entry that points into a password manager.
    fn linked_key(entry: &Value) -> Option<String> {
        let reference = entry.at("ref");
        let parts = ["manager", "vaultId", "itemId"].map(|key| reference.at(key));
        parts.iter().all(|part| json::truthy(part)).then(|| parts.iter().map(|part| js::string(part)).collect::<Vec<_>>().join(":"))
    }

    /// The searchable list for the Workflow "Use Credentials" picker: all saved entries plus the
    /// live items of every ready password manager, with the managers' states so a locked one can be
    /// unlocked there. Never secrets.
    pub async fn workflow_choices(&self, input: &Value) -> Value {
        let query = Self::clean(input, "query").to_lowercase();
        let refresh = input.at("refresh") == &Value::Bool(true);
        let (entries, locked) = {
            let store = self.store();
            (store.entries.clone(), store.locked.is_some())
        };
        let mut items: Vec<Value> = Vec::new();
        let mut linked: Vec<String> = Vec::new();

        for entry in &entries {
            linked.extend(Self::linked_key(entry));
            if !query.is_empty() {
                let (card, id_card) = (entry.at("card"), entry.at("idCard"));
                let mut parts = vec![entry.at("name"), entry.at("kind"), entry.at("source"), entry.at("username"), entry.at("website")];
                parts.extend(entry.at("aliases").as_array().map(Vec::as_slice).unwrap_or_default());
                parts.extend([entry.at("reference"), entry.at("notes"), card.at("brand"), card.at("last4"), id_card.at("idType"), id_card.at("last4")]);
                if !haystack(&parts).contains(&query) {
                    continue;
                }
            }
            let mut out = Map::new();
            copy_defined(&mut out, entry, &["id", "name", "kind", "source"]);
            out.insert("linked".into(), (entry.text("source") != Some("vault")).into());
            for key in ["username", "website", "reference"] {
                if json::truthy(entry.at(key)) {
                    out.insert(key.into(), entry.at(key).clone());
                }
            }
            if has_totp(entry) {
                out.insert("hasTotp".into(), true.into());
            }
            items.push(Value::Object(out));
        }

        let statuses = self.managers(refresh).await;
        for status in statuses.iter().filter(|status| is_ready(status)) {
            for (vault, found) in self.ready_items(status, &query).await {
                for item in found {
                    let (manager, vault_id, item_id) = (status.at("id"), vault.at("id"), item.at("id"));
                    if linked.contains(&format!("{}:{}:{}", js::string(manager), js::string(vault_id), js::string(item_id))) {
                        continue;
                    }
                    if !query.is_empty() {
                        let mut parts = vec![item.at("title"), item.at("subtitle"), vault.at("name"), status.at("name")];
                        parts.extend(item.list("urls"));
                        if !haystack(&parts).contains(&query) {
                            continue;
                        }
                    }
                    let Some(direct) = [manager, vault_id, item_id]
                        .iter()
                        .map(|part| part.as_str())
                        .collect::<Option<Vec<_>>>()
                        .and_then(|parts| make_manager_credential_id(parts[0], parts[1], parts[2]).ok())
                    else {
                        continue;
                    };
                    let mut out = Map::new();
                    out.insert("id".into(), direct.into());
                    out.insert("name".into(), item.at("title").clone());
                    out.insert("kind".into(), "login".into());
                    out.insert("source".into(), manager.clone());
                    out.insert("linked".into(), false.into());
                    if json::truthy(item.at("subtitle")) {
                        out.insert("username".into(), item.at("subtitle").clone());
                    }
                    if let Some(first) = item.list("urls").first().filter(|first| json::truthy(first)) {
                        out.insert("website".into(), first.clone());
                    }
                    out.insert("reference".into(), describe(&[vault.at("name"), item.at("title")]).into());
                    items.push(Value::Object(out));
                }
            }
        }

        let in_vault = |item: &Value| item.text("source") == Some("vault");
        items.sort_by(|a, b| in_vault(b).cmp(&in_vault(a)).then_with(|| locale_compare(&js::string(a.at("name")), &js::string(b.at("name")))));
        json!({ "locked": locked, "items": items, "managers": statuses })
    }

    // ── Using ───────────────────────────────────────────────────────────────────────────────

    /// Fills in the references of a call. Only the places listed in `places` may hold one; a
    /// reference anywhere else, in this call or any other, stops the call with "A credential can't
    /// be used there." and is never passed on. A value that can't be read stops it too. Returns the
    /// arguments with the values in (a copy), and every value put in, to be kept out of the answer.
    pub async fn resolve(&self, method: &str, args: &Value) -> Result<Resolved, Failure> {
        let mut slots: Vec<(refs::Path, &Value, bool)> = Vec::new();
        let mut allowed: Vec<usize> = Vec::new();
        for (path, prefix) in places(method, args) {
            let Some(reference) = at(args, &path) else { continue };
            if !claims_ref(reference) {
                continue;
            }
            if !is_ref(reference) {
                return Err(Failure::new(NOT_THERE));
            }
            allowed.push(std::ptr::from_ref(reference) as usize);
            slots.push((path, reference, prefix));
        }
        fn walk(value: &Value, depth: usize, allowed: &[usize]) -> Result<(), Failure> {
            if depth > MAX_DEPTH {
                return Err(Failure::new("That call is nested too deeply."));
            }
            if claims_ref(value) && !allowed.contains(&(std::ptr::from_ref(value) as usize)) {
                return Err(Failure::new(NOT_THERE));
            }
            match value {
                Value::Array(items) => items.iter().try_for_each(|inner| walk(inner, depth + 1, allowed)),
                Value::Object(fields) => js_keys(fields).into_iter().try_for_each(|key| walk(&fields[key.as_str()], depth + 1, allowed)),
                _ => Ok(()),
            }
        }
        walk(args, 0, &allowed)?;
        if slots.is_empty() {
            return Ok(Resolved { args: args.clone(), secrets: Vec::new() });
        }
        let mut values: Vec<(String, Secret)> = Vec::new();
        for (_, reference, _) in &slots {
            let (id, field) = (reference.text("$credential").unwrap_or_default(), reference.text("field").unwrap_or_default());
            let cache_key = format!("{id}\0{field}");
            if values.iter().any(|(key, _)| *key == cache_key) {
                continue;
            }
            let read = if field.is_empty() { self.read(id).await } else { self.read_field(id, &Value::from(field)).await };
            match read {
                Ok(value) => values.push((cache_key, value)),
                Err(error) => return Err(Failure::new(format!("That credential can't be read right now: {}", reason(&error)))),
            }
        }
        let mut next = args.clone();
        let mut secrets: Vec<Secret> = Vec::new();
        for (path, reference, prefix) in &slots {
            let cache_key = format!("{}\0{}", reference.text("$credential").unwrap_or_default(), reference.text("field").unwrap_or_default());
            let Some((_, raw)) = values.iter().find(|(key, _)| *key == cache_key) else { continue };
            let value = filled(prefix.then(|| reference.text("prefix")).flatten(), raw.expose());
            put_at(&mut next, path, Value::String(value.clone()));
            for text in [raw.expose().to_owned(), value] {
                if !secrets.iter().any(|have| have.expose() == text) {
                    secrets.push(Secret::new(text));
                }
            }
        }
        Ok(Resolved { args: next, secrets })
    }

    // ── Password managers ───────────────────────────────────────────────────────────────────

    fn driver(&self, id: &str) -> Result<&Driver, Failure> {
        self.drivers.iter().find(|driver| driver.id() == id).ok_or_else(|| Failure::new("That password manager isn't supported."))
    }

    fn driver_of(&self, id: &Value) -> Result<&Driver, Failure> {
        self.driver(id.as_str().unwrap_or_default())
    }

    /// The state of every password manager. Answers up to ten seconds old are reused, except for
    /// Proton Pass, which is asked every time.
    pub async fn managers(&self, refresh: bool) -> Vec<Value> {
        let [one_password, bitwarden, proton] = self.drivers.as_slice() else { return Vec::new() };
        let cached = if refresh { None } else { lock(&self.statuses).as_ref().filter(|(at, _)| self.now() - at < STATUS_TTL).map(|(_, list)| list.clone()) };
        match cached {
            Some(mut list) => {
                list.push(proton.status().await);
                list
            }
            None => {
                let (first, second, last) = tokio::join!(one_password.status(), bitwarden.status(), proton.status());
                let mut list = vec![first, second];
                *lock(&self.statuses) = Some((self.now(), list.clone()));
                list.push(last);
                list
            }
        }
    }

    fn forget_statuses(&self) {
        *lock(&self.statuses) = None;
    }

    /// Unlocks a manager with its master password, and returns its state.
    pub async fn unlock(&self, manager: &str, password: &Secret) -> Result<Value, Failure> {
        let driver = self.driver(manager)?;
        if !driver.can_unlock() {
            return Err(Failure::new(format!("Unlock {} on your computer.", driver.name())));
        }
        if password.is_empty() || password.len() > 1024 {
            return Err(Failure::new("Enter the master password."));
        }
        if let Some(answer) = driver.unlock(password.expose()).await {
            guard(driver, answer)?;
        }
        self.forget_statuses();
        Ok(driver.status().await)
    }

    /// Locks a manager, and returns its state.
    pub async fn lock(&self, manager: &str) -> Result<Value, Failure> {
        let driver = self.driver(manager)?;
        if !driver.can_unlock() {
            return Err(Failure::new(format!("Lock {} on your computer.", driver.name())));
        }
        driver.lock().await;
        self.forget_statuses();
        Ok(driver.status().await)
    }

    pub async fn vaults(&self, manager: &str) -> Result<Vec<Value>, Failure> {
        let driver = self.driver(manager)?;
        guard(driver, driver.vaults().await)
    }

    pub async fn items(&self, manager: &str, vault_id: &Value, query: &Value) -> Result<Vec<Value>, Failure> {
        let driver = self.driver(manager)?;
        guard(driver, driver.items(vault_id, query).await)
    }

    pub async fn item(&self, manager: &str, vault_id: &Value, item_id: &Value) -> Result<Value, Failure> {
        let driver = self.driver(manager)?;
        guard(driver, driver.item(vault_id, item_id).await)
    }

    /// What `link` and `copy_from_manager` share: the checks of what was sent, and the place asked for.
    async fn picked(&self, input: &Value) -> Result<(&Driver, String, Value, Value, Value), Failure> {
        self.writable()?;
        // What was sent is checked before anything of it is read.
        let Some(fields) = input.as_object() else { return Err(Failure::new("That field isn't valid.")) };
        let driver = self.driver_of(input.at("manager"))?;
        let name = fields.get("name").and_then(Value::as_str).map(js::trim).unwrap_or_default();
        if name.is_empty() || js::len(name) > 80 {
            return Err(Failure::new("Give the credential a name of up to 80 characters."));
        }
        if self.store().entries.len() >= MAX_ENTRIES {
            return Err(Failure::new("Too many saved credentials. Remove one first."));
        }
        if !fields.get("fieldId").and_then(Value::as_str).is_some_and(|field| !field.is_empty() && js::len(field) <= 200) {
            return Err(Failure::new("That field isn't valid."));
        }
        let (vault_id, item_id, field_id) = (input.at("vaultId").clone(), input.at("itemId").clone(), input.at("fieldId").clone());
        Ok((driver, name.to_owned(), vault_id, item_id, field_id))
    }

    /// Looks the place up in the manager: proves it exists and gives the text the phone shows.
    async fn looked_up(&self, driver: &Driver, vault_id: &Value, item_id: &Value, field_id: &Value) -> Result<(Value, Value, Value), Failure> {
        let vaults = guard(driver, driver.vaults().await)?;
        let vault = vaults.into_iter().find(|vault| vault.at("id") == vault_id).ok_or_else(|| Failure::new("That vault isn't there."))?;
        let item = guard(driver, driver.item(vault_id, item_id).await)?;
        let field =
            item.list("fields").iter().find(|field| field.at("id") == field_id).cloned().ok_or_else(|| Failure::new("That field isn't on the item."))?;
        Ok((vault, item, field))
    }

    /// The website, username and aliases a linked or copied entry starts with.
    fn from_item(input: &Value, item: &Value, entry: &mut Map) -> Result<(), Failure> {
        let none = Map::new();
        let fields = input.as_object().unwrap_or(&none);
        let urls = item.list("urls");
        let website = optional(fields, "website", urls.first(), 300, "website")?;
        let username = optional(fields, "username", None, 200, "username")?;
        let aliases: Vec<Value> = match fields.get("aliases") {
            Some(aliases) => clean_aliases(aliases),
            None if urls.len() > 1 => urls[1..].to_vec(),
            None => Vec::new(),
        };
        for (key, value) in [("username", username), ("website", website)] {
            if let Some(value) = value.filter(json::truthy) {
                entry.insert(key.into(), value);
            }
        }
        if !aliases.is_empty() {
            entry.insert("aliases".into(), Value::Array(aliases));
        }
        Ok(())
    }

    /// Saves a field of a password manager item as a credential. Only its place is kept, never its value.
    pub async fn link(&self, input: &Value) -> Result<String, Failure> {
        let (driver, name, vault_id, item_id, field_id) = self.picked(input).await?;
        let kind = input.text("kind").filter(|kind| KINDS.contains(kind)).unwrap_or("api-key");
        let (vault, item, field) = self.looked_up(driver, &vault_id, &item_id, &field_id).await?;
        let is_totp = json::truthy(field.at("totp")) || field_id.as_str() == Some("totp");
        let now = self.now();
        let id = new_id();
        let mut entry = Map::new();
        entry.insert("id".into(), id.clone().into());
        entry.insert("name".into(), name.into());
        entry.insert("kind".into(), if is_totp { "totp" } else { kind }.into());
        entry.insert("source".into(), driver.id().into());
        // The order of a linked entry's fields: the optional ones come before the reference.
        let mut optional_fields = Map::new();
        Self::from_item(input, &item, &mut optional_fields)?;
        entry.extend(optional_fields);
        entry.insert("reference".into(), describe(&[vault.at("name"), item.at("title"), field.at("label")]).into());
        let mut place = Map::new();
        place.insert("manager".into(), driver.id().into());
        place.insert("vaultId".into(), vault_id);
        place.insert("itemId".into(), item_id);
        place.insert("fieldId".into(), field_id);
        if is_totp {
            place.insert("totp".into(), true.into());
        }
        entry.insert("ref".into(), Value::Object(place));
        entry.insert("createdAt".into(), now.into());
        entry.insert("updatedAt".into(), now.into());
        self.append(entry)?;
        Ok(id)
    }

    fn append(&self, entry: Map) -> Result<(), Failure> {
        {
            let mut store = self.store();
            let mut entries = store.entries.clone();
            entries.push(Value::Object(entry));
            store.commit(entries)?;
        }
        self.changed();
        Ok(())
    }

    /// Explicitly copies a field of a password manager item into the encrypted vault. Linking
    /// (`link`) is preferred so values stay in the source manager; a copy is marked `copied: true`
    /// with `copiedFrom`.
    pub async fn copy_from_manager(&self, input: &Value) -> Result<String, Failure> {
        let (driver, name, vault_id, item_id, field_id) = self.picked(input).await?;
        let (vault, item, field) = self.looked_up(driver, &vault_id, &item_id, &field_id).await?;
        let mut request = Map::new();
        request.insert("vaultId".into(), vault_id);
        request.insert("itemId".into(), item_id);
        request.insert("fieldId".into(), field_id);
        let raw = guard(driver, driver.read(&Value::Object(request)).await)?;
        if raw.is_empty() || raw.len() > MAX_VALUE {
            return Err(Failure::new("That value can't be copied."));
        }
        let kind = input.text("kind").filter(|kind| KINDS.contains(kind)).unwrap_or(if json::truthy(field.at("totp")) { "totp" } else { "login" });
        let id = new_id();
        let now = self.now();
        let mut entry = Map::new();
        entry.insert("id".into(), id.clone().into());
        entry.insert("name".into(), name.into());
        entry.insert("kind".into(), kind.into());
        entry.insert("source".into(), "vault".into());
        entry.insert("copied".into(), true.into());
        entry.insert("copiedFrom".into(), driver.id().into());
        let mut optional_fields = Map::new();
        Self::from_item(input, &item, &mut optional_fields)?;
        entry.extend(optional_fields);
        entry.insert("reference".into(), describe(&[vault.at("name"), item.at("title"), field.at("label")]).into());
        entry.insert("secret".into(), self.store().seal(&id, raw.expose())?.into());
        entry.insert("createdAt".into(), now.into());
        entry.insert("updatedAt".into(), now.into());
        self.append(entry)?;
        Ok(id)
    }
}
