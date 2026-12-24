//! The saved values that are taken out of what a tool prints (`secretsToHide`, `keepHidden`, `secretParts` and
//! `cardNumberForms` of `mobile/link-host/credentials.mjs`). They stay in this process: they are never sent to a phone,
//! written or logged.

use std::sync::Arc;

use bk_base::{Json, Value, js};

use super::store::Store;
use crate::{secret::Secret, totp::parse_totp_spec};

/// Fields of a saved JSON record that hold a secret on their own.
const SECRET_FIELDS: [&str; 15] = [
    "accessToken",
    "refreshToken",
    "access_token",
    "refresh_token",
    "id_token",
    "idToken",
    "clientSecret",
    "client_secret",
    "private_key",
    "privateKey",
    "apiKey",
    "api_key",
    "token",
    "password",
    "secret",
];
/// Shorter values are hidden nowhere.
const MIN_LEN: usize = 6;
/// How many values read from a password manager are remembered.
const MAX_USED: usize = 200;

/// The token of `Bearer <token>`, case-insensitively (`/^Bearer\s+(\S+)$/i`).
fn bearer_token(value: &str) -> Option<&str> {
    let (word, tail) = js::trim(value).split_once(js::is_space)?;
    let token = js::trim_start(tail);
    (word.eq_ignore_ascii_case("bearer") && !token.is_empty() && !token.chars().any(js::is_space)).then_some(token)
}

/// A saved value and the parts of it that are secret by themselves: a Bearer token without its scheme, a JSON record's fields.
pub fn secret_parts(value: &str) -> Vec<Secret> {
    let mut out = vec![Secret::new(value)];
    out.extend(bearer_token(value).map(Secret::new));
    if value.starts_with('{')
        && let Ok(record) = serde_json::from_str::<Value>(value)
    {
        let registration = record.at("registration");
        let fields = SECRET_FIELDS.iter().map(|field| record.at(field)).chain(["clientSecret", "client_secret"].map(|field| registration.at(field)));
        out.extend(fields.filter_map(Value::as_str).map(Secret::new));
    }
    out
}

/// A card number as it is printed: its digits alone, and in groups with spaces or dashes.
pub fn card_number_forms(digits: &str) -> Vec<Secret> {
    let units: Vec<char> = digits.chars().collect();
    let part = |from: usize, to: usize| units[from.min(units.len())..to.min(units.len())].iter().collect::<String>();
    let mut groups = vec![units.chunks(4).map(|chunk| chunk.iter().collect::<String>()).collect::<Vec<_>>()];
    if units.len() == 15 {
        groups.push(vec![part(0, 4), part(4, 10), part(10, 15)]);
    }
    let mut out = vec![Secret::new(digits)];
    for form in groups.iter().flat_map(|group| [group.join(" "), group.join("-")]) {
        if !out.iter().any(|held| held.expose() == form) {
            out.push(Secret::new(form));
        }
    }
    out
}

/// What a saved login may be that ordinary text holds too: one plain word of up to 15 letters, up to 7 digits, or one
/// character repeated. Hiding it would blank out that text.
fn is_ordinary(text: &str) -> bool {
    let Some(first) = text.chars().next() else { return true };
    let rest = &text[first.len_utf8()..];
    let word = text.len() <= 15 && first.is_ascii_alphabetic() && rest.bytes().all(|byte| byte.is_ascii_lowercase());
    let shouted = text.len() <= 15 && text.bytes().all(|byte| byte.is_ascii_uppercase());
    let short_number = text.len() <= 7 && text.bytes().all(|byte| byte.is_ascii_digit());
    word || shouted || short_number || (first.len_utf16() == 1 && rest.chars().all(|c| c == first))
}

/// Whether a manager gave a one-time code and not its seed: it is gone in seconds.
pub(super) fn is_one_time_code(text: &str) -> bool {
    let code = js::trim(text);
    (6..=10).contains(&code.len()) && code.bytes().all(|byte| byte.is_ascii_digit())
}

/// The saved values to hide.
#[derive(Default)]
pub struct Hidden {
    pub values: Vec<Secret>,
    /// The store, or a value in it, can't be opened: what it holds can't be hidden.
    pub unread: bool,
}

impl Hidden {
    fn add(&mut self, value: &str) {
        for part in secret_parts(value) {
            for text in [part.expose(), js::trim(part.expose())] {
                if js::len(text) >= MIN_LEN && !is_ordinary(text) && !self.values.iter().any(|held| held.expose() == text) {
                    self.values.push(Secret::new(text));
                }
            }
        }
    }

