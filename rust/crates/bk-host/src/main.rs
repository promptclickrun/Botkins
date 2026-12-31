//! The Botkins host as a program.
//!
//! `run` is the supervisor: it starts each process of the host and keeps it running. The other
//! commands talk to a host that runs.

use std::{path::PathBuf, sync::Arc, time::Duration};

use anyhow::{Context, Result, bail};
use bk_base::{Value, json};
use bk_core::Headless;
use bk_credentials::keystore::{KeyStore, OpenOptions, SystemSecurity, open_key_store};
#[cfg(unix)]
use bk_host::terminal::serve as headless;
use bk_host::{
    assemble::{AppParts, LinkSetting},
    harness_role::{self, HarnessRole},
    own_folder, platform,
    supervisor::{self, ChildSpec, Supervisor, Timing},
    terminal::{launch, note_stop},
    workspace_role::{self, CALL, METHODS, SHOW, WorkspaceRole},
};
use bk_plugins::shown::plain_text;
use bk_proto::{role::Role, shell::Started};
use bk_rt::{Paths, RoleContext};
use clap::{Args, Parser, Subcommand};
use tokio_util::sync::CancellationToken;

#[derive(Parser)]
#[command(name = "botkins-host", version, about = "The Botkins host.")]
struct Cli {
    /// Where this host keeps everything.
    #[arg(long, global = true, env = "BOTKINS_HOST_ROOT")]
    root: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Internal, local-only PCM pipe owned by this window.
    #[command(hide = true)]
    TinyAsr { directory: PathBuf },
    /// Runs the host until you stop it.
    Run(Run),
    /// Runs the host without a window, with its config file, its log and the `botkins` command.
    Serve(Serve),
    /// Shows what the running host is doing.
    Status,
    /// Lists the calls the running host answers.
    Methods,
    /// Shows selected workspace fields (all by default) and optionally the end of one chat.
    Show {
        names: Vec<String>,
        #[arg(long)]
        chat: Option<String>,
        #[arg(long, default_value_t = 20)]
        last: u64,
    },
    /// Makes a call to the running host: its name, and its arguments as a JSON list.
    Call { method: String, args: Option<String> },
    /// Stops the running host.
    Stop,
    /// Internal: starts a plugin's tool with only the environment that its plan names.
    #[command(hide = true)]
    PluginMcp { spec: Option<String> },
    /// Internal: runs one process of the host.
    #[command(hide = true)]
    Role {
        role: String,
        #[command(flatten)]
        run: Run,
    },
}

#[derive(Args, Clone)]
struct Run {
    /// Where the key that guards this host's secrets comes from: auto, keychain, systemd, file, or
    /// none for a trial that guards nothing.
    #[arg(long, env = "BOTKINS_KEY_SOURCE", default_value = "auto")]
    key_source: String,
    /// The port phones reach this host at. The one it had before, or a free one, when none is given.
    #[arg(long, env = "BOTKINS_LINK_PORT")]
    link_port: Option<u16>,
    /// The one address phones reach this host at, in place of every one the computer has. For tests: macOS asks the person
    /// about each new program that another computer calls, and holds everyone's connections until it is answered.
    #[arg(long, env = "BOTKINS_LINK_BIND", hide = true)]
    link_bind: Option<String>,
    /// The relay that phones reach this host through when they are away, in place of the saved one.
    #[arg(long, env = "BOTKINS_RELAY_URL")]
    relay: Option<String>,
    /// That relay is this server's own, and the only way to it.
    #[arg(long, env = "BOTKINS_RELAY_OWN", value_parser = clap::builder::BoolishValueParser::new(), default_value = "false", num_args = 0..=1, default_missing_value = "true")]
    own_relay: bool,
    /// A folder that is named by hand is a trial: it is not announced on the network and uses no
    /// relay. This makes it a host like any other.
    #[arg(long)]
    live: bool,
    /// Starts although features are missing, for development.
    #[arg(long, hide = true)]
    incomplete: bool,
    #[arg(long, hide = true)]
    trial: bool,
    /// Runs for the desktop app that starts it: with its window and its key store, and only as long
    /// as the app keeps this program's standard input open.
    #[arg(long, hide = true)]
    shell: bool,
    /// Ends when this program's standard input closes, so with who started it. For tests.
    #[arg(long, hide = true)]
    tied: bool,
    /// The workspace of `serve`.
    #[arg(long, hide = true)]
    terminal: bool,
}

