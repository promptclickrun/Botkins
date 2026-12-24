//! The logical frames inside the chunked messages: a sealed call, its answer, a follow piece and the
//! small control frames. They follow `peer.mjs` (`encodeRpcAnswer`, `encodeFollowPart`, `encodePong` and `handleRpcRequest`).

/// A call: `[0x01][id u32][flags][session length][session][sealed call]`.
pub const FRAME_RPC_REQ: u8 = 0x01;
/// An answer: `[0x02][id u32][status u16][sealed answer]`.
pub const FRAME_RPC_RES: u8 = 0x02;
/// Cancels a call: `[0x03][id u32]`.
pub const FRAME_RPC_CANCEL: u8 = 0x03;
/// One follow piece: `[0x07][id u32][sealed piece]`.
pub const FRAME_FOLLOW_PART: u8 = 0x07;
/// `[0x08][id u32]`; answered with a pong of the same id.
pub const FRAME_PING: u8 = 0x08;
/// The answer to a ping.
pub const FRAME_PONG: u8 = 0x09;
/// Says the sender is closing.
pub const FRAME_BYE: u8 = 0x0a;
/// The call asks for follow pieces to be pushed to it.
pub const REQ_FLAG_PUSH: u8 = 0x01;

/// A call as a phone sent it.
#[derive(Debug, PartialEq, Eq)]
pub struct Request<'a> {
    pub id: u32,
    pub push: bool,
    pub session: String,
    pub body: &'a [u8],
}

/// Why a call frame can't be read.
#[derive(Debug, PartialEq, Eq)]
pub enum Unreadable {
    Short,
    ShortSession,
}

impl Unreadable {
    /// The reason the peer is closed with.
    pub fn reason(&self) -> &'static str {
        match self {
            Self::Short => "short-rpc",
            Self::ShortSession => "short-session",
        }
    }
}

/// Reads a call frame.
pub fn parse_request(frame: &[u8]) -> Result<Request<'_>, Unreadable> {
    if frame.len() < 7 {
        return Err(Unreadable::Short);
    }
    let id = u32::from_be_bytes([frame[1], frame[2], frame[3], frame[4]]);
    let session_len = usize::from(frame[6]);
    if frame.len() < 7 + session_len {
        return Err(Unreadable::ShortSession);
    }
    Ok(Request {
        id,
        push: frame[5] & REQ_FLAG_PUSH != 0,
        session: String::from_utf8_lossy(&frame[7..7 + session_len]).into_owned(),
        body: &frame[7 + session_len..],
    })
}

/// A call's answer.
pub fn encode_rpc_answer(id: u32, status: u16, body: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(7 + body.len());
    frame.push(FRAME_RPC_RES);
    frame.extend_from_slice(&id.to_be_bytes());
    frame.extend_from_slice(&status.to_be_bytes());
    frame.extend_from_slice(body);
    frame
}

/// One follow piece of the call `id`.
pub fn encode_follow_part(id: u32, part: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(5 + part.len());
    frame.push(FRAME_FOLLOW_PART);
    frame.extend_from_slice(&id.to_be_bytes());
    frame.extend_from_slice(part);
    frame
}

/// The answer to a ping.
pub fn encode_pong(id: u32) -> Vec<u8> {
    let mut frame = vec![FRAME_PONG];
    frame.extend_from_slice(&id.to_be_bytes());
    frame
}

/// The id at the start of a frame that has one (every kind but a bye).
pub fn frame_id(frame: &[u8]) -> Option<u32> {
    frame.get(1..5).map(|id| u32::from_be_bytes([id[0], id[1], id[2], id[3]]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_is_read_with_its_session_and_flags() {
        let mut frame = vec![FRAME_RPC_REQ, 0, 0, 1, 2, REQ_FLAG_PUSH, 3];
        frame.extend_from_slice(b"abc");
        frame.extend_from_slice(b"sealed");
        assert_eq!(parse_request(&frame), Ok(Request { id: 258, push: true, session: "abc".into(), body: b"sealed" }));
        assert_eq!(parse_request(&frame[..6]), Err(Unreadable::Short));
        assert_eq!(parse_request(&frame[..9]), Err(Unreadable::ShortSession));
    }

    #[test]
    fn answers_and_pieces_have_their_headers() {
        assert_eq!(encode_rpc_answer(1, 401, b"x"), [2, 0, 0, 0, 1, 1, 145, b'x']);
        assert_eq!(encode_follow_part(2, b"p"), [7, 0, 0, 0, 2, b'p']);
        assert_eq!(encode_pong(3), [9, 0, 0, 0, 3]);
        assert_eq!(frame_id(&encode_pong(3)), Some(3));
    }
}
