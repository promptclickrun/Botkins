//! Reuse the workspace MCP protocol implementation. Connections belong to one
//! authorized turn, never to a folder or a provider-selected server address.
mod cache;
pub(crate) use cache::Catalog;
use cache::{Key, Listing};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::OnceCell;

use bk_mcp::{
    client::{Connection, Options, Program, Request, Target},
    names::result_text,
};
use bk_proto::session::Spec;
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use tokio::time::{Instant, timeout};
use tokio_util::sync::CancellationToken;

use crate::{
    failure::{Failure, Outcome},
    session::{Session, engine_server},
};

const DISCOVERY: Duration = Duration::from_secs(10);
struct Client(Arc<Connection>, Arc<AtomicBool>);
impl Drop for Client {
    fn drop(&mut self) {
        self.1.store(true, Ordering::Release);
        let client = self.0.clone();
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                client.close().await;
            });
        }
    }
}
pub(super) struct Tool {
    binding: Arc<Binding>,
    version: Key,
    pub server: String,
    pub raw: String,
    relay: bool,
}

fn pairs(v: &Value) -> Vec<(String, String)> {
    v.as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect()
}
fn target(v: &Value, folder: &str) -> Option<Target> {
    match v["type"].as_str().unwrap_or("http") {
        "stdio" => {
            let config = engine_server(v, |name| std::env::var(name).ok());
            Some(Target::Stdio(Program {
                command: v["command"].as_str()?.to_owned(),
                args: v["args"].as_array().into_iter().flatten().map(|a| a.as_str().map(str::to_owned)).collect::<Option<_>>()?,
                cwd: Some(v["workingDirectory"].as_str().or(v["cwd"].as_str()).unwrap_or(folder)).filter(|dir| !dir.is_empty()).map(Into::into),
                env: pairs(&config["environment"]),
                path: None,
            }))
        }
        "http" | "sse" => {
            let url = v["url"].as_str()?.to_owned();
            let headers = pairs(&v["headers"]);
            Some(if v["type"] == "sse" { Target::Sse { url, headers } } else { Target::Http { url, headers } })
        }
        _ => None,
    }
}

pub(crate) struct Server {
    pub name: String,
    pub tools: Arc<Vec<Value>>,
    binding: Arc<Binding>,
    version: Key,
    relay: bool,
    pub cached: bool,
    refreshed: bool,
}

struct Connected {
    client: Client,
    listing: Listing,
}

/// One turn owns this object. A warm entry carries neither a live client
/// nor the authority to use one. Adjacent tools from this server share the
/// one attempt to bind it, including a failed attempt.
struct Binding {
    target: Target,
    key: Option<Key>,
    access: Option<String>,
    live: OnceCell<Option<Connected>>,
    changed: AtomicBool,
}

impl Binding {
    async fn load(&self, session: &Session, name: &str, cancel: &CancellationToken) -> Option<&Connected> {
        self.live
            .get_or_init(|| async {
                let result = tokio::select! {
                    biased;
                    _=cancel.cancelled()=>None,
                    found=timeout(DISCOVERY,connect(&self.target,cancel,self.key.is_some()))=>found.ok().flatten(),
                };
                if let Some(key) = self.key {
                    let mut state = session.lock();
                    if let Some(current) = &result {
                        let scrubber = session.ctx(&mut state).scrubber;
                        state.native_catalog.save(name, key, &current.listing, &scrubber);
                    } else {
                        state.native_catalog.forget(name);
                    }
                }
                result
            })
            .await
            .as_ref()
    }
}

impl Server {
    pub(super) fn bind(&self, raw: String) -> Arc<Tool> {
        Arc::new(Tool { binding: self.binding.clone(), version: self.version, server: self.name.clone(), raw, relay: self.relay })
    }
    /// A stale schema never authorizes a call. Publish the current schema to
    /// the next decision without contacting other servers again.
    pub(super) async fn refresh(&mut self, session: &Session, cancel: &CancellationToken) -> Outcome<bool> {
        if !self.binding.changed.swap(false, Ordering::AcqRel) {
            return Ok(false);
        }
        // A tools/list_changed notification (or unexpected disconnect)
        // can arrive after discovery. Rebind only this server, only after
        // refusing the old call. Never repeat the call or its approval.
        if !self.refreshed
            && let Some(Some(live)) = self.binding.live.get()
            && (live.listing.stale() || live.client.0.is_closed())
            && let Some(scope) = self.binding.access.as_deref()
        {
            session.workspace.validate_native(&session.id, Some(scope), cancel).await?;
            self.binding = Arc::new(Binding {
                target: self.binding.target.clone(),
                access: self.binding.access.clone(),
                key: self.binding.key,
                changed: AtomicBool::new(false),
                live: OnceCell::new(),
            });
            self.binding.load(session, &self.name, cancel).await;
        }
        self.refreshed = true;
        if let Some(Some(current)) = self.binding.live.get()
            && !current.listing.stale()
            && !current.client.0.is_closed()
        {
            self.tools = current.listing.tools.clone();
            self.version = current.listing.version;
        } else {
            self.tools = Arc::default();
        }
        Ok(true)
    }
}

