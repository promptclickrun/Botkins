//! The native touch helper is a Node add-on (`serve-sim-native.node`), the one the JavaScript host
//! requires. Rust can't load an add-on, so Node runs it in a small program of its own that takes one
//! request a line and answers one a line. The program starts at the first touch and ends with its
//! holder. The Node is one of this computer, or the desktop app's own program, which the app names
//! in `BOTKINS_APP_NODE`: the JavaScript app needs no Node installed, so neither does this.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, js, json};
use parking_lot::Mutex;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Semaphore,
    time::{Instant, timeout_at},
};

use crate::system::{LoadError, NativeLoader, SimHid, SimNative};

/// How long loading the add-on may take, and one touch or key from the call to its answer.
const LOADING: Duration = Duration::from_secs(10);
const ANSWERING: Duration = Duration::from_secs(15);
/// The most calls one simulator may have waiting for an answer.
const MOST_WAITING: usize = 64;
/// The most of a probe's complaint that is kept: its end says what went wrong.
const MOST_SAID: usize = 65_536;

const PROBE: &str = "if (typeof require(process.argv[1]).SimHID !== 'function') process.exit(3);";

const HELPER: &str = r#"
const addon = require(process.argv[1]);
const hids = new Map();
const say = (reply) => process.stdout.write(JSON.stringify(reply) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, udid, call, args } = JSON.parse(line);
  try {
    if (call === "axTypeKeyboardCharacter") {
      if (typeof addon[call] !== "function") return say({ id, missing: true });
      await addon[call](udid, ...args);
    } else {
      let hid = hids.get(udid);
      if (!hid) hids.set(udid, (hid = new addon.SimHID(udid)));
      await hid[call](...args);
    }
    say({ id });
  } catch (error) {
    say({ id, error: String(error?.message ?? error) });
  }
});
"#;

/// Where a program is installed to when the app was started from the Dock, which has a short `PATH`.
const INSTALLED: [&str; 3] = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

/// A program that can run JavaScript.
#[derive(Clone, Debug, PartialEq)]
struct Node {
    program: PathBuf,
    /// The app's own program, which only runs as a Node when its environment says so.
    app: bool,
}

impl Node {
    fn set_up(&self, command: &mut std::process::Command) {
        if self.app {
            command.env("ELECTRON_RUN_AS_NODE", "1");
        } else {
            command.env_remove("ELECTRON_RUN_AS_NODE");
        }
    }
}

/// Loads the add-on of a file into a Node found along `path`, in the usual places, or in the app.
pub struct NodeLoader {
    path: String,
    installed: Vec<PathBuf>,
    app: Option<PathBuf>,
    answering: Duration,
}

impl NodeLoader {
    pub fn new(path: String, app: Option<PathBuf>) -> Self {
        Self { path, installed: INSTALLED.iter().map(PathBuf::from).collect(), app, answering: ANSWERING }
    }

    /// Every Node there is, the one to try first at the front.
    fn nodes(&self) -> Vec<Node> {
        let mut found: Vec<Node> = Vec::new();
        for dir in std::env::split_paths(&self.path).chain(self.installed.iter().cloned()) {
            let program = dir.join("node");
            if program.is_absolute() && program.is_file() && found.iter().all(|node| node.program != program) {
                found.push(Node { program, app: false });
            }
        }
        if let Some(program) = self.app.clone().filter(|program| program.is_file()) {
            found.push(Node { program, app: true });
        }
        found
    }

    /// Whether this Node can load the file at all (its architecture, its libraries).
    async fn probe(node: &Node, path: &Path) -> std::result::Result<(), LoadError> {
        let refused = |code: &str| LoadError { code: Some(code.to_owned()) };
        let mut command = std::process::Command::new(&node.program);
        command.args(["-e", PROBE]).arg(path).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        node.set_up(&mut command);
        let mut probe = Command::from(command).kill_on_drop(true).spawn().map_err(|_| refused("Node.js would not start"))?;
        let mut errors = probe.stderr.take().ok_or_else(|| refused("invalid helper"))?;
        let mut said = Vec::new();
        let ran = tokio::time::timeout(LOADING, async {
            // Read as it comes: a full pipe would hold the program up.
            let mut chunk = [0u8; 4096];
            while let Ok(read @ 1..) = errors.read(&mut chunk).await {
                said.extend_from_slice(&chunk[..read]);
                said.drain(..said.len().saturating_sub(MOST_SAID));
            }
            probe.wait().await
        })
        .await;
        let status = ran.map_err(|_| refused("timed out"))?.map_err(|_| refused("invalid helper"))?;
        if status.success() {
            return Ok(());
        }
        let said = String::from_utf8_lossy(&said);
        Err(refused(if said.contains("ERR_DLOPEN_FAILED") { "ERR_DLOPEN_FAILED" } else { "invalid helper" }))
    }
}

