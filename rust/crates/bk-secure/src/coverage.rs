//! What a lasting choice about a saved credential covers: "Always allow", "Allow for today" and
//! "Always deny" on its card.
//!
//! A web request: every request with that credential to the site, by any of the request operations.
//! A command: that program with any arguments. A program that runs scripts is only as good as the
//! script, so there it is the script file as it is now, with any arguments; without one (`-c`), and
//! for a program whose purpose is to start others, it is the exact command, with what the scripts it
//! names hold. A page fill stays with the page's origin.
//!
//! A newer choice for the same script or program and variable replaces the older one, and a deny
//! holds whatever the file holds later.
//!
//! The choices of older versions (one origin and one operation, or one exact command) keep working:
//! their keys are looked up first. An older allow for a command that runs a script never said what
//! the script held, so at its first use it is kept with what the script holds then.

use std::path::{Path, PathBuf};

use bk_base::{Map, Result, js, json};
use bk_credentials::{
    domain::request_site,
    grants::{Also, Destination, REQUEST_OPERATIONS, SITE_OPERATION, safe_text, site_destination},
};
use sha2::{Digest, Sha256};

use crate::plan::ExecSpec;

/// The largest file taken for a script.
const MAX_SCRIPT: u64 = 32 * 1024 * 1024;

/// A script an interpreter is given, as it was when it was looked at.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Script {
    /// Its real path.
    pub path: String,
    pub sha256: String,
    /// How many arguments come before it. They belong to the interpreter.
    pub before: usize,
}

/// A file that a choice for a command is held to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Held {
    pub path: String,
    pub sha256: String,
}

/// What a lasting choice covers, and where it is kept.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Coverage {
    pub destination: String,
    pub operation: String,
    pub label: String,
    /// The end of "A choice for today or for always covers …".
    pub words: String,
    /// The other choices that decide about the same use.
    pub also: Vec<Also>,
    /// The script or the program that the choice is for. None for a web request, a fill and an exact command.
    pub file: Option<Held>,
    /// The files this command runs: a saved deny for one of them stops it.
    pub runs: Vec<String>,
    /// Set where the command runs a script. An allow saved for the exact command says nothing of what
    /// the script held: at its first use it moves to this key, the command with what it holds now.
    pub held_at: Option<String>,
}

impl Coverage {
    /// The sentence on the card.
    pub fn sentence(&self) -> String {
        format!("A choice for today or for always covers {}", self.words)
    }
}

/// Programs that run code they are given. Names that begin with one count too (`python3.14`).
const INTERPRETERS: &[&str] = &[
    "python", "pypy", "node", "deno", "bun", "tsx", "ts-node", "ruby", "jruby", "perl", "php", "lua", "uv", "mksh", "oksh", "yash", "elvish", "xonsh", "rbash",
    "pwsh", "rscript", "julia", "tclsh", "guile", "racket", "groovy", "scala", "elixir", "escript", "swift", "ghci", "runghc", "irb", "gawk", "mawk", "sbcl",
];

/// Programs whose purpose is to start another program, which then has the credential too.
const LAUNCHERS: &[&str] = &[
    "npx",
    "npm",
    "pnpm",
    "pnpx",
    "yarn",
    "bunx",
    "corepack",
    "uvx",
    "pipx",
    "poetry",
    "pipenv",
    "conda",
    "mamba",
    "volta",
    "fnm",
    "mise",
    "asdf",
    "direnv",
    "docker",
    "podman",
    "nerdctl",
    "docker-compose",
    "java",
    "dotnet",
    "go",
    "cargo",
    "make",
    "gmake",
    "ninja",
    "just",
    "task",
    "rake",
    "bundle",
    "gradle",
    "mvn",
    "ant",
    "ssh",
    "mosh",
    "op",
    "doppler",
    "infisical",
    "aws-vault",
    "chamber",
    "teller",
    "dotenv",
    "dotenvx",
    "nice",
    "ionice",
    "time",
    "timeout",
    "gtimeout",
    "watch",
    "parallel",
    "stdbuf",
    "setsid",
    "script",
    "caffeinate",
    "arch",
    "open",
    "launchctl",
    "systemd-run",
    "at",
    "batch",
    "busybox",
    "toybox",
    "gdb",
    "lldb",
    "strace",
    "dtruss",
    "xcrun",
    "tar",
    "gtar",
    "vim",
    "nvim",
    "vi",
    "emacs",
    "ed",
    "sqlite3",
    "concurrently",
    "nodemon",
    "pm2",
    "nx",
    "turbo",
];

