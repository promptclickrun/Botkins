//! What a command is, and how many workers its tools may start (`compute/runner.mjs`).
//!
//! Recognition is advisory: a command is never evaluated, split for execution or have arguments put
//! into it. It only decides how heavy the job is, and which limits go in the environment.

use std::{collections::BTreeMap, sync::LazyLock};

use bk_base::js;
use regex::Regex;

/// The variables a command starts with.
pub type Env = BTreeMap<String, String>;

/// JavaScript's `\s`, as it stands in a class.
const SPACE: &str = r"\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

fn pattern(source: &str) -> Regex {
    Regex::new(&source.replace("{S}", SPACE)).expect("a fixed pattern")
}

/// A command as it was asked for: the words of a shell expression, or the argument vector of a program.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    Text(String),
    Argv(Vec<String>),
}

/// How heavy a command is: "test", "build", "install" or "unknown".
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Job {
    pub kind: &'static str,
    /// The concurrency the person's own command asked for.
    pub requested: Option<u64>,
}

impl Job {
    fn of(kind: &'static str) -> Self {
        Self { kind, requested: None }
    }
}

/// The last part of a path, as `path.basename` has it.
pub fn basename(path: &str) -> &str {
    let separators: &[char] = if cfg!(windows) { &['/', '\\'] } else { &['/'] };
    let trimmed = path.trim_end_matches(separators);
    trimmed.rsplit(separators).next().unwrap_or_default()
}

/// What kind of job a command is.
pub fn classify(command: &Command) -> Job {
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(?:[0-9A-Za-z_]+=[^{S}]+[{S}]+|env[{S}]+|exec[{S}]+|nice[{S}]+(?:-n[{S}]+[0-9]+[{S}]+)?)+"));
    static SPLIT: LazyLock<Regex> = LazyLock::new(|| pattern(r"&&|\|\||[;\n|]"));
    static WORDS: LazyLock<Regex> = LazyLock::new(|| pattern(r"[{S}]+"));
    static TOOLS: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(npm|pnpm|yarn|bun|npx|cargo|go|swift|uv|pip3?|python3?|deno)$"));
    static TEST: LazyLock<Regex> =
        LazyLock::new(|| pattern(r"^(?:run(?:-script)? )?(?:test|t|check|typecheck|lint|jest|vitest|tsc|pytest|playwright)(?-u:\b)|^-m pytest(?-u:\b)"));
    static BUILD: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(?:run )?(?:build|compile|package|release)(?-u:\b)"));
    static INSTALL: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(?:ci|i|install|add|update|sync)(?-u:\b)|^-m pip install(?-u:\b)"));
    static BUILDERS: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(make|gmake|ninja|cmake|xcodebuild|gradlew?|mvn|tsc|vite|webpack|rustc)$"));
    static TESTERS: LazyLock<Regex> = LazyLock::new(|| pattern(r"^(pytest|jest|vitest|playwright)$"));
    static EXTENSION: LazyLock<Regex> = LazyLock::new(|| pattern(r"\.(cmd|exe)$"));

    let parts: Vec<String> = match command {
        Command::Argv(_) => vec![String::new()],
        Command::Text(text) => SPLIT.split(js::head(text, 32768)).map(str::to_owned).collect(),
    };
    for part in parts {
        let words: Vec<String> = match command {
            Command::Argv(argv) => argv.clone(),
            Command::Text(_) => {
                let trimmed = js::trim(&part);
                let line = PREFIX.find(trimmed).map_or(trimmed, |found| &trimmed[found.end()..]);
                WORDS.split(line).map(str::to_owned).collect()
            }
        };
        // A program of no name has nothing to recognise (the JavaScript refuses an empty vector).
        let Some((program, args)) = words.split_first() else { return Job::of("unknown") };
        let name = EXTENSION.replace(basename(program), "").into_owned();
        let rest = args.join(" ");
        if name == "node" && test_index(args).is_some() {
            return Job { kind: "test", requested: explicit(args) };
        }
        if TOOLS.is_match(&name) {
            if TEST.is_match(&rest) {
                return Job::of("test");
            }
            if BUILD.is_match(&rest) {
                return Job::of("build");
            }
            if INSTALL.is_match(&rest) {
                return Job::of("install");
            }
        }
        if BUILDERS.is_match(&name) {
            return Job::of("build");
        }
        if TESTERS.is_match(&name) {
            return Job::of("test");
        }
    }
    Job::of("unknown")
}

