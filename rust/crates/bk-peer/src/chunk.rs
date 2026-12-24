//! A logical frame cut into the messages of a data channel, and put together again. It follows
//! `encodeChunkFrames` and `ChunkAssembler` of `mobile/link-host/peer.mjs`.
//!
//! One message is a 10-byte header (flags, message id, the frame's whole length, a zero byte) and up
//! to 16 KiB of the frame. An SCTP message that is much larger is not delivered reliably by every
//! phone, so a frame is never sent whole.

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

/// The most a message carries after its header.
pub const MAX_PEER_CHUNK: usize = 16 * 1024;
/// The most a whole frame may be: a 6 MiB call or an 8 MiB answer, with room for its header.
pub const MAX_PEER_FRAME: usize = 8 * 1024 * 1024 + 64 * 1024;
const CHUNK_HEADER: usize = 10;
const CHUNK_FIRST: u8 = 0x01;
const CHUNK_LAST: u8 = 0x02;
/// How many frames may be half-received at once.
const MAX_ASSEMBLING: usize = 16;
/// How many bytes the half-received frames may hold together.
const MAX_ASSEMBLING_BYTES: usize = 16 * 1024 * 1024;

/// A frame that is too large to send.
#[derive(Debug, PartialEq, Eq)]
pub struct TooLarge;

/// The messages that carry `payload`, in order. `max_chunk` is the most a message carries of it.
pub fn encode_chunk_frames(msg_id: u32, payload: &[u8], max_chunk: usize) -> Result<Vec<Vec<u8>>, TooLarge> {
    if payload.len() > MAX_PEER_FRAME {
        return Err(TooLarge);
    }
    let max_chunk = max_chunk.max(1);
    let total = payload.len();
    let count = total.div_ceil(max_chunk).max(1);
    // A frame is at most 8.1 MiB, so its length fits the header's four bytes.
    let total_bytes = u32::try_from(total).map_err(|_| TooLarge)?.to_be_bytes();
    let mut out = Vec::with_capacity(count);
    for index in 0..count {
        let start = index * max_chunk;
        let end = total.min(start + max_chunk);
        let mut frame = Vec::with_capacity(CHUNK_HEADER + end - start);
        frame.push(if index == 0 { CHUNK_FIRST } else { 0 } | if index == count - 1 { CHUNK_LAST } else { 0 });
        frame.extend_from_slice(&msg_id.to_be_bytes());
        frame.extend_from_slice(&total_bytes);
        frame.push(0);
        frame.extend_from_slice(&payload[start..end]);
        out.push(frame);
    }
    Ok(out)
}

struct Entry {
    buf: Vec<u8>,
    total: usize,
}

/// Puts a peer's messages together. Anything that doesn't fit the rules is an error, and the peer is dropped for it.
#[derive(Default)]
pub struct ChunkAssembler {
    pending: HashMap<u32, Entry>,
    buffered: usize,
    last_chunk: Option<Instant>,
}

impl ChunkAssembler {
    pub fn new() -> Self {
        Self::default()
    }

    /// One packet from the channel: the whole frame when this packet completes it, nothing when more is to come.
    pub fn push(&mut self, packet: &[u8]) -> Result<Option<Vec<u8>>, &'static str> {
        if packet.len() < CHUNK_HEADER {
            return Err("Short chunk header");
        }
        let flags = packet[0];
        if flags & !(CHUNK_FIRST | CHUNK_LAST) != 0 || packet[9] != 0 {
            return Err("Invalid chunk flags");
        }
        let msg_id = u32::from_be_bytes([packet[1], packet[2], packet[3], packet[4]]);
        let total = u32::from_be_bytes([packet[5], packet[6], packet[7], packet[8]]) as usize;
        let body = &packet[CHUNK_HEADER..];
        if total > MAX_PEER_FRAME || body.len() > MAX_PEER_CHUNK {
            return Err("Oversize chunk");
        }

        if flags == (CHUNK_FIRST | CHUNK_LAST) {
            if self.pending.contains_key(&msg_id) || body.len() != total {
                return Err("Mismatched single chunk");
            }
            return Ok(Some(body.to_vec()));
        }

        if flags & CHUNK_FIRST != 0 {
            if self.pending.contains_key(&msg_id) || body.len() > total {
                return Err("Duplicate first chunk");
            }
            if self.pending.len() >= MAX_ASSEMBLING || self.buffered + total > MAX_ASSEMBLING_BYTES {
                return Err("Assembler buffer limit");
            }
            // Only what has arrived is held: the announced length is a limit, not a promise.
            let mut buf = Vec::with_capacity(total.min(2 * MAX_PEER_CHUNK));
            buf.extend_from_slice(body);
            self.buffered += total;
            self.pending.insert(msg_id, Entry { buf, total });
            self.last_chunk = Some(Instant::now());
            return Ok(None);
        }