#[derive(Args, Clone)]
struct Serve {
    /// Where this host keeps everything, as the command line names it.
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// The socket the `botkins` command finds this host at.
    #[arg(long)]
    socket: Option<PathBuf>,
    /// Keys in files of its own folder, not announced, no relay.
    #[arg(long)]
    trial: bool,
    /// A folder that is named by hand is a trial. This makes it a host like any other.
    #[arg(long)]
    live: bool,
    #[arg(long, env = "BOTKINS_KEY_SOURCE", default_value = "auto")]
    key_source: String,
    #[arg(long, hide = true)]
    incomplete: bool,
    /// Ends when this program's standard input closes. For tests.
    #[arg(long, hide = true)]
    tied: bool,
}

const ROLES: [&str; 3] = ["workspace", "harness", "link"];

fn main() -> Result<()> {
    // Before anything reads the environment, or a thread starts.
    bk_base::os::frugal();
    bk_base::os::more_files();
    bk_base::os::node_environment();
    let cli = Cli::parse();
    if let Command::TinyAsr { directory } = &cli.command {
        use std::io::{BufRead, Read};
        let mut input = std::io::stdin().lock();
        loop {
            let mut line = String::new();
            if input.by_ref().take(50000).read_line(&mut line)? == 0 || !line.ends_with('\n') {
                break;
            }
            println!("{}", bk_tinyasr::call(directory, &line));
        }
        return Ok(());
    }
    if let Command::PluginMcp { spec } = &cli.command {
        return pass_on_to_a_tool(spec.as_deref());
    }
    if let Command::Serve(asked) = &cli.command {
        return serve_without_a_window(cli.root, asked.clone());
    }
    let named = cli.root.is_some();
    let paths = cli.root.map(Paths::new).unwrap_or_else(Paths::from_env);
    let threads = if matches!(&cli.command, Command::Role { role, .. } if role == "workspace") { 4 } else { 2 };
    // With fewer of them a test meets at once what otherwise takes several calls that wait at the same moment.
    let fewer = cfg!(debug_assertions).then(|| std::env::var("BOTKINS_THREADS").ok()?.parse().ok()).flatten();
    let threads = fewer.unwrap_or(threads);
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(threads).enable_all().build().context("could not start")?;
    let done = runtime.block_on(async move {
        match cli.command {
            // The desktop app says itself whether its folder is a trial's.
            Command::Run(run) => supervise(paths, Run { trial: if run.shell { run.trial } else { named && !run.live }, ..run }, None).await,
            Command::Role { role, run } => play(paths, &role, run).await,
            Command::Status => show(&ask(&paths, bk_proto::ctl::STATUS, json!({})).await?),
            Command::Methods => show(&ask(&paths, METHODS, json!({})).await?),
            Command::Show { names, chat, last } => show(&ask(&paths, SHOW, json!({"names":names,"chat":chat,"last":last})).await?),
            Command::Call { method, args } => {
                let args: Value = args.map_or(Ok(json!([])), |args| serde_json::from_str(&args)).context("the arguments are not a JSON list")?;
                show(&ask(&paths, CALL, json!({"method": method, "args": args})).await?)
            }
            Command::Stop => ask(&paths, bk_proto::ctl::SHUTDOWN, json!({})).await.map(drop),
            Command::TinyAsr { .. } | Command::PluginMcp { .. } | Command::Serve(_) => unreachable!("answered above"),
        }
    });
    // Everything is saved. What still runs, or never lets go of its thread, doesn't keep the program.
    runtime.shutdown_timeout(Duration::from_secs(1));
    done
}

