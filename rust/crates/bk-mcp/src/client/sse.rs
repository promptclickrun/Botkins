//! Server-sent events: the stream a server answers a request with, or sends its notices on.

/// One event of a stream.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Event {
    /// The `event` field; empty is a plain message.
    pub name: String,
    pub data: String,
    pub id: Option<String>,
    /// The server's wish for how long to wait before it is reconnected to, in milliseconds.
    pub retry: Option<u64>,
}

/// The most bytes of one line or of one event's data that are kept. A server that sends more loses that event: a
/// stream that never ends a line cannot make the reader's memory grow without end.
pub const MAX_EVENT: usize = 32 * 1024 * 1024;

/// Cuts a byte stream into events (as the EventSource standard reads one).
pub struct Parser {
    limit: usize,
    /// The line being read is past the limit: the rest of it is dropped as it comes.
    skipping: bool,
    /// The event being read lost a line or has too much data: it is dropped when it ends.
    oversize: bool,
    size: usize,
    pending: Vec<u8>,
    started: bool,
    event: Event,
    data: Vec<String>,
    has_data: bool,
    /// The last line ended with a carriage return: a line feed next belongs to it.
    after_cr: bool,
}

impl Default for Parser {
    fn default() -> Self {
        Self::with_limit(MAX_EVENT)
    }
}

impl Parser {
    /// A parser that keeps at most `limit` bytes of a line or of an event's data.
    pub fn with_limit(limit: usize) -> Self {
        Self {
            limit,
            skipping: false,
            oversize: false,
            size: 0,
            pending: Vec::new(),
            started: false,
            event: Event::default(),
            data: Vec::new(),
            has_data: false,
            after_cr: false,
        }
    }

    /// Takes bytes; gives the events they finished.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Event> {
        let mut out = Vec::new();
        for &byte in bytes {
            if self.after_cr {
                self.after_cr = false;
                if byte == b'\n' {
                    continue;
                }
            }
            match byte {
                b'\n' | b'\r' => {
                    self.after_cr = byte == b'\r';
                    let line = std::mem::take(&mut self.pending);
                    if std::mem::take(&mut self.skipping) {
                        self.oversize = true;
                    } else {
                        self.line(&line, &mut out);
                    }
                }
                _ if self.skipping => {}
                _ if self.pending.len() >= self.limit => {
                    self.pending = Vec::new();
                    self.skipping = true;
                }
                other => self.pending.push(other),
            }
        }
        out
    }

    fn line(&mut self, bytes: &[u8], out: &mut Vec<Event>) {
        let mut text = String::from_utf8_lossy(bytes).into_owned();
        if !self.started {
            self.started = true;
            if let Some(rest) = text.strip_prefix('\u{feff}') {
                text = rest.to_owned();
            }
        }
        if text.is_empty() {
            if self.oversize {
                self.event = Event::default();
            } else if self.has_data || self.event.id.is_some() || self.event.retry.is_some() || !self.event.name.is_empty() {
                let mut event = std::mem::take(&mut self.event);
                event.data = self.data.join("\n");
                // An event with only an id or a retry still carries those to the reader.
                if self.has_data || event.id.is_some() || event.retry.is_some() {
                    out.push(event);
                }
            }
            self.data.clear();
            self.has_data = false;
            self.oversize = false;
            self.size = 0;
            return;
        }
        if text.starts_with(':') {
            return;
        }
        let (field, value) = match text.split_once(':') {
            Some((field, value)) => (field, value.strip_prefix(' ').unwrap_or(value)),
            None => (text.as_str(), ""),
        };
        match field {
            "event" => self.event.name = value.to_owned(),
            "data" => {
                self.size += value.len();
                if self.size > self.limit {
                    self.oversize = true;
                    self.data.clear();
                } else if !self.oversize {
                    self.data.push(value.to_owned());
                    self.has_data = true;
                }
            }
            "id" if !value.contains('\0') => self.event.id = Some(value.to_owned()),
            "retry" if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) => self.event.retry = value.parse().ok(),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_are_cut_at_blank_lines_in_every_line_ending() {
        let mut parser = Parser::default();
        let mut events = parser.feed(b"event: endpoint\r\ndata: /m?s=1\r\n\r\ndata: {\"a\":1}\ndata: 2\n\n: comment\nid: 7\ndata: x\r\r");
        assert_eq!(events.len(), 3);
        assert_eq!(events.remove(0), Event { name: "endpoint".into(), data: "/m?s=1".into(), id: None, retry: None });
        assert_eq!(events[0].data, "{\"a\":1}\n2");
        assert_eq!((events[1].id.as_deref(), events[1].data.as_str()), (Some("7"), "x"));
    }

    #[test]
    fn a_line_or_an_event_past_the_limit_is_dropped_and_the_next_one_read() {
        let mut parser = Parser::with_limit(16);
        let mut input = b"data: ".to_vec();
        input.extend(std::iter::repeat_n(b'x', 1000));
        input.extend_from_slice(b"\n\ndata: ok\n\ndata: aaaaaaaaaa\ndata: bbbbbbbbbb\n\ndata: fine\n\n");
        let events = parser.feed(&input);
        let data: Vec<&str> = events.iter().map(|event| event.data.as_str()).collect();
        assert_eq!(data, ["ok", "fine"]);
        assert!(parser.pending.capacity() < 4096, "nothing was kept for the long line");
    }

    #[test]
    fn a_split_chunk_is_joined_and_a_priming_event_has_no_data() {
        let mut parser = Parser::default();
        assert!(parser.feed(b"da").is_empty());
        assert!(parser.feed(b"ta: hel").is_empty());
        let events = parser.feed(b"lo\n\nid: 3\nretry: 2500\n\n");
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].data, "hello");
        assert_eq!((events[1].id.as_deref(), events[1].retry, events[1].data.as_str()), (Some("3"), Some(2500), ""));
    }
}
