//! What makes a server the same server, and how a failed call is told: the pure parts of `mcp-apps.mjs`.
//!
//! The sentences here are the ones the model reads; they are copied word for word.

use std::fmt;
use std::sync::LazyLock;

use bk_base::{Json, Map, Value, js, json};
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::client::{ClientError, Drop, Kind};

/// The first `count` hex digits of a text's SHA-256.
pub fn sha256_hex(text: &str, count: usize) -> String {
    let digest: String = Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    digest[..count.min(digest.len())].to_owned()
}

/// `text.length > max ? text.slice(0, max - 1) + "…" : text`.
pub fn clip(text: &str, max: usize) -> String {
    if js::len(text) > max { format!("{}…", js::head(text, max.saturating_sub(1))) } else { text.to_owned() }
}

/// What makes a server the same server: its kind, its address or program, and which secrets it uses.
///
/// The secrets are kept as references to the vault: a new value is a new reference, so the key changes with it.
pub fn server_key(server: &Value) -> String {
    let mut shape = Map::new();
    let mut take = |name: &str, value: Option<&Value>| {
        if let Some(value) = value.filter(|value| !value.is_null() || server.has(name)) {
            shape.insert(name.to_owned(), value.clone());
        }
    };
    take("type", server.get("type"));
    take("url", server.get("url"));
    take("command", server.get("command"));
    take("args", server.get("args"));
    let cwd = server.get("cwd").filter(|value| !value.is_null()).or_else(|| server.get("workingDirectory"));
    if let Some(cwd) = cwd.filter(|value| !value.is_null()) {
        shape.insert("cwd".to_owned(), cwd.clone());
    }
    shape.insert("env".to_owned(), server.get("env").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!({})));
    shape.insert("headers".to_owned(), server.get("headers").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!({})));
    shape.insert("oauth".to_owned(), json!(server.truthy("oauth")));
    sha256_hex(&js::stringify(&Value::Object(shape)), 24)
}

/// Whether running a tool twice is harmless: it says it only reads, and doesn't say it destroys anything.
pub fn safe_to_repeat(tool: &Value) -> bool {
    tool.at("annotations").yes("readOnlyHint") && !tool.at("annotations").yes("destructiveHint")
}

/// What a result says, as text for the model: never `_meta`.
pub fn result_text(result: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    for item in result.list("content") {
        match item.text("type") {
            Some("text") if item.at("text").is_string() => parts.push(item.text("text").unwrap_or("").to_owned()),
            Some(kind @ ("image" | "audio")) => parts.push(format!("[{kind}]")),
            Some("resource") if item.at("resource").at("text").is_string() => parts.push(item.at("resource").text("text").unwrap_or("").to_owned()),
            Some("resource_link") if item.at("uri").is_string() => parts.push(item.text("uri").unwrap_or("").to_owned()),
            _ => {}
        }
    }
    if parts.is_empty() && result.at("structuredContent").is_object() {
        parts.push(js::stringify(result.at("structuredContent")));
    }
    parts.join("\n")
}

/// The one failure of a call for a reason of its server's (it couldn't be reached, its sign-in was refused, it
/// timed out, it dropped, it no longer has the tool): `code` says which, `retry` whether trying again may help.
#[derive(Clone, Debug)]
pub struct CallError {
    pub code: String,
    pub server: String,
    /// The one line the model reads.
    pub message: String,
    pub reason: String,
    pub retry: bool,
    /// Set once the failure was written to the server's state.
    pub logged: bool,
}

impl CallError {
    pub fn new(code: &str, server: &str, message: String, reason: &str, retry: bool) -> Self {
        Self { code: code.to_owned(), server: server.to_owned(), message, reason: reason.to_owned(), retry, logged: false }
    }
}

impl fmt::Display for CallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CallError {}

/// What goes wrong in this crate's connections and calls.
#[derive(Clone, Debug)]
pub enum Fault {
    /// A failure of the server's, said for the model.
    Call(CallError),
    /// A failure of the client.
    Client(ClientError),
    /// Anything else, in a sentence.
    Plain(String),
}

impl Fault {
    /// Whether the failure was already written to the server's state.
    pub fn is_logged(&self) -> bool {
        match self {
            Self::Call(error) => error.logged,
            Self::Client(error) => error.logged,
            Self::Plain(_) => false,
        }
    }

    /// The same failure, marked as written to the server's state.
    pub fn logged(mut self) -> Self {
        match &mut self {
            Self::Call(error) => error.logged = true,
            Self::Client(error) => error.logged = true,
            Self::Plain(_) => {}
        }
        self
    }
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Call(error) => error.fmt(f),
            Self::Client(error) => error.fmt(f),
            Self::Plain(text) => f.write_str(text),
        }
    }
}

