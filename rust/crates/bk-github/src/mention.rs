//! Handles, mentions and the GitHub command line's words (desktop/desktop/workflow-github.mjs).

use bk_base::{Json, Value, js, json};

use crate::jsx::or_empty;

pub const GH_INSTALL_URL: &str = "https://cli.github.com/";
pub const GH_DEVICE_URL: &str = "https://github.com/login/device";
pub const DEFAULT_BOT_MENTION: &str = "@botkins-agent";

/// The event names a GitHub trigger takes.
pub const GITHUB_EVENT_KINDS: [&str; 12] = [
    "issue.opened",
    "issue.closed",
    "issue.labeled",
    "pr.opened",
    "pr.updated",
    "pr.reviewRequested",
    "pr.reviewSubmitted",
    "pr.checksFailed",
    "pr.merged",
    "comment",
    "mention",
    "assigned",
];

/// The names older workflows were saved with.
pub const LEGACY_GITHUB_EVENT_KINDS: [&str; 9] =
    ["pr_opened", "pr_updated", "pr_review", "ci_status", "issue_opened", "issue_updated", "issue_comment", "user_mentioned", "bot_mentioned"];

/// The events that need pull requests listed.
pub const PR_EVENTS: [&str; 14] = [
    "pr.opened",
    "pr.updated",
    "pr.reviewrequested",
    "pr.reviewsubmitted",
    "pr.checksfailed",
    "pr.merged",
    "mention",
    "assigned",
    "pr_opened",
    "pr_updated",
    "pr_review",
    "ci_status",
    "user_mentioned",
    "bot_mentioned",
];
/// The events that need issues listed.
pub const ISSUE_EVENTS: [&str; 9] =
    ["issue.opened", "issue.closed", "issue.labeled", "mention", "assigned", "issue_opened", "issue_updated", "user_mentioned", "bot_mentioned"];
/// The events that need comments listed.
pub const COMMENT_EVENTS: [&str; 5] = ["comment", "mention", "issue_comment", "user_mentioned", "bot_mentioned"];

/// JavaScript's `\s`, to put in a class.
pub const WS: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