/// The name of a program without what follows a dot at its end on Windows or in a package's script.
fn name_of(path: &str) -> String {
    let lower = path.rsplit(['/', '\\']).next().unwrap_or("").to_lowercase();
    [".exe", ".cmd", ".bat", ".com"].iter().find_map(|end| lower.strip_suffix(end)).map_or(lower.clone(), str::to_owned)
}

/// `npm-cli.js` is npm, and `node22` is node.
fn is_launcher(name: &str) -> bool {
    let stem = name.strip_suffix("-cli.js").unwrap_or(name);
    LAUNCHERS.contains(&stem) || LAUNCHERS.contains(&stem.trim_end_matches(|c: char| c.is_ascii_digit() || matches!(c, '.' | '-')))
}

fn interpreter(name: &str) -> Option<&'static str> {
    let stem = name.trim_end_matches(|c: char| c.is_ascii_digit() || matches!(c, '.' | '-'));
    // A longer name that begins like one ("python3.14t", "ruby-build") is treated as one: at worst it asks more.
    let long = ["python", "pypy", "node", "ruby", "perl", "php", "lua"];
    INTERPRETERS.iter().find(|known| **known == stem).or_else(|| long.iter().find(|known| name.starts_with(**known))).copied()
}

/// Whether an option before the script changes nothing about which code runs. Any other option keeps
/// the choice to the exact command: `-c` and `-e` are code themselves, `-r` and `--import` load some.
fn harmless(family: &str, option: &str) -> bool {
    match family {
        "python" | "pypy" => ["-u", "-B", "-I", "-s", "-S", "-E", "-O", "-OO", "-b", "-bb", "-q", "-P"].contains(&option),
        "node" => {
            ["--no-warnings", "--no-deprecation", "--enable-source-maps", "--trace-warnings", "--use-system-ca", "--use-env-proxy"].contains(&option)
                || ["--experimental-strip-types", "--experimental-transform-types"].contains(&option)
                || option.starts_with("--max-old-space-size=")
        }
        "deno" => ["-A", "-q", "--quiet", "--no-prompt", "--no-check"].contains(&option) || option.starts_with("--allow-"),
        "ruby" | "jruby" => ["-w", "-W0", "-W1", "-W2"].contains(&option),
        "perl" => ["-w", "-T", "-t"].contains(&option),
        "php" => ["-q", "-f"].contains(&option),
        "uv" => ["-q", "--quiet", "--no-project", "--no-sync", "--frozen", "--locked", "--offline", "--isolated", "--script", "-s"].contains(&option),
        _ => false,
    }
}

/// A file's digest, or nothing when it isn't a regular file that can be read.
fn digest_of(path: &Path) -> Option<String> {
    use std::io::Read;
    let file = std::fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_SCRIPT {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_SCRIPT + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX_SCRIPT).then(|| hex(&bytes))
}

fn hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The script that a command runs: the first argument that isn't one of the interpreter's harmless
/// options, when that is a file. `names` are the program as it was asked for and what it resolved to.
pub fn script_of(names: [&str; 2], args: &[String], cwd: Option<&str>) -> Option<Script> {
    let names = names.map(name_of);
    if names.iter().any(|name| is_launcher(name)) {
        return None;
    }
    let family = names.iter().find_map(|name| interpreter(name))?;
    let mut before = 0;
    let runs = args.first().is_some_and(|first| first == "run");
    match family {
        "uv" if !runs => return None,
        "uv" | "deno" | "bun" if runs => before = 1,
        _ => {}
    }
    while args.get(before).is_some_and(|arg| arg.starts_with('-')) {
        if !harmless(family, &args[before]) {
            return None;
        }
        before += 1;
    }
    let given = Path::new(args.get(before)?);
    let path: PathBuf = match cwd {
        _ if given.is_absolute() => given.into(),
        Some(cwd) => Path::new(cwd).join(given),
        None => std::env::current_dir().ok()?.join(given),
    };
    let real = bk_base::os::realpath(&path).ok()?;
    Some(Script { sha256: digest_of(&real)?, path: real.to_str()?.to_owned(), before })
}

/// Whether the script is still the one that was looked at.
pub fn is_unchanged(script: &Script) -> bool {
    let path = Path::new(&script.path);
    bk_base::os::realpath(path).is_ok_and(|real| real == path) && digest_of(path).as_deref() == Some(script.sha256.as_str())
}

