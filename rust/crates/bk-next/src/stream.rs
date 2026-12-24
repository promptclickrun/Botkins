//! Cuts the engine's event stream into events.
//!
//! The engine sends the events of every session on one stream, and one event can hold a whole
//! file (a patch preview). What was read is never read again on the next chunk, and an event over
//! the limit is skipped to its end instead of being kept.

/// The largest event that is read.
pub const EVENT_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    /// One event's data.
    Data(Vec<u8>),
    /// An event over the limit went by unread.
    Oversized,
}

pub struct EventCutter {
    /// The event so far, without the line that is still being read when it was skipped.
    event: Vec<u8>,
    /// How much of the current line has gone by, and its last byte.
    line: usize,
    last: u8,
    skipping: bool,
    limit: usize,
}

impl EventCutter {
    pub fn new(limit: usize) -> Self {
        Self { event: Vec::new(), line: 0, last: 0, skipping: false, limit }
    }

    pub fn push(&mut self, chunk: &[u8], out: &mut Vec<Frame>) {
        let mut start = 0;
        while start < chunk.len() {
            let newline = chunk[start..].iter().position(|byte| *byte == b'\n').map(|at| start + at);
            let end = newline.unwrap_or(chunk.len());
            self.line += end - start;
            if end > start {
                self.last = chunk[end - 1];
            }
            let blank = newline.is_some() && (self.line == 0 || (self.line == 1 && self.last == b'\r'));
            if blank {
                if !self.skipping && !self.event.is_empty() {
                    let data = data_of(&self.event);
                    if !data.is_empty() {
                        out.push(Frame::Data(data));
                    }
                }
                self.skipping = false;
                self.event.clear();
            } else if !self.skipping {
                let part = &chunk[start..newline.map_or(end, |at| at + 1)];
                if self.event.len() + part.len() > self.limit {
                    self.skipping = true;
                    self.event = Vec::new();
                    out.push(Frame::Oversized);
                } else {
                    self.event.extend_from_slice(part);
                }
            }
            if newline.is_some() {
                self.line = 0;
            }
            start = end + 1;
        }
        // One large event must not keep its room for the life of the stream.
        if self.event.is_empty() && self.event.capacity() > 256 * 1024 {
            self.event = Vec::new();
        }
    }
}

fn data_of(event: &[u8]) -> Vec<u8> {
    let mut data = Vec::new();
    for line in event.split(|byte| *byte == b'\n') {
        if let Some(rest) = line.strip_prefix(b"data:") {
            data.extend_from_slice(rest.trim_ascii());
        }
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cut(chunks: &[&[u8]], limit: usize) -> Vec<Frame> {
        let mut cutter = EventCutter::new(limit);
        let mut out = Vec::new();
        for chunk in chunks {
            cutter.push(chunk, &mut out);
        }
        out
    }

    #[test]
    fn events_come_whole_however_the_stream_is_cut() {
        let stream = b"id: 1\ndata: {\"a\":1}\n\n: heartbeat\n\ndata: {\"b\":2}\r\n\r\n";
        let want = vec![Frame::Data(b"{\"a\":1}".to_vec()), Frame::Data(b"{\"b\":2}".to_vec())];
        assert_eq!(cut(&[stream], 1024), want);
        let bytes: Vec<&[u8]> = stream.chunks(1).collect();
        assert_eq!(cut(&bytes, 1024), want);
    }

    #[test]
    fn an_event_over_the_limit_is_skipped_and_the_next_one_is_read() {
        let mut large = b"data: ".to_vec();
        large.extend(vec![b'x'; 100]);
        large.extend_from_slice(b"\nmore: x\n\ndata: next\n\n");
        assert_eq!(cut(&[&large[..40], &large[40..]], 64), vec![Frame::Oversized, Frame::Data(b"next".to_vec())]);
    }
}