    /// The seed of one-time codes, as it was saved and as it is typed.
    fn add_seed(&mut self, value: &str) {
        self.add(value);
        if let Ok(spec) = parse_totp_spec(value) {
            let secret = spec.secret;
            self.add(&secret);
            self.add(&secret.to_uppercase().chars().filter(|c| !js::is_space(*c) && !"=-".contains(*c)).collect::<String>());
        }
    }

    fn open(&mut self, store: &Store, id: &str, sealed: &Value, suffix: &str, take: impl FnOnce(&mut Self, &str)) {
        if store.locked.is_some() || !bk_base::json::truthy(sealed) {
            return;
        }
        match store.open(id, sealed.as_str(), suffix) {
            Ok(value) => take(self, value.expose()),
            Err(_) => self.unread = true,
        }
    }

    /// Everything the store holds, and the values that were read from a password manager to be used. A manager is not asked
    /// for more.
    pub(super) fn of(store: &Store, used: &[Secret]) -> Self {
        let mut out = Self { values: Vec::new(), unread: store.locked.is_some() };
        for entry in &store.entries {
            let id = entry.text("id").unwrap_or_default();
            match entry.text("kind") {
                Some("totp") => out.open(store, id, entry.at("secret"), "", Self::add_seed),
                Some("payment-card") => {
                    out.open(store, id, entry.at("secret"), "", |out, value| card_number_forms(value).iter().for_each(|form| out.add(form.expose())));
                }
                _ => out.open(store, id, entry.at("secret"), "", Self::add),
            }
            out.open(store, id, entry.at("totpSecret"), ":totp", Self::add_seed);
            // A card's number is the entry's own value too (saving writes both).
            for (field, sealed) in entry.at("sealedFields").as_object().into_iter().flatten().filter(|(field, _)| *field != "number") {
                out.open(store, id, sealed, &format!(":field:{field}"), Self::add);
            }
        }
        if let Some(proton) = &store.proton {
            let mut whole = true;
            out.open(store, "proton-pass-agent", proton.at("secret"), "", |out, value| {
                out.add(value);
                match serde_json::from_str::<Value>(value) {
                    Ok(record) => out.add(record.text("key").unwrap_or_default()),
                    Err(_) => whole = false,
                }
            });
            out.unread |= !whole;
        }
        for value in used {
            if value.expose().get(..8).is_some_and(|start| start.eq_ignore_ascii_case("otpauth:")) {
                out.add_seed(value.expose());
            } else {
                out.add(value.expose());
            }
        }
        out
    }
}

/// What was worked out last, and of which state of the store.
#[derive(Default)]
pub(super) struct Hiding {
    used: Vec<Secret>,
    known: Option<(u64, Arc<Hidden>)>,
}

impl Hiding {
    /// Remembers a value that a password manager gave. False when it is known.
    pub fn keep(&mut self, value: &Secret) -> bool {
        if value.is_empty() || self.used.iter().any(|held| held.expose() == value.expose()) {
            return false;
        }
        self.used.push(value.clone());
        if self.used.len() > MAX_USED {
            self.used.remove(0);
        }
        self.known = None;
        true
    }

    /// The same answer until something changes.
    pub fn of(&mut self, store: &Store) -> Arc<Hidden> {
        if let Some((revision, known)) = &self.known
            && *revision == store.revision
        {
            return known.clone();
        }
        let hidden = Arc::new(Hidden::of(store, &self.used));
        self.known = Some((store.revision, hidden.clone()));
        hidden
    }

    /// What was known last.
    pub fn last(&self) -> Option<Arc<Hidden>> {
        self.known.as_ref().map(|(_, hidden)| hidden.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_ordinary_text_holds_too_is_left_alone() {
        for text in ["sunshine", "Password", "ADMIN", "development", "1234567", "--------"] {
            assert!(is_ordinary(text), "{text}");
        }
        for text in ["sunshine7", "passWord", "ADMINs", "12345678", "-------!", "abcdefghijklmnop", "K1234567", "\u{1f600}\u{1f600}\u{1f600}"] {
            assert!(!is_ordinary(text), "{text}");
        }
        assert!(is_one_time_code(" 123456\n") && !is_one_time_code("12345") && !is_one_time_code("12345678901") && !is_one_time_code("123 456"));
    }

    #[test]
    fn a_card_number_is_known_in_each_way_it_is_printed() {
        let forms = |digits: &str| card_number_forms(digits).iter().map(|form| form.expose().to_owned()).collect::<Vec<_>>();
        assert_eq!(forms("4242424242424242"), ["4242424242424242", "4242 4242 4242 4242", "4242-4242-4242-4242"]);
        assert_eq!(forms("378282246310005"), ["378282246310005", "3782 8224 6310 005", "3782-8224-6310-005", "3782 822463 10005", "3782-822463-10005"]);
    }
}