/// Endings of files that hold code.
const CODE: &[&str] = &[
    "cjs", "cts", "ex", "exs", "groovy", "jar", "jl", "js", "jsx", "lua", "mjs", "mts", "php", "pl", "pm", "ps1", "py", "pyw", "r", "rb", "scala", "sh",
    "swift", "tcl", "ts", "tsx",
];

/// What an interpreter adds to a name it is given: `node one` runs `one.js`.
const COMPLETIONS: &[&str] = &[".js", ".mjs", ".cjs", ".ts", "/index.js", "/__main__.py"];

fn is_code(path: &Path) -> bool {
    use std::io::Read;
    let ending = path.extension().and_then(|ending| ending.to_str()).map(str::to_lowercase);
    let mut first = [0; 2];
    ending.is_some_and(|ending| CODE.contains(&ending.as_str()))
        || std::fs::File::open(path).is_ok_and(|mut file| file.read_exact(&mut first).is_ok() && &first == b"#!")
}

/// The files of code that an exact command names, with what each holds. An argument names one, or an
/// option's value does (`--require=./load.js`, `-r./load.js`), and `-m two` runs `two.py`. A file
/// with no ending of code and no `#!` line is taken for data: a command that writes such a file would
/// otherwise never be the same command twice.
fn code_named(args: &[String], cwd: Option<&str>) -> Vec<Held> {
    let base: Option<PathBuf> = cwd.map(PathBuf::from).or_else(|| std::env::current_dir().ok());
    let mut names: Vec<String> = Vec::new();
    for (at, arg) in args.iter().enumerate() {
        names.push(arg.clone());
        if let Some((_, value)) = arg.strip_prefix("--").and_then(|option| option.split_once('=')) {
            names.push(value.to_owned());
        } else if let Some(value) = arg.strip_prefix('-').filter(|rest| !rest.starts_with('-')).and_then(|rest| rest.get(1..)) {
            names.push(value.to_owned());
        }
        if at > 0 && args[at - 1] == "-m" {
            let module = arg.replace('.', "/");
            names.extend([format!("{module}.py"), format!("{module}/__main__.py")]);
        }
    }
    let mut found: Vec<Held> = Vec::new();
    for name in names.iter().filter(|name| !name.is_empty()) {
        let Some(path) = base.as_ref().map(|base| base.join(name)) else { continue };
        let tried: Vec<PathBuf> = if path.is_file() {
            vec![path].into_iter().filter(|path| is_code(path)).collect()
        } else {
            COMPLETIONS.iter().map(|end| PathBuf::from(format!("{}{end}", path.display()))).collect()
        };
        for path in tried {
            let Ok(real) = bk_base::os::realpath(&path) else { continue };
            let (Some(sha256), Some(path)) = (digest_of(&real), real.to_str()) else { continue };
            if !found.iter().any(|held| held.path == path) {
                found.push(Held { path: path.to_owned(), sha256 });
            }
        }
    }
    found
}

/// A web request to `origin` by one of the request operations.
pub fn web(bot: &str, origin: &str, operation: &str) -> Coverage {
    let (name, label) = match request_site(origin) {
        Some(site) if site.below => (site.name.clone(), format!("{} and its subdomains", site.name)),
        Some(site) => (site.name.clone(), site.name),
        None => (origin.to_owned(), origin.to_owned()),
    };
    let destination = site_destination(&name);
    let mut also = vec![Also { destination: destination.clone(), operation: SITE_OPERATION.to_owned(), deny_only: false }];
    // An older "Always deny" was for one operation at this origin. It holds for the others too.
    also.extend(REQUEST_OPERATIONS.iter().filter(|other| **other != operation).map(|other| Also {
        destination: origin.to_owned(),
        operation: (*other).to_owned(),
        deny_only: true,
    }));
    let words = format!("any web request {bot} makes with this credential to {label}.");
    Coverage { words, destination, operation: SITE_OPERATION.to_owned(), label, also, file: None, runs: Vec::new(), held_at: None }
}

