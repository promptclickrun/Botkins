//! The wire form of one message between two Botkins processes.
//!
//! The kinds follow the harness host protocol the Node app already uses
//! (`desktop/desktop/providers/botkins/ipc.mjs`): a `request` is answered by exactly one `reply`
//! with the same id, an `event` is told and never answered, and an `abort` asks the other side to
//! stop the request with that id. Payloads stay raw JSON text, so a process that only passes a
//! large part along never parses it.

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Request,
    Reply,
    Event,
    Abort,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Envelope {
    pub kind: Kind,
    pub id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Box<RawValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ok: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Box<RawValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// More about an error, for the side that has to act on it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// The first byte of a frame that carries bytes beside its envelope. An envelope alone begins with
/// a brace.
const WITH_BYTES: u8 = 0;

/// A frame's bytes: the envelope as JSON, and behind it what it carries as it is. Sealed calls, files
/// and pictures cross the boundary without being turned into text.
pub(crate) fn encode(envelope: &Envelope, bytes: &Bytes) -> serde_json::Result<Vec<u8>> {
    if bytes.is_empty() {
        return serde_json::to_vec(envelope);
    }
    let mut out = Vec::with_capacity(256 + bytes.len());
    out.extend_from_slice(&[WITH_BYTES, 0, 0, 0, 0]);
    serde_json::to_writer(&mut out, envelope)?;
    let length = u32::try_from(out.len() - 5).unwrap_or(u32::MAX);
    out[1..5].copy_from_slice(&length.to_be_bytes());
    out.extend_from_slice(bytes);
    Ok(out)
}

pub(crate) fn decode(frame: Vec<u8>) -> Result<(Envelope, Bytes), String> {
    if frame.first() != Some(&WITH_BYTES) {
        return serde_json::from_slice(&frame).map(|envelope| (envelope, Bytes::new())).map_err(|error| error.to_string());
    }
    let frame = Bytes::from(frame);
    let length = frame.get(1..5).and_then(|length| <[u8; 4]>::try_from(length).ok()).map(|length| u32::from_be_bytes(length) as usize);
    let end = length.and_then(|length| length.checked_add(5)).filter(|end| *end <= frame.len()).ok_or("the envelope is cut off")?;
    let envelope = serde_json::from_slice(&frame[5..end]).map_err(|error| error.to_string())?;
    Ok((envelope, frame.slice(end..)))
}

impl Envelope {
    pub fn request(id: u64, method: &str, params: Box<RawValue>) -> Self {
        Self { kind: Kind::Request, id, method: Some(method.into()), params: Some(params), ok: None, value: None, error: None, code: None, data: None }
    }

    pub fn event(id: u64, method: &str, params: Box<RawValue>) -> Self {
        Self { kind: Kind::Event, id, method: Some(method.into()), params: Some(params), ok: None, value: None, error: None, code: None, data: None }
    }

    pub fn abort(id: u64) -> Self {
        Self { kind: Kind::Abort, id, method: None, params: None, ok: None, value: None, error: None, code: None, data: None }
    }

    pub fn reply_ok(id: u64, value: Box<RawValue>) -> Self {
        Self { kind: Kind::Reply, id, method: None, params: None, ok: Some(true), value: Some(value), error: None, code: None, data: None }
    }

    pub fn reply_err(id: u64, error: RpcError) -> Self {
        let RpcError { message, code, data } = error;
        Self { kind: Kind::Reply, id, method: None, params: None, ok: Some(false), value: None, error: Some(message), code, data }
    }
}

/// A failure that crosses the process boundary: words a person may read, an optional machine code,
/// and what else the other side needs to act on it (a status, when a limit ends).
#[derive(Clone, Debug, Default, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct RpcError {
    pub message: String,
    pub code: Option<String>,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), ..Self::default() }
    }

    pub fn coded(code: &str, message: impl Into<String>) -> Self {
        Self { message: message.into(), code: Some(code.into()), data: None }
    }

    pub fn with_data(self, data: Value) -> Self {
        Self { data: Some(data), ..self }
    }

    pub fn disconnected() -> Self {
        Self::coded("DISCONNECTED", "The other Botkins process disconnected.")
    }

    pub fn cancelled() -> Self {
        Self::coded("CANCELLED", "The request was cancelled.")
    }
}

impl From<serde_json::Error> for RpcError {
    fn from(error: serde_json::Error) -> Self {
        Self::coded("INVALID", format!("Invalid message: {error}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_keeps_its_bytes_as_they_are() {
        let envelope = Envelope::event(7, "part", RawValue::from_string("{\"call\":1}".into()).unwrap());
        let bytes = Bytes::from_static(b"\x00\xff{}not text");
        let (back, carried) = decode(encode(&envelope, &bytes).unwrap()).unwrap();
        assert_eq!((back.id, back.method.as_deref(), back.params.unwrap().get(), &carried), (7, Some("part"), "{\"call\":1}", &bytes));
        // Alone, an envelope is plain JSON.
        assert_eq!(encode(&envelope, &Bytes::new()).unwrap()[0], b'{');
    }

    #[test]
    fn a_frame_that_lies_about_its_length_is_refused() {
        for bad in [&[0u8][..], &[0, 0, 0], &[0, 0, 0, 0, 9, b'{', b'}'], &[0, 255, 255, 255, 255, b'{'], &[0, 0, 0, 0, 0], b"", b"x"] {
            assert!(decode(bad.to_vec()).is_err(), "{bad:?}");
        }
    }
}
