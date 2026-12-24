//! Timing spans for MCP tool calls made through Botkins' own client.
//!
//! Each call becomes one line `{ turn, server, tool, start, durationMs, source, ok, error? }` in
//! `<dir>/mcp-spans-YYYY-MM-DD.jsonl` (UTC day). Lines are buffered and written in batches, one append per file
//! per flush. When the server sent a `Server-Timing` header, its figure is used in place of the client's when the
//! two agree within [`SERVER_SLACK_MS`] (a server figure far off the client's is a clock or header bug).
//!
//! Follows `desktop/desktop/mcp-spans.mjs`. The one timer runs only while there is something to write.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use bk_base::{Json, Map, Value, js, json, time};
use parking_lot::Mutex;
use tokio::task::JoinHandle;

/// How far a server's figure may be from the client's to be believed.
pub const SERVER_SLACK_MS: f64 = 3000.0;
const FLUSH_MS: u64 = 5000;
const MAX_BUFFER: usize = 100;

/// The total duration in a `Server-Timing` header, in ms. Takes `total`, else the largest `dur`.
pub fn server_timing_ms(header: &str) -> Option<f64> {
    if header.is_empty() {
        return None;
    }
    let mut total: Option<f64> = None;
    let mut largest: Option<f64> = None;
    for metric in header.split(',') {
        let mut parts = metric.split(';').map(js::trim);
        let name = parts.next().unwrap_or("");
        let Some(dur) = parts.find_map(duration) else { continue };
        let value = js::parse_number(dur);
        if !value.is_finite() || value < 0.0 {
            continue;
        }
        if name.eq_ignore_ascii_case("total") {
            total = Some(value);
        }
        largest = Some(largest.unwrap_or(0.0).max(value));
    }
    total.or(largest)
}

/// `dur\s*=\s*"?([\d.]+)"?` over the whole parameter, case-insensitively.
fn duration(param: &str) -> Option<&str> {
    let lower = param.get(..3)?;
    if !lower.eq_ignore_ascii_case("dur") {
        return None;
    }
    let rest = js::trim_start(&param[3..]).strip_prefix('=')?;
    let rest = js::trim_start(rest);
    let rest = rest.strip_prefix('"').unwrap_or(rest);
    let rest = rest.strip_suffix('"').unwrap_or(rest);
    (!rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')).then_some(rest)
}

/// The duration to record, and where it came from: the server's when present and within `slack` of the client's.
pub fn span_duration(client_ms: f64, server_ms: Option<f64>, slack: f64) -> (i64, &'static str) {
    match server_ms {
        Some(server) if server.is_finite() && server >= 0.0 && (server - client_ms).abs() <= slack => (js::round(server) as i64, "server"),
        _ => (js::round(client_ms) as i64, "client"),
    }
}

/// One finished call.
#[derive(Clone, Debug, Default)]
pub struct Span<'a> {
    pub turn: Option<&'a str>,
    pub server: &'a str,
    pub tool: &'a str,
    pub start: Option<i64>,
    pub client_ms: f64,
    pub server_ms: Option<f64>,
    pub ok: bool,
    pub error: Option<&'a str>,
}

struct Buffer {
    spans: Vec<Value>,
    timer: Option<JoinHandle<()>>,
    made: bool,
}

/// Writes spans in batches.
#[derive(Clone)]
pub struct SpanWriter {
    dir: Option<PathBuf>,
    buffer: Arc<Mutex<Buffer>>,
    flush_ms: u64,
    max_buffer: usize,
}

impl SpanWriter {
    pub fn new(dir: Option<PathBuf>) -> Self {
        Self::with(dir, FLUSH_MS, MAX_BUFFER)
    }

    pub fn with(dir: Option<PathBuf>, flush_ms: u64, max_buffer: usize) -> Self {
        Self { dir, buffer: Arc::new(Mutex::new(Buffer { spans: Vec::new(), timer: None, made: false })), flush_ms, max_buffer }
    }

    /// How many spans wait to be written.
    pub fn pending(&self) -> usize {
        self.buffer.lock().spans.len()
    }