/// A command, asked for as `command`. `exact` is the key and the label of the exact one.
pub fn command(bot: &str, command: &str, spec: &ExecSpec, exact: &Destination) -> Coverage {
    let names = [command, spec.resolved_path.as_str()].map(name_of);
    let keyed = |identity: Map| {
        let digest = hex(js::stringify(&json::Value::Object(identity)).as_bytes());
        format!("exec:{}@sha256:{}:{}", spec.resolved_path, js::head(&spec.exe_sha256, 16), &digest[..16])
    };
    let allow = |destination: &str| Also { destination: destination.to_owned(), operation: "env_exec".to_owned(), deny_only: false };
    let older_deny = Also { destination: exact.key.clone(), operation: "env_exec".to_owned(), deny_only: true };
    // The key of the exact command with what its files hold.
    let exact_with = |files: &[Held]| {
        let mut identity = Map::new();
        identity.insert("exact".into(), exact.key.as_str().into());
        let files: Vec<json::Value> = files.iter().map(|held| vec![held.path.as_str(), held.sha256.as_str()].into()).collect();
        identity.insert("files".into(), files.into());
        keyed(identity)
    };
    let kept = |identity: Map, label: String, words: String, file: Held| {
        let destination = keyed(identity);
        Coverage {
            also: vec![allow(&destination)],
            destination,
            operation: "env_exec".to_owned(),
            label: safe_text(&label, 160),
            words,
            runs: vec![file.path.clone()],
            file: Some(file),
            held_at: None,
        }
    };
    let mut identity = Map::new();
    identity.insert("covers".into(), "any arguments".into());
    identity.insert("envVar".into(), spec.env_var.as_str().into());
    if let Some(script) = &spec.script {
        identity.insert("before".into(), spec.args[..script.before.min(spec.args.len())].to_vec().into());
        identity.insert("script".into(), script.path.as_str().into());
        identity.insert("scriptSha256".into(), script.sha256.as_str().into());
        let mut covered = kept(
            identity,
            format!("{} with {}, any arguments [{}]", script.path, names[1], spec.env_var),
            format!("{bot} running {} with this credential, with any arguments. If the file changes, it asks again. A deny keeps holding.", script.path),
            Held { path: script.path.clone(), sha256: script.sha256.clone() },
        );
        let held_at = exact_with(&[Held { path: script.path.clone(), sha256: script.sha256.clone() }]);
        covered.also.extend([allow(&held_at), older_deny]);
        covered.held_at = Some(held_at);
        return covered;
    }
    if names.iter().any(|name| is_launcher(name) || interpreter(name).is_some()) {
        let named = code_named(&spec.args, spec.cwd.as_deref());
        let mut covered = Coverage {
            destination: exact.key.clone(),
            operation: "env_exec".to_owned(),
            label: exact.label.clone(),
            words: "only this exact command, with these arguments.".to_owned(),
            also: Vec::new(),
            file: None,
            runs: named.iter().map(|held| held.path.clone()).collect(),
            held_at: None,
        };
        if !named.is_empty() {
            covered.destination = exact_with(&named);
            covered.words = "only this exact command, with these arguments. If a script it names changes, it asks again.".to_owned();
            covered.also = vec![allow(&covered.destination), older_deny];
            covered.held_at = Some(covered.destination.clone());
        }
        return covered;
    }
    kept(
        identity,
        format!("{}, any arguments [{}]", spec.resolved_path, spec.env_var),
        format!("{bot} running {} with this credential, with any arguments.", spec.resolved_path),
        Held { path: spec.resolved_path.clone(), sha256: spec.exe_sha256.clone() },
    )
}

/// A fill: the exact page origin, or the app.
pub fn fill(bot: &str, destination: &str, label: &str, operation: &str) -> Coverage {
    let submits = if operation == "page_fill_submit" { " and submitting the form" } else { "" };
    Coverage {
        destination: destination.to_owned(),
        operation: operation.to_owned(),
        label: label.to_owned(),
        words: format!("{bot} filling in this credential{submits} on {label} only."),
        also: Vec::new(),
        file: None,
        runs: Vec::new(),
        held_at: None,
    }
}

/// The script of a spec that is read again, held to what was approved.
pub(crate) fn held(input: &json::Value) -> Result<Option<Script>> {
    use bk_base::Json;
    let given = input.at("script");
    let (Some(path), Some(sha256)) = (given.text("path"), given.text("sha256")) else { return Ok(None) };
    let before = given.whole("before").and_then(|before| usize::try_from(before).ok()).unwrap_or(0);
    let script = Script { path: path.to_owned(), sha256: sha256.to_owned(), before };
    if !is_unchanged(&script) {
        bk_base::refuse!("The script changed since approval; re-approval required.");
    }
    Ok(Some(script))
}
