//! The marks that keep one approval from being spent twice (`checkoutJournal` of `link-checkout.mjs`).
//!
//! A browser cart identifies an open review, not a purchase: one approval can be dispatched once, even
//! across processes. Exclusive files survive a restart and a second host process. They hold no URL,
//! no cart and no credential, only digests.

use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, Result, Value, json};

use crate::util::digest;

fn unrecorded() -> Error {
    Error::new("Cannot record this payment request.")
}

/// What Link is told of the purchase of a handle, so that a repeated request is not a second one.
pub fn purchase_key(handle: &str) -> String {
    format!("botkins_{}", digest(&Value::from(handle)))
}

/// What a journal is made for.
pub struct Terms<'a> {
    pub credential_type: &'a str,
    pub test: bool,
    /// "purchase" or "fill".
    pub intent: &'a str,
    /// The payment handle of the request; empty when there is none.
    pub handle: &'a str,
    /// The merchant's own protocol, whose `/complete` consumes one session.
    pub acp: bool,
}

/// The journal of one checkout.
#[derive(Debug)]
pub struct Journal {
    folder: PathBuf,
    /// The checkout, by merchant and checkout id.
    pub checkout_key: String,
    /// What Link is told so that a repeated request is not a second one.
    pub idempotency_key: String,
    /// Changes when the order or the way of paying does.
    pub terms_key: String,
    /// The mark of the merchant's session, when there is one.
    session: Option<PathBuf>,
}

fn claim_file(path: &Path) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options
        .open(path)
        .map_err(|error| if error.kind() == ErrorKind::AlreadyExists { Error::new("This payment request has already been used.") } else { unrecorded() })?;
    file.write_all(b"1").and_then(|()| file.sync_all()).map_err(|_| unrecorded())
}

impl Journal {
    /// Opens the journal of an order in `<dir>/link-checkouts`.
    pub fn open(dir: Option<&Path>, order: &Value, terms: &Terms) -> Result<Self> {
        let dir = dir.ok_or_else(unrecorded)?;
        let folder = dir.join("link-checkouts");
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&folder)?;
        let checkout_key = digest(&json!([order.at("origin").clone(), order.at("checkoutId").clone()]));
        let list = Value::Array(vec![order.clone(), Value::from(terms.credential_type), Value::from(terms.test), Value::from(terms.intent)]);
        let terms_key = format!("botkins_{}", digest(&list));
        let idempotency_key = if terms.acp || terms.handle.is_empty() { terms_key.clone() } else { purchase_key(terms.handle) };
        let session = terms.acp.then(|| folder.join(&checkout_key));
        Ok(Self { folder, checkout_key, idempotency_key, terms_key, session })
    }

    fn request_file(&self, id: &str) -> PathBuf {
        self.folder.join(format!("request-{}", digest(&Value::from(id))))
    }

    /// Whether a payment of this spend request, or of the merchant's session, was sent, now or by an
    /// earlier host.
    pub fn dispatched(&self, spend_request_id: Option<&str>) -> bool {
        spend_request_id.filter(|id| !id.is_empty()).is_some_and(|id| self.request_file(id).exists()) || self.session.as_ref().is_some_and(|path| path.exists())
    }

    /// Writes the marks, before the request goes out. Refuses when the request was claimed before.
    pub fn claim(&self, id: &str) -> Result<()> {
        if id.is_empty() {
            return Err(Error::new("Missing payment request ID."));
        }
        claim_file(&self.request_file(id))?;
        match &self.session {
            Some(path) => claim_file(path),
            None => Ok(()),
        }
    }
}
