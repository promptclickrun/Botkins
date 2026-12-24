//! Cryptography for the Botkins link: X25519 key agreement, HKDF-SHA256 and ChaCha20-Poly1305.
//!
//! Byte-compatible with `mobile/link-host/crypto.mjs` (the Node host) and `mobile/src/link/crypto.ts`
//! (the phone). The vectors in the tests below were produced by the Node module itself.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};

/// HKDF `info` strings of the protocol.
pub const INFO_PAIR: &str = "botkins/pair/v1";
pub const INFO_DEVICE: &str = "botkins/device/v1";
pub const INFO_TO_HOST: &str = "botkins/c2s/v1";
pub const INFO_TO_PHONE: &str = "botkins/s2c/v1";

/// Pairing codes leave out the characters people confuse (0 O 1 I).
pub const CODE_ALPHABET: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

#[derive(Debug, thiserror::Error)]
pub enum CryptoError {
    #[error("Bad public key")]
    BadPublicKey,
    #[error("Too short")]
    TooShort,
    #[error("The message could not be opened")]
    Open,
    #[error("Bad encoding")]
    Encoding,
    #[error("The system has no random numbers")]
    Random,
}

pub type Key = [u8; 32];

/// An X25519 pair as raw 32-byte keys.
#[derive(Clone)]
pub struct KeyPair {
    pub public: [u8; 32],
    secret: [u8; 32],
}

impl KeyPair {
    pub fn generate() -> Result<Self, CryptoError> {
        Ok(Self::from_secret(random::<32>()?))
    }

    pub fn from_secret(secret: [u8; 32]) -> Self {
        let public = PublicKey::from(&StaticSecret::from(secret)).to_bytes();
        Self { public, secret }
    }

    pub fn secret_bytes(&self) -> [u8; 32] {
        self.secret
    }

    /// The X25519 shared secret with `their_public`. An all-zero secret means a low-order point.
    pub fn agree(&self, their_public: &[u8]) -> Result<[u8; 32], CryptoError> {
        let theirs: [u8; 32] = their_public.try_into().map_err(|_| CryptoError::BadPublicKey)?;
        let shared = StaticSecret::from(self.secret).diffie_hellman(&PublicKey::from(theirs));
        let bytes = shared.to_bytes();
        if bytes.iter().all(|b| *b == 0) {
            return Err(CryptoError::BadPublicKey);
        }
        Ok(bytes)
    }
}

impl std::fmt::Debug for KeyPair {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeyPair").field("public", &b64u(&self.public)).finish_non_exhaustive()
    }
}

pub fn random<const N: usize>() -> Result<[u8; N], CryptoError> {
    let mut bytes = [0u8; N];
    getrandom::fill(&mut bytes).map_err(|_| CryptoError::Random)?;
    Ok(bytes)
}

pub fn random_vec(length: usize) -> Result<Vec<u8>, CryptoError> {
    let mut bytes = vec![0u8; length];
    getrandom::fill(&mut bytes).map_err(|_| CryptoError::Random)?;
    Ok(bytes)
}

pub fn b64u(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Reads base64url the way the Node host does: padding and the standard alphabet are accepted too.
pub fn unb64u(text: &str) -> Result<Vec<u8>, CryptoError> {
    let cleaned: String = text
        .trim()
        .chars()
        .filter(|c| *c != '=')
        .map(|c| match c {
            '+' => '-',
            '/' => '_',
            other => other,
        })
        .collect();
    URL_SAFE_NO_PAD.decode(cleaned).map_err(|_| CryptoError::Encoding)
}

/// HKDF-SHA256 with a 32-byte output.
pub fn hkdf32(secret: &[u8], salt: &[u8], info: &str) -> Key {
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(Some(salt), secret).expand(info.as_bytes(), &mut out).expect("32 bytes is a valid HKDF-SHA256 length");
    out
}

fn cipher(key: &Key) -> ChaCha20Poly1305 {
    ChaCha20Poly1305::new_from_slice(key).expect("a 32-byte key")
}

/// ChaCha20-Poly1305: the ciphertext followed by its 16-byte tag.
pub fn seal(key: &Key, nonce: &[u8; 12], plaintext: &[u8], aad: &str) -> Vec<u8> {
    cipher(key).encrypt(&(*nonce).into(), Payload { msg: plaintext, aad: aad.as_bytes() }).expect("sealing in memory does not fail")
}

/// Opens what [`seal`] made. Fails when the key, nonce, text or aad is not the same.
pub fn open(key: &Key, nonce: &[u8; 12], sealed: &[u8], aad: &str) -> Result<Vec<u8>, CryptoError> {
    if sealed.len() < 16 {
        return Err(CryptoError::TooShort);
    }
    cipher(key).decrypt(&(*nonce).into(), Payload { msg: sealed, aad: aad.as_bytes() }).map_err(|_| CryptoError::Open)
}

/// A sealed box with a random nonce in front, as base64url, for the one-off pairing and session messages.
pub fn boxed(key: &Key, value: &serde_json::Value, aad: &str) -> Result<String, CryptoError> {
    boxed_bytes(key, value.to_string().as_bytes(), aad)
}

pub fn boxed_bytes(key: &Key, plaintext: &[u8], aad: &str) -> Result<String, CryptoError> {
    let nonce = random::<12>()?;
    let mut out = nonce.to_vec();
    out.extend(seal(key, &nonce, plaintext, aad));
    Ok(b64u(&out))
}

pub fn unbox(key: &Key, text: &str, aad: &str) -> Result<serde_json::Value, CryptoError> {
    let plain = unbox_bytes(key, text, aad)?;
    serde_json::from_slice(&plain).map_err(|_| CryptoError::Encoding)
}

pub fn unbox_bytes(key: &Key, text: &str, aad: &str) -> Result<Vec<u8>, CryptoError> {
    let bytes = unb64u(text)?;
    if bytes.len() < 28 {
        return Err(CryptoError::TooShort);
    }
    let nonce: [u8; 12] = bytes[..12].try_into().expect("12 bytes");
    open(key, &nonce, &bytes[12..], aad)
}

/// The nonce of message `seq` in a session: four zero bytes, then the number, big-endian.
pub fn seq_nonce(seq: u64) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[4..].copy_from_slice(&seq.to_be_bytes());
    nonce
}

