//! Shell execution (`system.run` and `system.which`) for a node. Follows node-exec.mjs.
//!
//! The policy is kept and enforced on the node, never by the caller: `deny`, `allowlist`, `ask` (the
//! default) or `full`. An approval binds the exact request: the arguments, the folder, the names and
//! values of the environment, the real file of the program and its SHA-256, and for an interpreter
//! the one script file it runs, the same way. Right before the program starts, the binding is
//! checked again against the request and against the disk, so any change after the approval ends
//! with a refusal. An interpreter that can't be tied to one local file, and an environment variable
//! that changes what a program loads, are refused unless the mode is `full`. A program runs in a
//! process group of its own, so stopping it stops what it started.

#[cfg(unix)]
use std::path::Path;
use std::{
    io::Read,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Error, Json, Map, Result, Value, js, json, refuse};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use tokio::{io::AsyncReadExt, process::Command};

use crate::jspath::{self, basename, home, is_absolute, resolve};

pub const EXEC_MODES: [&str; 4] = ["deny", "allowlist", "ask", "full"];
pub const DEFAULT_EXEC_MODE: &str = "ask";
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const MAX_TIMEOUT_MS: u64 = 300_000;
pub const MAX_OUTPUT_BYTES: usize = 128 * 1024;
pub const MAX_ENV_KEYS: usize = 32;
pub const MAX_ARGV_LEN: usize = 128;

const INTERPRETERS: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "dash",
    "fish",
    "ksh",
    "csh",
    "tcsh",
    "ash",
    "node",
    "nodejs",
    "deno",
    "bun",
    "python",
    "python3",
    "python2",
    "ruby",
    "perl",
    "php",
    "lua",
    "pwsh",
    "powershell",
    "cmd",
    "awk",
    "gawk",
    "nawk",
    "osascript",
    "env",
    "xargs",
    "tclsh",
    "wish",
    "rscript",
];

/// Flags that run inline code or modules instead of a single local script file.
const INLINE_EXEC_FLAGS: &[&str] = &["-c", "-e", "--eval", "-p", "--print", "-m", "-r", "-command", "-encodedcommand", "-enc", "/c", "/k", "-s", "-"];

/// Variables that change what a program loads or how a shell reads its input.
const DANGEROUS_ENV_KEYS: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
    "NODE_OPTIONS",
    "NODE_PATH",
    "PYTHONPATH",
    "PYTHONSTARTUP",
    "PYTHONHOME",
    "BASH_ENV",
    "ENV",
    "IFS",
    "PERL5OPT",
    "PERL5LIB",
    "RUBYOPT",
    "RUBYLIB",
    "PROMPT_COMMAND",
    "ZDOTDIR",
    "SHELLOPTS",
    "PS4",
    "CDPATH",
    "GCONV_PATH",
    "LOCPATH",
    "HOSTALIASES",
    "PATH",
];

