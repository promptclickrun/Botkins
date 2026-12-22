//! Signing in from the command line: a provider's own flow is `bk_plans`'s, a tool's sign-in on the
//! web is `bk_service`'s. Both are sessions that are read, typed to and ended by their id.

use std::sync::Arc;

use bk_base::{Error, Result, Value, json};
use bk_control::ToolOwner;
use bk_core::BoxFuture;
use bk_service::{
    BoxFuture as ToolFuture,
    signin::{OpenOptions, SignInOptions, SignIns as Tools, Times, Tool, ToolOptions, ToolOutcome, ToolSignIn},
};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::assemble::Assembly;

/// How long one read of a session waits for more.
const READ_WAIT_MS: u64 = 25_000;
/// What both engines say of a session they don't have.
const OVER: &str = "That sign-in is over.";

pub(crate) struct Sessions {
    assembly: Arc<Assembly>,
    tools: Arc<Tools>,
}

impl Sessions {
    pub(crate) fn new(assembly: &Arc<Assembly>) -> Arc<Self> {
        Arc::new(Self { assembly: assembly.clone(), tools: Tools::new(Times::default()) })
    }

    /// Ends every sign-in (the host is stopping).
    #[cfg(unix)]
    pub(crate) async fn close(&self) {
        self.tools.close().await;
        self.assembly.plans.signins().close().await;
    }
}

/// A tool of the person's list signing in.
struct ListedTool {
    assembly: Arc<Assembly>,
    id: String,
}

impl ToolSignIn for ListedTool {
    fn sign_in(&self, options: SignInOptions) -> ToolFuture<'_, Result<()>> {
        Box::pin(async move {
            let (open, finished, followed) = (options.open.clone(), options.finished.clone(), options.followed.clone());
            let how = bk_mcp::integrations::SignInOptions {
                open: Some(Arc::new(move |url: String, info: bk_mcp::oauth::OpenInfo| {
                    let open = open.clone();
                    Box::pin(async move {
                        open(url, OpenOptions { redirect: info.redirect, code: info.code }).await;
                        Ok(())
                    })
                })),
                patience: Some(options.patience),
                finished: Some(Arc::new(move |said: bk_mcp::oauth::Finished| finished(ToolOutcome { again: said.again, account: said.account }))),
                followed: Some(followed),
                redirect: None,
                answer_redirect: None,
            };
            self.assembly.mcp.integrations.sign_in(&self.id, how).await.map(drop)
        })
    }

    fn answer(&self, address: &str) -> Result<()> {
        self.assembly.mcp.integrations.answer_sign_in(&self.id, address)
    }

    fn cancel(&self) {
        let _ = self.assembly.mcp.integrations.cancel_sign_in(&self.id);
    }
}

/// A plugin's tool signing in.
struct PluginTool {
    assembly: Arc<Assembly>,
    id: String,
}

impl ToolSignIn for PluginTool {
    fn sign_in(&self, options: SignInOptions) -> ToolFuture<'_, Result<()>> {
        Box::pin(async move {
            let (open, finished) = (options.open.clone(), options.finished.clone());
            let mut values = bk_base::Map::new();
            values.insert("patience".into(), json!(u64::try_from(options.patience.as_millis()).unwrap_or(u64::MAX)));
            let how = bk_plugins::plugins::SignInOptions {
                values,
                open: Some(Arc::new(move |said: &Value| {
                    let text = |key: &str| said.get(key).and_then(Value::as_str).map(str::to_owned);
                    let page = open(text("url").unwrap_or_default(), OpenOptions { redirect: text("redirect"), code: text("code") });
                    tokio::spawn(page);
                })),
                finished: Some(Arc::new(move |said: &Value| {
                    finished(ToolOutcome {
                        again: said.get("again") == Some(&json!(true)),
                        account: said.get("account").and_then(Value::as_str).map(str::to_owned),
                    });
                })),
                followed: None,
                answer_redirect: None,
            };
            self.assembly.plugins.plugins().sign_in(&self.id, &how).await.map(drop)
        })
    }

    fn answer(&self, address: &str) -> Result<()> {
        self.assembly.plugins.plugins().answer_sign_in(&self.id, address);
        Ok(())
    }

    fn cancel(&self) {
        self.assembly.plugins.plugins().cancel_sign_in(&self.id);
    }
}

impl bk_control::SignIns for Sessions {
    fn has_token(&self, id: &str) -> bool {
        self.assembly.plans.signins().has_token(id)
    }

