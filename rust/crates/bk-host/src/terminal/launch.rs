//! What the supervisor's process does around the host's processes: for `botkins serve`, the
//! checks before anything starts, the managed desktop of a Linux server, the watchdog and the
//! signals; for every host, a bot's way to the `botkins` command.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Value, json};
use bk_control::{
    MAX_SOCKET_PATH,
    config::{load_config, read},
    paths::{Paths, SOCKET_NAME, Settings, terminal_paths},
};
use bk_proto::role::Role;
use bk_service::{
    desktop::{Desktop, DesktopSetup, current_scope, read_text, start_managed_desktop, wait_for_desktop_provision},
    serve::{STOP_WAIT, own_config_file, providers_env, watchdog_wanted},
    watchdog::{self, Watchdog},
};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use super::updates::beside;

/// How long the host has to take a question before it counts as not answering.
const ANSWER_WAIT: Duration = Duration::from_secs(4);

/// What `botkins-host serve` was asked.
pub struct Asked {
    pub data_dir: Option<PathBuf>,
    pub socket: Option<PathBuf>,
    pub trial: bool,
}

/// A headless start, made ready before any process of the host.
pub struct Serving {
    pub paths: Paths,
    pub trial: bool,
    env: Vec<(String, String)>,
    watched: bool,
    desktop: Option<Desktop>,
}

fn environment() -> BTreeMap<String, String> {
    std::env::vars_os().filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?))).collect()
}

/// What differs from this process's own environment. One that is gone is given empty.
fn changed(env: &BTreeMap<String, String>) -> Vec<(String, String)> {
    let own = environment();
    let mut out: Vec<(String, String)> =
        env.iter().filter(|(name, value)| own.get(*name) != Some(value)).map(|(name, value)| (name.clone(), value.clone())).collect();
    out.extend(own.keys().filter(|name| !env.contains_key(*name)).map(|name| (name.clone(), String::new())));
    out
}

/// Writes `<root>/run/bin/botkins`, which starts the `botkins` program beside this one, and puts it
/// and this host's socket in `env`. A copy without that program has no command to give.
fn reach(root: &Path, socket: &Path, env: &mut BTreeMap<String, String>, app: bool) -> bk_base::Result<()> {
    let program = beside("botkins");
    if !program.is_file() {
        eprintln!("A bot's shell has no `botkins` command: {} is not there.", program.display());
        return Ok(());
    }
    bk_service::reach::prepare_reach(root, &socket.to_string_lossy(), env, &[program.to_string_lossy().into_owned()], app).map(drop)
}

/// What a host without a command for its bots' shells starts its processes with. When it was itself
/// started from a shell of another Botkins, that one's socket is not for its own bots.
pub fn no_reach() -> Vec<(String, String)> {
    if std::env::var_os("BOTKINS_SOCKET").is_some() { vec![("BOTKINS_SOCKET".into(), String::new())] } else { Vec::new() }
}

/// The same for the desktop app's host, whose socket is `<root>/run/botkins.sock`: what its
/// processes are started with.
pub fn app_reach(root: &Path) -> Vec<(String, String)> {
    let socket = root.join("run").join(SOCKET_NAME);
    if socket.as_os_str().len() > MAX_SOCKET_PATH {
        return no_reach();
    }
    let mut env = environment();
    match reach(root, &socket, &mut env, true) {
        Ok(()) => changed(&env),
        Err(error) => {
            eprintln!("A bot's shell has no `botkins` command: {}", error.message());
            no_reach()
        }
    }
}

/// The tools a managed desktop is made of.
struct Tools;

impl bk_service::desktop::Tools for Tools {
    fn find(&self, name: &str, dirs: &[PathBuf]) -> bool {
        bk_credentials::tools::find_tool(name, dirs, bk_core::platform()).is_some()
    }
    fn env(&self, dirs: &[PathBuf], extra: &[(String, String)]) -> Vec<(String, String)> {
        bk_credentials::tools::tool_env(dirs, extra)
    }
}

/// The program that runs the desktop session.
fn session() -> PathBuf {
    let program = beside("botkins");
    session_for(&bk_base::os::realpath(&program).unwrap_or(program))
}