#[async_trait]
impl NativeLoader for NodeLoader {
    async fn load(&self, path: &Path) -> std::result::Result<Arc<dyn SimNative>, LoadError> {
        let mut failed = LoadError { code: Some("Node.js not found".to_owned()) };
        for node in self.nodes() {
            match Self::probe(&node, path).await {
                Ok(()) => {
                    let program = Program { node, addon: path.to_owned(), answering: self.answering, lanes: Mutex::default() };
                    return Ok(Arc::new(Helper(Arc::new(program))));
                }
                Err(error) => failed = error,
            }
        }
        Err(failed)
    }
}

struct Running {
    /// Killed when it is let go.
    child: Child,
    ask: ChildStdin,
    answers: Lines<BufReader<ChildStdout>>,
}

/// One simulator's helper, and the calls waiting for it.
struct Lane {
    /// How many more calls may wait.
    room: Semaphore,
    /// Its queue is served in order: a gesture's steps arrive as they were made.
    turn: tokio::sync::Mutex<Turn>,
}

#[derive(Default)]
struct Turn {
    running: Option<Running>,
    /// The number of the last request.
    number: u64,
}

struct Program {
    node: Node,
    addon: PathBuf,
    answering: Duration,
    lanes: Mutex<HashMap<String, Arc<Lane>>>,
}

fn stopped() -> Error {
    Error::new("The simulator helper stopped answering.")
}

impl Program {
    fn start(&self) -> Result<Running> {
        let mut command = std::process::Command::new(&self.node.program);
        command.args(["-e", HELPER]).arg(&self.addon).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        self.node.set_up(&mut command);
        let mut child = Command::from(command).kill_on_drop(true).spawn().map_err(|_| Error::new("The simulator helper would not start."))?;
        let (Some(ask), Some(out)) = (child.stdin.take(), child.stdout.take()) else { return Err(Error::new("The simulator helper would not start.")) };
        Ok(Running { child, ask, answers: BufReader::new(out).lines() })
    }

    fn lane(&self, udid: &str) -> Arc<Lane> {
        let mut lanes = self.lanes.lock();
        let new = || Arc::new(Lane { room: Semaphore::new(MOST_WAITING), turn: tokio::sync::Mutex::default() });
        lanes.entry(udid.to_owned()).or_insert_with(new).clone()
    }

    /// One call on the add-on. A helper that ended or doesn't answer is let go; the next call starts another.
    async fn call(&self, udid: &str, call: &str, args: Value) -> Result<Value> {
        // The time it may take starts now: what it waits behind the calls before it counts.
        let deadline = Instant::now() + self.answering;
        let lane = self.lane(udid);
        let _room = lane.room.try_acquire().map_err(|_| Error::new("The simulator is still working on earlier input."))?;
        let mut turn = timeout_at(deadline, lane.turn.lock()).await.map_err(|_| stopped())?;
        if Instant::now() >= deadline {
            return Err(stopped());
        }
        turn.number += 1;
        let id = format!("{udid}:{}", turn.number);
        let mut line = js::stringify(&json!({"id": id, "udid": udid, "call": call, "args": args}));
        line.push('\n');
        let answer = match timeout_at(deadline, self.ask(&mut turn.running, &id, &line)).await {
            Ok(Ok(answer)) => answer,
            failed => {
                turn.running = None;
                return Err(failed.ok().and_then(Result::err).unwrap_or_else(stopped));
            }
        };
        match answer.text("error") {
            Some(error) => Err(Error::new(error)),
            None => Ok(answer),
        }
    }