    /// Records one finished call.
    pub fn record(&self, span: Span) -> Value {
        let (duration, source) = span_duration(span.client_ms, span.server_ms, SERVER_SLACK_MS);
        let mut line = Map::new();
        line.insert("turn".into(), span.turn.map_or(Value::Null, |turn| json!(turn)));
        line.insert("server".into(), json!(span.server));
        line.insert("tool".into(), json!(span.tool));
        line.insert("start".into(), json!(span.start.unwrap_or_else(|| time::now_ms() - duration)));
        line.insert("durationMs".into(), json!(duration));
        line.insert("source".into(), json!(source));
        line.insert("ok".into(), json!(span.ok));
        if let Some(error) = span.error.filter(|error| !error.is_empty()) {
            line.insert("error".into(), json!(error));
        }
        let line = Value::Object(line);
        let mut buffer = self.buffer.lock();
        buffer.spans.push(line.clone());
        if buffer.spans.len() >= self.max_buffer {
            drop(buffer);
            self.flush();
        } else if buffer.timer.is_none() {
            let this = self.clone();
            let wait = Duration::from_millis(self.flush_ms);
            buffer.timer = Some(tokio::spawn(async move {
                tokio::time::sleep(wait).await;
                this.buffer.lock().timer = None;
                this.flush();
            }));
        }
        line
    }

    /// Writes what waits, now.
    pub fn flush(&self) {
        let (spans, made) = {
            let mut buffer = self.buffer.lock();
            if let Some(timer) = buffer.timer.take() {
                timer.abort();
            }
            (std::mem::take(&mut buffer.spans), buffer.made)
        };
        let Some(dir) = self.dir.as_ref().filter(|_| !spans.is_empty()) else { return };
        let mut by_day: Vec<(String, String)> = Vec::new();
        for span in &spans {
            let day = time::iso(span.number("start").unwrap_or(0.0) as i64)[..10].to_owned();
            let text = format!("{}\n", js::stringify(span));
            match by_day.iter_mut().find(|(held, _)| *held == day) {
                Some((_, held)) => held.push_str(&text),
                None => by_day.push((day, text)),
            }
        }
        // Spans are best effort: a full disk must not fail a tool call.
        let _ = write_days(dir, &by_day, made);
        self.buffer.lock().made = true;
    }
}

fn write_days(dir: &std::path::Path, days: &[(String, String)], made: bool) -> std::io::Result<()> {
    use std::io::Write;
    if !made {
        std::fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
    }
    for (day, text) in days {
        let mut options = std::fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(dir.join(format!("mcp-spans-{day}.jsonl")))?.write_all(text.as_bytes())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_timing_header_gives_its_total_or_its_largest_figure() {
        assert_eq!(server_timing_ms("db;dur=53, app;dur=47.2"), Some(53.0));
        assert_eq!(server_timing_ms("db;dur=53, total;dur=20"), Some(20.0));
        assert_eq!(server_timing_ms("cache;desc=\"Cache Read\";dur=\"23.2\""), Some(23.2));
        assert_eq!(server_timing_ms("miss"), None);
        assert_eq!(server_timing_ms(""), None);
        assert_eq!(server_timing_ms("a;dur=1.2.3"), None);
    }

    #[test]
    fn the_servers_figure_wins_only_when_it_agrees() {
        assert_eq!(span_duration(1000.0, Some(900.4), SERVER_SLACK_MS), (900, "server"));
        assert_eq!(span_duration(1000.0, Some(9000.0), SERVER_SLACK_MS), (1000, "client"));
        assert_eq!(span_duration(1000.4, None, SERVER_SLACK_MS), (1000, "client"));
    }

    #[tokio::test]
    async fn spans_are_written_by_day_and_the_timer_runs_only_while_something_waits() {
        let dir = tempfile::tempdir().expect("a folder");
        let writer = SpanWriter::with(Some(dir.path().join("spans")), 50, 100);
        writer.record(Span { turn: Some("t1"), server: "S", tool: "echo", start: Some(1_700_000_000_000), client_ms: 12.0, ok: true, ..Span::default() });
        writer.record(Span { server: "S", tool: "bad", start: Some(1_700_100_000_000), client_ms: 5.0, ok: false, error: Some("boom"), ..Span::default() });
        assert_eq!(writer.pending(), 2);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(writer.pending(), 0);
        let first = std::fs::read_to_string(dir.path().join("spans/mcp-spans-2023-11-14.jsonl")).expect("a day");
        assert_eq!(first, "{\"turn\":\"t1\",\"server\":\"S\",\"tool\":\"echo\",\"start\":1700000000000,\"durationMs\":12,\"source\":\"client\",\"ok\":true}\n");
        let second = std::fs::read_to_string(dir.path().join("spans/mcp-spans-2023-11-16.jsonl")).expect("another day");
        assert!(second.contains("\"error\":\"boom\""));
        assert!(writer.buffer.lock().timer.is_none());
    }
}