/// A release and the Docker image have it in `docker/desktop` beside their `bin` folder, whether or
/// not the release was installed with a `current` link. A build from the sources has the checkout's.
fn session_for(program: &Path) -> PathBuf {
    const SESSION: &str = "docker/desktop/botkins-desktop-session";
    let beside_bin = program.parent().and_then(Path::parent).map(|release| release.join(SESSION));
    let found = beside_bin.clone().filter(|path| path.is_file()).or_else(|| bk_core::assets::find(SESSION));
    found.or(beside_bin).unwrap_or_else(|| PathBuf::from(SESSION))
}

impl Serving {
    /// What every process of the host is started with besides this one's environment.
    pub fn env(&self) -> Vec<(String, String)> {
        self.env.clone()
    }

    /// Everything that can refuse a start does so here, before anything of the host runs.
    pub async fn prepare(asked: Asked) -> Result<Self, String> {
        let text = |path: PathBuf| path.to_string_lossy().into_owned();
        let paths = terminal_paths(&Settings::from_environment(asked.data_dir.map(text), asked.socket.map(text)));
        for folder in [&paths.root, &paths.run_dir] {
            bk_control::control::own_folder(folder).map_err(|error| error.to_string())?;
        }
        own_config_file(&paths.config);
        let config = load_config(&paths.config).map_err(|unusable| unusable.message)?;
        // Everything this host writes is for its own user, and so is what its tools write.
        // SAFETY: `umask` takes a plain number and cannot fail.
        unsafe { libc::umask(0o077) };
        let trial = asked.trial;
        let mut env = environment();
        reach(&paths.root, &paths.socket, &mut env, false).map_err(|error| error.message().to_owned())?;
        env.insert("BOTKINS_SOCKET".into(), paths.socket.to_string_lossy().into_owned());
        let only: Vec<String> =
            read(&config, "providers.only").and_then(Value::as_array).into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect();
        providers_env(&only, &mut env);
        // The other processes print only what went wrong: the host's own lines are in its log.
        env.entry("BOTKINS_LOG".into()).or_insert_with(|| "warn".into());
        let home = bk_rt::env::home_dir().unwrap_or_default();
        let note = |line: &str| eprintln!("{line}");
        let tools = Tools;
        let script = session();
        let cgroup = read_text("/proc/self/cgroup");
        let pause = |wait: Duration| -> bk_service::install::BoxFuture<'static, ()> { Box::pin(tokio::time::sleep(wait)) };
        let provision = env.contains_key("INVOCATION_ID").then(|| {
            let scope = current_scope(Some(cgroup.as_str()));
            Box::pin(async move { wait_for_desktop_provision(scope, &bk_service::tools::System, &pause).await }) as bk_service::install::BoxFuture<'_, ()>
        });
        let desktop = start_managed_desktop(
            DesktopSetup {
                root: &paths.root,
                socket: &paths.socket.to_string_lossy(),
                session: &script,
                trial,
                dirs: bk_credentials::tools::search_dirs(None),
                tools: &tools,
                note: &note,
                provision,
                home,
            },
            &mut env,
        )
        .await
        .map_err(|error| error.message().to_owned())?;
        let watched = watchdog_wanted(trial, &env);
        Ok(Self { env: changed(&env), paths, trial, watched, desktop })
    }

    /// The watchdog, on a host that its service manager starts again. This process is the service's
    /// main one, so it is the one that ends.
    pub fn watchdog(&self, hub: bk_rt::Paths, boot: String) -> Option<Watchdog> {
        if !self.watched {
            return None;
        }
        Some(Watchdog::start(watchdog::Setup::new(Arc::new(asks_itself(hub, boot)))))
    }

    /// Ends the managed desktop, when there is one.
    pub async fn stop_desktop(&mut self) {
        if let Some(desktop) = &mut self.desktop {
            desktop.stop().await;
        }
    }
}

/// The supervisor's own lines of `serve`: only what went wrong.
pub fn quiet_logging() {
    let filter = tracing_subscriber::EnvFilter::try_from_env("BOTKINS_LOG").unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn"));
    // Without the last one, a line that nobody reads any more ends whatever wrote it (bk_rt::util).
    let _ = tracing_subscriber::fmt().with_env_filter(filter).with_writer(std::io::stderr).with_ansi(false).log_internal_errors(false).try_init();
}

