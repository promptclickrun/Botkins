//! The service on the control socket, for the command line (`controlClient` of `terminal/socket.mjs`).
//!
//! Plain HTTP, one call per connection, JSON both ways: `POST /v1/call` with `{ method, args }`,
//! answered `{ ok: true, value }` or `{ ok: false, error: { message, code } }`; `GET /v1/hello`.
//! It works against the JavaScript host as well as the Rust one.

use std::{
    io::{self, Read, Write},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    time::Duration,
};

use bk_base::{Value, json};

use crate::{
    context::Client,
    output::{CliError, Result},
};

/// The most of an answer the client reads.
const MAX_ANSWER: usize = 256 * 1024 * 1024;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);

/// The service on a socket.
#[derive(Clone, Debug)]
pub struct Control {
    socket: PathBuf,
    timeout: Duration,
}

impl Control {
    /// A client that gives a call 60 seconds.
    pub fn new(socket: impl Into<PathBuf>) -> Self {
        Self { socket: socket.into(), timeout: DEFAULT_TIMEOUT }
    }

    /// A client with its own time limit for a call.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    fn refused(&self, error: &io::Error) -> CliError {
        let socket = self.socket.display();
        match error.kind() {
            io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => CliError::control(
                format!(
                    "Botkins isn't running here (no service answers on {socket}). Start it with `botkins service start`, or `botkins serve` in another terminal."
                ),
                "NOT_RUNNING",
            ),
            io::ErrorKind::PermissionDenied => CliError::control(
                format!(
                    "This user may not talk to the Botkins service ({socket} belongs to the user the service runs as). Run the command as that user, for example with `sudo -u botkins`, or as root."
                ),
                "DENIED",
            ),
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => CliError::control("The service didn't answer in time.", "TIMEOUT"),
            _ => CliError::control(format!("The service can't be reached: {}", system_message(error)), "UNREACHABLE"),
        }
    }

    fn exchange(&self, method: &str, target: &str, payload: Option<&Value>, timeout: Duration) -> Result<Value> {
        let mut stream = UnixStream::connect(&self.socket).map_err(|error| self.refused(&error))?;
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(timeout));
        let body = payload.map(bk_base::js::stringify);
        let mut request = format!("{method} {target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
        match &body {
            Some(body) => request.push_str(&format!("content-type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len())),
            None => request.push_str("\r\n"),
        }
        stream.write_all(request.as_bytes()).map_err(|error| self.refused(&error))?;
        let mut raw = Vec::new();
        let mut chunk = [0u8; 64 * 1024];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => {
                    raw.extend_from_slice(&chunk[..count]);
                    if raw.len() > MAX_ANSWER + 64 * 1024 {
                        return Err(self.bad_answer("That request is too large."));
                    }
                    if complete(&raw) {
                        break;
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(self.refused(&error)),
            }
        }
        let text = match body_of(&raw) {
            Some(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            None => String::new(),
        };
        serde_json::from_str(&text).map_err(|error| self.bad_answer(&json_message(&text, &error)))
    }

    fn bad_answer(&self, reason: &str) -> CliError {
        CliError::control(
            format!("The service sent an answer that isn't JSON ({reason}). Is something else listening on {}?", self.socket.display()),
            "BAD_ANSWER",
        )
    }
}

/// How V8 words a JSON text it can't read.
pub fn json_message(text: &str, error: &serde_json::Error) -> String {
    crate::jsonerr::message(text).unwrap_or_else(|| error.to_string())
}

/// What a system error says, as Node words it for a socket: `connect EACCES /path`.
fn system_message(error: &io::Error) -> String {
    error.to_string()
}

fn split_head(raw: &[u8]) -> Option<(&[u8], &[u8])> {
    raw.windows(4).position(|window| window == b"\r\n\r\n").map(|at| (&raw[..at], &raw[at + 4..]))
}

fn header(head: &[u8], name: &str) -> Option<String> {
    String::from_utf8_lossy(head).lines().skip(1).find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.trim().eq_ignore_ascii_case(name).then(|| value.trim().to_owned())
    })
}

/// Whether the whole answer has come, so the client need not wait for the connection to close.
fn complete(raw: &[u8]) -> bool {
    let Some((head, body)) = split_head(raw) else { return false };
    if header(head, "transfer-encoding").is_some_and(|value| value.eq_ignore_ascii_case("chunked")) {
        return body.ends_with(b"0\r\n\r\n");
    }
    header(head, "content-length").and_then(|length| length.parse::<usize>().ok()).is_some_and(|length| body.len() >= length)
}

fn body_of(raw: &[u8]) -> Option<Vec<u8>> {
    let (head, body) = split_head(raw)?;
    if header(head, "transfer-encoding").is_some_and(|value| value.eq_ignore_ascii_case("chunked")) {
        let mut out = Vec::new();
        let mut rest = body;
        loop {
            let line_end = rest.windows(2).position(|window| window == b"\r\n")?;
            let size = usize::from_str_radix(std::str::from_utf8(&rest[..line_end]).ok()?.split(';').next()?.trim(), 16).ok()?;
            rest = &rest[line_end + 2..];
            if size == 0 {
                return Some(out);
            }
            out.extend_from_slice(rest.get(..size)?);
            rest = rest.get(size + 2..)?;
        }
    }
    match header(head, "content-length").and_then(|length| length.parse::<usize>().ok()) {
        Some(length) => Some(body[..length.min(body.len())].to_vec()),
        None => Some(body.to_vec()),
    }
}

impl Client for Control {
    fn socket(&self) -> &Path {
        &self.socket
    }

    fn hello(&self) -> Result<Value> {
        self.exchange("GET", "/v1/hello", None, Duration::from_secs(5))
    }

    fn call(&self, method: &str, args: &[Value]) -> Result<Value> {
        let timeout = if method == "projects.clone" { self.timeout.max(Duration::from_secs(300)) } else { self.timeout };
        let payload = json!({"method": method, "args": args});
        let answer = self.exchange("POST", "/v1/call", Some(&payload), timeout)?;
        if answer.get("ok") == Some(&Value::Bool(true)) {
            return Ok(answer.get("value").cloned().unwrap_or(Value::Null));
        }
        let message = answer.pointer("/error/message").and_then(Value::as_str).unwrap_or("The service refused that call.");
        let code = answer.pointer("/error/code").and_then(Value::as_str).unwrap_or("FAILED");
        Err(CliError::control(message, code))
    }
}
