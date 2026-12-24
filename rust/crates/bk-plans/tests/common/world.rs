//! A made-up computer for the tests: a home folder, a folder of programs the tests write themselves, a workspace
//! with the plans in it, and a web that answers only what a test says. Nothing of the real computer is read.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Result, Value};
use bk_core::{Args, BoxFuture, Call, Caller, Headless, Opening, Registry, Vault, Workspace};
use bk_gateway::{GatewayError, HttpClient, HttpFuture, HttpRequest, HttpResponse};
use bk_plans::{
    Config, Plans,
    cli::{Login, Machine},
    updates::{Ask, Fetch, Fetched, Pending},
};
use parking_lot::Mutex;
use serde_json::json;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

/// The secrets a test's vault keeps.
#[derive(Default)]
pub struct Safe {
    pub kept: Mutex<BTreeMap<String, String>>,
}

impl Vault for Safe {
    fn is_locked(&self) -> bool {
        false
    }
    fn get(&self, id: &str) -> Option<String> {
        self.kept.lock().get(id).cloned()
    }
    fn put(&self, id: &str, secret: &str, _about: bk_base::Map) -> Result<()> {
        self.kept.lock().insert(id.to_owned(), secret.to_owned());
        Ok(())
    }
    fn remove(&self, id: &str) {
        self.kept.lock().remove(id);
    }
}

/// A web that answers a URL with a made-up body and refuses anything else.
#[derive(Default)]
pub struct Web {
    pub routes: Mutex<BTreeMap<String, (u16, String)>>,
    pub seen: Mutex<Vec<HttpRequest>>,
}

impl Web {
    pub fn answer(&self, url: &str, status: u16, body: &str) {
        self.routes.lock().insert(url.to_owned(), (status, body.to_owned()));
    }
}

impl HttpClient for Web {
    fn send(&self, request: HttpRequest, _cancel: CancellationToken) -> HttpFuture {
        self.seen.lock().push(request.clone());
        let route = self.routes.lock().get(&request.url).cloned();
        Box::pin(async move {
            let Some((status, body)) = route else { return Err(GatewayError::Message("The service could not be reached: offline.".into())) };
            let chunk: Result<bytes::Bytes, GatewayError> = Ok(bytes::Bytes::from(body));
            Ok(HttpResponse { status, headers: BTreeMap::new(), body: Box::pin(futures_util::stream::iter([chunk])) })
        })
    }
}

/// The newest versions: a URL answers with a body.
#[derive(Default)]
pub struct Latest {
    pub routes: Mutex<BTreeMap<String, String>>,
}

impl Fetch for Latest {
    fn get<'a>(&'a self, ask: Ask<'a>) -> Pending<'a> {
        let body = self.routes.lock().get(ask.url).cloned();
        Box::pin(async move { body.map(|body| Fetched { ok: true, location: None, body }) })
    }
}

/// Windows: a stand-in program is a Node of its own, and a dozen that start at once can take longer than the few
/// seconds a copy of a program is given to answer. So the tests with a made-up computer take turns there.
#[cfg(windows)]
static TURN: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub struct World {
    pub ws: Arc<Workspace>,
    pub registry: Registry,
    pub plans: Arc<Plans>,
    pub safe: Arc<Safe>,
    pub web: Arc<Web>,
    pub latest: Arc<Latest>,
    pub home: PathBuf,
    /// The one folder on this computer's `PATH`.
    pub bin: PathBuf,
    pub dir: TempDir,
    /// Given up last, once the plans are stopped and the folder is gone.
    #[cfg(windows)]
    _turn: std::sync::MutexGuard<'static, ()>,
}

impl World {
    /// A computer with these providers only, and nothing installed.
    pub fn new(only: &[&str]) -> Self {
        Self::with(only, |_| {})
    }

