//! The person's ChatGPT plan for pictures, through the Codex CLI that the Codex provider already finds
//! (`providers/codex` of the JavaScript host, and `codexConnect` of `images/index.mjs`).
//!
//! Whether the plan is signed in is what the Codex provider says of its account, so the one app server
//! it keeps answers. A picture gets an app server of its own, started from the command the person
//! chose (or the one found on this computer), closed when the picture is done, and killed when the
//! picture is given up before that. Nothing here reads a sign-in file or a token: Codex keeps its own.

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value};
use bk_gateway::seams::BoxFuture;
use bk_images::{
    common::clean_detail,
    error::{ImageError, Kind},
    providers::{AppServer, Codex, RpcFailure},
};
use bk_plans::{
    Plans,
    provider::Provider,
    providers::codex::Codex as Plan,
    rpc::{Rpc, RpcError},
};
use tokio::sync::broadcast;

const NOT_INSTALLED: &str = "Install the Codex CLI and sign in to ChatGPT in Settings › Model providers › Codex.";
/// No request waits longer than this, whatever it is told.
const LONGEST: Duration = Duration::from_secs(10 * 60);
/// Tokens of other tools that the host holds for them; Codex has no use for them.
const FOREIGN: [&str; 2] = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];

/// A running peer of `codex app-server`. [`Rpc`] is the real one; a test gives its own.
pub trait Peer: Send + Sync {
    fn request(&self, method: &str, params: Option<Value>, timeout: Duration) -> BoxFuture<Result<Value, RpcError>>;
    fn notify(&self, method: &str) -> BoxFuture<()>;
    fn notifications(&self) -> broadcast::Receiver<(String, Value)>;
    /// The process has ended.
    fn is_closed(&self) -> bool;
    /// Closes its input and gives it a moment to end, then ends it.
    fn close(&self) -> BoxFuture<()>;
    /// Ends it at once.
    fn kill(&self) -> BoxFuture<()>;
}

/// What the plans know of Codex: the account, and a new app server from the command in use.
pub trait Installed: Send + Sync {
    /// The Codex provider's status: `{ installed, connected, plan?, … }`.
    fn status(&self) -> BoxFuture<Result<Value, String>>;
    fn launch(&self) -> BoxFuture<Result<Arc<dyn Peer>, ImageError>>;
}

/// The person's ChatGPT plan for pictures. Cheap to clone and holds nothing running: each picture's
/// app server belongs to that picture.
#[derive(Clone)]
pub struct PlansCodex {
    tool: Arc<dyn Installed>,
}

impl PlansCodex {
    /// Pictures through the Codex provider of these plans (`plans.codex()`).
    pub fn new(codex: Plan) -> Self {
        Self::with(Arc::new(Found { codex }))
    }

    /// The Codex provider of `plans`.
    pub fn of(plans: &Plans) -> Self {
        Self::new(plans.codex())
    }

    pub fn with(tool: Arc<dyn Installed>) -> Self {
        Self { tool }
    }
}

/// Signed in to a ChatGPT plan: Codex is there and connected, and its account is a plan rather than a key.
fn subscription(status: &Value) -> bool {
    status.truthy("installed") && status.truthy("connected") && !status.text("plan").is_some_and(|plan| plan.to_ascii_lowercase().contains("api key"))
}

impl Codex for PlansCodex {
    fn signed_in(&self) -> BoxFuture<bool> {
        let tool = self.tool.clone();
        Box::pin(async move { tool.status().await.is_ok_and(|status| subscription(&status)) })
    }

    fn connect(&self) -> BoxFuture<Result<Arc<dyn AppServer>, ImageError>> {
        let tool = self.tool.clone();
        Box::pin(async move {
            let peer = tool.launch().await?;
            Ok(Arc::new(Server { peer, ended: Arc::default() }) as Arc<dyn AppServer>)
        })
    }
}

/// The Codex provider's own finder of the command, used as it uses it.
struct Found {
    codex: Plan,
}