/// Whether the host works, asked from a thread that is none of the host's own. It is asked every second for as long as the
/// host runs, on one connection: another is made only when that one ended or had no answer.
fn asks_itself(hub: bk_rt::Paths, boot: String) -> impl Fn() -> bool {
    let runtime = tokio::runtime::Handle::current();
    let answered = AtomicBool::new(false);
    let kept: Mutex<Option<bk_ipc::Peer>> = Mutex::default();
    move || {
        let held = kept.lock().take().filter(|peer| !peer.is_closed());
        // The limit is made inside the runtime: its timer needs one. What has no answer in time is dropped, and closed by that.
        let asked = runtime.block_on(async { tokio::time::timeout(ANSWER_WAIT, ask(held, &hub, &boot, bk_proto::ctl::STATUS, json!({}))).await });
        match asked {
            Ok(Ok(peer)) => {
                *kept.lock() = Some(peer);
                answered.store(true, Ordering::Relaxed);
                true
            }
            // Nobody is there: a process that ended is started again by the supervisor.
            Ok(Err(())) => true,
            // No answer. It counts once the host has answered, so a long first start isn't a hang.
            Err(_) => !answered.load(Ordering::Relaxed),
        }
    }
}

/// Asks on a connection that is there already, or on a new one. Gives the connection back when it was answered; it is closed
/// in every other case.
async fn ask(held: Option<bk_ipc::Peer>, hub: &bk_rt::Paths, boot: &str, method: &str, params: Value) -> Result<bk_ipc::Peer, ()> {
    let peer = match held {
        Some(peer) => peer,
        None => bk_rt::hub::connect(&bk_rt::hub::address(hub, boot), Role::Cli, boot, bk_ipc::Mute).await.map_err(drop)?.0,
    };
    peer.request::<_, Value>(method, &params).await.map_err(drop)?;
    Ok(peer)
}

/// Ends the host with the first signal that asks for it: the workspace is told why, and stops in
/// its own order, the socket first. A second signal doesn't wait.
pub async fn until_asked(hub: bk_rt::Paths, boot: String, stop: CancellationToken) {
    use tokio::signal::unix::{SignalKind, signal};
    let kinds = [(SignalKind::terminate(), "SIGTERM"), (SignalKind::interrupt(), "SIGINT"), (SignalKind::hangup(), "SIGHUP")];
    let mut signals: Vec<_> = kinds.into_iter().filter_map(|(kind, name)| Some((signal(kind).ok()?, name))).collect();
    if signals.is_empty() {
        return;
    }
    let heard = {
        let waits = signals.iter_mut().map(|(signal, name)| Box::pin(async move { signal.recv().await.map(|()| *name) }));
        futures_util::future::select_all(waits).await.0
    };
    let reason = heard.unwrap_or("stopping");
    let told = tokio::time::timeout(ANSWER_WAIT, ask(None, &hub, &boot, bk_proto::ctl::SHUTDOWN, json!({"reason": reason}))).await;
    if !matches!(told, Ok(Ok(_))) {
        stop.cancel();
    }
    let again = async {
        let waits = signals.iter_mut().map(|(signal, _)| Box::pin(signal.recv()));
        futures_util::future::select_all(waits).await;
        std::process::exit(130);
    };
    let late = async {
        tokio::select! {
            () = stop.cancelled() => {}
            // The workspace takes this long at most; after it everything is ended.
            () = tokio::time::sleep(STOP_WAIT + Duration::from_secs(3)) => stop.cancel(),
        }
        std::future::pending::<()>().await;
    };
    tokio::select! {
        () = again => {}
        () = late => {}
    }
}

#[cfg(test)]
mod tests {
    use bk_ipc::{BoxFuture, Handler, Incoming, Peer, RpcError};
    use bk_proto::role::{HELLO, HelloReply};
    use serde_json::value::{RawValue, to_raw_value};

    use super::*;

    /// A workspace that takes the hello, and answers one question only.
    #[derive(Clone, Default)]
    struct Once(Arc<AtomicBool>);

    impl Handler for Once {
        fn request(&self, call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
            let answered = self.0.clone();
            Box::pin(async move {
                if call.method == HELLO {
                    let reply = HelloReply { epoch: "e".into(), version: "1".into(), data_dir: "/".into(), protocol: bk_proto::PROTOCOL };
                    return Ok(to_raw_value(&reply)?);
                }
                if answered.swap(true, Ordering::SeqCst) {
                    std::future::pending::<()>().await;
                }
                Ok(to_raw_value(&json!({}))?)
            })
        }