impl std::error::Error for Fault {}

impl From<ClientError> for Fault {
    fn from(error: ClientError) -> Self {
        Self::Client(error)
    }
}

impl From<CallError> for Fault {
    fn from(error: CallError) -> Self {
        Self::Call(error)
    }
}

impl From<bk_base::Error> for Fault {
    fn from(error: bk_base::Error) -> Self {
        Self::Plain(error.shown().to_owned())
    }
}

impl From<String> for Fault {
    fn from(text: String) -> Self {
        Self::Plain(text)
    }
}

impl From<&str> for Fault {
    fn from(text: &str) -> Self {
        Self::Plain(text.to_owned())
    }
}

static ADDRESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)(?-u:\b)(?:https?|wss?)://[^\s"'<>]+"#).expect("a fixed pattern"));

/// A failure's code and a reason fit for a log line and `mcp_server_state`: no address beyond its origin, no secret.
pub fn failure_of(error: &Fault, scrub: &dyn Fn(&str) -> String) -> (String, String) {
    let (raw, auth, timeout) = match error {
        Fault::Call(error) => return (error.code.clone(), error.reason.clone()),
        Fault::Client(error) => (error.message.clone(), error.is_auth(), error.kind == Kind::Timeout),
        Fault::Plain(text) => (text.clone(), has_unauthorized(text), false),
    };
    let lower = raw.to_lowercase();
    let timed_out = timeout || ["timeout", "timedout", "timed out", "time out"].iter().any(|word| lower.contains(word));
    let code = if auth {
        "mcp_auth"
    } else if timed_out {
        "mcp_timeout"
    } else {
        "mcp_unreachable"
    };
    let without_addresses = ADDRESS.replace_all(&raw, |found: &regex::Captures| match url::Url::parse(&found[0]) {
        Ok(url) => url.origin().ascii_serialization(),
        Err(_) => "[address]".to_owned(),
    });
    let reason = scrub(&without_addresses);
    let collapsed = js::one_line(&reason);
    (code.to_owned(), clip(&collapsed, 160))
}

fn has_unauthorized(text: &str) -> bool {
    ClientError::other(text).is_auth()
}

/// How a connection dropped under a request, from the error the client gave. `session` is the session id the
/// server had issued when the request went out.
pub fn drop_of(error: &Fault, session: bool) -> Option<Drop> {
    match error {
        Fault::Client(error) => error.dropped(session),
        _ => None,
    }
}

/// How servers say they don't know a tool: "Unknown tool", "Tool not found", "Tool 'x' not found", "No such tool".
static UNKNOWN_TOOL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)unknown tool|tool[^.]*not found|no such tool").expect("a fixed pattern"));

/// Whether the server said it doesn't know a tool (an MCP "Unknown tool" error).
pub fn unknown_tool(error: &Fault) -> bool {
    match error {
        Fault::Client(error) => matches!(error.rpc_code, Some(-32602 | -32601)) && UNKNOWN_TOOL.is_match(&error.message),
        _ => false,
    }
}

/// Whether a tools/call result is an error whose text says the server doesn't know the tool. Stricter than
/// [`unknown_tool`]: a tool's own error ("Tool error: file not found") must not count, so only "unknown tool",
/// "tool not found", "no such tool" and "tool <its name> not found" do.
pub fn unknown_tool_result(result: &Value, name: &str) -> bool {
    if !result.yes("isError") || !result.at("content").is_array() {
        return false;
    }
    let named = if name.is_empty() { String::new() } else { format!(r#"|\btool\s+["'`]?{}["'`]?\s+(?:was\s+|is\s+)?not found"#, regex::escape(name)) };
    let pattern = format!(r"(?i)(?-u:\b)unknown tool(?-u:\b)|(?-u:\b)tool not found(?-u:\b)|(?-u:\b)no such tool(?-u:\b){named}");
    let Ok(said) = Regex::new(&pattern) else { return false };
    result
        .list("content")
        .iter()
        .any(|part| part.text("type") == Some("text") && part.at("text").is_string() && said.is_match(js::head(part.text("text").unwrap_or(""), 500)))
}

/// What the person's server is called in a failure: `"name"`, and its plugin when it is one.
pub struct Named<'a> {
    pub id: &'a str,
    pub name: &'a str,
}

/// How a failure is worded; see [`call_error_message`].
#[derive(Clone, Debug)]
pub struct Said<'a> {
    pub reason: &'a str,
    pub tool: &'a str,
    pub attempts: u32,
    pub seconds: u64,
    pub composio: bool,
    pub unsafe_call: bool,
}