impl Installed for Found {
    fn status(&self) -> BoxFuture<Result<Value, String>> {
        let status = self.codex.status();
        Box::pin(async move { status.await.map_err(|error| error.to_string()) })
    }

    fn launch(&self) -> BoxFuture<Result<Arc<dyn Peer>, ImageError>> {
        let cli = self.codex.cli();
        Box::pin(async move {
            let Some(cli) = cli else { return Err(ImageError::say(Kind::Setup, NOT_INSTALLED)) };
            let file = cli.locate().await.map_err(|error| ImageError::with(Kind::Setup, NOT_INSTALLED, clean_detail(&error.to_string(), &[])))?;
            let Some(file) = file else { return Err(ImageError::say(Kind::Setup, NOT_INSTALLED)) };
            let env = scrub(cli.environment(&[("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", Some("Botkins"))]).await);
            let rpc = Rpc::spawn(&file, &["app-server".to_owned()], &env, None, false)
                .map_err(|error| ImageError::with(Kind::Provider, "Codex didn't start.", clean_detail(&error.message, &[])))?;
            Ok(Arc::new(Stdio(rpc)) as Arc<dyn Peer>)
        })
    }
}

/// The environment Codex is started in, without the tokens of the other tools.
fn scrub(mut env: BTreeMap<String, String>) -> BTreeMap<String, String> {
    for name in FOREIGN {
        env.remove(name);
    }
    env
}

struct Stdio(Arc<Rpc>);

impl Peer for Stdio {
    fn request(&self, method: &str, params: Option<Value>, timeout: Duration) -> BoxFuture<Result<Value, RpcError>> {
        let (rpc, method) = (self.0.clone(), method.to_owned());
        Box::pin(async move { rpc.request(&method, params, timeout).await })
    }

    fn notify(&self, method: &str) -> BoxFuture<()> {
        let (rpc, method) = (self.0.clone(), method.to_owned());
        Box::pin(async move {
            let _ = rpc.notify(&method, None).await;
        })
    }

    fn notifications(&self) -> broadcast::Receiver<(String, Value)> {
        self.0.notifications()
    }

    fn is_closed(&self) -> bool {
        self.0.is_closed()
    }

    fn close(&self) -> BoxFuture<()> {
        let rpc = self.0.clone();
        Box::pin(async move { rpc.close().await })
    }

    fn kill(&self) -> BoxFuture<()> {
        let rpc = self.0.clone();
        Box::pin(async move { rpc.kill().await })
    }
}

/// One picture's app server. The process outlives a dropped handle (its reader keeps it), so a
/// server dropped before it was closed is killed here.
struct Server {
    peer: Arc<dyn Peer>,
    ended: Arc<AtomicBool>,
}

impl AppServer for Server {
    fn request(&self, method: &str, params: Value, timeout: Duration) -> BoxFuture<Result<Value, RpcFailure>> {
        let (peer, method) = (self.peer.clone(), method.to_owned());
        let timeout = if timeout.is_zero() { LONGEST } else { timeout.min(LONGEST) };
        Box::pin(async move { peer.request(&method, Some(params), timeout).await.map_err(|error| RpcFailure { message: error.message }) })
    }

    fn notify(&self, method: &str) -> BoxFuture<()> {
        self.peer.notify(method)
    }

    fn notifications(&self) -> broadcast::Receiver<(String, Value)> {
        self.peer.notifications()
    }

