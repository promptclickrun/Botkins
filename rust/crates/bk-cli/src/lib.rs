//! The `botkins` command line: one native program that operates a running host over the owner-only
//! control socket. It follows `desktop/cli/main.mjs`: it finds the command, reads its options as
//! Node's strict `parseArgs` does, runs it, and turns what goes wrong into the same sentences and
//! exit codes.
//!
//! A command is a function over a [`Context`]; the tree of commands, with their help, is in
//! [`commands`]. A command not yet written answers "not in this build yet" and fails
//! ([`commands::missing`]).

pub mod args;
pub mod client;
pub mod commands;
pub mod config;
pub mod context;
pub mod datefmt;
pub mod input;
pub mod jsonerr;
pub mod jsv;
pub mod output;
pub mod paths;
pub mod shared;
pub mod terminal;
pub mod text;
pub mod tree;
pub mod tui;

use std::{path::PathBuf, sync::Arc};

use bk_base::{Value, js, json};

use crate::{
    args::{Kind, Opt},
    client::Control,
    context::{Client, Context, Env, Input, Output, Screen},
    output::{CliError, Exit, Paint},
    tree::{GLOBAL, describe, find, help},
};

/// The version of Botkins this belongs to. The compiler may not look into it: see `bk_host::version`.
pub fn version() -> &'static str {
    std::hint::black_box(option_env!("BOTKINS_VERSION").unwrap_or(env!("CARGO_PKG_VERSION")))
}

/// What a run is given. A test gives its own; the program gives the real ones.
pub struct Io {
    pub stdin: Box<dyn Input>,
    pub stdout: Box<dyn Output>,
    pub stderr: Box<dyn Output>,
    pub env: Env,
    /// The service. None: the one on the socket the options name.
    pub client: Option<Arc<dyn Client>>,
    pub cwd: Option<PathBuf>,
    /// The machine's own facts (who is asking, where the home is); None: this computer's.
    pub machine: Option<paths::Machine>,
}

impl Io {
    /// The real terminal and environment.
    pub fn real() -> Self {
        Self {
            stdin: Box::new(terminal::Stdin::new()),
            stdout: Box::new(terminal::Stream::stdout()),
            stderr: Box::new(terminal::Stream::stderr()),
            env: Env::process(),
            client: None,
            cwd: None,
            machine: None,
        }
    }
}

/// Root becomes the user the data folder belongs to before it does anything there, so `sudo botkins pair` talks to the
/// service as the service's own user, and a file it writes while the service is stopped is that user's. Only what changes
/// the computer itself stays root: installing the service, and installing an update.
fn as_owner(paths: &paths::Paths, path: &[String], check: bool, env: &mut Env) {
    // SAFETY: `getuid` has no arguments and cannot fail.
    if unsafe { libc::getuid() } != 0 || path.first().is_some_and(|word| word == "service") || (path.first().is_some_and(|word| word == "update") && !check) {
        return;
    }
    let Ok(meta) = std::fs::metadata(&paths.root) else { return };
    use std::os::unix::fs::MetadataExt;
    if meta.uid() == 0 {
        return;
    }
    let (uid, gid) = (meta.uid(), meta.gid());
    // SAFETY: drops the groups, then the group, then the user, in the order that leaves no way back to root.
    unsafe {
        libc::setgroups(1, &gid);
        libc::setgid(gid);
        libc::setuid(uid);
    }
    if let Some((home, name)) = account(uid) {
        env.set("HOME", &home);
        env.set("USER", &name);
        env.set("LOGNAME", &name);
    }
}

fn account(uid: u32) -> Option<(String, String)> {
    let mut buffer = vec![0u8; 4096];
    let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: the buffer outlives the call, and its length is passed along; `found` points into `entry` or is null.
    let status = unsafe { libc::getpwuid_r(uid, entry.as_mut_ptr(), buffer.as_mut_ptr().cast(), buffer.len(), &mut found) };
    if status != 0 || found.is_null() {
        return None;
    }
    // SAFETY: `getpwuid_r` filled the entry; both fields point into `buffer` and are C strings.
    let (dir, name) = unsafe { (std::ffi::CStr::from_ptr((*found).pw_dir), std::ffi::CStr::from_ptr((*found).pw_name)) };
    Some((dir.to_string_lossy().into_owned(), name.to_string_lossy().into_owned()))
}

