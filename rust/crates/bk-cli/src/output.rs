//! What the command line prints: one JSON document with `--json`, plain text for a person otherwise
//! (`cli/output.mjs`).

use std::{fmt, sync::OnceLock};

use bk_base::{Value, js};
use regex::Regex;

/// Exit codes a script can test.
pub struct Exit;

impl Exit {
    pub const OK: i32 = 0;
    pub const FAILED: i32 = 1;
    pub const USAGE: i32 = 2;
    pub const NOT_RUNNING: i32 = 3;
    pub const DENIED: i32 = 4;
}

/// An error with the exit code the command ends with. Errors the control socket gives come as the same
/// type: their code decides the exit code, as `main.mjs` does.
#[derive(Clone, Debug, PartialEq)]
pub struct CliError {
    pub message: String,
    pub exit: i32,
    pub code: Option<String>,
    /// What a config file got wrong, one sentence each.
    pub problems: Option<Vec<String>>,
}

pub type Result<T = (), E = CliError> = std::result::Result<T, E>;

impl CliError {
    /// An error that ends the command with `Exit::FAILED`.
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), exit: Exit::FAILED, code: None, problems: None }
    }

    /// An error with a code a script can test.
    pub fn coded(message: impl Into<String>, code: &str) -> Self {
        Self { code: Some(code.to_owned()), ..Self::new(message) }
    }

    /// An error with its own exit code.
    pub fn exit(message: impl Into<String>, exit: i32, code: Option<&str>) -> Self {
        Self { exit, code: code.map(str::to_owned), ..Self::new(message) }
    }

    /// An error of the control socket: the code says which exit code ends the command.
    pub fn control(message: impl Into<String>, code: &str) -> Self {
        let exit = match code {
            "NOT_RUNNING" => Exit::NOT_RUNNING,
            "DENIED" => Exit::DENIED,
            _ => Exit::FAILED,
        };
        Self::exit(message, exit, Some(code))
    }

    /// Whether the error carries this code.
    pub fn is(&self, code: &str) -> bool {
        self.code.as_deref() == Some(code)
    }
}

impl fmt::Display for CliError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CliError {}

impl From<bk_base::Error> for CliError {
    fn from(error: bk_base::Error) -> Self {
        Self { message: error.message().to_owned(), exit: Exit::FAILED, code: error.code().map(str::to_owned), problems: None }
    }
}

impl From<std::io::Error> for CliError {
    fn from(error: std::io::Error) -> Self {
        Self::new(error.to_string())
    }
}

/// A usage error: the command was not understood.
pub fn usage(message: impl Into<String>) -> CliError {
    CliError::exit(message, Exit::USAGE, Some("USAGE"))
}

/// Ends the function with a usage error: `usage!("Name the bot.")`.
#[macro_export]
macro_rules! usage {
    ($($words:tt)+) => {
        return ::core::result::Result::Err($crate::output::usage(::std::format!($($words)+)))
    };
}

/// Ends the function with a failure: `fail!("It broke.")`.
#[macro_export]
macro_rules! fail {
    ($($words:tt)+) => {
        return ::core::result::Result::Err($crate::output::CliError::new(::std::format!($($words)+)))
    };
}

fn vt_pattern() -> &'static Regex {
    static VT: OnceLock<Regex> = OnceLock::new();
    VT.get_or_init(|| {
        Regex::new(
            r"[\x{1b}\x{9b}][\[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z0-9/#&.:=?%@~_]+)*|[a-zA-Z0-9]+(?:;[-a-zA-Z0-9/#&.:=?%@~_]*)*)?\x{7})|(?:(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PR-TZcf-ntqry=><~]))",
        )
        .expect("a fixed pattern")
    })
}

/// `stripVTControlCharacters`.
pub fn strip_vt(text: &str) -> String {
    if !text.contains(['\u{1b}', '\u{9b}']) {
        return text.to_owned();
    }
    vt_pattern().replace_all(text, "").into_owned()
}

fn width(text: &str) -> usize {
    js::len(&strip_vt(text))
}

/// A cell as the table shows it: empty cells show as "-".
fn cell(value: &str) -> &str {
    if value.is_empty() { "-" } else { value }
}