/// Runs as long as the tool of a plugin that it starts, and ends with the tool's own code. There is
/// one of these for each such tool, so it takes no more than one thread.
fn pass_on_to_a_tool(spec: Option<&str>) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().context("could not start")?;
    let environment: Vec<(String, String)> =
        std::env::vars_os().filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?))).collect();
    std::process::exit(runtime.block_on(bk_plugins::launcher::run(spec, &environment)))
}

fn show(value: &Value) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

/// Asks a running host.
async fn ask(paths: &Paths, method: &str, params: Value) -> Result<Value> {
    let boot = std::fs::read_to_string(paths.run_dir().join("boot")).context("No Botkins host is running here.")?;
    let boot = boot.trim();
    let (peer, _) =
        bk_rt::hub::connect(&bk_rt::hub::address(paths, boot), Role::Cli, boot, bk_ipc::Mute).await.map_err(|error| anyhow::anyhow!(error.message))?;
    peer.request(method, &params).await.map_err(|error| anyhow::anyhow!(error.message))
}

/// `serve`: the folder and the settings are found as the command line finds them, and refused here
/// when they can't be used.
fn serve_without_a_window(root: Option<PathBuf>, asked: Serve) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().context("could not start")?;
    let data_dir = asked.data_dir.or(root);
    let trial = asked.trial || std::env::var("BOTKINS_TRIAL").is_ok_and(|value| value == "1") || (data_dir.is_some() && !asked.live);
    let done = runtime.block_on(async move {
        let serving = launch::Serving::prepare(launch::Asked { data_dir, socket: asked.socket, trial }).await.map_err(anyhow::Error::msg)?;
        let paths = Paths::new(serving.paths.root.clone());
        let run = Run {
            key_source: asked.key_source,
            link_port: None,
            link_bind: None,
            relay: None,
            own_relay: false,
            live: asked.live,
            incomplete: asked.incomplete,
            trial,
            shell: false,
            tied: asked.tied,
            terminal: true,
        };
        supervise(paths, run, Some(serving)).await
    });
    runtime.shutdown_timeout(Duration::from_secs(1));
    if let Err(error) = done {
        eprintln!("botkins: {}", plain_text(&error.to_string()));
        std::process::exit(1);
    }
    Ok(())
}

