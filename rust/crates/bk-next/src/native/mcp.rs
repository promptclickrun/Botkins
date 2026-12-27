//! Reuse the workspace MCP protocol implementation. Connections belong to one
//! authorized turn, never to a folder or a provider-selected server address.
use std::{sync::Arc, time::Duration};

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
struct Client(Arc<Connection>);
impl Drop for Client {
    fn drop(&mut self) {
        let client = self.0.clone();
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                client.close().await;
            });
        }
    }
}
pub(super) struct Tool {
    client: Arc<Client>,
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
    pub tools: Vec<Value>,
    client: Arc<Client>,
    relay: bool,
}
impl Server {
    pub(super) fn bind(&self, raw: String) -> Arc<Tool> {
        Arc::new(Tool { client: self.client.clone(), server: self.name.clone(), raw, relay: self.relay })
    }
}

async fn connect(name: String, config: Value, spec: &Spec, cancel: &CancellationToken) -> Option<Server> {
    let original = &spec.mcp_servers[&name];
    let relay = original["oauthId"].as_str().is_some_and(|v| !v.is_empty()) && original["type"].as_str().unwrap_or("http") == "http";
    if relay && config["url"] == original["url"] {
        return None;
    }
    let target = target(&config, &spec.folder)?;
    let client = Arc::new(Client(Arc::new(Connection::start(&target, Options::new("Botkins", env!("CARGO_PKG_VERSION"))).ok()?)));
    client.0.handshake().await.ok()?;
    let tools = client.0.list_tools(&Request { cancel: Some(cancel.clone()), ..Request::within(DISCOVERY) }).await.ok()?;
    Some(Server { name, tools, client, relay })
}

impl Session {
    pub(crate) async fn native_servers(self: &Arc<Self>, spec: &Spec, cancel: &CancellationToken) -> Vec<Server> {
        let plan = self.lock().plan_mode;
        let mut permitted = spec.clone();
        permitted.mcp_servers.retain(|server, _| {
            !spec.unavailable.contains(server)
                && spec.profile_tools.as_ref().is_none_or(|tools| tools.iter().any(|name| name.starts_with(&format!("{server}_"))))
        });
        let resolved = self.resolve_servers(&permitted, plan).await;
        self.lock().mcp_resolved = resolved.clone();
        // Retain specification order for prompt cache affinity. A broken server
        // must not keep the remaining servers from being used.
        let work = stream::iter(resolved)
            .map(|(name, config)| async move { timeout(DISCOVERY, connect(name, config, spec, cancel)).await.ok().flatten() })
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
    pub async fn run(&self, session: &Session, args: &Value, cancel: &CancellationToken) -> Outcome<String> {
        let _grant = self.relay.then(|| {
            let until = Instant::now() + Duration::from_secs(120);
            session.lock().mcp_grants.push((self.server.clone(), until));
            Grant(session, &self.server, until)
        });
        let how = Request { cancel: Some(cancel.clone()), ..Request::default() };
        let result = self
            .client
            .0
            .call_tool(json!({"name":self.raw,"arguments":args}), &how)
            .await
            .map_err(|_| Failure::new("The MCP call did not finish. Check its effect before retrying."))?;
        let text = result_text(&result);
        if result["isError"] == true { Err(Failure::new(session.scrub(&text))) } else { Ok(text) }
    }
}