/// Says what went wrong, as `main.mjs` does: a JSON document on standard output with `--json`, and a sentence on
/// standard error. Returns the exit code.
fn fail(error: &CliError, json: bool, plugins: bool, stdout: &mut dyn Output, stderr: &mut dyn Output) -> i32 {
    if json {
        let mut inner = json!({"message": error.message});
        let fields = inner.as_object_mut().expect("an object");
        if let Some(code) = error.code.as_deref().filter(|code| !code.is_empty()) {
            fields.insert("code".into(), json!(code));
        }
        if let Some(problems) = &error.problems {
            fields.insert("problems".into(), json!(problems));
        }
        stdout.write(&(js::stringify(&json!({"error": inner})) + "\n"));
    }
    // An error under `plugins` can quote a plugin's own text, so it gets the wide list, as text shown for a decision. Any
    // other error quotes the caller's own words, and the short list leaves an emoji or a script with joiners as it is.
    let said = if plugins { text::shown_text(&error.message) } else { text::plain_text(&error.message) };
    stderr.write(&format!("botkins: {said}\n"));
    if error.exit == Exit::USAGE && !json {
        stderr.write("Run `botkins help` to see every command.\n");
    }
    error.exit
}

/// What the words of the command line came to, before the command runs.
enum Finish {
    /// Something was said already; this is the exit code.
    Done(i32),
    /// The command line was wrong, or the command can't be found. `plugins` is set when the error may quote a plugin's text.
    Fail(CliError, bool),
}

/// The command to run, with what it is given.
struct Plan {
    run: tree::RunFn,
    path: Vec<String>,
    options: args::Values,
    args: Vec<String>,
    paths: paths::Paths,
    cwd: PathBuf,
    client: Arc<dyn Client>,
    plugins: bool,
}

struct Setup<'a> {
    env: &'a mut Env,
    client: Option<Arc<dyn Client>>,
    cwd: Option<PathBuf>,
    machine: Option<paths::Machine>,
}