    /// The same, with the settings changed by `tune` before the plans start.
    pub fn with(only: &[&str], tune: impl FnOnce(&mut Config)) -> Self {
        #[cfg(windows)]
        let turn = TURN.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let dir = tempfile::tempdir().expect("a temporary folder");
        let (home, bin, data) = (dir.path().join("home"), dir.path().join("bin"), dir.path().join("data"));
        for folder in [&home, &bin] {
            std::fs::create_dir_all(folder).expect("a folder");
        }
        let ws = Workspace::open(Opening {
            dir: data.clone(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let safe = Arc::new(Safe::default());
        ws.put_vault(safe.clone());
        let (web, latest) = (Arc::new(Web::default()), Arc::new(Latest::default()));
        let mut config = Config::new(data, "test");
        config.machine = Machine {
            env: BTreeMap::from([("PATH".to_owned(), bin.display().to_string()), ("HOME".to_owned(), home.display().to_string())]),
            home: home.display().to_string(),
            platform: bk_core::platform().to_owned(),
            system_dirs: Some(Vec::new()),
            login: Some(Login::default()),
        };
        config.http = web.clone();
        config.web = latest.clone();
        config.only = only.iter().map(|id| (*id).to_owned()).collect();
        config.update_auto_check = false;
        // The runtime that ships with the app is GitHub's own: no test starts it.
        config.copilot_shipped = None;
        tune(&mut config);
        let mut registry = Registry::default();
        let plans = bk_plans::install_with(&ws, &mut registry, config).expect("the plans");
        Self {
            ws,
            registry,
            plans,
            safe,
            web,
            latest,
            home,
            bin,
            dir,
            #[cfg(windows)]
            _turn: turn,
        }
    }

    /// Writes a program into the folder on the `PATH` and makes it runnable.
    pub fn program(&self, name: &str, script: &str) -> PathBuf {
        write_program(&self.bin, name, script)
    }

    /// A call as the person makes it.
    pub async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: name.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
        let Some(answer) = self.registry.dispatch(call) else { panic!("no call named {name}") };
        let answer: BoxFuture<Result<Value>> = answer;
        answer.await
    }
}

/// Stops the plans as a host that quits does. Windows reads a program's pipes on a thread that the runtime waits for
/// when it ends, so a program that a test left running, as a Codex app-server is, would hold that test for ever.
#[cfg(windows)]
impl Drop for World {
    fn drop(&mut self) {
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            tokio::task::block_in_place(|| runtime.block_on(bk_core::Feature::stop(self.plans.as_ref(), &self.ws)));
        }
    }
}

/// A program of a few lines of shell, in this folder.
#[cfg(not(windows))]
pub fn write_program(folder: &Path, name: &str, script: &str) -> PathBuf {
    let file = folder.join(name);
    let script = if script.starts_with("#!") { script.to_owned() } else { format!("#!/bin/sh\n{script}\n") };
    // Written by a process of its own. While this one had it open for writing, a program that another test starts would have
    // it open too for a moment, and Linux starts no file that is ("Text file busy").
    let written = std::process::Command::new("/bin/sh").args(["-c", "printf '%s' \"$1\" > \"$0\" && chmod 755 \"$0\""]).arg(&file).arg(script).status();
    assert!(written.expect("a shell").success());
    file
}

/// A program of a few lines of JavaScript, in this folder. Windows starts no shell script, so it is laid out as npm
/// installs a package there (which is how most people get these programs): a `.cmd`, the script it names, and Node.
#[cfg(windows)]
pub fn write_program(folder: &Path, name: &str, script: &str) -> PathBuf {
    let package = folder.join("node_modules").join(format!("{name}-stand-in"));
    std::fs::create_dir_all(&package).expect("a package");
    std::fs::write(package.join("cli.js"), script).expect("a script");
    // Beside the `.cmd`, where it is looked for first: the made-up computer's `PATH` has no other folder.
    let node = folder.join("node.exe");
    if !node.exists() {
        let named = std::env::var_os("BOTKINS_NODE").map(PathBuf::from);
        let found = named
            .or_else(|| std::env::split_paths(&std::env::var_os("PATH")?).map(|folder| folder.join("node.exe")).find(|file| file.is_file()))
            .expect("Node on the search path");
        std::fs::hard_link(&found, &node).or_else(|_| std::fs::copy(&found, &node).map(drop)).expect("Node");
    }
    // The first start of a Node at a new place can be slow, so it is not left to the few seconds the program is given.
    std::process::Command::new(&node).arg(package.join("cli.js")).arg("--version").stdin(std::process::Stdio::null()).output().expect("a first start");
    let file = folder.join(format!("{name}.cmd"));
    std::fs::write(&file, format!("@\"%~dp0\\node.exe\" \"%~dp0\\node_modules\\{name}-stand-in\\cli.js\" %*\r\n")).expect("a program");
    file
}

/// A `codex` that speaks the app server's line protocol: it answers each request by its method from the table, with
/// `result` as given, and says "Method not found" to any other. `--version` prints a version. It is in the language
/// [`write_program`] takes; the shell one uses built-ins only, as it runs with just the folders of a made-up computer.
pub fn codex_script(answers: &[(&str, &str)]) -> String {
    if cfg!(windows) {
        let answers: Vec<String> = answers.iter().map(|(method, result)| json!([method, result]).to_string()).collect();
        return format!(
            r#"if (process.argv[2] === '--version') console.log('codex-cli 0.200.1');
else {{
  const answers = new Map([{}]);
  require('node:readline').createInterface({{ input: process.stdin }}).on('line', (line) => {{
    const {{ id, method }} = JSON.parse(line);
    if (answers.has(method)) console.log(`{{"id":${{id}},"result":${{answers.get(method)}}}}`);
    else if (method !== 'initialized' && id !== undefined) console.log(JSON.stringify({{ id, error: {{ code: -32601, message: 'Method not found' }} }}));
  }});
}}"#,
            answers.join(", ")
        );
    }
    let mut arms = String::new();
    for (method, result) in answers {
        arms.push_str(&format!("    *'\"method\":\"{method}\"'*) printf '{{\"id\":%s,\"result\":%s}}\\n' \"$id\" '{result}';;\n"));
    }
    format!(
        r#"if [ "$1" = "--version" ]; then echo "codex-cli 0.200.1"; exit 0; fi
while IFS= read -r line; do
  id=${{line#*'"id":'}}; id=${{id%%[!0-9]*}}
  case "$line" in
{arms}    *'"method":"initialized"'*) ;;
    *'"id":'*) printf '{{"id":%s,"error":{{"code":-32601,"message":"Method not found"}}}}\n' "$id";;
  esac
done"#
    )
}

/// A `claude` that says it is signed in as `auth` (the JSON of `claude auth status --json`), and answers the two control
/// questions of a probe: `models` for `initialize`, `usage` for `get_usage`. In a language like [`codex_script`]'s.
pub fn claude_script(auth: &str, models: &str, usage: &str) -> String {
    if cfg!(windows) {
        let (auth, models, usage) = (json!(auth), json!(models), json!(usage));
        return format!(
            r#"const [first, second] = process.argv.slice(2);
if (first === '--version') console.log('2.1.0 (Claude Code)');
else if (first === 'auth') {{
  if (second === 'status') console.log({auth});
  else if (second === 'logout') console.error('logged out');
  else process.exitCode = 1;
}} else if (first === '-p') {{
  require('node:readline').createInterface({{ input: process.stdin }}).on('line', (line) => {{
    const {{ request_id, request }} = JSON.parse(line);
    const answer = {{ initialize: {models}, get_usage: {usage} }}[request?.subtype];
    if (answer) console.log(`{{"type":"control_response","response":{{"subtype":"success","request_id":"${{request_id}}","response":${{answer}}}}}}`);
  }});
}} else console.log('--print --output-format stream-json');"#
        );
    }
    format!(
        r#"case "$1" in
  --version) echo "2.1.0 (Claude Code)"; exit 0;;
  auth)
    if [ "$2" = status ]; then echo '{auth}'; exit 0; fi
    if [ "$2" = logout ]; then echo "logged out" >&2; exit 0; fi
    exit 1;;
  -p)
    while IFS= read -r line; do
      rid=${{line#*'"request_id":"'}}; rid=${{rid%%\"*}}
      case "$line" in
        *'"subtype":"initialize"'*) printf '{{"type":"control_response","response":{{"subtype":"success","request_id":"%s","response":%s}}}}\n' "$rid" '{models}';;
        *'"subtype":"get_usage"'*) printf '{{"type":"control_response","response":{{"subtype":"success","request_id":"%s","response":%s}}}}\n' "$rid" '{usage}';;
      esac
    done
    exit 0;;
esac
echo "--print --output-format stream-json""#
    )
}