    fn close(&self) -> BoxFuture<()> {
        let (peer, ended) = (self.peer.clone(), self.ended.clone());
        // Ended once it has, so that a close given up half way is finished by the drop.
        Box::pin(async move {
            peer.close().await;
            ended.store(true, Ordering::SeqCst);
        })
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if self.ended.load(Ordering::SeqCst) || self.peer.is_closed() {
            return;
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let peer = self.peer.clone();
            runtime.spawn(async move { peer.kill().await });
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use bk_base::json;
    use bk_images::{
        net::Closed,
        providers::{Ctx, Req, chatgpt},
    };
    use parking_lot::Mutex;
    use tokio_util::sync::CancellationToken;

    use super::*;

    type Answer = Box<dyn Fn(&Script, &str) -> Result<Value, RpcError> + Send + Sync>;

    /// A peer that answers from a script and keeps what it was asked. No process is started.
    struct Script {
        answer: Answer,
        asked: Mutex<Vec<(String, Option<Value>, Duration)>>,
        told: Mutex<Vec<String>>,
        notices: broadcast::Sender<(String, Value)>,
        closed: AtomicBool,
        closes: AtomicUsize,
        kills: AtomicUsize,
    }

    impl Script {
        fn new(answer: impl Fn(&Script, &str) -> Result<Value, RpcError> + Send + Sync + 'static) -> Arc<Self> {
            Arc::new(Self {
                answer: Box::new(answer),
                asked: Mutex::default(),
                told: Mutex::default(),
                notices: broadcast::channel(64).0,
                closed: AtomicBool::new(false),
                closes: AtomicUsize::new(0),
                kills: AtomicUsize::new(0),
            })
        }

        fn say(&self, method: &str, params: Value) {
            let _ = self.notices.send((method.to_owned(), params));
        }

        fn methods(&self) -> Vec<String> {
            self.asked.lock().iter().map(|(method, ..)| method.clone()).collect()
        }

        fn kills(&self) -> usize {
            self.kills.load(Ordering::SeqCst)
        }

        fn closes(&self) -> usize {
            self.closes.load(Ordering::SeqCst)
        }
    }

    impl Peer for Script {
        fn request(&self, method: &str, params: Option<Value>, timeout: Duration) -> BoxFuture<Result<Value, RpcError>> {
            self.asked.lock().push((method.to_owned(), params, timeout));
            let answer = (self.answer)(self, method);
            Box::pin(async move { answer })
        }

        fn notify(&self, method: &str) -> BoxFuture<()> {
            self.told.lock().push(method.to_owned());
            Box::pin(async {})
        }

        fn notifications(&self) -> broadcast::Receiver<(String, Value)> {
            self.notices.subscribe()
        }

        fn is_closed(&self) -> bool {
            self.closed.load(Ordering::SeqCst)
        }

        fn close(&self) -> BoxFuture<()> {
            self.closes.fetch_add(1, Ordering::SeqCst);
            self.closed.store(true, Ordering::SeqCst);
            Box::pin(async {})
        }

        fn kill(&self) -> BoxFuture<()> {
            self.kills.fetch_add(1, Ordering::SeqCst);
            self.closed.store(true, Ordering::SeqCst);
            Box::pin(async {})
        }
    }

    struct Tool {
        status: Result<Value, String>,
        peer: Mutex<Option<Result<Arc<dyn Peer>, ImageError>>>,
        launches: AtomicUsize,
    }

    impl Installed for Tool {
        fn status(&self) -> BoxFuture<Result<Value, String>> {
            let status = self.status.clone();
            Box::pin(async move { status })
        }

        fn launch(&self) -> BoxFuture<Result<Arc<dyn Peer>, ImageError>> {
            self.launches.fetch_add(1, Ordering::SeqCst);
            let peer = self.peer.lock().take().unwrap_or_else(|| Err(ImageError::say(Kind::Setup, "no second server")));
            Box::pin(async move { peer })
        }
    }

    fn codex(status: Result<Value, String>, peer: Result<Arc<dyn Peer>, ImageError>) -> (Arc<Tool>, PlansCodex) {
        let tool = Arc::new(Tool { status, peer: Mutex::new(Some(peer)), launches: AtomicUsize::new(0) });
        (tool.clone(), PlansCodex::with(tool))
    }

    fn with_script(script: &Arc<Script>) -> (Arc<Tool>, PlansCodex) {
        codex(Ok(json!({"installed": true, "connected": true, "plan": "ChatGPT Plus"})), Ok(script.clone()))
    }

    fn req() -> Req {
        Req { prompt: "a fox".into(), aspect: "1:1".into(), count: 1, model: "gpt-image-2".into(), inputs: Vec::new() }
    }

    fn ctx(codex: PlansCodex, cancel: &CancellationToken) -> Ctx {
        let mut ctx = Ctx::new(Arc::new(Closed));
        ctx.codex = Some(Arc::new(codex));
        ctx.cancel = cancel.clone();
        ctx
    }

    /// The app server of a turn that makes one picture ("hi"), after a stranger's thread has made another.
    fn drawing(cancel: Option<CancellationToken>) -> Arc<Script> {
        Script::new(move |script, method| match method {
            "initialize" => Ok(json!({"userAgent": "codex/1"})),
            "config/read" => Ok(json!({"config": {"mcp_servers": {"mine": {}}}})),
            "thread/start" => Ok(json!({"thread": {"id": "t1"}})),
            "turn/start" => {
                match &cancel {
                    Some(cancel) => cancel.cancel(),
                    None => {
                        let made = |thread: &str, picture: &str| json!({"threadId": thread, "item": {"type": "imageGeneration", "status": "completed", "result": picture}});
                        script.say("item/completed", made("stranger", "eHg="));
                        script.say("item/completed", made("t1", "aGk="));
                        script.say("turn/completed", json!({"threadId": "t1", "turn": {"id": "u1", "status": "completed"}}));
                    }
                }
                Ok(json!({"turn": {"id": "u1"}}))
            }
            _ => Ok(json!({})),
        })
    }

    #[tokio::test]
    async fn only_a_chatgpt_plan_is_signed_in() {
        let said = |status: Result<Value, String>| async move { codex(status, Err(ImageError::new(Kind::Setup))).1.signed_in().await };
        assert!(said(Ok(json!({"installed": true, "connected": true, "plan": "ChatGPT Pro"}))).await);
        assert!(!said(Ok(json!({"installed": true, "connected": true, "plan": "OpenAI API key"}))).await);
        assert!(said(Ok(json!({"installed": true, "connected": true}))).await);
        assert!(!said(Ok(json!({"installed": true, "connected": true, "plan": "API KEY"}))).await);
        assert!(!said(Ok(json!({"installed": true, "connected": false, "plan": "ChatGPT Plus"}))).await);
        assert!(!said(Ok(json!({"installed": false, "connected": false}))).await);
        assert!(!said(Err("The Codex CLI stopped.".into())).await);
    }

    #[tokio::test]
    async fn asking_whether_signed_in_starts_no_server() {
        let (tool, codex) = codex(Ok(json!({"installed": true, "connected": true, "plan": "ChatGPT Plus"})), Err(ImageError::new(Kind::Setup)));
        assert!(codex.signed_in().await && codex.signed_in().await);
        assert_eq!(tool.launches.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_codex_that_cannot_start_says_why_and_leaves_nothing() {
        let (tool, codex) = codex(Ok(json!({})), Err(ImageError::say(Kind::Setup, NOT_INSTALLED)));
        let error = codex.connect().await.err().expect("no server");
        assert_eq!((error.kind, error.message.as_str()), (Kind::Setup, NOT_INSTALLED));
        assert_eq!(tool.launches.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn every_request_is_bounded_and_its_failure_carries_only_words() {
        let script = Script::new(|_, method| match method {
            "fails" => Err(RpcError { code: json!(-32000), message: "Codex refused.".into() }),
            _ => Ok(json!({"ok": true})),
        });
        let server = with_script(&script).1.connect().await.expect("a server");
        assert_eq!(server.request("a", json!({"x": 1}), Duration::ZERO).await, Ok(json!({"ok": true})));
        let _ = server.request("b", json!({}), Duration::from_secs(5)).await;
        let _ = server.request("c", json!({}), Duration::from_secs(86_400)).await;
        let failed = server.request("fails", json!({}), Duration::from_secs(1)).await;
        assert_eq!(failed, Err(RpcFailure { message: "Codex refused.".into() }));
        let asked = script.asked.lock().clone();
        assert_eq!(asked[0].1, Some(json!({"x": 1})));
        assert_eq!(asked.iter().take(3).map(|ask| ask.2).collect::<Vec<_>>(), vec![LONGEST, Duration::from_secs(5), LONGEST]);
        server.close().await;
    }

    #[tokio::test]
    async fn a_server_dropped_without_closing_is_killed_and_a_closed_one_is_left() {
        let script = Script::new(|_, _| Ok(json!({})));
        drop(with_script(&script).1.connect().await.expect("a server"));
        for _ in 0..50 {
            if script.kills() > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!((script.kills(), script.closes()), (1, 0));

        let script = Script::new(|_, _| Ok(json!({})));
        let server = with_script(&script).1.connect().await.expect("a server");
        server.close().await;
        drop(server);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!((script.kills(), script.closes()), (0, 1));
    }

    #[test]
    fn a_server_dropped_with_no_runtime_does_not_panic() {
        let script = Script::new(|_, _| Ok(json!({})));
        drop(Server { peer: script.clone(), ended: Arc::default() });
        assert_eq!(script.kills(), 0);
    }

    #[tokio::test]
    async fn notifications_are_the_servers_own_and_start_when_asked_for() {
        let script = Script::new(|_, _| Ok(json!({})));
        let server = with_script(&script).1.connect().await.expect("a server");
        script.say("early", json!({}));
        let mut notices = server.notifications();
        script.say("late", json!({"n": 1}));
        assert_eq!(notices.recv().await.expect("a notice"), ("late".to_owned(), json!({"n": 1})));
        server.close().await;
    }

    #[tokio::test]
    async fn a_picture_comes_from_its_own_thread_and_ends_its_server() {
        let script = drawing(None);
        let (tool, codex) = with_script(&script);
        let made = chatgpt(&req(), &ctx(codex, &CancellationToken::new())).await.expect("a picture");
        assert_eq!(made.into_iter().map(|picture| picture.bytes).collect::<Vec<_>>(), vec![b"hi".to_vec()]);
        assert_eq!(script.methods(), ["initialize", "config/read", "thread/start", "turn/start"]);
        assert_eq!(*script.told.lock(), ["initialized"]);
        assert!(script.asked.lock().iter().all(|ask| !ask.2.is_zero() && ask.2 <= LONGEST));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!((script.closes(), script.kills(), tool.launches.load(Ordering::SeqCst)), (1, 0, 1));
    }

    #[tokio::test]
    async fn stopping_interrupts_the_turn_and_ends_the_server() {
        let cancel = CancellationToken::new();
        let script = drawing(Some(cancel.clone()));
        let error = chatgpt(&req(), &ctx(with_script(&script).1, &cancel)).await.expect_err("stopped");
        assert_eq!(error.kind, Kind::Stopped);
        let asked = script.asked.lock().clone();
        let (method, params, _) = asked.last().expect("asked");
        assert_eq!((method.as_str(), params.clone()), ("turn/interrupt", Some(json!({"threadId": "t1", "turnId": "u1"}))));
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!((script.closes(), script.kills()), (1, 0));
    }

    #[tokio::test]
    async fn a_picture_given_up_midway_kills_its_server() {
        let script = Script::new(|_, method| match method {
            "thread/start" => Ok(json!({"thread": {"id": "t1"}})),
            "turn/start" => Ok(json!({"turn": {"id": "u1"}})),
            _ => Ok(json!({})),
        });
        let request = req();
        let context = ctx(with_script(&script).1, &CancellationToken::new());
        let work = chatgpt(&request, &context);
        assert!(tokio::time::timeout(Duration::from_millis(100), work).await.is_err());
        for _ in 0..50 {
            if script.kills() > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!((script.closes(), script.kills()), (0, 1));
    }

    #[test]
    fn other_tools_tokens_stay_out_of_codexs_environment() {
        let env = BTreeMap::from([
            ("PATH".to_owned(), "/bin".to_owned()),
            ("ANTHROPIC_API_KEY".to_owned(), "k".to_owned()),
            ("CLAUDE_CODE_OAUTH_TOKEN".to_owned(), "t".to_owned()),
        ]);
        assert_eq!(scrub(env), BTreeMap::from([("PATH".to_owned(), "/bin".to_owned())]));
    }
}