        let Some(entry) = self.pending.get_mut(&msg_id) else { return Err("Unexpected continuation chunk") };
        if entry.total != total || entry.buf.len() + body.len() > entry.total {
            return Err("Unexpected continuation chunk");
        }
        entry.buf.extend_from_slice(body);
        self.last_chunk = Some(Instant::now());
        if flags & CHUNK_LAST != 0 {
            let Some(entry) = self.pending.remove(&msg_id) else { return Err("Unexpected continuation chunk") };
            self.buffered -= entry.total;
            if entry.buf.len() != entry.total {
                return Err("Truncated chunk sequence");
            }
            return Ok(Some(entry.buf));
        }
        Ok(None)
    }

    /// Whether a frame is half-received.
    pub fn is_assembling(&self) -> bool {
        !self.pending.is_empty()
    }

    /// When a half-received frame is given up: `idle` after the last chunk of any frame. Nothing while no frame is half-received,
    /// so a quiet peer has no timer.
    pub fn deadline(&self, idle: Duration) -> Option<Instant> {
        if self.pending.is_empty() { None } else { self.last_chunk.map(|at| at + idle) }
    }

    /// Forgets everything half-received.
    pub fn clear(&mut self) {
        self.pending.clear();
        self.buffered = 0;
        self.last_chunk = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_is_cut_and_put_together_again() {
        let payload: Vec<u8> = (0..40_000u32).map(|n| (n % 251) as u8).collect();
        let packets = encode_chunk_frames(7, &payload, MAX_PEER_CHUNK).unwrap();
        assert_eq!(packets.len(), 3);
        assert_eq!(packets[0][0], CHUNK_FIRST);
        assert_eq!(packets[1][0], 0);
        assert_eq!(packets[2][0], CHUNK_LAST);
        let mut assembler = ChunkAssembler::new();
        assert_eq!(assembler.push(&packets[0]), Ok(None));
        assert!(assembler.is_assembling());
        assert_eq!(assembler.push(&packets[1]), Ok(None));
        assert_eq!(assembler.push(&packets[2]), Ok(Some(payload)));
        assert!(!assembler.is_assembling());
    }

    #[test]
    fn an_empty_frame_is_one_message() {
        let packets = encode_chunk_frames(1, &[], MAX_PEER_CHUNK).unwrap();
        assert_eq!(packets, [vec![3, 0, 0, 0, 1, 0, 0, 0, 0, 0]]);
    }

    #[test]
    fn bad_sequences_are_refused() {
        let payload = vec![1u8; 3 * MAX_PEER_CHUNK];
        let packets = encode_chunk_frames(9, &payload, MAX_PEER_CHUNK).unwrap();
        let mut repeat = ChunkAssembler::new();
        repeat.push(&packets[0]).unwrap();
        assert_eq!(repeat.push(&packets[0]), Err("Duplicate first chunk"));
        let mut overlap = ChunkAssembler::new();
        overlap.push(&packets[0]).unwrap();
        overlap.push(&packets[1]).unwrap();
        overlap.push(&packets[1]).unwrap();
        assert_eq!(overlap.push(&packets[2]), Err("Unexpected continuation chunk"));
        let mut early = ChunkAssembler::new();
        early.push(&packets[0]).unwrap();
        assert_eq!(early.push(&packets[2]), Err("Truncated chunk sequence"));
        assert_eq!(ChunkAssembler::new().push(&packets[1]), Err("Unexpected continuation chunk"));
        assert_eq!(ChunkAssembler::new().push(&[0; 9]), Err("Short chunk header"));
        let mut flagged = packets[0].clone();
        flagged[0] = 0x04;
        assert_eq!(ChunkAssembler::new().push(&flagged), Err("Invalid chunk flags"));
    }

    #[test]
    fn a_frame_that_never_ends_is_noticed_by_its_deadline() {
        let packets = encode_chunk_frames(2, &vec![0u8; 2 * MAX_PEER_CHUNK], MAX_PEER_CHUNK).unwrap();
        let mut assembler = ChunkAssembler::new();
        assert!(assembler.deadline(Duration::from_secs(30)).is_none());
        assembler.push(&packets[0]).unwrap();
        assert!(assembler.deadline(Duration::from_secs(30)).is_some());
        assembler.clear();
        assert!(assembler.deadline(Duration::from_secs(30)).is_none());
    }
}