/// The SHA-256 of a file's bytes, in hex.
pub fn sha256_file(path: &str) -> Result<String> {
    let mut file = std::fs::File::open(path).map_err(|error| jspath::failed(&error, "open", path))?;
    let mut hash = Sha256::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let read = file.read(&mut chunk).map_err(|error| jspath::failed(&error, "read", path))?;
        if read == 0 {
            break;
        }
        hash.update(&chunk[..read]);
    }
    Ok(hex(&hash.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The SHA-256 of the JSON a value is written as.
pub fn sha256_json(value: &Value) -> String {
    hex(&Sha256::digest(js::stringify(value).as_bytes()))
}

fn executable_base(resolved: &str) -> String {
    let lower = basename(resolved).to_lowercase();
    for suffix in [".exe", ".cmd", ".bat"] {
        if let Some(stem) = lower.strip_suffix(suffix) {
            return stem.to_owned();
        }
    }
    lower
}

fn default_shell_argv(command: &str) -> Vec<String> {
    if cfg!(windows) {
        let shell = std::env::var("COMSPEC").ok().filter(|shell| !shell.is_empty()).unwrap_or_else(|| "cmd.exe".into());
        return vec![shell, "/c".into(), command.to_owned()];
    }
    vec!["/bin/sh".into(), "-c".into(), command.to_owned()]
}

/// A command text cut into the program and its arguments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Parsed {
    pub argv: Vec<String>,
    pub shell_wrapped: bool,
}

/// Cuts a command into arguments without a shell when that is possible. With a character that a shell
/// would act on, the command goes to `/bin/sh -c`, which counts as an interpreter that can't be pinned
/// and is refused unless the mode is `full`.
pub fn parse_shell_command(command: &Value) -> Result<Parsed> {
    let Some(text) = command.as_str().filter(|text| !js::trim(text).is_empty()) else {
        refuse!("Command cannot be empty.");
    };
    if text.contains('\0') {
        refuse!("Command contains a null byte.");
    }
    if text.chars().any(|c| matches!(c, '|' | ';' | '&' | '`' | '>' | '<' | '\n' | '\r' | '(' | ')')) {
        return Ok(Parsed { argv: default_shell_argv(text), shell_wrapped: true });
    }
    let mut argv = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut has_token = false;
    for c in text.chars() {
        if escaped {
            current.push(c);
            escaped = false;
            has_token = true;
            continue;
        }
        if c == '\\' && quote != Some('\'') {
            escaped = true;
            has_token = true;
            continue;
        }
        if let Some(open) = quote {
            if c == open {
                quote = None;
            } else {
                current.push(c);
            }
            has_token = true;
            continue;
        }
        if c == '\'' || c == '"' {
            quote = Some(c);
            has_token = true;
            continue;
        }
        if js::is_space(c) {
            if has_token {
                argv.push(std::mem::take(&mut current));
                has_token = false;
            }
            continue;
        }
        current.push(c);
        has_token = true;
    }
    if quote.is_some() || escaped {
        return Ok(Parsed { argv: default_shell_argv(text), shell_wrapped: true });
    }
    if has_token {
        argv.push(current);
    }
    if argv.is_empty() {
        refuse!("Command cannot be empty.");
    }
    Ok(Parsed { argv, shell_wrapped: false })
}

fn is_executable_file(candidate: &str) -> bool {
    let Ok(meta) = std::fs::metadata(candidate) else { return false };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(c_path) = std::ffi::CString::new(Path::new(candidate).as_os_str().as_bytes()) else { return false };
        // SAFETY: `c_path` is a valid NUL-terminated string that lives through the call.
        unsafe { libc::access(c_path.as_ptr(), libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn path_separator() -> char {
    if cfg!(windows) { ';' } else { ':' }
}

/// Finds a program by name or path on this node's PATH, as the real file it is. Nothing when it
/// isn't there or can't be run.
pub fn resolve_executable_path(name: &str, cwd: &str, path_env: &str) -> Option<String> {
    if name.contains('\0') || js::trim(name).is_empty() {
        return None;
    }
    let raw = js::trim(name);
    if raw.contains('/') || (cfg!(windows) && raw.contains('\\')) {
        let candidate = if is_absolute(raw) { raw.to_owned() } else { resolve(&[cwd, raw]) };
        return if is_executable_file(&candidate) { jspath::real(&candidate).ok() } else { None };
    }
    let extensions: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into()).split(';').filter(|ext| !ext.is_empty()).map(str::to_owned).collect()
    } else {
        vec![String::new()]
    };
    for dir in path_env.split(path_separator()).filter(|dir| !dir.is_empty()) {
        for extension in &extensions {
            let candidate = jspath::join(&[dir, &format!("{raw}{extension}")]);
            if is_executable_file(&candidate) {
                return jspath::real(&candidate).ok();
            }
        }
    }
    None
}

/// The PATH of this program.
pub fn path_env() -> String {
    std::env::var("PATH").unwrap_or_default()
}

/// The folder this program runs in.
pub fn current_dir() -> String {
    std::env::current_dir().map(|dir| jspath::text(&dir)).unwrap_or_else(|_| "/".into())
}

/// `system.which`: where each of up to 50 names is on this node.
pub fn node_which(names: &Value) -> Result<Value> {
    let Some(list) = names.as_array().filter(|list| !list.is_empty() && list.len() <= 50) else {
        refuse!("Provide between 1 and 50 executable names.");
    };
    let (cwd, path) = (current_dir(), path_env());
    let mut found: Vec<(String, Value)> = Vec::new();
    for raw in list {
        let name = if raw.is_null() { String::new() } else { js::trim(&js::string(raw)).to_owned() };
        if name.is_empty() {
            continue;
        }
        let at = resolve_executable_path(&name, &cwd, &path).map_or(Value::Null, Value::String);
        match found.iter_mut().find(|(key, _)| *key == name) {
            Some(slot) => slot.1 = at,
            None => found.push((name, at)),
        }
    }
    Ok(json!({"found": Value::Object(object_in_js_order(found))}))
}

/// The fields of an object in the order JavaScript lists them: names that are whole numbers come
/// first, from the smallest, then the others as they were put.
pub fn object_in_js_order(fields: Vec<(String, Value)>) -> Map {
    fn index(key: &str) -> Option<u32> {
        let whole = key.bytes().all(|b| b.is_ascii_digit()) && !key.is_empty() && (key == "0" || !key.starts_with('0'));
        whole.then(|| key.parse::<u32>().ok()).flatten().filter(|n| *n != u32::MAX)
    }
    let (mut numbered, rest): (Vec<_>, Vec<_>) = fields.into_iter().partition(|(key, _)| index(key).is_some());
    numbered.sort_by_key(|(key, _)| index(key));
    numbered.into_iter().chain(rest).collect()
}

/// The environment overrides of a request, sorted by name, and the names among them that change
/// what a program loads.
struct Env {
    entries: Vec<(String, String)>,
    dangerous: Vec<String>,
}

fn clean_env_overrides(env: &Value) -> Result<Env> {
    if env.is_null() {
        return Ok(Env { entries: Vec::new(), dangerous: Vec::new() });
    }
    let Some(fields) = env.as_object() else {
        refuse!("Environment overrides must be an object of string key/value pairs.");
    };
    let mut keys: Vec<&String> = fields.keys().collect();
    keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if keys.len() > MAX_ENV_KEYS {
        refuse!("Too many environment overrides (max {MAX_ENV_KEYS}).");
    }
    let (mut entries, mut dangerous) = (Vec::new(), Vec::new());
    for key in keys {
        let valid = key.bytes().next().is_some_and(|b| b.is_ascii_alphabetic() || b == b'_') && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
        if !valid {
            refuse!("Invalid environment variable name: {key}");
        }
        let Some(value) = fields.get(key).and_then(Value::as_str).filter(|value| !value.contains('\0')) else {
            refuse!("Invalid value for environment variable {key}.");
        };
        if DANGEROUS_ENV_KEYS.contains(&key.to_uppercase().as_str()) {
            dangerous.push(key.clone());
        }
        entries.push((key.clone(), value.to_owned()));
    }
    Ok(Env { entries, dangerous })
}

/// What was found out about the program an interpreter would run.
#[derive(Debug)]
struct Interpreter {
    is_interpreter: bool,
    pinned_script: Option<Pinned>,
    unpinned_reason: Option<String>,
}

/// A script file tied to its content.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pinned {
    pub path: String,
    pub hash: String,
}

fn unpinned(reason: String) -> Result<Interpreter> {
    Ok(Interpreter { is_interpreter: true, pinned_script: None, unpinned_reason: Some(reason) })
}

fn analyze_interpreter(resolved: &str, argv: &[String], cwd: &str) -> Result<Interpreter> {
    let base = executable_base(resolved);
    if !INTERPRETERS.contains(&base.as_str()) {
        return Ok(Interpreter { is_interpreter: false, pinned_script: None, unpinned_reason: None });
    }
    // `env` and `xargs` launch arbitrary subcommands and cannot be safely pinned as a single script.
    if base == "env" || base == "xargs" {
        return unpinned(format!("Indirect launcher \"{base}\" cannot be pinned to a script file (only allowed in full mode)."));
    }
    let args = &argv[1..];
    let mut script: Option<&str> = None;
    for (at, token) in args.iter().enumerate() {
        let lower = token.to_lowercase();
        if INLINE_EXEC_FLAGS.contains(&lower.as_str()) || lower.starts_with("--eval=") || lower.starts_with("--print=") {
            return unpinned(format!("Interpreter \"{base}\" inline code flag \"{token}\" cannot be pinned to a script file (only allowed in full mode)."));
        }
        if token == "--" {
            script = args.get(at + 1).map(String::as_str);
            break;
        }
        if let Some(flags) = token.strip_prefix('-') {
            // Single-letter flags put together, like `-ce` or `-ec`, that hold `c`, `e`, `p` or `m`.
            let letters = !flags.is_empty() && flags.bytes().all(|b| b.is_ascii_alphabetic());
            if letters && flags.bytes().any(|b| matches!(b, b'c' | b'e' | b'p' | b'm')) {
                return unpinned(format!("Interpreter \"{base}\" flag \"{token}\" cannot be pinned to a script file (only allowed in full mode)."));
            }
            continue;
        }
        script = Some(token);
        break;
    }
    let Some(script) = script.filter(|script| !script.is_empty()) else {
        return unpinned(format!("Interpreter \"{base}\" has no local script file to pin (only allowed in full mode)."));
    };
    let candidate = if is_absolute(script) { script.to_owned() } else { resolve(&[cwd, script]) };
    if !jspath::exists(&candidate) {
        return unpinned(format!("Interpreter \"{base}\" script \"{script}\" does not exist on disk and cannot be pinned."));
    }
    let real = match jspath::real(&candidate) {
        Ok(real) if std::fs::metadata(&real).is_ok_and(|meta| meta.is_file()) => real,
        Ok(_) => return unpinned(format!("Interpreter \"{base}\" script \"{script}\" is not a regular file and cannot be pinned.")),
        Err(_) => return unpinned(format!("Interpreter \"{base}\" script \"{script}\" could not be resolved on disk.")),
    };
    let hash = sha256_file(&real)?;
    Ok(Interpreter { is_interpreter: true, pinned_script: Some(Pinned { path: real, hash }), unpinned_reason: None })
}

/// `*` is any run of characters and `?` any one, on the units of the text as JavaScript counts them.
/// A line break is not any character, as in the regular expression the original builds.
pub fn glob_match(pattern: &str, value: &str, ignore_case: bool) -> bool {
    fn fold(unit: u16, ignore_case: bool) -> u16 {
        if !ignore_case || unit < 128 && !(b'a' as u16..=b'z' as u16).contains(&unit) {
            return unit;
        }
        let Some(c) = char::from_u32(u32::from(unit)) else { return unit };
        let mut upper = c.to_uppercase();
        match (upper.next(), upper.next()) {
            (Some(one), None) if u32::from(unit) >= 128 && u32::from(one) < 128 => unit,
            (Some(one), None) => u16::try_from(u32::from(one)).unwrap_or(unit),
            _ => unit,
        }
    }
    fn plain(unit: u16) -> bool {
        !matches!(unit, 0x0a | 0x0d | 0x2028 | 0x2029)
    }
    let p: Vec<u16> = pattern.encode_utf16().collect();
    let v: Vec<u16> = value.encode_utf16().collect();
    let (mut pi, mut vi) = (0usize, 0usize);
    let mut star: Option<(usize, usize)> = None;
    while vi < v.len() {
        if pi < p.len() && p[pi] == u16::from(b'*') {
            star = Some((pi, vi));
            pi += 1;
        } else if pi < p.len() && plain(v[vi]) && (p[pi] == u16::from(b'?') || fold(p[pi], ignore_case) == fold(v[vi], ignore_case)) {
            pi += 1;
            vi += 1;
        } else if let Some((star_at, matched)) = star.filter(|(_, matched)| plain(v[*matched])) {
            pi = star_at + 1;
            vi = matched + 1;
            star = Some((star_at, matched + 1));
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == u16::from(b'*') {
        pi += 1;
    }
    pi == p.len()
}

/// Whether the rules of the allowlist let this program run for this bot. A rule made for one bot
/// holds for that bot only, and a pattern with a slash is matched against the real path of the program
/// and nothing else.
pub fn matches_allowlist(allowlist: &Value, source_bot_id: &str, resolved: &str, first_argument: &str) -> bool {
    let Some(rules) = allowlist.as_array().filter(|rules| !rules.is_empty()) else { return false };
    let base = basename(resolved);
    for rule in rules {
        let Some(pattern) = rule.text("pattern").map(js::trim).filter(|pattern| !pattern.is_empty()) else { continue };
        let for_bot = rule.at("botId");
        let holds = if json::truthy(for_bot) { for_bot.as_str().is_some_and(|bot| bot == "*" || bot == source_bot_id) } else { true };
        if !holds {
            continue;
        }
        if pattern.contains('/') || pattern.contains('\\') {
            if glob_match(pattern, resolved, false) {
                return true;
            }
        } else if glob_match(pattern, &base, false) || glob_match(pattern, first_argument, false) {
            return true;
        }
    }
    false
}

/// What an approval is bound to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    pub argv: Vec<String>,
    pub cwd: String,
    /// Name and value of each override, in order of name.
    pub env: Vec<(String, String)>,
    pub resolved_executable: String,
    pub exec_hash: String,
    pub pinned_script: Option<Pinned>,
    pub binding_hash: String,
}

impl Binding {
    /// What is hashed: every field but the hash.
    fn canonical(&self) -> Map {
        let mut fields = Map::new();
        fields.insert("argv".into(), json!(self.argv));
        fields.insert("cwd".into(), json!(self.cwd));
        fields.insert("env".into(), Value::Array(self.env.iter().map(|(key, value)| json!([key, value])).collect()));
        fields.insert("resolvedExecutable".into(), json!(self.resolved_executable));
        fields.insert("execHash".into(), json!(self.exec_hash));
        fields.insert("pinnedScript".into(), self.pinned_script.as_ref().map_or(Value::Null, |pinned| json!({"path": pinned.path, "hash": pinned.hash})));
        fields
    }

    /// As the row of a job keeps it.
    pub fn to_json(&self) -> Value {
        let mut fields = self.canonical();
        fields.insert("bindingHash".into(), json!(self.binding_hash));
        Value::Object(fields)
    }

    /// A binding as a row keeps it, or nothing when it isn't one.
    pub fn from_json(value: &Value) -> Option<Self> {
        let texts = |value: &Value| {
            value.as_array().map(|items| items.iter().map(|item| item.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()).and_then(|texts| texts)
        };
        let env = value
            .at("env")
            .as_array()?
            .iter()
            .map(|pair| match pair.as_array().map(Vec::as_slice) {
                Some([key, value]) => Some((key.as_str()?.to_owned(), value.as_str()?.to_owned())),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()?;
        let pinned_script = match value.at("pinnedScript") {
            Value::Null => None,
            pinned => Some(Pinned { path: pinned.text("path")?.to_owned(), hash: pinned.text("hash")?.to_owned() }),
        };
        Some(Self {
            argv: texts(value.at("argv"))?,
            cwd: value.text("cwd")?.to_owned(),
            env,
            resolved_executable: value.text("resolvedExecutable")?.to_owned(),
            exec_hash: value.text("execHash")?.to_owned(),
            pinned_script,
            binding_hash: value.text("bindingHash")?.to_owned(),
        })
    }
}

/// A request that was tidied, resolved and tied to what is on disk, without running it.
#[derive(Clone, Debug)]
pub struct Prepared {
    pub binding: Binding,
    pub shell_wrapped: bool,
    pub dangerous_env: Vec<String>,
    pub is_interpreter: bool,
    pub unpinned_reason: Option<String>,
    pub timeout_ms: u64,
    pub display_command: String,
}

/// Gives the working folder of a request, in place of the default one.
pub type ResolveCwd<'a> = &'a dyn Fn(&Value) -> Result<String>;

fn expand_home(raw: &str) -> String {
    if raw == "~" {
        home()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        jspath::join(&[&home(), rest])
    } else {
        raw.to_owned()
    }
}

/// Tidies a `system.run` request and ties it to the program, its folder and its environment, without
/// running it.
pub fn prepare_exec_request(payload: &Value, resolve_cwd: Option<ResolveCwd>) -> Result<Prepared> {
    let (argv, shell_wrapped) = match payload.at("argv").as_array().filter(|list| !list.is_empty()) {
        Some(list) => {
            if list.len() > MAX_ARGV_LEN {
                refuse!("Command has too many arguments (max {MAX_ARGV_LEN}).");
            }
            let mut argv = Vec::with_capacity(list.len());
            for item in list {
                let Some(item) = item.as_str().filter(|item| !item.contains('\0')) else {
                    refuse!("Every argv element must be a valid string.");
                };
                argv.push(item.to_owned());
            }
            if js::trim(&argv[0]).is_empty() {
                refuse!("Executable name cannot be empty.");
            }
            (argv, false)
        }
        None if payload.text("command").is_some_and(|command| !js::trim(command).is_empty()) => {
            let parsed = parse_shell_command(payload.at("command"))?;
            (parsed.argv, parsed.shell_wrapped)
        }
        None => refuse!("Provide either `argv` (array of strings) or `command` (string)."),
    };

    let cwd = match resolve_cwd {
        Some(resolve_cwd) => resolve_cwd(payload)?,
        None => {
            let raw = payload.text("cwd").map(js::trim).filter(|cwd| !cwd.is_empty()).map_or_else(home, str::to_owned);
            let expanded = expand_home(&raw);
            if !jspath::exists(&expanded) {
                refuse!("Working directory does not exist on this node.");
            }
            jspath::real(&expanded).map_err(|error| jspath::failed(&error, "realpath", &expanded))?
        }
    };
    let cwd_meta = std::fs::metadata(&cwd).map_err(|error| jspath::failed(&error, "stat", &cwd))?;
    if !cwd_meta.is_dir() {
        refuse!("Working directory is not a directory.");
    }

    let env = clean_env_overrides(payload.at("env"))?;
    let Some(resolved_executable) = resolve_executable_path(&argv[0], &cwd, &path_env()) else {
        refuse!("Executable not found on this node: {}", argv[0]);
    };
    let exec_hash = sha256_file(&resolved_executable)?;
    let interpreter = analyze_interpreter(&resolved_executable, &argv, &cwd)?;

    let timeout_ms = match payload.at("timeoutMs").as_f64().filter(|ms| ms.is_finite() && *ms > 0.0) {
        Some(ms) => js::round(ms).clamp(500.0, MAX_TIMEOUT_MS as f64) as u64,
        None => DEFAULT_TIMEOUT_MS,
    };

    let mut binding = Binding {
        argv: argv.clone(),
        cwd,
        env: env.entries,
        resolved_executable,
        exec_hash,
        pinned_script: interpreter.pinned_script,
        binding_hash: String::new(),
    };
    binding.binding_hash = sha256_json(&Value::Object(binding.canonical()));
    Ok(Prepared {
        binding,
        shell_wrapped,
        dangerous_env: env.dangerous,
        is_interpreter: interpreter.is_interpreter,
        unpinned_reason: interpreter.unpinned_reason,
        timeout_ms,
        display_command: argv.join(" "),
    })
}

/// What the policy decided: "allow", "deny" or "ask", and why.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Decision {
    pub decision: &'static str,
    pub reason: String,
}

fn decided(decision: &'static str, reason: impl Into<String>) -> Decision {
    Decision { decision, reason: reason.into() }
}

/// Weighs a prepared request against the node's policy.
pub fn evaluate_exec_policy(prepared: &Prepared, mode: &str, allowlist: &Value, source_bot_id: &str) -> Decision {
    let active = if EXEC_MODES.contains(&mode) { mode } else { DEFAULT_EXEC_MODE };
    if active == "deny" {
        return decided("deny", "Shell execution is disabled on this node (exec policy: deny).");
    }
    if active == "full" {
        return decided("allow", "policy:full");
    }
    if !prepared.dangerous_env.is_empty() {
        return decided("deny", format!("Blocked environment override(s): {} (only allowed in full mode).", prepared.dangerous_env.join(", ")));
    }
    if let Some(reason) = &prepared.unpinned_reason {
        return decided("deny", reason.clone());
    }
    if active == "allowlist" {
        let binding = &prepared.binding;
        if matches_allowlist(allowlist, source_bot_id, &binding.resolved_executable, binding.argv.first().map_or("", String::as_str)) {
            return decided("allow", "allowlist");
        }
        return decided("deny", format!("Command \"{}\" is not in this node's allowlist.", binding.resolved_executable));
    }
    decided("ask", "policy:ask")
}

/// Checks an approved binding again right before the program starts: the request must be the one
/// that was approved, and the program, the folder and the script must be what they were.
pub fn verify_exec_binding(approved: &Binding, payload: Option<&Value>, resolve_cwd: Option<ResolveCwd>) -> Result<()> {
    if let Some(payload) = payload {
        let fresh = prepare_exec_request(payload, resolve_cwd)?;
        if fresh.binding.binding_hash != approved.binding_hash {
            refuse!("Shell request changed after approval (binding mismatch); refusing to run.");
        }
    }
    let unchanged = |path: &str| jspath::exists(path) && jspath::real(path).is_ok_and(|real| real == path);
    if !unchanged(&approved.cwd) {
        refuse!("Working directory changed after approval; refusing to run.");
    }
    if !unchanged(&approved.resolved_executable) {
        refuse!("Resolved executable changed after approval; refusing to run.");
    }
    if sha256_file(&approved.resolved_executable)? != approved.exec_hash {
        refuse!("Executable binary changed on disk after approval; refusing to run.");
    }
    if let Some(pinned) = &approved.pinned_script {
        if !unchanged(&pinned.path) {
            refuse!("Pinned script path changed after approval; refusing to run.");
        }
        if sha256_file(&pinned.path)? != pinned.hash {
            refuse!("Pinned script contents changed after approval; refusing to run.");
        }
    }
    Ok(())
}

/// What a program wrote so far, each stream cut at the limit.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Output {
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

impl Output {
    pub fn to_json(&self) -> Value {
        json!({"stdout": self.stdout, "stderr": self.stderr, "stdoutTruncated": self.stdout_truncated, "stderrTruncated": self.stderr_truncated})
    }
}

/// A stream that keeps its first `MAX_OUTPUT_BYTES` and says when it dropped the rest.
#[derive(Default)]
struct Bounded {
    bytes: Vec<u8>,
    truncated: bool,
}

impl Bounded {
    fn append(&mut self, chunk: &[u8], max: usize) {
        let remaining = max.saturating_sub(self.bytes.len());
        if remaining == 0 {
            self.truncated = true;
            return;
        }
        let take = chunk.len().min(remaining);
        self.bytes.extend_from_slice(&chunk[..take]);
        if take < chunk.len() {
            self.truncated = true;
        }
    }
}

struct Shared {
    stdout: Mutex<Bounded>,
    stderr: Mutex<Bounded>,
    finished: AtomicBool,
    timed_out: AtomicBool,
    killed: Mutex<Option<String>>,
    pid: Option<u32>,
    #[cfg(windows)]
    exited: AtomicBool,
    #[cfg(windows)]
    ended: AtomicBool,
}

impl Shared {
    fn snapshot(&self) -> Output {
        let (stdout, stderr) = (self.stdout.lock(), self.stderr.lock());
        Output {
            stdout: String::from_utf8_lossy(&stdout.bytes).into_owned(),
            stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
            stdout_truncated: stdout.truncated,
            stderr_truncated: stderr.truncated,
        }
    }

    /// Sends a signal to the whole group of the program, so what it started stops with it.
    fn terminate_tree(&self, kill: bool) {
        if self.finished.load(Ordering::SeqCst) {
            return;
        }
        let Some(pid) = self.pid else { return };
        #[cfg(unix)]
        if let Ok(group) = i32::try_from(pid) {
            let signal = if kill { libc::SIGKILL } else { libc::SIGTERM };
            // SAFETY: `kill` takes numbers only. A negative number names the process group that the
            // program leads, which it was started as.
            unsafe {
                libc::kill(-group, signal);
            }
        }
        // No process groups: the program alone is ended, at once, as Node's `child.kill` does on Windows.
        #[cfg(windows)]
        {
            let _ = kill;
            if !self.exited.load(Ordering::SeqCst) && bk_base::os::terminate(pid) {
                self.ended.store(true, Ordering::SeqCst);
            }
        }
    }
}

/// A command that runs.
pub struct Running {
    pub pid: Option<u32>,
    shared: Arc<Shared>,
    done: tokio::task::JoinHandle<Result<Value>>,
}

impl Running {
    /// Stops the program and what it started now, and for good a moment later.
    pub fn killer(&self) -> Killer {
        Killer(self.shared.clone())
    }

    /// Waits for the program to end: how it ended, and what it wrote.
    pub async fn finish(self) -> Result<Value> {
        self.done.await.unwrap_or_else(|_| Err(Error::system("a command ended without an answer")))
    }
}

/// Stops a command that runs.
#[derive(Clone)]
pub struct Killer(Arc<Shared>);

impl Killer {
    pub fn kill(&self, reason: &str) {
        kill(&self.0, reason);
    }
}

fn kill(shared: &Arc<Shared>, reason: &str) {
    if shared.finished.load(Ordering::SeqCst) {
        return;
    }
    let first = {
        let mut killed = shared.killed.lock();
        let first = killed.is_none();
        if first {
            *killed = Some(reason.to_owned());
        }
        first
    };
    shared.terminate_tree(false);
    if first {
        let later = shared.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            later.terminate_tree(true);
        });
    }
}

#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    let known = [
        (1, "SIGHUP"),
        (2, "SIGINT"),
        (3, "SIGQUIT"),
        (4, "SIGILL"),
        (6, "SIGABRT"),
        (8, "SIGFPE"),
        (9, "SIGKILL"),
        (11, "SIGSEGV"),
        (13, "SIGPIPE"),
        (14, "SIGALRM"),
        (15, "SIGTERM"),
    ];
    known.iter().find(|(number, _)| *number == signal).map_or_else(|| format!("SIG{signal}"), |(_, name)| (*name).to_owned())
}

