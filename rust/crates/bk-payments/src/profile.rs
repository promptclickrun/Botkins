//! The wallet profile: the owner's checkout contact and address book, kept on this computer only
//! (`wallet-profile.mjs`).
//!
//! It is one sealed entry in the host vault, `wallet-profile`, holding `{ version, revision, contact,
//! addresses, defaultAddressId }`. The owner handlers return and take the whole profile. A bot gets
//! the summary, which says what is on file without any contact or location value. A save is checked
//! against the revision the caller last read, so two windows can't quietly overwrite each other, and
//! no message repeats what was entered.

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Error, Json, JsonMut, Map, Value, js, json, uuid};
use bk_core::Vault;
use regex::Regex;

use crate::util::{keys, safe_int};

const ENTRY_ID: &str = "wallet-profile";
const VERSION: i64 = 1;
const MAX_ADDRESSES: usize = 25;

const CONTACT_LIMITS: [(&str, usize); 3] = [("name", 100), ("email", 254), ("phone", 32)];
const ADDRESS_LIMITS: [(&str, usize); 8] =
    [("label", 40), ("name", 100), ("line1", 120), ("line2", 120), ("city", 80), ("region", 80), ("postalCode", 16), ("country", 2)];
const ADDRESS_REQUIRED: [&str; 4] = ["name", "line1", "city", "country"];

/// ISO 3166-1 alpha-2 assigned codes, the set the app's form accepts.
const COUNTRIES: &str = "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ \
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR \
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP \
KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT \
MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW \
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ \
UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW";

/// What JavaScript's `\s` is.
const SPACE: &str = r"\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

static EMAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^[^{SPACE}@]+@[^{SPACE}@.]+(\.[^{SPACE}@.]+)+$")).expect("a fixed pattern"));
static PHONE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^\+?[0-9{SPACE}().-]+$")).expect("a fixed pattern"));
static POSTAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9 -]*[A-Za-z0-9])?$").expect("a fixed pattern"));

/// A refused read or save. The code is one of `vault_unavailable`, `vault_locked`,
/// `profile_unreadable`, `revision_conflict` or `invalid_profile`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProfileError {
    pub code: &'static str,
    pub message: String,
    /// The revision the profile is at now, with `revision_conflict`.
    pub revision: Option<i64>,
}

impl From<ProfileError> for Error {
    fn from(error: ProfileError) -> Self {
        Error::coded(error.code, error.message)
    }
}

type Done<T> = std::result::Result<T, ProfileError>;

fn refused(code: &'static str, message: impl Into<String>) -> ProfileError {
    ProfileError { code, message: message.into(), revision: None }
}

fn invalid<T>(message: impl Into<String>) -> Done<T> {
    Err(refused("invalid_profile", message))
}

fn empty() -> Value {
    json!({"revision": 0, "contact": {"name": "", "email": "", "phone": ""}, "addresses": [], "defaultAddressId": null})
}

/// The vault, or the refusal that says why there isn't one.
fn open(vault: Option<&dyn Vault>) -> Done<&dyn Vault> {
    let Some(vault) = vault else { return Err(refused("vault_unavailable", "The credential vault isn't available, so the wallet profile can't be opened.")) };
    if vault.is_locked() {
        return Err(refused(
            "vault_locked",
            "Botkins can't open its credential vault on this computer, so the wallet profile is unavailable. Reset the vault in Settings › Credential Vault to start again.",
        ));
    }
    Ok(vault)
}

fn stored_text(value: &Value, max: usize) -> Value {
    Value::from(value.as_str().map(|text| js::head(text, max)).unwrap_or(""))
}