async fn connect(target: &Target, cancel: &CancellationToken, versioned: bool) -> Option<Connected> {
    let invalid = Arc::new(AtomicBool::new(false));
    let retiring = Arc::new(AtomicBool::new(false));
    let mut options = Options::new("Botkins", env!("CARGO_PKG_VERSION"));
    if versioned {
        let changed = invalid.clone();
        options.on_list_changed = Some(Arc::new(move || changed.store(true, Ordering::Release)));
        let (closed, retired) = (invalid.clone(), retiring.clone());
        options.on_close = Some(Arc::new(move || {
            if !retired.load(Ordering::Acquire) {
                closed.store(true, Ordering::Release)
            }
        }));
    }
    let client = Client(Arc::new(Connection::start(target, options).ok()?), retiring);
    client.0.handshake().await.ok()?;
    let tools = client.0.list_tools(&Request { cancel: Some(cancel.clone()), ..Request::within(DISCOVERY) }).await.ok()?;
    Some(Connected { client, listing: Listing::new(tools, invalid, versioned) })
}

impl Session {
    async fn native_server(&self, name: String, config: Value, spec: &Spec, warm: Option<(&str, &str)>, cancel: &CancellationToken) -> Option<Server> {
        let original = spec.mcp_servers.get(&name)?;
        let relay = original["oauthId"].as_str().is_some_and(|v| !v.is_empty()) && original["type"].as_str().unwrap_or("http") == "http";
        if relay && config["url"] == original["url"] {
            return None;
        }
        let target = target(&config, &spec.folder)?;
        let key = warm.and_then(|(audience, _)| cache::key(spec, audience, &name, &config));
        let access = key.and_then(|_| warm.map(|(_, access)| access.to_owned()));
        let binding = Arc::new(Binding { target, key, access, live: OnceCell::new(), changed: AtomicBool::new(false) });
        let known = if let Some(key) = key {
            self.lock().native_catalog.lookup(&name, key)
        } else {
            if warm.is_some() {
                self.lock().native_catalog.forget(&name)
            }
            None
        };
        let cached = known.is_some();
        let listing = match known {
            Some(listing) => listing,
            None => binding.load(self, &name, cancel).await?.listing.clone(),
        };
        Some(Server { name, tools: listing.tools, version: listing.version, binding, relay, cached, refreshed: false })
    }

    pub(crate) async fn native_servers(self: &Arc<Self>, spec: &Spec, warm: Option<(&str, &str)>, cancel: &CancellationToken) -> Vec<Server> {
        let plan = self.lock().plan_mode;
        let mut permitted = spec.clone();
        permitted.mcp_servers.retain(|server, _| {
            !spec.unavailable.contains(server)
                && spec.profile_tools.as_ref().is_none_or(|tools| tools.iter().any(|name| name.starts_with(&format!("{server}_"))))
        });
        let resolved = self.resolve_servers(&permitted, plan).await;
        {
            let mut state = self.lock();
            state.mcp_resolved = resolved.clone();
            if warm.is_some() { state.native_catalog.keep(&resolved) } else { state.native_catalog.clear() }
        }
        // Retain specification order for prompt cache affinity. A broken server
        // must not keep the remaining servers from being used.
        let work = stream::iter(resolved)
            .map(|(name, config)| self.native_server(name, config, spec, warm, cancel))
            .buffered(4)
            .filter_map(std::future::ready)
            .collect();
        tokio::select! {biased; _=cancel.cancelled()=>vec![], servers=work=>servers}
    }
}

struct Grant<'a>(&'a Session, &'a str, Instant);
impl Drop for Grant<'_> {
    fn drop(&mut self) {
        self.0.lock().mcp_grants.retain(|(name, until)| name != self.1 || *until != self.2);
    }
}
impl Tool {
    async fn validate(&self, session: &Session, cancel: &CancellationToken) -> Outcome<()> {
        if let Some(access) = self.binding.access.as_deref() {
            session.workspace.validate_native(&session.id, Some(access), cancel).await?;
        }
        Ok(())
    }

    pub(super) async fn prepare(&self, session: &Session, cancel: &CancellationToken) -> Outcome<()> {
        if self.binding.key.is_none() {
            return Ok(());
        }
        if self.binding.live.get().is_none() {
            self.validate(session, cancel).await?;
        }
        let Some(live) = self.binding.load(session, &self.server, cancel).await else {
            self.binding.changed.store(true, Ordering::Release);
            return Err(Failure::new("The MCP server is unavailable. The tool did not run."));
        };
        if self.version != live.listing.version || live.listing.stale() || live.client.0.is_closed() {
            self.binding.changed.store(true, Ordering::Release);
            return Err(Failure::new("The server's tools changed. The tool did not run."));
        }
        self.validate(session, cancel).await
    }

    pub async fn run(&self, session: &Session, args: &Value, cancel: &CancellationToken) -> Outcome<String> {
        let Some(Some(live)) = self.binding.live.get() else { return Err(Failure::new("The MCP server is unavailable.")) };
        if self.binding.key.is_some() && (live.listing.stale() || self.version != live.listing.version || live.client.0.is_closed()) {
            self.binding.changed.store(true, Ordering::Release);
            return Err(Failure::new("The server changed before dispatch. The tool did not run."));
        }
        let _grant = self.relay.then(|| {
            let until = Instant::now() + Duration::from_secs(120);
            session.lock().mcp_grants.push((self.server.clone(), until));
            Grant(session, &self.server, until)
        });
        let how = Request { cancel: Some(cancel.clone()), ..Request::default() };
        let result = live
            .client
            .0
            .call_tool(json!({"name":self.raw,"arguments":args}), &how)
            .await
            .map_err(|_| Failure::new("The MCP call did not finish. Check its effect before retrying."))?;
        let text = result_text(&result);
        if result["isError"] == true { Err(Failure::new(session.scrub(&text))) } else { Ok(text) }
    }
}