async fn supervise(paths: Paths, run: Run, mut serving: Option<launch::Serving>) -> Result<()> {
    match serving {
        Some(_) => launch::quiet_logging(),
        None => bk_rt::init_logging("host"),
    }
    if run.trial {
        own_folder::check(&paths.root, true).map_err(anyhow::Error::msg)?;
    }
    paths.ensure().context("could not make the host's folders")?;
    // Held until this process ends, however it ends. Whoever hasn't got it writes nothing here: the
    // secret of this start, and later its removal, are the running host's alone.
    let lock =
        std::fs::File::options().write(true).create(true).truncate(false).open(paths.run_dir().join("host.lock")).context("could not open the host's lock")?;
    if lock.try_lock().is_err() {
        if serving.is_some() {
            bail!("Botkins is already running on this data folder.");
        }
        bail!("Botkins already runs in {}.", paths.root.display());
    }
    if !run.trial {
        own_folder::check(&paths.root, false).map_err(anyhow::Error::msg)?;
    }
    // The plugin folders that sessions of the last run read. None of this run's processes is started, so no turn reads one.
    bk_plugins::runtime::clear_session_folders(&paths.data_dir());
    let boot: String = bk_base::random_bytes::<32>().iter().map(|byte| format!("{byte:02x}")).collect();
    write_private(&paths.run_dir().join("boot"), &boot)?;
    let program = std::env::current_exe().context("could not find this program")?;
    let workspace = watched(&paths);
    // What every process is started with for a bot's shell to find the `botkins` command.
    let given = match &serving {
        Some(serving) => serving.env(),
        None if run.shell && !run.trial => launch::app_reach(&paths.root),
        None => launch::no_reach(),
    };
    let specs = ROLES.map(|role| {
        let mut args = vec!["--root".into(), paths.root.display().to_string(), "role".into(), role.into(), "--key-source".into(), run.key_source.clone()];
        for (flag, given) in [("--incomplete", run.incomplete), ("--trial", run.trial), ("--shell", run.shell)] {
            if given {
                args.push(flag.into());
            }
        }
        if let Some(port) = run.link_port {
            args.extend(["--link-port".into(), port.to_string()]);
        }
        if let Some(relay) = &run.relay {
            args.extend(["--relay".into(), relay.clone(), "--own-relay".into(), run.own_relay.to_string()]);
        }
        if run.terminal && role == "workspace" {
            args.push("--terminal".into());
        }
        let mut env = vec![("BOTKINS_BOOT".into(), boot.clone()), ("BOTKINS_SUPERVISED".into(), std::process::id().to_string())];
        env.extend(given.iter().cloned());
        let watch = (role == "workspace").then(|| workspace.clone());
        ChildSpec { name: role.into(), program: program.clone(), args, env, stops_host: role == "workspace", watch }
    });
    let supervisor = Supervisor::new(specs.into(), Timing::default());
    let signals = match serving {
        Some(_) => tokio::spawn(launch::until_asked(paths.clone(), boot.clone(), supervisor.stopper())),
        None => tokio::spawn(until_signal(supervisor.stopper())),
    };
    let watchdog = serving.as_ref().and_then(|serving| serving.watchdog(paths.clone(), boot.clone()));
    if run.shell {
        let socket = bk_rt::hub::address(&paths, &boot).display().to_string();
        let started = Started { socket, boot: paths.run_dir().join("boot").display().to_string(), pid: std::process::id(), version: bk_host::version().into() };
        println!("{}", serde_json::to_string(&started)?);
    }
    if run.shell || run.tied {
        tokio::spawn(until_orphaned(supervisor.stopper()));
    }
    // Both children already retry the private socket and wait for their role's
    // authenticated hello. The native harness has no engine to contend with
    // workspace startup, so let the hub tell it when it can start serving.
    let failed = supervisor.run(Duration::ZERO).await;
    drop(watchdog);
    signals.abort();
    let _ = std::fs::remove_file(paths.run_dir().join("boot"));
    drop(lock);
    if let Some(serving) = &mut serving {
        serving.stop_desktop().await;
    }
    // The workspace has said why it could not start.
    if failed {
        std::process::exit(1);
    }
    Ok(())
}

/// The workspace is looked at when a process that waits for it says so.
fn watched(paths: &Paths) -> supervisor::Watch {
    // From here on, before any of them runs.
    let mut calls = platform::Asked::listen();
    let asked = tokio::sync::watch::Sender::new(());
    let tell = asked.clone();
    tokio::spawn(async move {
        loop {
            calls.next().await;
            tell.send_replace(());
        }
    });
    let paths = paths.clone();
    let answers = Arc::new(move || -> bk_ipc::BoxFuture<bool> {
        let paths = paths.clone();
        Box::pin(async move { tokio::time::timeout(bk_rt::look::answer_wait(), heard_from(&paths)).await.is_ok() })
    });
    supervisor::Watch { asked, answers }
}

/// Returns when the workspace says anything to a question: a refusal is an answer too, only one that says nothing is
/// stuck. On Windows a stuck workspace takes no further connection, and the attempt fails where on the other systems it
/// would wait, so there one that can't be reached has said nothing. Elsewhere it only isn't there yet, or any more.
async fn heard_from(paths: &Paths) {
    loop {
        // With no boot file there is nothing to ask.
        let Ok(boot) = std::fs::read_to_string(paths.run_dir().join("boot")) else { return };
        let boot = boot.trim();
        match bk_rt::hub::connect(&bk_rt::hub::address(paths, boot), Role::Cli, boot, bk_ipc::Mute).await {
            Ok((peer, _)) => {
                let _ = peer.request::<_, Value>(bk_proto::ctl::STATUS, &json!({})).await;
                return;
            }
            Err(error) if cfg!(windows) && error.code.as_deref() == Some("CONNECT") => tokio::time::sleep(Duration::from_millis(100)).await,
            Err(_) => return,
        }
    }
}

