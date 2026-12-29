//! What every Botkins crate stands on.
//!
//! The app's data is JSON that three programs share: this host, the desktop window and the phone
//! app, the last two in JavaScript. So limits, cuts and formats here follow JavaScript's rules
//! ([`js`]): a name of "80 characters" is 80 UTF-16 units, and a whole number is written without a
//! fraction.

pub mod error;
pub mod experiments;
pub mod js;
pub mod json;
pub mod money;
pub mod os;
pub mod time;

pub use error::{Error, Result};
pub use json::{Json, JsonMut, Map, Value, json};
pub use time::now_ms;

/// A random UUID (version 4), the id most things have.
pub fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Random bytes from the system.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).expect("the system gives random bytes");
    bytes
}

/// Whether this is an opaque identifier of the form returned by [`uuid`].
pub fn is_uuid(value: &str) -> bool {
    value.len() == 36 && uuid::Uuid::parse_str(value).is_ok()
}
