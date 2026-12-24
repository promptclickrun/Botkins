//! Bytes read as text the way a `TextDecoder` does, as they come.

/// A decoder that takes bytes in pieces and holds back a character that is not whole yet. A byte
/// that is no text becomes U+FFFD, as `TextDecoder` writes it.
#[derive(Default)]
pub(crate) struct Utf8Stream {
    held: Vec<u8>,
}

impl Utf8Stream {
    /// The text of what has come so far.
    pub(crate) fn push(&mut self, bytes: &[u8]) -> String {
        self.held.extend_from_slice(bytes);
        let mut out = String::new();
        let mut at = 0;
        while at < self.held.len() {
            match std::str::from_utf8(&self.held[at..]) {
                Ok(text) => {
                    out.push_str(text);
                    at = self.held.len();
                }
                Err(error) => {
                    let valid = at + error.valid_up_to();
                    out.push_str(&String::from_utf8_lossy(&self.held[at..valid]));
                    at = valid;
                    match error.error_len() {
                        Some(length) => {
                            out.push('\u{fffd}');
                            at += length;
                        }
                        // A character cut short: it waits for the rest.
                        None => break,
                    }
                }
            }
        }
        self.held.drain(..at);
        out
    }

    /// The end: a character cut short is a replacement.
    pub(crate) fn finish(&mut self) -> String {
        if std::mem::take(&mut self.held).is_empty() { String::new() } else { "\u{fffd}".into() }
    }
}

/// Bytes as lowercase hex.
pub(crate) fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// The SHA-256 of a text, as hex.
pub(crate) fn sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    hex(&Sha256::digest(text.as_bytes()))
}