/// The workspace of `serve`, which has a log of its own.
#[cfg(unix)]
async fn serve_workspace(paths: Paths, run: Run) -> Result<()> {
    bk_trust::read_ahead();
    let stop = CancellationToken::new();
    tokio::spawn(until_signal(stop.clone()));
    if std::env::var_os("BOTKINS_SUPERVISED").is_some() {
        tokio::spawn(until_orphaned(stop.clone()));
    }
    let options = headless::Options { trial: run.trial, key_source: run.key_source, incomplete: run.incomplete };
    if let Err(error) = headless::run(RoleContext::from_env(paths), options, stop).await {
        eprintln!("botkins: {}", plain_text(error.message()));
        std::process::exit(supervisor::CANNOT_START);
    }
    Ok(())
}

async fn play(paths: Paths, role: &str, run: Run) -> Result<()> {
    #[cfg(unix)]
    if role == "workspace" && run.terminal {
        return serve_workspace(paths, run).await;
    }
    bk_rt::init_logging(role);
    // Read now, so the first message a person sends doesn't wait for a Mac's keychain.
    bk_trust::read_ahead();
    let stop = CancellationToken::new();
    tokio::spawn(until_signal(stop.clone()));
    if std::env::var_os("BOTKINS_SUPERVISED").is_some() {
        tokio::spawn(until_orphaned(stop.clone()));
    }
    let ctx = RoleContext::from_env(paths);
    match role {
        "workspace" if run.shell => {
            let version = bk_host::version().to_owned();
            let host = Arc::new(Headless { version: version.clone() });
            // A trial of the app leaves the port that the person's own app listens at alone.
            let port = run.link_port.or(run.trial.then_some(0));
            let link = LinkSetting {
                port,
                bind: run.link_bind.clone(),
                own_relay: run.own_relay && run.relay.is_some(),
                relay: run.relay.clone(),
                ..LinkSetting::default()
            };
            workspace_role::run_for_shell(
                ctx,
                WorkspaceRole { host, version, keys: None, incomplete: run.incomplete, trial: run.trial, link, app: AppParts::default() },
                stop,
            )
            .await?;
        }
        "workspace" => {
            let options = OpenOptions { source: run.key_source, ..OpenOptions::new(ctx.paths.data_dir()) };
            // Without a store the keys are in files beside what they open, as in an app that is being
            // developed.
            let keys: Option<Arc<dyn KeyStore>> = match options.source.as_str() {
                "none" => None,
                _ => Some(Arc::new(open_key_store(&options, &SystemSecurity).await?)),
            };
            let version = bk_host::version().to_owned();
            let host = Arc::new(Headless { version: version.clone() });
            let link = LinkSetting {
                port: run.link_port,
                bind: run.link_bind.clone(),
                own_relay: run.own_relay && run.relay.is_some(),
                relay: run.relay.clone(),
                ..LinkSetting::default()
            };
            let role = WorkspaceRole { host, version, keys, incomplete: run.incomplete, trial: run.trial, link, app: AppParts::default() };
            workspace_role::run(ctx, role, stop).await?;
        }
        "harness" => harness_role::run(ctx, HarnessRole::default(), stop).await?,
        "link" => bk_edge::run(ctx, stop).await?,
        other => bail!("the host has no {other} process"),
    }
    Ok(())
}

/// Ends with the first signal that asks the program to end.
async fn until_signal(stop: CancellationToken) {
    note_stop(platform::until_signal().await);
    stop.cancel();
}

/// Ends when who started this process is gone: nothing else would end it then.
async fn until_orphaned(stop: CancellationToken) {
    match supervisor::until_orphaned().await {
        Ok(()) => {
            tracing::warn!("who started this process is gone; stopping");
            stop.cancel();
        }
        Err(error) => tracing::warn!("who started this process can't be watched: {error}"),
    }
}

fn write_private(path: &std::path::Path, text: &str) -> Result<()> {
    use bk_base::os::OpenOptionsExt;
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    file.write_all(text.as_bytes())?;
    Ok(())
}