    /// Writes one request and reads its answer. Given up in the middle of the write, the helper goes
    /// with it: half a line is in its pipe.
    async fn ask(&self, running: &mut Option<Running>, id: &str, line: &str) -> Result<Value> {
        let kept = running.take().and_then(|mut program| matches!(program.child.try_wait(), Ok(None)).then_some(program));
        let mut program = match kept {
            Some(program) => program,
            None => self.start()?,
        };
        program.ask.write_all(line.as_bytes()).await.map_err(|_| stopped())?;
        program.ask.flush().await.map_err(|_| stopped())?;
        let program = running.insert(program);
        // The add-on may print lines of its own.
        while let Some(line) = program.answers.next_line().await.map_err(|_| stopped())? {
            if let Ok(answer) = js::parse(&line)
                && answer.text("id") == Some(id)
            {
                return Ok(answer);
            }
        }
        Err(stopped())
    }
}

struct Helper(Arc<Program>);

#[async_trait]
impl SimNative for Helper {
    fn open(&self, udid: &str) -> Result<Arc<dyn SimHid>> {
        Ok(Arc::new(Hid { program: self.0.clone(), udid: udid.to_owned() }))
    }

    async fn type_character(&self, udid: &str, character: &str) -> Option<Result<()>> {
        match self.0.call(udid, "axTypeKeyboardCharacter", json!([character])).await {
            Ok(answer) if answer.yes("missing") => None,
            answer => Some(answer.map(|_| ())),
        }
    }
}

struct Hid {
    program: Arc<Program>,
    udid: String,
}

impl Hid {
    async fn ask(&self, call: &str, args: Value) -> Result<()> {
        self.program.call(&self.udid, call, args).await.map(|_| ())
    }
}