/// A push nonce is a sequence nonce whose first byte is 1.
pub fn push_nonce(counter: u64) -> [u8; 12] {
    let mut nonce = seq_nonce(counter);
    nonce[0] = 1;
    nonce
}

/// A new pairing code of `length` characters (12 gives 60 bits).
pub fn new_code(length: usize) -> Result<String, CryptoError> {
    Ok(random_vec(length)?.into_iter().map(|b| CODE_ALPHABET[(b & 31) as usize] as char).collect())
}

/// A code as typed: upper case, without spaces or dashes.
pub fn clean_code(text: &str) -> String {
    text.to_uppercase().chars().filter(|c| c.is_ascii_digit() || c.is_ascii_uppercase()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn nonces_match_the_documented_layout() {
        assert_eq!(hex(&seq_nonce(1)), "000000000000000000000001");
        assert_eq!(hex(&seq_nonce(0x0102_0304_0506_0708)), "000000000102030405060708");
        assert_eq!(hex(&push_nonce(2)), "010000000000000000000002");
    }

    #[test]
    fn seal_roundtrips_and_rejects_tampering() {
        let key = [7u8; 32];
        let nonce = seq_nonce(9);
        let sealed = seal(&key, &nonce, b"hello", "aad");
        assert_eq!(sealed.len(), 5 + 16);
        assert_eq!(open(&key, &nonce, &sealed, "aad").unwrap(), b"hello");
        assert!(open(&key, &nonce, &sealed, "other").is_err());
        let mut bad = sealed.clone();
        bad[0] ^= 1;
        assert!(open(&key, &nonce, &bad, "aad").is_err());
        assert!(open(&key, &nonce, &sealed[..10], "aad").is_err());
    }

    #[test]
    fn box_roundtrips() {
        let key = [3u8; 32];
        let value = serde_json::json!({"a": 1, "b": ["x"]});
        let text = boxed(&key, &value, "botkins/test").unwrap();
        assert_eq!(unbox(&key, &text, "botkins/test").unwrap(), value);
        assert!(unbox(&key, &text, "botkins/other").is_err());
    }

    #[test]
    fn codes_use_the_unambiguous_alphabet() {
        let code = new_code(12).unwrap();
        assert_eq!(code.len(), 12);
        assert!(code.bytes().all(|b| CODE_ALPHABET.contains(&b)));
        assert_eq!(clean_code("ab-cd 23"), "ABCD23");
    }

    #[test]
    fn base64url_is_lenient_like_the_node_host() {
        assert_eq!(unb64u("-_8").unwrap(), vec![0xfb, 0xff]);
        assert_eq!(unb64u("+/8=").unwrap(), vec![0xfb, 0xff]);
        assert_eq!(b64u(&[0xfb, 0xff]), "-_8");
    }

    fn unhex(text: &str) -> Vec<u8> {
        (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect()
    }

    /// Vectors produced by `mobile/link-host/crypto.mjs` (Node) from fixed keys.
    #[test]
    fn matches_the_node_host_byte_for_byte() {
        let a = KeyPair::from_secret([0x11; 32]);
        let b = KeyPair::from_secret([0x22; 32]);
        assert_eq!(hex(&a.public), "7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13");
        assert_eq!(hex(&b.public), "0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20");
        let shared = a.agree(&b.public).unwrap();
        assert_eq!(hex(&shared), "9e004098efc091d4ec2663b4e9f5cfd4d7064571690b4bea97ab146ab9f35056");
        assert_eq!(shared, b.agree(&a.public).unwrap());
        let okm = hkdf32(&shared, b"botkins-test-salt", INFO_TO_HOST);
        assert_eq!(hex(&okm), "31c2ae0621542181a5d0437c115297f8700035a46d20a4d49917203986f969a4");
        let key = [0x33u8; 32];
        let sealed = seal(&key, &seq_nonce(5), br#"{"method":"meta","args":[]}"#, "botkins/rpc/test");
        assert_eq!(hex(&sealed), "60ef9a497495c2940fd081b5ffc538243c9db6d5512fd271abaf0d38320e13261287d5c6996878874859ce");
        assert_eq!(open(&key, &seq_nonce(5), &unhex(&hex(&sealed)), "botkins/rpc/test").unwrap(), br#"{"method":"meta","args":[]}"#);
        assert_eq!(hex(&push_nonce(7)), "010000000000000000000007");
    }

    #[test]
    fn low_order_points_are_refused() {
        let pair = KeyPair::from_secret([1u8; 32]);
        assert!(pair.agree(&[0u8; 32]).is_err());
        assert!(pair.agree(&[1u8; 31]).is_err());
    }
}
