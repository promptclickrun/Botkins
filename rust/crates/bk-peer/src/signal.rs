//! What a phone sends when it asks for a peer connection (`link.peer.offer`, `candidate`, `close`),
//! checked the way `cleanOffer` and `cleanCandidate` of `mobile/link-host/peer.mjs` check it.

use bk_base::{Json, Map, Result, Value, js};

use crate::{failure, ice::has_control};

const MAX_CANDIDATES_PER_CALL: usize = 32;
const MAX_SDP_LEN: usize = 64 * 1024;
const MAX_CANDIDATE_LEN: usize = 1024;

/// An ICE candidate. A field the phone left out is absent; one it sent as `null` is `Some(None)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
    pub candidate: String,
    pub sdp_mid: Option<Option<String>>,
    pub sdp_mline_index: Option<Option<u32>>,
}

impl Candidate {
    /// `{ candidate, sdpMid?, sdpMLineIndex? }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("candidate".into(), self.candidate.clone().into());
        if let Some(mid) = &self.sdp_mid {
            out.insert("sdpMid".into(), mid.clone().map_or(Value::Null, Value::from));
        }
        if let Some(index) = &self.sdp_mline_index {
            out.insert("sdpMLineIndex".into(), index.map_or(Value::Null, Value::from));
        }
        Value::Object(out)
    }
}

/// An offer with the candidates that came along.
#[derive(Debug, PartialEq, Eq)]
pub struct Offer {
    pub sdp: String,
    pub candidates: Vec<Candidate>,
}

fn invalid_candidate() -> bk_base::Error {
    failure("Invalid ICE candidate.")
}

fn clean_candidate(raw: &Value) -> Result<Candidate> {
    let Some(raw) = raw.as_object() else { return Err(invalid_candidate()) };
    let Some(candidate) = raw.text("candidate").filter(|text| js::len(text) <= MAX_CANDIDATE_LEN && !has_control(text)) else {
        return Err(invalid_candidate());
    };
    let mut out = Candidate { candidate: candidate.to_owned(), sdp_mid: None, sdp_mline_index: None };
    match raw.at("sdpMid") {
        Value::Null if raw.has("sdpMid") => out.sdp_mid = Some(None),
        Value::Null => {}
        Value::String(mid) if js::len(mid) <= 64 && !has_control(mid) => out.sdp_mid = Some(Some(mid.clone())),
        _ => return Err(invalid_candidate()),
    }
    match raw.at("sdpMLineIndex") {
        Value::Null if raw.has("sdpMLineIndex") => out.sdp_mline_index = Some(None),
        Value::Null => {}
        other => match bk_base::json::whole(other).filter(|index| (0..=64).contains(index)) {
            Some(index) => out.sdp_mline_index = Some(Some(index as u32)),
            None => return Err(invalid_candidate()),
        },
    }
    Ok(out)
}

/// The candidates of a call: up to 32. One with no text is left out.
pub fn clean_candidates(list: &Value) -> Result<Vec<Candidate>> {
    if list.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = list.as_array().filter(|items| items.len() <= MAX_CANDIDATES_PER_CALL) else { return Err(failure("Too many ICE candidates.")) };
    let cleaned = items.iter().map(clean_candidate).collect::<Result<Vec<_>>>()?;
    Ok(cleaned.into_iter().filter(|item| !item.candidate.is_empty()).collect())
}

/// Checks the offer of `link.peer.offer`.
pub fn clean_offer(input: &Value) -> Result<Offer> {
    let invalid = || failure("Invalid peer offer.");
    let Some(input) = input.as_object() else { return Err(invalid()) };
    let sdp = input.text("sdp").filter(|sdp| input.text("type") == Some("offer") && (16..=MAX_SDP_LEN).contains(&js::len(sdp)));
    let Some(sdp) = sdp else { return Err(invalid()) };
    if !sdp.contains("v=0") {
        return Err(invalid());
    }
    Ok(Offer { sdp: sdp.to_owned(), candidates: clean_candidates(input.at("candidates"))? })
}

/// The `peerId` of a `candidate` or `close` call, or the refusal of that call.
pub fn peer_id_of<'a>(input: &'a Value, refusal: &str) -> Result<&'a str> {
    input.as_object().and_then(|input| input.filled("peerId")).ok_or_else(|| failure(refusal))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn candidates_keep_null_and_absent_apart() {
        let list = clean_candidates(&json!([{ "candidate": "a", "sdpMid": null }, { "candidate": "b", "sdpMLineIndex": 2 }, { "candidate": "" }])).unwrap();
        let shown: Vec<Value> = list.iter().map(Candidate::to_json).collect();
        assert_eq!(shown, [json!({ "candidate": "a", "sdpMid": null }), json!({ "candidate": "b", "sdpMLineIndex": 2 })]);
        assert_eq!(clean_candidates(&json!([{ "candidate": "x", "sdpMLineIndex": 65 }])).unwrap_err().message(), "Invalid ICE candidate.");
        assert_eq!(clean_candidates(&json!(7)).unwrap_err().message(), "Too many ICE candidates.");
        assert!(clean_candidates(&Value::Null).unwrap().is_empty());
    }

    #[test]
    fn an_offer_needs_its_type_and_a_session_description() {
        assert_eq!(clean_offer(&json!({ "type": "answer", "sdp": "v=0 and more text here" })).unwrap_err().message(), "Invalid peer offer.");
        assert_eq!(clean_offer(&json!({ "type": "offer", "sdp": "short" })).unwrap_err().message(), "Invalid peer offer.");
        assert_eq!(clean_offer(&json!({ "type": "offer", "sdp": "no version line here at all" })).unwrap_err().message(), "Invalid peer offer.");
        let offer =
            clean_offer(&json!({ "type": "offer", "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\n", "candidates": [{ "candidate": "c" }] })).unwrap();
        assert_eq!(offer.candidates.len(), 1);
    }
}