#[async_trait]
impl SimHid for Hid {
    async fn set_screen(&self, screen: i64) -> Result<()> {
        self.ask("setScreen", json!([screen])).await
    }
    async fn touch(&self, phase: &str, x: f64, y: f64, width: f64, height: f64, finger: i64) -> Result<()> {
        self.ask("touch", json!([phase, x, y, width, height, finger])).await
    }
    async fn key(&self, phase: &str, usage: u32) -> Result<()> {
        self.ask("key", json!([phase, usage])).await
    }
    async fn button(&self, name: &str) -> Result<()> {
        self.ask("button", json!([name])).await
    }
    async fn button_hid(&self, page: u32, usage: u32, phase: &str) -> Result<()> {
        self.ask("buttonHid", json!([page, usage, phase])).await
    }
    async fn orientation(&self, value: i64) -> Result<()> {
        self.ask("orientation", json!([value])).await
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    /// An add-on written in JavaScript that notes what it is asked in a file, and touches nothing.
    fn stand_in(dir: &Path, notes: &Path) -> PathBuf {
        let file = dir.join("serve-sim-native.js");
        let script = format!(
            r#"const {{ appendFileSync }} = require("node:fs");
const note = (...said) => appendFileSync({notes}, JSON.stringify(said) + "\n");
class SimHID {{
  constructor(udid) {{ this.udid = udid; note("open", udid); console.log("a line of the add-on's own"); }}
  async setScreen(...a) {{ note("setScreen", ...a); }}
  touch(...a) {{ note("touch", ...a); if (this.udid === "SIM-STALLS") return new Promise(() => {{}}); }}
  key(...a) {{ note("key", ...a); }}
  button(name) {{ if (name === "broken") throw new Error("no such button"); note("button", name); }}
  buttonHid(...a) {{ note("buttonHid", ...a); }}
  orientation(...a) {{ note("orientation", ...a); }}
}}
module.exports = {{ SimHID, axTypeKeyboardCharacter: async (udid, c) => note("ax", udid, c) }};"#,
            notes = js::stringify(&Value::from(notes.to_string_lossy().into_owned()))
        );
        std::fs::write(&file, script).unwrap();
        file
    }

    fn loader() -> NodeLoader {
        NodeLoader::new(std::env::var("PATH").unwrap_or_default(), None)
    }

    /// A program that stands in for Node: it notes how it was started, and says what `ends` says.
    fn program(dir: &Path, name: &str, notes: &Path, ends: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(dir).unwrap();
        let file = dir.join(name);
        let script = format!("#!/bin/sh\necho \"$0 ${{ELECTRON_RUN_AS_NODE:-unset}}\" >> '{}'\n{ends}\n", notes.display());
        std::fs::write(&file, script).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        file
    }

    #[tokio::test]
    async fn the_add_on_is_worked_through_node_in_order() {
        if loader().nodes().is_empty() {
            eprintln!("no Node on this computer: nothing to run the add-on with");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let notes = dir.path().join("notes");
        let native = loader().load(&stand_in(dir.path(), &notes)).await.unwrap();
        let hid = native.open("SIM-1").unwrap();
        hid.set_screen(0).await.unwrap();
        hid.touch("begin", 0.5, 0.25, 390.0, 844.0, 0).await.unwrap();
        hid.key("down", 4).await.unwrap();
        hid.button_hid(12, 233, "press").await.unwrap();
        hid.orientation(3).await.unwrap();
        assert_eq!(hid.button("broken").await.unwrap_err().message(), "no such button");
        native.type_character("SIM-1", "é").await.unwrap().unwrap();
        let noted: Vec<String> = std::fs::read_to_string(&notes).unwrap().lines().map(str::to_owned).collect();
        assert_eq!(
            noted,
            [
                r#"["open","SIM-1"]"#,
                r#"["setScreen",0]"#,
                r#"["touch","begin",0.5,0.25,390,844,0]"#,
                r#"["key","down",4]"#,
                r#"["buttonHid",12,233,"press"]"#,
                r#"["orientation",3]"#,
                r#"["ax","SIM-1","é"]"#,
            ]
        );
    }

    #[tokio::test]
    async fn a_file_that_is_no_add_on_is_refused_and_so_is_a_computer_without_node() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("empty.js");
        std::fs::write(&file, "module.exports = {};").unwrap();
        if !loader().nodes().is_empty() {
            assert_eq!(loader().load(&file).await.err().unwrap().code.as_deref(), Some("invalid helper"));
        }
        let mut none = NodeLoader::new(dir.path().to_string_lossy().into_owned(), None);
        none.installed.clear();
        assert_eq!(none.load(&file).await.err().unwrap().code.as_deref(), Some("Node.js not found"));
    }

    #[tokio::test]
    async fn the_node_of_the_path_comes_first_then_the_usual_places_then_the_app() {
        let dir = tempfile::tempdir().unwrap();
        let notes = dir.path().join("notes");
        let cannot = "echo ERR_DLOPEN_FAILED >&2; exit 1";
        // As the helper it answers the one touch it is asked; as a probe it only ends well.
        let can = "case \"$2\" in *readline*) read line; echo '{\"id\":\"SIM-1:1\"}';; esac";
        let first = program(&dir.path().join("path"), "node", &notes, cannot);
        let second = program(&dir.path().join("usual"), "node", &notes, cannot);
        let app = program(&dir.path().join("app"), "Botkins", &notes, can);
        let mut loader = NodeLoader::new(first.parent().unwrap().to_string_lossy().into_owned(), Some(app.clone()));
        loader.installed = vec![second.parent().unwrap().to_owned()];

        let native = loader.load(Path::new("/nothing/serve-sim-native.node")).await.unwrap();
        native.open("SIM-1").unwrap().set_screen(0).await.unwrap();

        let said = std::fs::read_to_string(&notes).unwrap();
        let wanted = [(&first, "unset"), (&second, "unset"), (&app, "1"), (&app, "1")];
        assert_eq!(said.lines().collect::<Vec<_>>(), wanted.map(|(program, run_as)| format!("{} {run_as}", program.display())));

        // With no app to fall back on, the person is told why it can't be loaded.
        loader.app = None;
        assert_eq!(loader.load(Path::new("/nothing/serve-sim-native.node")).await.err().unwrap().code.as_deref(), Some("ERR_DLOPEN_FAILED"));
    }

    #[tokio::test]
    async fn a_simulator_that_stalls_holds_up_neither_another_nor_the_timers() {
        if loader().nodes().is_empty() {
            eprintln!("no Node on this computer: nothing to run the add-on with");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let mut loader = loader();
        loader.answering = Duration::from_secs(5);
        let native = loader.load(&stand_in(dir.path(), &dir.path().join("notes"))).await.unwrap();
        let (stalls, other) = (native.open("SIM-STALLS").unwrap(), native.open("SIM-2").unwrap());
        // Both helpers run before anything is timed.
        stalls.set_screen(0).await.unwrap();
        other.set_screen(0).await.unwrap();

        let ticks = Arc::new(AtomicUsize::new(0));
        let ticking = tokio::spawn({
            let ticks = ticks.clone();
            async move {
                let mut every = tokio::time::interval(Duration::from_millis(50));
                loop {
                    every.tick().await;
                    ticks.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        let started = Instant::now();
        let waiting: Vec<_> = (0..MOST_WAITING)
            .map(|_| {
                let stalls = stalls.clone();
                tokio::spawn(async move { stalls.touch("begin", 0.5, 0.5, 390.0, 844.0, 0).await })
            })
            .collect();
        // The runtime runs some sixty tasks for each turn it gives this one.
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        let refused = stalls.touch("move", 0.5, 0.5, 390.0, 844.0, 0).await.unwrap_err();
        assert_eq!(refused.message(), "The simulator is still working on earlier input.");
        // The other simulator answers while this one does not.
        for _ in 0..3 {
            other.touch("move", 0.1, 0.1, 390.0, 844.0, 0).await.unwrap();
        }
        assert!(waiting.iter().all(|call| !call.is_finished()) && started.elapsed() < loader.answering);
        // Each call's time runs from when it was made, also for those that wait behind the first.
        for call in waiting {
            assert_eq!(call.await.unwrap().unwrap_err().message(), "The simulator helper stopped answering.");
        }
        assert!(started.elapsed() < loader.answering * 2, "{:?}", started.elapsed());
        assert!(ticks.load(Ordering::SeqCst) > 20, "{ticks:?}");
        ticking.abort();
    }

    #[tokio::test]
    async fn a_call_given_up_while_it_is_written_ends_that_helper() {
        let dir = tempfile::tempdir().unwrap();
        let notes = dir.path().join("notes");
        // As the helper it never reads what it is asked.
        let node = program(&dir.path().join("path"), "node", &notes, "case \"$2\" in *readline*) exec sleep 30;; esac");
        let mut loader = NodeLoader::new(node.parent().unwrap().to_string_lossy().into_owned(), None);
        loader.installed.clear();
        let native = loader.load(Path::new("/nothing/serve-sim-native.node")).await.unwrap();
        // More than a pipe holds, so it is given up in the middle of the write.
        let long = "x".repeat(4_000_000);
        assert!(tokio::time::timeout(Duration::from_secs(2), native.type_character("SIM-1", &long)).await.is_err());
        assert!(tokio::time::timeout(Duration::from_secs(2), native.type_character("SIM-1", "é")).await.is_err());
        // The probe, the helper that was given up, and the one after it.
        assert_eq!(std::fs::read_to_string(&notes).unwrap().lines().count(), 3);
    }

    /// Run by hand with `BOTKINS_APP_NODE` naming the app's program: `cargo test -p bk-simulators -- --ignored`.
    #[tokio::test]
    #[ignore = "needs the desktop app's program"]
    async fn the_apps_own_program_runs_the_add_on() {
        let app = PathBuf::from(std::env::var_os("BOTKINS_APP_NODE").expect("BOTKINS_APP_NODE"));
        let dir = tempfile::tempdir().unwrap();
        let notes = dir.path().join("notes");
        let mut only_the_app = NodeLoader::new(String::new(), Some(app));
        only_the_app.installed.clear();
        let native = only_the_app.load(&stand_in(dir.path(), &notes)).await.unwrap();
        native.open("SIM-1").unwrap().touch("begin", 0.5, 0.25, 390.0, 844.0, 0).await.unwrap();
        assert_eq!(std::fs::read_to_string(&notes).unwrap().lines().count(), 2);
    }
}
