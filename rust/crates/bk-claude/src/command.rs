//! Claude Code's command line and environment for a run, and how its failures are told
//! (harness/claude.mjs: `QUIET`, `CALLER`, `DROPPED`, `thinkingLevel`, `cliArgs`, `startedUp`,
//! `runEnvironment`, `failure`).

use std::{collections::BTreeMap, sync::LazyLock};

use bk_base::js;
use regex::Regex;

use crate::{error::PlanError, tools::EFFORTS};

/// A process's environment.
pub type Env = BTreeMap<String, String>;

/// Claude Code's own extras, switched off for a run: the runtime owns tools, memory, instructions,
/// compaction and retries.
pub const QUIET: [(&str, &str); 11] = [
    ("ENABLE_TOOL_SEARCH", "false"),
    ("CLAUDE_CODE_MAX_RETRIES", "0"),
    ("DISABLE_AUTO_COMPACT", "1"),
    ("DISABLE_COMPACT", "1"),
    ("CLAUDE_CODE_TOTAL_TOKENS_REMINDER", "off"),
    ("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1"),
    ("CLAUDE_CODE_DISABLE_CLAUDE_MDS", "1"),
    ("DISABLE_AUTOUPDATER", "1"),
    // No feedback uploads from a run, and no request of its own for a session title.
    ("DISABLE_FEEDBACK_COMMAND", "1"),
    ("CLAUDE_CODE_DISABLE_TERMINAL_TITLE", "1"),
    // One-shot stateless runs never continue a server thread. Active threading suppresses the
    // second message cache breakpoint, causing full conversation prefix rewrites on every turn.
    ("CLAUDE_CODE_TETHER_LIVE", "0"),
];

/// Claude Code names its caller on every request, and a plan's five-hour window is metered by that
/// name. Run with -p it calls itself "sdk-cli", which draws the window about twice as fast per token
/// as the interactive program or a client's own name. So a run is named for what it is, "botkins",
/// over any name inherited from whatever started Botkins. Off the "sdk-" names Claude Code would
/// also offer its artifact tool and add a scratchpad line to every request; that is switched off.
pub const CALLER: [(&str, &str); 2] = [("CLAUDE_CODE_ENTRYPOINT", "botkins"), ("CLAUDE_CODE_DISABLE_ARTIFACT", "1")];

/// Left over from a surrounding Claude Code or an earlier run, these would change the request.
pub const DROPPED: [&str; 4] = ["CLAUDE_CODE_EXTRA_BODY", "CLAUDE_CODE_EFFORT_LEVEL", "CLAUDECODE", "CLAUDE_CODE_SSE_PORT"];

/// The thinking level of a run, as Claude Code's environment. It is not given with `--effort`: with
/// that flag Claude Code hands the whole reply over in one piece at the end, so a person watching
/// sees nothing and then everything. Set this way the reply streams as it is written.
pub fn thinking_level(effort: Option<&str>) -> Option<(&'static str, String)> {
    effort.filter(|effort| EFFORTS.contains(effort)).map(|effort| ("CLAUDE_CODE_EFFORT_LEVEL", effort.to_owned()))
}

/// The files a run's command line names. A run that waits has none.
#[derive(Clone, Debug, Default)]
pub struct RunFiles {
    /// The system prompt; with it the tool list and the session id are named too.
    pub system: Option<String>,
    pub mcp: String,
    pub session_id: String,
    pub settings: Option<String>,
}