/// Where `--test` is among the options of Node that come before its script.
fn test_index(args: &[String]) -> Option<usize> {
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--test" {
            return Some(i);
        }
        if !arg.starts_with('-') || ["--", "-e", "-p", "--eval", "--print", "-"].contains(&arg) {
            break;
        }
        if ["--import", "--require", "-r", "--loader", "--experimental-loader", "--test-concurrency", "--conditions"].contains(&arg) {
            i += 1;
        }
        i += 1;
    }
    None
}

fn is_concurrency(arg: &str) -> bool {
    arg == "--test-concurrency" || arg.starts_with("--test-concurrency=")
}

/// The concurrency a Node test command asks for, when it asks for one.
fn explicit(args: &[String]) -> Option<u64> {
    let at = args.iter().position(|arg| is_concurrency(arg))?;
    let value = match args[at].split('=').nth(1) {
        Some(value) => value.to_owned(),
        None => args.get(at + 1).cloned()?,
    };
    let number = js::parse_number(&value);
    (number.fract() == 0.0 && number > 0.0 && number <= 9_007_199_254_740_991.0).then_some(number as u64)
}

/// Holds a Node test command to `workers`: `None` when it needs no change.
pub fn budget(args: &[String], workers: f64) -> Option<Vec<String>> {
    if workers == 0.0 || workers.is_nan() || test_index(args).is_none() || args.iter().any(|arg| arg == "--test-isolation=none") {
        return None;
    }
    let mut out = args.to_vec();
    let mut found = false;
    for (i, arg) in args.iter().enumerate() {
        if arg == "--" {
            break;
        }
        if !is_concurrency(arg) {
            continue;
        }
        found = true;
        let split = arg == "--test-concurrency";
        let value = if split { args.get(i + 1).map(String::as_str) } else { arg.split('=').nth(1) };
        let n = value.map_or(f64::NAN, js::parse_number);
        if n > workers {
            if split {
                out[i + 1] = js::number(workers);
            } else {
                out[i] = format!("--test-concurrency={}", js::number(workers));
            }
        }
    }
    if found {
        Some(out)
    } else {
        out.insert(0, format!("--test-concurrency={}", js::number(workers)));
        Some(out)
    }
}

/// The arguments of a Node test command held to the budget in `BOTKINS_WORKERS`. Its own pools are
/// given one worker, never another whole grant. `progress` is the address of the script that leaves
/// the two markers of a test file.
pub fn node_args(args: &[String], env: &mut Env, progress: &str) -> Vec<String> {
    let workers = env.get("BOTKINS_WORKERS").map_or(f64::NAN, |value| js::parse_number(value));
    let Some(mut adjusted) = budget(args, workers) else { return args.to_vec() };
    let inner = environment(env, 1.0);
    env.extend(inner);
    if env.get("BOTKINS_PROGRESS_DIR").is_some_and(|dir| !dir.is_empty()) {
        adjusted.splice(0..0, ["--import".to_owned(), progress.to_owned()]);
    }
    adjusted
}

/// The environment of a command that has `workers`: every tool that can be told how many to use is.
pub fn environment(base: &Env, workers: f64) -> Env {
    let mut env = base.clone();
    if workers == 0.0 || workers.is_nan() {
        return env;
    }
    let count = js::number(workers);
    for name in
        ["CARGO_BUILD_JOBS", "CMAKE_BUILD_PARALLEL_LEVEL", "GOMAXPROCS", "npm_config_jobs", "RAYON_NUM_THREADS", "UV_CONCURRENT_BUILDS", "BOTKINS_WORKERS"]
    {
        if env.get(name).is_none_or(|value| value.is_empty() || js::parse_number(value) > workers) {
            env.insert(name.to_owned(), count.clone());
        }
    }
    if env.get("MAKEFLAGS").is_none_or(String::is_empty) {
        env.insert("MAKEFLAGS".into(), format!("-j{count}"));
    }
    for name in ["OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"] {
        env.entry(name.to_owned()).or_insert_with(|| "1".to_owned());
    }
    env
}