/// The saved profile, read tolerantly: unknown fields are dropped and a default that no longer
/// matches falls back to the first address. Only an entry that can't be parsed is refused, so a save
/// never overwrites data that is there but unreadable.
fn load(vault: &dyn Vault) -> Done<Value> {
    let Some(raw) = vault.get(ENTRY_ID) else { return Ok(empty()) };
    let saved = serde_json::from_str::<Value>(&raw).ok().filter(Value::is_object);
    let Some(revision) = saved.as_ref().and_then(|saved| safe_int(saved.at("revision"))).filter(|revision| *revision >= 1) else {
        return Err(refused("profile_unreadable", "The saved wallet profile can't be read. Remove it in Settings › Credential Vault to start again."));
    };
    let saved = saved.unwrap_or(Value::Null);
    let contact = saved.at("contact");
    let mut seen = HashSet::new();
    let mut addresses = Vec::new();
    for row in saved.list("addresses") {
        let Some(id) = row.text("id").filter(|id| row.is_object() && !id.is_empty() && !seen.contains(*id)) else { continue };
        seen.insert(id.to_owned());
        let mut address = Map::new();
        address.put("id", id);
        for (key, max) in ADDRESS_LIMITS {
            address.put(key, stored_text(row.at(key), max));
        }
        addresses.push(Value::Object(address));
    }
    let default = saved
        .text("defaultAddressId")
        .filter(|id| seen.contains(*id))
        .map(Value::from)
        .or_else(|| addresses.first().map(|first| first.at("id").clone()))
        .unwrap_or(Value::Null);
    let mut book = Map::new();
    for (key, max) in CONTACT_LIMITS {
        book.put(key, stored_text(contact.at(key), max));
    }
    Ok(json!({"revision": revision, "contact": Value::Object(book), "addresses": addresses, "defaultAddressId": default}))
}

fn only_keys(value: &Value, allowed: &[&str], what: &str) -> Done<()> {
    let Some(map) = value.as_object() else { return invalid(format!("{what} is missing or malformed.")) };
    for key in keys(map) {
        if !allowed.contains(&key) {
            return invalid(format!("{what} has an unknown field {}.", js::stringify(&Value::from(js::head(key, 40)))));
        }
    }
    Ok(())
}

/// A trimmed text field. A missing one is empty; anything that isn't text is refused.
fn text(value: Option<&Value>, max: usize, what: &str) -> Done<String> {
    let Some(value) = value else { return Ok(String::new()) };
    let Some(raw) = value.as_str() else { return invalid(format!("{what} must be text.")) };
    let out = js::trim(raw);
    if js::len(out) > max {
        return invalid(format!("{what} is longer than {max} characters."));
    }
    if out.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')) {
        return invalid(format!("{what} has characters that can't be saved."));
    }
    Ok(out.to_owned())
}

fn parse_contact(input: &Value) -> Done<Value> {
    only_keys(input, &CONTACT_LIMITS.map(|(key, _)| key), "The contact")?;
    let name = text(input.get("name"), 100, "The contact name")?;
    let email = text(input.get("email"), 254, "The contact email")?;
    let phone = text(input.get("phone"), 32, "The contact phone")?;
    if !email.is_empty() && !EMAIL.is_match(&email) {
        return invalid("The contact email isn't a valid email address.");
    }
    if !phone.is_empty() {
        let digits = phone.chars().filter(char::is_ascii_digit).count();
        if !PHONE.is_match(&phone) || !(4..=20).contains(&digits) {
            return invalid("The contact phone isn't a valid phone number.");
        }
    }
    Ok(json!({"name": name, "email": email, "phone": phone}))
}

/// The address book as submitted, with server ids for new rows. Existing ids must already be saved.
fn parse_addresses(input: &Value, saved: &Value) -> Done<(Vec<Value>, Vec<String>)> {
    let Some(rows) = input.as_array() else { return invalid("The address book is missing or malformed.") };
    if rows.len() > MAX_ADDRESSES {
        return invalid(format!("The address book holds up to {MAX_ADDRESSES} addresses."));
    }
    let known: HashSet<&str> = saved.list("addresses").iter().filter_map(|address| address.text("id")).collect();
    let mut used = HashSet::new();
    let (mut created, mut addresses) = (Vec::new(), Vec::new());
    let allowed: Vec<&str> = std::iter::once("id").chain(ADDRESS_LIMITS.iter().map(|(key, _)| *key)).collect();
    for (index, row) in rows.iter().enumerate() {
        let place = format!("Address {}", index + 1);
        only_keys(row, &allowed, &place)?;
        let Some(given) = row.text("id") else { return invalid(format!("{place} has a malformed id.")) };
        let id = if given.is_empty() {
            let id = uuid();
            created.push(id.clone());
            id
        } else if !known.contains(given) {
            return invalid(format!("{place} isn't in the saved address book. Reload and try again."));
        } else if used.contains(given) {
            return invalid(format!("{place} appears twice."));
        } else {
            given.to_owned()
        };
        used.insert(id.clone());
        let mut address = Map::new();
        address.put("id", id);
        for (key, max) in ADDRESS_LIMITS {
            let value = text(row.get(key), max, &format!("{place} {key}"))?;
            if value.is_empty() && ADDRESS_REQUIRED.contains(&key) {
                let needs = match key {
                    "name" => "a recipient name",
                    "line1" => "a street address",
                    "city" => "a city",
                    _ => "a country",
                };
                return invalid(format!("{place} needs {needs}."));
            }
            address.put(key, value);
        }
        let country = address.text("country").unwrap_or("").to_uppercase();
        if !COUNTRIES.split(' ').any(|code| code == country) {
            return invalid(format!("{place} needs a two-letter ISO country code, such as US or GB."));
        }
        address.put("country", country);
        let postal = address.text("postalCode").unwrap_or("");
        if !postal.is_empty() && !POSTAL.is_match(postal) {
            return invalid(format!("{place} has a malformed postal code."));
        }
        addresses.push(Value::Object(address));
    }
    Ok((addresses, created))
}