/// Claude Code's command line for one request. Everything that can hold a secret or grow long goes
/// in files. Without the files it is the command line of a run that waits to be told its request:
/// the system prompt, the tool server and the extra request fields then arrive as control messages
/// on its input.
pub fn cli_args(model: &str, files: &RunFiles, log_file: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> =
        ["-p", "--model", model, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]
            .into_iter()
            .map(str::to_owned)
            .collect();
    // None of its own tools, skills or settings; only the tool list it is handed; one model turn; no tool may run.
    args.extend(["--tools", "", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"].map(str::to_owned));
    args.extend(["--max-turns", "1", "--permission-mode", "dontAsk", "--no-session-persistence"].map(str::to_owned));
    if let Some(system) = files.system.as_deref().filter(|system| !system.is_empty()) {
        args.extend(["--system-prompt-file", system, "--mcp-config", &files.mcp, "--session-id", &files.session_id].map(str::to_owned));
    }
    // The extra request fields travel in a settings file: a whole tool list is too long for a process's environment.
    if let Some(settings) = files.settings.as_deref().filter(|settings| !settings.is_empty()) {
        args.extend(["--settings".to_owned(), settings.to_owned()]);
    }
    // A waiting run keeps Claude Code's own log, which is how it is known to have finished starting.
    if let Some(log) = log_file.filter(|log| !log.is_empty()) {
        args.extend(["--debug-file".to_owned(), log.to_owned()]);
    }
    args
}

static VERDICT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[fs\.watch probe\] verdict: ([0-9A-Za-z_]+)").expect("a fixed pattern"));
static POLLING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\(polling every [0-9]+ ?ms\)").expect("a fixed pattern"));

/// Whether a run of Claude Code has finished the part of its startup that blocks it, read from its
/// own log. Soon after it starts, Claude Code checks whether the system tells it of changed files
/// ("[fs.watch probe] verdict: …"). When the system doesn't in time ("silent", which is what a busy
/// Mac gives), it switches to looking by itself, and while it switches nothing it has read from the
/// model gets out: measured 1 to 13 seconds, beginning 2 to 8 seconds after the start. The switch is
/// over when the log says it is looking by itself ("polling every …"). Any other verdict means there
/// was no switch. No verdict yet means it isn't known.
pub fn started_up(log: &str) -> bool {
    let Some(verdict) = VERDICT.captures(log).and_then(|found| found.get(1)).map(|found| found.as_str()) else { return false };
    verdict != "silent" || log.find("[fs.watch probe] verdict:").is_some_and(|at| POLLING.is_match(&log[at..]))
}

/// A run's environment: the person's own, with Claude Code's extras off and the run named for
/// Botkins. With `tmp`, Claude Code's own scratch goes there too, on the data folder's disk
/// instead of the temporary folder.
pub fn run_environment(env: &Env, tmp: Option<&str>, windows: bool) -> Env {
    let mut environment = env.clone();
    environment.extend(QUIET.iter().chain(CALLER.iter()).map(|(name, value)| ((*name).to_owned(), (*value).to_owned())));
    for name in DROPPED {
        environment.remove(name);
    }
    if let Some(tmp) = tmp.filter(|tmp| !tmp.is_empty()) {
        environment.insert("CLAUDE_CODE_TMPDIR".to_owned(), tmp.to_owned());
        for name in if windows { &["TMP", "TEMP"][..] } else { &["TMPDIR"][..] } {
            environment.insert((*name).to_owned(), tmp.to_owned());
        }
    }
    environment
}

/// What Claude Code says went wrong, as the kind of error and status the runtime understands.
fn known_failure(code: &str) -> Option<(u16, &'static str, Option<&'static str>)> {
    Some(match code {
        "authentication_failed" => (401, "authentication_error", Some("Claude Code isn't signed in. Sign in to Claude under Settings › Model providers.")),
        "billing_error" => (402, "billing_error", None),
        "rate_limit" => (429, "rate_limit_error", None),
        "invalid_request" => (400, "invalid_request_error", None),
        "server_error" => (529, "overloaded_error", None),
        _ => return None,
    })
}

static OUT_OF_EXTRA_USAGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)out of extra usage").expect("a fixed pattern"));

/// A failure Claude Code reported, `code` being its own name for it and `detail` the words it said.
pub fn failure(code: Option<&str>, detail: &str) -> PlanError {
    // Claude Code calls this one "unknown" (2.1.325). As a billing error it is final: a harness doesn't retry it.
    if OUT_OF_EXTRA_USAGE.is_match(detail) {
        return PlanError::new(402, "billing_error", detail);
    }
    let (status, kind, message) = code.and_then(known_failure).unwrap_or((500, "api_error", None));
    let said = match message {
        Some(message) => message.to_owned(),
        None if detail.is_empty() => "Claude Code couldn't answer.".to_owned(),
        None => detail.to_owned(),
    };
    PlanError::new(status, kind, said)
}

/// The last words Claude Code wrote on its error output, for a message: its last line, cut to 300 units.
pub fn last_said(stderr: &str) -> String {
    let said = js::trim(stderr);
    if said.is_empty() {
        return String::new();
    }
    let last = said.rsplit('\n').next().unwrap_or(said);
    format!(" {}", js::head(last, 300))
}