/// `Boolean(/^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(text))`.
pub fn is_handle(text: &str) -> bool {
    let bytes = text.as_bytes();
    (1..=39).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase() | bytes[0].is_ascii_digit()
        && bytes[1..].iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// `raw.trim().replace(/^@+/, "").toLowerCase()` for a handle.
pub fn clean_handle(raw: &str) -> String {
    js::trim(raw).trim_start_matches('@').to_lowercase()
}

/// Parses a comma- or space-separated mention handle string into `@handle` tokens.
pub fn parse_mention_handles(raw: &Value, fallback: &str) -> Vec<String> {
    let source = match raw.as_str() {
        Some(text) if !js::trim(text).is_empty() => text,
        _ => fallback,
    };
    if source.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    for part in source.split(|c: char| js::is_space(c) || c == ',') {
        let cleaned = clean_handle(part);
        if cleaned.is_empty() || !is_handle(&cleaned) {
            continue;
        }
        let handle = format!("@{cleaned}");
        if !out.contains(&handle) {
            out.push(handle);
        }
    }
    out
}

/// What JavaScript's case-insensitive regex treats as one letter: ASCII folds, other letters by their capital.
fn canon(c: char) -> char {
    if c.is_ascii() {
        return c.to_ascii_uppercase();
    }
    let mut upper = c.to_uppercase();
    match (upper.next(), upper.next()) {
        (Some(u), None) if !u.is_ascii() => u,
        _ => c,
    }
}

/// Whether `text` begins with `name`, letters of either case alike. Gives the byte length of what matched.
pub fn starts_with_ci(text: &str, name: &str) -> Option<usize> {
    let mut seen = text.char_indices();
    let mut end = 0;
    for wanted in name.chars() {
        let (at, c) = seen.next()?;
        if canon(c) != canon(wanted) {
            return None;
        }
        end = at + c.len_utf8();
    }
    Some(if name.is_empty() { 0 } else { end })
}

fn is_before_ok(c: char) -> bool {
    !(c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// The end (a byte) of the first `(^|[^a-zA-Z0-9_.-])(@handle)(?![a-zA-Z0-9_-]|\.[a-zA-Z])` in the text, letters of either case alike.
pub fn mention_end(text: &str, handle: &str) -> Option<usize> {
    for (at, _) in text.char_indices() {
        let Some(len) = starts_with_ci(&text[at..], handle) else { continue };
        let before_ok = at == 0 || text[..at].chars().next_back().is_some_and(is_before_ok);
        if !before_ok {
            continue;
        }
        let rest = &text[at + len..];
        let mut next = rest.chars();
        let blocked = match next.next() {
            Some(c) if c.is_ascii_alphanumeric() || c == '_' || c == '-' => true,
            Some('.') => next.next().is_some_and(|c| c.is_ascii_alphabetic()),
            _ => false,
        };
        if !blocked {
            return Some(at + len);
        }
    }
    None
}

/// The first `@handle` mention in `text`, as the handle in lower case (word-bounded, so `foo@botkins-agent.com` and `@botkins-agent-dev` don't match).
pub fn find_mention_in_text(text: &Value, handles: &[Value]) -> Option<String> {
    let text = text.as_str().filter(|text| !text.is_empty())?;
    for raw in handles {
        let handle = js::trim(&or_empty(raw)).to_owned();
        if handle.is_empty() {
            continue;
        }
        let at_handle = if handle.starts_with('@') { handle } else { format!("@{handle}") };
        if mention_end(text, &at_handle).is_some() {
            return Some(at_handle.to_lowercase());
        }
    }
    None
}

/// `findMentionInText` for text and handles that are known to be text.
pub fn find_mention(text: &str, handles: &[String]) -> Option<String> {
    let handles: Vec<Value> = handles.iter().map(|handle| Value::String(handle.clone())).collect();
    find_mention_in_text(&Value::String(text.to_owned()), &handles)
}

/// What `gh auth status` says.
#[derive(Clone, Debug, PartialEq)]
pub struct AuthStatus {
    pub authenticated: bool,
    pub login: Option<String>,
    pub scopes: Vec<String>,
}

impl AuthStatus {
    pub fn to_value(&self) -> Value {
        json!({"authenticated": self.authenticated, "login": self.login, "scopes": self.scopes})
    }
}

pattern!(NOT_LOGGED_IN, "not logged into any github hosts|you are not logged in|failed to log in");
pattern!(LOGGED_IN, "logged in to [^{WS}]+");
pattern!(ACCOUNT, "logged in to [^{WS}]+ account[{WS}]+([a-zA-Z0-9-]+)(?-u:\\b)");
pattern!(AS_LOGIN, "logged in to [^{WS}]+ as[{WS}]+([a-zA-Z0-9-]+)(?-u:\\b)");
pattern!(SCOPES, "token scopes:[{WS}]*([^\\n]+)");

/// Parses `gh auth status` output across old and new versions of the command line.
pub fn parse_gh_auth_status(output: &str) -> AuthStatus {
    let none = AuthStatus { authenticated: false, login: None, scopes: Vec::new() };
    if js::trim(output).is_empty() {
        return none;
    }
    // Letters of either case alike, for ASCII only, as JavaScript's flag does: byte offsets stay the same.
    let lowered = output.to_ascii_lowercase();
    if NOT_LOGGED_IN.is_match(&lowered) {
        return none;
    }
    let logged_in = LOGGED_IN.is_match(&lowered);
    let account =
        ACCOUNT.captures(&lowered).or_else(|| AS_LOGIN.captures(&lowered)).and_then(|found| found.get(1)).map(|login| output[login.range()].to_owned());
    let scopes = SCOPES
        .captures(&lowered)
        .and_then(|found| found.get(1))
        .map(|list| {
            output[list.range()]
                .split(',')
                .map(|scope| js::trim(&scope.chars().filter(|c| !(matches!(c, '\'' | '"') || js::is_space(*c))).collect::<String>()).to_owned())
                .filter(|scope| !scope.is_empty())
                .collect()
        })
        .unwrap_or_default();
    AuthStatus { authenticated: logged_in || account.is_some(), login: account, scopes }
}

pattern!(DEVICE_URL, "https://github\\.com/login/device[^{WS})'\"]*");
pattern!(ONE_TIME, "one-time code[:{WS}]+([a-z0-9]{{4}}-[a-z0-9]{{4}})");
pattern!(CODE, "(?-u:\\b)([A-Z0-9]{{4}}-[A-Z0-9]{{4}})(?-u:\\b)");

/// The one-time code and the address of `gh auth login --web`.
pub fn parse_gh_device_output(output: &str) -> (Option<String>, Option<String>) {
    let lowered = output.to_ascii_lowercase();
    let url = DEVICE_URL.find(&lowered).map(|found| output[found.range()].to_owned());
    let code = ONE_TIME
        .captures(&lowered)
        .and_then(|found| found.get(1))
        .map(|code| output[code.range()].to_uppercase())
        .or_else(|| CODE.captures(output).and_then(|found| found.get(1)).map(|code| code.as_str().to_uppercase()));
    let url = url.or_else(|| code.as_ref().map(|_| GH_DEVICE_URL.to_owned()));
    (code, url)
}

/// `{ code, url }` as a value, null for what isn't there.
pub fn device_output_value(output: &str) -> Value {
    let (code, url) = parse_gh_device_output(output);
    json!({"code": code, "url": url})
}

/// `labels.map(l => typeof l === "string" ? l : l?.name || "").filter(Boolean).join(", ")`.
pub fn extract_labels(labels: &Value) -> String {
    let Some(items) = labels.as_array() else { return String::new() };
    items
        .iter()
        .map(|label| if let Some(text) = label.as_str() { text.to_owned() } else { or_empty(label.at("name")) })
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

pattern!(ITEM_NUMBER, "/(?:issues|pull|pulls)/([0-9]+)(?-u:\\b)");

/// The number in `.../issues/12`, `.../pull/12` or `.../pulls/12`; 0 when there is none.
pub fn issue_number_from_url(url: &Value) -> i64 {
    let text = if truthy_or(url) { js::string(url) } else { String::new() };
    ITEM_NUMBER.captures(&text).and_then(|found| found[1].parse::<f64>().ok()).map_or(0, |number| number as i64)
}

fn truthy_or(value: &Value) -> bool {
    json::truthy(value)
}