/// Reads the command line as far as the command to run.
fn dispatch(argv: &[String], stdout: &mut dyn Output, setup: Setup) -> Result<Plan, Finish> {
    let Setup { env, client, cwd, machine } = setup;
    // What follows "--" is a program's own words (`botkins tools add x --command node -- server.js --help`), never
    // Botkins' own: --json, --help and --version are looked for only before it.
    let own = argv.iter().position(|word| word == "--").map_or(argv, |at| &argv[..at]);
    let json = own.iter().any(|word| word == "--json");
    let has = |word: &str| own.iter().any(|item| item == word);
    let tree = commands::tree();

    // The command is the leading words that name one; the rest is its own. An option's value is not a word:
    // `--data-dir /srv/botkins status` is the command "status".
    let takes_value: Vec<String> = GLOBAL.iter().filter(|spec| spec.kind == Kind::Text).map(|spec| format!("--{}", spec.name)).collect();
    let mut words: Vec<String> = Vec::new();
    let mut places: Vec<usize> = Vec::new();
    let mut index = 0;
    while index < argv.len() {
        if argv[index] == "--" {
            break;
        }
        if argv[index].starts_with('-') {
            if takes_value.contains(&argv[index]) {
                index += 1;
            }
            index += 1;
            continue;
        }
        words.push(argv[index].clone());
        places.push(index);
        index += 1;
    }
    let plain = |error: CliError| Finish::Fail(error, false);
    if has("--version") || has("-V") {
        stdout.write(&if json { js::stringify(&json!({"version": version()})) + "\n" } else { format!("{}\n", version()) });
        return Err(Finish::Done(Exit::OK));
    }
    if words.is_empty() || words[0] == "help" {
        let about = find(&tree, words.get(1..).unwrap_or(&[]));
        if words.len() > 1 && about.is_none() {
            return Err(plain(output::usage(format!("There is no command `botkins {}`.", words[1]))));
        }
        // For a program: every command with its usage, its arguments and its options, as one document. With a command or
        // an area named, only that part of it.
        if json {
            let mut all = describe(&tree, version());
            if let Some(about) = &about {
                let named = about.path.join(" ");
                let kept = |area: &Value| -> Value {
                    let mut area = area.clone();
                    let commands: Vec<Value> = area["commands"]
                        .as_array()
                        .map(|list| {
                            list.iter()
                                .filter(|command| {
                                    let command = command["command"].as_str().unwrap_or("");
                                    command == named || command.starts_with(&format!("{named} "))
                                })
                                .cloned()
                                .collect()
                        })
                        .unwrap_or_default();
                    area["commands"] = Value::Array(commands);
                    area
                };
                let areas: Vec<Value> = all["areas"]
                    .as_array()
                    .map(|areas| areas.iter().filter(|area| area["name"] == json!(about.path[0])).map(kept).collect())
                    .unwrap_or_default();
                all["areas"] = Value::Array(areas);
            }
            stdout.write(&(js::stringify(&all) + "\n"));
            return Err(Finish::Done(Exit::OK));
        }
        stdout.write(&(help(&tree, about.as_ref()) + "\n"));
        return Err(Finish::Done(Exit::OK));
    }
    let Some(found) = find(&tree, &words) else {
        return Err(plain(output::usage(format!("There is no command `botkins {}`.", words[0]))));
    };
    let plugins = found.path[0] == "plugins";
    let fail = |error: CliError| Finish::Fail(error, plugins);
    let help_asked = has("--help") || has("-h");
    let Some(run) = found.node.run else {
        // A group: with --help, or with nothing after it, what it holds; with a word it doesn't know, a mistake.
        if help_asked || words.len() == found.path.len() {
            stdout.write(&(help(&tree, Some(&found)) + "\n"));
            return Err(Finish::Done(if help_asked { Exit::OK } else { Exit::USAGE }));
        }
        let names: Vec<&str> = found.node.commands.iter().map(|(name, _)| *name).collect();
        return Err(fail(output::usage(format!(
            "`botkins {}` has no command `{}`. It has: {}.",
            found.path.join(" "),
            words[found.path.len()],
            names.join(", ")
        ))));
    };
    if help_asked {
        stdout.write(&(help(&tree, Some(&found)) + "\n"));
        return Err(Finish::Done(Exit::OK));
    }
    let (node, path) = (found.node, found.path.clone());
    // Drop the words that named the command, wherever options stood between them.
    let named: Vec<usize> = places.iter().take(path.len()).copied().collect();
    let rest: Vec<String> = argv.iter().enumerate().filter(|(at, _)| !named.contains(at)).map(|(_, word)| word.clone()).collect();
    let mut options: Vec<Opt> = GLOBAL.to_vec();
    for spec in &node.options {
        match options.iter_mut().find(|held| held.name == spec.name) {
            Some(held) => *held = *spec,
            None => options.push(*spec),
        }
    }
    let (values, positionals) = args::parse(&rest, &options).map_err(fail)?;
    let cwd = cwd.unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
    let machine = machine.unwrap_or_else(|| paths::Machine::here(env));
    let paths = paths::terminal_paths(values.text("data-dir"), values.text("socket"), env, &machine, &cwd);
    if client.is_none() {
        as_owner(&paths, &path, values.flag("check"), env);
    }
    let client: Arc<dyn Client> = match client {
        Some(client) => client,
        None => Arc::new(Control::new(&paths.socket)),
    };
    Ok(Plan { run, path, options: values, args: positionals, paths, cwd, client, plugins })
}

/// Runs the command line and returns the exit code. `argv` is the words after `botkins`.
pub fn run(argv: &[String], io: Io) -> i32 {
    let Io { stdin, mut stdout, stderr, mut env, client, cwd, machine } = io;
    let own = argv.iter().position(|word| word == "--").map_or(argv, |at| &argv[..at]);
    let json = own.iter().any(|word| word == "--json");
    let plan = match dispatch(argv, &mut *stdout, Setup { env: &mut env, client, cwd, machine }) {
        Ok(plan) => plan,
        Err(Finish::Done(code)) => return code,
        Err(Finish::Fail(error, plugins)) => {
            let mut stderr = stderr;
            return fail(&error, json, plugins, &mut *stdout, &mut *stderr);
        }
    };
    let color = Paint::new(stdout.is_tty(), &env);
    let as_json = plan.options.flag("json");
    // A program reads a pipe or --json as it is; a terminal is given nothing that could take it.
    let screened =
        |stream: Box<dyn Output>| -> Box<dyn Output> { if as_json || !stream.is_tty() { stream } else { Box::new(Screen { to: stream, colors: color.on }) } };
    let (stdout, stderr) = (screened(stdout), screened(stderr));
    let mut context = Context {
        args: plan.args,
        json: as_json,
        options: plan.options,
        path: plan.path,
        paths: plan.paths,
        env,
        stdin,
        stdout,
        stderr,
        cwd: plan.cwd,
        version: version().to_owned(),
        color,
        client: plan.client,
    };
    match (plan.run)(&mut context) {
        Ok(code) => code,
        Err(error) => fail(&error, json, plan.plugins, &mut *context.stdout, &mut *context.stderr),
    }
}