    fn install_status(&self, provider: &Value) -> BoxFuture<Result<Value>> {
        let plans = self.assembly.plans.clone();
        let id = provider.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
        Box::pin(async move {
            let found = plans.providers().require(&id)?.clone();
            // Asked of the computer again: a tool that was just installed, or removed, shows.
            if let Some(cli) = found.cli() {
                cli.require_missing(&found.name()).await?;
                plans.providers().invalidate(Some(&id));
            }
            Ok(plans.providers().status_of(&id).await?.unwrap_or(Value::Null))
        })
    }

    fn install(&self, provider: &str) -> BoxFuture<Result<Value>> {
        let (plans, id) = (self.assembly.plans.clone(), provider.to_owned());
        Box::pin(async move { plans.signins().install(&id, None).await })
    }

    fn read(&self, session: &str, after: u64, cancel: CancellationToken) -> BoxFuture<Result<Value>> {
        let (tools, plans, id) = (self.tools.clone(), self.assembly.plans.clone(), session.to_owned());
        Box::pin(async move {
            let reading = async {
                match tools.read(&id, after, READ_WAIT_MS).await {
                    Err(error) if error.message() == OVER => plans.signins().read(&id, after, READ_WAIT_MS).await,
                    answer => answer,
                }
            };
            tokio::select! {
                answer = reading => answer,
                () = cancel.cancelled() => Err(Error::new("This request was cancelled.")),
            }
        })
    }

    fn input(&self, session: &str, line: &Value) -> BoxFuture<Result<()>> {
        let answer = match self.tools.input(session, line) {
            Err(error) if error.message() == OVER => self.assembly.plans.signins().input(session, line),
            answer => answer,
        };
        Box::pin(async move { answer })
    }

    fn cancel(&self, session: &str) -> BoxFuture<Result<Value>> {
        let (tools, plans, id) = (self.tools.clone(), self.assembly.plans.clone(), session.to_owned());
        Box::pin(async move { Ok(json!(tools.cancel(&id).await || plans.signins().cancel(&id).await)) })
    }

    fn start_tool(&self, owner: ToolOwner, id: &str, name: &str, hold: bool, done: Arc<dyn Fn(bool) + Send + Sync>) -> BoxFuture<Result<Value>> {
        let tools = self.tools.clone();
        let tool = Tool { id: id.to_owned(), name: name.to_owned() };
        let (assembly, id) = (self.assembly.clone(), id.to_owned());
        let how: Arc<dyn ToolSignIn> = match owner {
            ToolOwner::Tools => Arc::new(ListedTool { assembly, id }),
            ToolOwner::Plugins => Arc::new(PluginTool { assembly, id }),
        };
        let done: bk_service::signin::Done = Arc::new(move |result: &Value| done(result.get("again") == Some(&json!(true))));
        Box::pin(async move { tools.start_tool(&tool, how, ToolOptions { hold, done: Some(done), ..ToolOptions::default() }).await })
    }

    fn answer_tool(&self, id: &str, address: &Value) -> BoxFuture<Result<Value>> {
        let (tools, id, address) = (self.tools.clone(), id.to_owned(), address.clone());
        Box::pin(async move { tools.answer_tool(&id, &address).await })
    }

    fn cancel_tool(&self, id: &str) -> BoxFuture<Result<Value>> {
        let (tools, id) = (self.tools.clone(), id.to_owned());
        Box::pin(async move { Ok(tools.cancel_tool(&id).await) })
    }

    fn plugin_tools(&self, plugin: &str) -> Vec<Value> {
        let owner = format!("plugin-oauth:{}", &hex(&Sha256::digest(plugin.as_bytes()))[..40]);
        let extras = self.assembly.ws.get::<dyn bk_plugins::feature::services::Extras>();
        self.assembly
            .plugins
            .plugins()
            .oauth_tools()
            .into_iter()
            .filter(|server| server.get("vaultOwner").and_then(Value::as_str) == Some(owner.as_str()))
            .map(|server| {
                let signed_in = extras.as_ref().is_some_and(|extras| extras.oauth_status(&server).get("signedIn") == Some(&json!(true)));
                json!({"id": server.get("id"), "manifestName": server.get("manifestName"), "signedIn": signed_in})
            })
            .collect()
    }

    fn check_plugin_tool(&self, id: &str) -> Result<()> {
        self.assembly.plugins.plugins().sign_in_server(id).map(drop)
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