/// Rows as aligned columns. Empty cells show as "-".
pub fn table<H: AsRef<str>, R: AsRef<[String]>>(headers: &[H], rows: &[R]) -> String {
    let mut cells: Vec<Vec<String>> = vec![headers.iter().map(|header| header.as_ref().to_owned()).collect()];
    for row in rows {
        cells.push(row.as_ref().iter().map(|value| cell(value).to_owned()).collect());
    }
    let widths: Vec<usize> =
        (0..headers.len()).map(|column| cells.iter().map(|row| row.get(column).map_or(0, |value| width(value))).max().unwrap_or(0)).collect();
    cells
        .iter()
        .map(|row| {
            let last = row.len().saturating_sub(1);
            let line: Vec<String> = row
                .iter()
                .enumerate()
                .map(|(column, value)| {
                    if column == last {
                        value.clone()
                    } else {
                        format!("{value}{}", " ".repeat(widths.get(column).copied().unwrap_or(0).saturating_sub(width(value))))
                    }
                })
                .collect();
            js::trim_end(&line.join("  ")).to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// `text.padEnd(width)`: spaces after the text, counted in UTF-16 units.
pub fn pad_end(text: &str, width: usize) -> String {
    format!("{text}{}", " ".repeat(width.saturating_sub(js::len(text))))
}

/// Rows of text, for a table.
pub fn rows<const N: usize>(items: Vec<[String; N]>) -> Vec<Vec<String>> {
    items.into_iter().map(Vec::from).collect()
}

/// `String(value)` of a cell, `-` when it has none.
pub fn show(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        other => js::string(other),
    }
}

/// "3 minutes ago", "in 2 hours", from a time.
pub fn ago(time: &Value, now: i64) -> String {
    if !bk_base::json::truthy(time) {
        return "never".into();
    }
    let at = match time {
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => bk_base::time::parse(text).map_or(f64::NAN, |ms| ms as f64),
        _ => f64::NAN,
    };
    let seconds = js::round((now as f64 - at) / 1000.0);
    let past = seconds >= 0.0;
    let amount = seconds.abs();
    let (count, unit) = if amount < 60.0 {
        (amount, "second")
    } else if amount < 3600.0 {
        (js::round(amount / 60.0), "minute")
    } else if amount < 86400.0 {
        (js::round(amount / 3600.0), "hour")
    } else {
        (js::round(amount / 86400.0), "day")
    };
    let text = format!("{} {}{}", js::number(count), unit, if count == 1.0 { "" } else { "s" });
    if past { format!("{text} ago") } else { format!("in {text}") }
}

/// `ago` against the clock.
pub fn ago_now(time: &Value) -> String {
    ago(time, bk_base::now_ms())
}

/// Seconds as "1h 5m".
pub fn duration(seconds: i64) -> String {
    if seconds < 60 {
        format!("{seconds}s")
    } else if seconds < 3600 {
        format!("{}m {}s", seconds / 60, seconds % 60)
    } else if seconds < 86400 {
        format!("{}h {}m", seconds / 3600, (seconds % 3600) / 60)
    } else {
        format!("{}d {}h", seconds / 86400, (seconds % 86400) / 3600)
    }
}

/// Colours, only for a terminal that shows them and never when NO_COLOR is set.
#[derive(Clone, Copy, Debug)]
pub struct Paint {
    pub on: bool,
}

impl Paint {
    /// `tty` is whether the stream is a terminal.
    pub fn new(tty: bool, env: &crate::context::Env) -> Self {
        Self { on: tty && env.get_nonempty("NO_COLOR").is_none() && env.get("TERM") != Some("dumb") }
    }

    fn wrap(&self, code: &str, text: &str) -> String {
        if self.on { format!("\u{1b}[{code}m{text}\u{1b}[0m") } else { text.to_owned() }
    }
    pub fn bold(&self, text: &str) -> String {
        self.wrap("1", text)
    }
    pub fn dim(&self, text: &str) -> String {
        self.wrap("2", text)
    }
    pub fn green(&self, text: &str) -> String {
        self.wrap("32", text)
    }
    pub fn red(&self, text: &str) -> String {
        self.wrap("31", text)
    }
    pub fn yellow(&self, text: &str) -> String {
        self.wrap("33", text)
    }
    pub fn cyan(&self, text: &str) -> String {
        self.wrap("36", text)
    }
}