        fn event(&self, _event: Incoming) -> BoxFuture<()> {
            Box::pin(async {})
        }
    }

    /// The watchdog asks from a thread of its own, which has no runtime.
    async fn asked(probe: &Arc<impl Fn() -> bool + Send + Sync + 'static>) -> bool {
        let (told, hear) = tokio::sync::oneshot::channel();
        let probe = probe.clone();
        std::thread::spawn(move || told.send(probe()));
        hear.await.expect("the question came back")
    }

    #[test]
    fn a_release_that_was_only_unpacked_has_its_desktop_beside_bin() {
        // How the Docker image holds it (and a tarball unpacked by hand): no `current` link beside it.
        let root = tempfile::tempdir().expect("a folder");
        let root = root.path().join("botkins");
        for file in ["bin/botkins", "docker/desktop/botkins-desktop-session"] {
            std::fs::create_dir_all(root.join(file).parent().expect("a folder")).expect("made");
            std::fs::write(root.join(file), "").expect("written");
        }
        assert_eq!(session_for(&root.join("bin/botkins")), root.join("docker/desktop/botkins-desktop-session"));
    }

    #[tokio::test]
    async fn only_a_host_that_stops_answering_is_not_well() {
        let folder = tempfile::tempdir().expect("a folder");
        let paths = bk_rt::Paths::new(folder.path());
        paths.ensure().expect("the folders");
        let probe = Arc::new(asks_itself(paths.clone(), "secret".into()));
        assert!(asked(&probe).await, "nobody is there");
        let listener = tokio::net::UnixListener::bind(bk_rt::hub::address(&paths, "secret")).expect("the hub's socket");
        tokio::spawn(async move {
            let once = Once::default();
            let mut held = Vec::new();
            while let Ok((stream, _)) = listener.accept().await {
                let (reader, writer) = stream.into_split();
                held.push(Peer::connect(reader, writer, once.clone(), bk_ipc::Options::default()));
            }
        });
        assert!(asked(&probe).await, "it answers");
        assert!(!asked(&probe).await, "it takes the question and says nothing");
    }

    /// Answers what it is asked.
    struct Answers;

    impl crate::hub::Serves for Answers {
        fn handler(&self, _number: u64) -> Arc<dyn Handler> {
            struct Yes;
            impl Handler for Yes {
                fn request(&self, _call: Incoming, _cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
                    Box::pin(async { Ok(to_raw_value(&json!({}))?) })
                }

                fn event(&self, _event: Incoming) -> BoxFuture<()> {
                    Box::pin(async {})
                }
            }
            Arc::new(Yes)
        }

        fn arrived(&self, _peer: Peer, _number: u64) -> BoxFuture<()> {
            Box::pin(async {})
        }
    }

    /// Both ends of each connection are in this process, and so are the files of the tests beside this one: they are a few.
    #[tokio::test(flavor = "multi_thread")]
    async fn asking_for_as_long_as_the_host_runs_leaves_no_connection_open() {
        const BEATS: usize = 300;
        let files = || std::fs::read_dir("/dev/fd").expect("the open files").count();
        let folder = tempfile::Builder::new().prefix("bk").tempdir_in("/tmp").expect("a folder");
        let paths = bk_rt::Paths::new(folder.path());
        paths.ensure().expect("the folders");
        let hub = crate::hub::Hub::new("secret", "1", folder.path());
        hub.serve(Role::Cli, Arc::new(Answers));
        let closing = CancellationToken::new();
        let listener = bk_rt::hub::listen(&bk_rt::hub::address(&paths, "secret")).expect("the hub's socket");
        let listening = tokio::spawn(hub.clone().listen(listener, closing.clone()));

        let probe = Arc::new(asks_itself(paths.clone(), "secret".into()));
        assert!(asked(&probe).await);
        let before = files();
        for _ in 0..BEATS {
            assert!(asked(&probe).await);
        }
        assert!(files() < before + BEATS / 2, "the watchdog: {before} files, then {}", files());
        // Whoever asks once and lets go leaves nothing open either.
        for _ in 0..BEATS {
            ask(None, &paths, "secret", bk_proto::ctl::STATUS, json!({})).await.expect("an answer");
        }
        for _ in 0..100 {
            if files() < before + BEATS / 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(files() < before + BEATS / 2, "asked once each: {before} files, then {}", files());
        closing.cancel();
        listening.await.expect("it ended");
    }
}