/// Runs a checked, bound command directly (no shell) in a process group of its own. `on_output` is
/// told what was written so far, each time something is.
pub fn run_bound_exec(
    approved: &Binding,
    timeout_ms: u64,
    on_output: Option<Arc<dyn Fn(Output) + Send + Sync>>,
    payload: Option<&Value>,
    resolve_cwd: Option<ResolveCwd>,
) -> Result<Running> {
    verify_exec_binding(approved, payload, resolve_cwd)?;
    let started = Instant::now();
    let mut command = Command::new(&approved.resolved_executable);
    command.args(&approved.argv[1..]).current_dir(&approved.cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
    for (key, value) in &approved.env {
        command.env(key, value);
    }
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command.spawn().map_err(|error| Error::new(format!("spawn {} {}", approved.resolved_executable, jspath::code(&error))))?;
    let shared = Arc::new(Shared {
        stdout: Mutex::new(Bounded::default()),
        stderr: Mutex::new(Bounded::default()),
        finished: AtomicBool::new(false),
        timed_out: AtomicBool::new(false),
        killed: Mutex::new(None),
        pid: child.id(),
        #[cfg(windows)]
        exited: AtomicBool::new(false),
        #[cfg(windows)]
        ended: AtomicBool::new(false),
    });
    let emit = {
        let (shared, on_output) = (shared.clone(), on_output);
        move || {
            if let Some(on_output) = &on_output {
                on_output(shared.snapshot());
            }
        }
    };
    let pump = |stream: Option<tokio::process::ChildStdout>, err: Option<tokio::process::ChildStderr>| {
        let (shared, emit) = (shared.clone(), emit.clone());
        async move {
            let read = |mut source: Box<dyn tokio::io::AsyncRead + Unpin + Send>, out: bool| {
                let (shared, emit) = (shared.clone(), emit.clone());
                async move {
                    let mut chunk = vec![0u8; 16 * 1024];
                    loop {
                        match source.read(&mut chunk).await {
                            Ok(0) | Err(_) => break,
                            Ok(read) => {
                                let kept = if out { &shared.stdout } else { &shared.stderr };
                                kept.lock().append(&chunk[..read], MAX_OUTPUT_BYTES);
                                emit();
                            }
                        }
                    }
                }
            };
            let first = stream.map(|stream| read(Box::new(stream), true));
            let second = err.map(|stream| read(Box::new(stream), false));
            tokio::join!(
                async {
                    if let Some(first) = first {
                        first.await
                    }
                },
                async {
                    if let Some(second) = second {
                        second.await
                    }
                }
            );
        }
    };
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let readers = tokio::spawn(pump(stdout, stderr));
    let (task_shared, cwd, argv, executable) = (shared.clone(), approved.cwd.clone(), approved.argv.clone(), approved.resolved_executable.clone());
    let done = tokio::spawn(async move {
        let timer = {
            let shared = task_shared.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(timeout_ms)).await;
                shared.timed_out.store(true, Ordering::SeqCst);
                kill(&shared, "timeout");
            })
        };
        let status = child.wait().await;
        #[cfg(windows)]
        task_shared.exited.store(true, Ordering::SeqCst);
        let _ = readers.await;
        task_shared.finished.store(true, Ordering::SeqCst);
        timer.abort();
        let status = status.map_err(|error| Error::new(format!("spawn {executable} {}", jspath::code(&error))))?;
        #[cfg(unix)]
        let (code, signal) = (status.code(), std::os::unix::process::ExitStatusExt::signal(&status).map(signal_name));
        // Node names the signal it ended a program with, and gives no code then.
        #[cfg(windows)]
        let (code, signal) = if task_shared.ended.load(Ordering::SeqCst) { (None, Some("SIGTERM".to_owned())) } else { (status.code(), None) };
        let output = task_shared.snapshot();
        let killed = task_shared.killed.lock().clone();
        Ok(json!({
            "argv": argv,
            "resolvedExecutable": executable,
            "cwd": cwd,
            "exitCode": code,
            "signal": signal,
            "timedOut": task_shared.timed_out.load(Ordering::SeqCst),
            "killed": killed.is_some(),
            "killedReason": killed,
            "durationMs": i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX),
            "stdout": output.stdout,
            "stderr": output.stderr,
            "stdoutTruncated": output.stdout_truncated,
            "stderrTruncated": output.stderr_truncated,
        }))
    });
    Ok(Running { pid: shared.pid, shared, done })
}
