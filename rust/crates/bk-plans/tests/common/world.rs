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
}

impl World {
    /// A computer with these providers only, and nothing installed.
    pub fn new(only: &[&str]) -> Self {
        Self::with(only, |_| {})
    }

    /// The same, with the settings changed by `tune` before the plans start.
    pub fn with(only: &[&str], tune: impl FnOnce(&mut Config)) -> Self {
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
        Self { ws, registry, plans, safe, web, latest, home, bin, dir }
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

/// A program of a few lines of shell, in this folder.
pub fn write_program(folder: &Path, name: &str, script: &str) -> PathBuf {
    let file = folder.join(name);
    let script = if script.starts_with("#!") { script.to_owned() } else { format!("#!/bin/sh\n{script}\n") };
    #[cfg(not(unix))]
    std::fs::write(&file, script).expect("a program");
    // Written by a process of its own. While this one had it open for writing, a program that another test starts would have
    // it open too for a moment, and Linux starts no file that is ("Text file busy").
    #[cfg(unix)]
    {
        let written = std::process::Command::new("/bin/sh").args(["-c", "printf '%s' \"$1\" > \"$0\" && chmod 755 \"$0\""]).arg(&file).arg(script).status();
        assert!(written.expect("a shell").success());
    }
    file
}

/// A `codex` that speaks the app server's line protocol: it answers each request by its method from the table, with
/// `result` as given (only shell built-ins are used: the program runs with just the folders of a made-up computer), and says "Method not found" to any other. `--version` prints a version.
pub fn codex_script(answers: &[(&str, &str)]) -> String {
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
/// questions of a probe: `models` for `initialize`, `usage` for `get_usage`. Built-ins only, like [`codex_script`].
pub fn claude_script(auth: &str, models: &str, usage: &str) -> String {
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