/// Which address is the default: the id the caller names, which must be in the book. "" names the
/// first address added in this save (new addresses have no id until the server gives one). With none
/// named, the first address is, so a sole address always is the default.
fn resolve_default(input: Option<&Value>, addresses: &[Value], created: &[String]) -> Done<Value> {
    let named = match input {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) => Some(id.as_str()),
        Some(_) => return invalid("The default address is malformed."),
    };
    let Some(first) = addresses.first() else {
        return if named.is_some_and(|id| !id.is_empty()) { invalid("There's no address to make the default.") } else { Ok(Value::Null) };
    };
    match named {
        None | Some("") => Ok(match (named, created.first()) {
            (Some(""), Some(made)) => Value::from(made.as_str()),
            _ => first.at("id").clone(),
        }),
        Some(id) if addresses.iter().any(|address| address.text("id") == Some(id)) => Ok(Value::from(id)),
        Some(_) => invalid("The default address isn't in the address book."),
    }
}

/// Owner handler: the full wallet profile on this computer (revision 0 and empty when none is saved).
pub fn wallet_profile(vault: Option<&dyn Vault>) -> Done<Value> {
    load(open(vault)?)
}

/// Owner handler: replaces the wallet profile and returns it as saved. `revision` of the profile must
/// be the one last read; a stale one is refused with `revision_conflict` and the revision now.
/// Saving an empty contact and an empty address book clears the profile.
pub fn wallet_save_profile(vault: Option<&dyn Vault>, profile: &Value) -> Done<Value> {
    let vault = open(vault)?;
    let saved = load(vault)?;
    only_keys(profile, &["revision", "contact", "addresses", "defaultAddressId"], "The wallet profile")?;
    let Some(revision) = safe_int(profile.at("revision")).filter(|revision| *revision >= 0) else {
        return invalid("The wallet profile revision is malformed.");
    };
    let current = saved.at("revision").as_i64().unwrap_or(0);
    if revision != current {
        return Err(ProfileError {
            code: "revision_conflict",
            message: "The wallet profile changed somewhere else. Reload it and try again.".into(),
            revision: Some(current),
        });
    }
    let contact = parse_contact(profile.at("contact"))?;
    let (addresses, created) = parse_addresses(profile.at("addresses"), &saved)?;
    let default = resolve_default(profile.get("defaultAddressId"), &addresses, &created)?;
    let next = json!({"revision": current + 1, "contact": contact, "addresses": addresses, "defaultAddressId": default});
    let mut stored = json!({"version": VERSION});
    if let (Some(stored), Some(next)) = (stored.as_object_mut(), next.as_object()) {
        stored.extend(next.clone());
    }
    let mut about = Map::new();
    about.put("label", "Wallet profile");
    about.put("kind", "wallet-profile");
    about.put("owner", "wallet-profile");
    vault.put(ENTRY_ID, &js::stringify(&stored), about).map_err(|error| refused("vault_unavailable", error.message().to_owned()))?;
    Ok(next)
}

/// For the checkout tool: what is on file, without any contact or location value. Labels are the
/// owner's own names for addresses ("Home", "Office"), so a bot can name the one it means.
pub fn wallet_profile_summary(vault: Option<&dyn Vault>) -> Done<Value> {
    let profile = load(open(vault)?)?;
    let has = |key: &str| !profile.at("contact").text(key).unwrap_or("").is_empty();
    let addresses = profile.list("addresses");
    Ok(json!({
        "contact": {"hasName": has("name"), "hasEmail": has("email"), "hasPhone": has("phone")},
        "addressCount": addresses.len(),
        "addresses": addresses.iter().map(|address| json!({"id": address.at("id").clone(), "label": address.at("label").clone()})).collect::<Vec<_>>(),
        "defaultAddressId": profile.at("defaultAddressId").clone(),
    }))
}