impl Default for Said<'_> {
    fn default() -> Self {
        Self { reason: "", tool: "", attempts: 2, seconds: 0, composio: false, unsafe_call: false }
    }
}

static PLUGIN_SERVER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^plugin-mcp:([^:]+):").expect("a fixed pattern"));

/// The one line for each failure (spec 3.3). `server` is the server as a turn holds it.
pub fn call_error_message(code: &str, server: &Named, said: &Said) -> String {
    let name = format!("\"{}\"", server.name);
    let plugin = PLUGIN_SERVER.captures(server.id).map(|found| found[1].to_owned());
    match code {
        "mcp_unreachable" => format!(
            "MCP server {name} is unreachable: {} ({} {} over {}s). Its tools stay listed; try again in a minute or tell the person to check Settings > MCP servers.",
            said.reason,
            said.attempts,
            if said.attempts == 1 { "attempt" } else { "attempts" },
            said.seconds
        ),
        "mcp_auth" => {
            let fix = if said.composio {
                "Tell the person to open Settings > Marketplace > Apps and sign in to Composio again.".to_owned()
            } else if let Some(plugin) = plugin {
                format!("Tell the person to sign in to {plugin} again in Settings > Plugins.")
            } else {
                format!("Tell the person to open Settings > MCP servers > {} and sign in.", server.name)
            };
            format!("MCP server {name} needs sign-in again: {}. {fix}", said.reason)
        }
        "mcp_timeout" => format!(
            "MCP server {name} timed out on {} after {}s.{}",
            said.tool,
            said.seconds,
            if said.unsafe_call { " It may or may not have run. Check before you retry." } else { "" }
        ),
        "mcp_outcome_unknown" => format!("MCP server {name} dropped while running {}; it may or may not have run. Check before you retry.", said.tool),
        "mcp_tool_missing" => format!("MCP server {name} no longer has {}. Its tool list was refreshed; search again.", said.tool),
        _ => format!("MCP server {name} failed on {}: {}", said.tool, said.reason),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_keeps_its_key_until_what_matters_changes() {
        let a = json!({"id":"1","name":"A","type":"http","url":"https://x.test/mcp","headers":{"Authorization":"vault:1"},"enabled":true});
        let same = json!({"id":"2","name":"B","type":"http","url":"https://x.test/mcp","headers":{"Authorization":"vault:1"},"enabled":false});
        let other = json!({"id":"1","name":"A","type":"http","url":"https://x.test/mcp","headers":{"Authorization":"vault:2"}});
        assert_eq!(server_key(&a), server_key(&same));
        assert_ne!(server_key(&a), server_key(&other));
        assert_eq!(server_key(&a).len(), 24);
    }

    #[test]
    fn a_failure_is_told_without_its_address() {
        let error = Fault::Plain("connect to https://user:pw@x.test/path?token=1 failed".to_owned());
        let (code, reason) = failure_of(&error, &|text| text.to_owned());
        assert_eq!(code, "mcp_unreachable");
        assert_eq!(reason, "connect to https://x.test failed");
        let (code, _) = failure_of(&Fault::Plain("Request timed out".into()), &|text| text.to_owned());
        assert_eq!(code, "mcp_timeout");
        let (code, _) = failure_of(&Fault::Client(ClientError::http(401, "Error POSTing to endpoint: no")), &|text| text.to_owned());
        assert_eq!(code, "mcp_auth");
    }

    #[test]
    fn an_unknown_tool_is_told_from_a_tool_error() {
        let said = json!({"isError":true,"content":[{"type":"text","text":"Tool 'echo' not found"}]});
        assert!(unknown_tool_result(&said, "echo"));
        assert!(!unknown_tool_result(&json!({"isError":true,"content":[{"type":"text","text":"Tool error: file not found"}]}), "echo"));
    }

    #[test]
    fn the_sentences_are_the_ones_the_model_reads() {
        let server = Named { id: "plugin-mcp:acme:x", name: "Acme" };
        assert_eq!(
            call_error_message("mcp_auth", &server, &Said { reason: "no", ..Said::default() }),
            "MCP server \"Acme\" needs sign-in again: no. Tell the person to sign in to acme again in Settings > Plugins."
        );
        assert_eq!(
            call_error_message("mcp_unreachable", &Named { id: "1", name: "S" }, &Said { reason: "down", attempts: 1, seconds: 3, ..Said::default() }),
            "MCP server \"S\" is unreachable: down (1 attempt over 3s). Its tools stay listed; try again in a minute or tell the person to check Settings > MCP servers."
        );
    }
}
