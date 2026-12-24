//! One run of a program: its handshake, its sessions and what it says on its standard output.

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    pin::Pin,
    sync::{Arc, Weak},
    time::Duration,
};

use bk_plans::{
    acp::AcpProgram,
    rpc::{Rpc, RpcError},
};
use parking_lot::Mutex;
use serde_json::{Value, json};

/// How long each step may take. A turn has no limit: the person stops one that runs long.
pub(crate) const STARTING: Duration = Duration::from_secs(60);
pub(crate) const SESSION: Duration = Duration::from_secs(120);
pub(crate) const SETTING: Duration = Duration::from_secs(30);
pub(crate) const CLOSING: Duration = Duration::from_secs(5);

/// A session of Botkins', as the program's words reach it.
pub(crate) trait Hearer: Send + Sync {
    /// A `session/update`. It is heard in the order the program wrote it.
    fn updated(&self, update: &Value);
    /// `session/request_permission`: the answer to give.
    fn permission(self: Arc<Self>, params: Value) -> Pin<Box<dyn Future<Output = Value> + Send>>;
}

/// The answer that picks none of the program's choices.
pub(crate) fn cancelled() -> Value {
    json!({"outcome": {"outcome": "cancelled"}})
}

/// What a session the program holds is on now.
#[derive(Clone, Debug, Default)]
pub(crate) struct Live {
    pub options: Vec<Value>,
    pub model: Option<String>,
}

type Hearers = Arc<Mutex<HashMap<String, Weak<dyn Hearer>>>>;

pub(crate) struct Connection {
    pub rpc: Arc<Rpc>,
    pub capabilities: Value,
    pub agent_info: Value,
    hearers: Hearers,
    pub live: Mutex<HashMap<String, Live>>,
}

fn heard(hearers: &Hearers, params: &Value) -> Option<Arc<dyn Hearer>> {
    let session = params.get("sessionId")?.as_str()?;
    hearers.lock().get(session).and_then(Weak::upgrade)
}

impl Connection {
    /// Starts the program and says who Botkins is. It is offered no files and no terminal of ours.
    pub async fn open(program: &AcpProgram, file: &str, env: &BTreeMap<String, String>, version: &str) -> Result<Arc<Self>, RpcError> {
        let args: Vec<String> = program.args.iter().map(|arg| (*arg).to_owned()).collect();
        let rpc = Rpc::spawn(file, &args, env, None, true)?;
        let hearers: Hearers = Arc::default();
        let told = hearers.clone();
        rpc.on_notification(Arc::new(move |method, params| {
            if method == "session/update"
                && let Some(hearer) = heard(&told, params)
            {
                hearer.updated(params.get("update").unwrap_or(&Value::Null));
            }
        }));
        let asked = hearers.clone();
        rpc.on_request(Arc::new(move |method, params| {
            let hearer = heard(&asked, &params);
            Box::pin(async move {
                if method != "session/request_permission" {
                    return Err((-32601, format!("Botkins doesn't support {method}.")));
                }
                Ok(match hearer {
                    Some(hearer) => hearer.permission(params).await,
                    None => cancelled(),
                })
            })
        }));
        let hello = json!({
            "protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false},
            "clientInfo": {"name": "botkins", "title": "Botkins", "version": version},
        });
        // Whole before the greeting: a start that is given up half way ends the program, as the drop does.
        let mut connection = Self { rpc, capabilities: json!({}), agent_info: json!({}), hearers, live: Mutex::default() };
        match connection.rpc.request("initialize", Some(hello), STARTING).await {
            Ok(info) => {
                if let Some(capabilities) = info.get("agentCapabilities") {
                    connection.capabilities = capabilities.clone();
                }
                if let Some(agent_info) = info.get("agentInfo") {
                    connection.agent_info = agent_info.clone();
                }
                Ok(Arc::new(connection))
            }
            Err(error) => {
                connection.rpc.kill().await;
                Err(error)
            }
        }
    }

    pub fn listen(&self, session: &str, hearer: Weak<dyn Hearer>) {
        self.hearers.lock().insert(session.to_owned(), hearer);
    }

    pub fn forget(&self, session: &str) {
        self.hearers.lock().remove(session);
    }

    pub async fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, RpcError> {
        self.rpc.request(method, Some(params), timeout).await
    }

    /// Whether it takes MCP servers over HTTP, which Botkins' own tools are offered as.
    pub fn takes_http_tools(&self) -> bool {
        self.capabilities.pointer("/mcpCapabilities/http").and_then(Value::as_bool) == Some(true)
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.rpc.kill_now();
    }
}

/// Whether an error says nobody is signed in. -32000 is ACP's "authentication required".
pub(crate) fn signed_out(error: &RpcError) -> bool {
    static SAYS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)auth(entication|orization)? required|not (logged|signed) in|(log|sign) ?in (first|required)|unauthenticated|please (log|sign) ?in",
        )
        .expect("a fixed pattern")
    });
    error.code == json!(-32000) || SAYS.is_match(&error.message)
}

/// What to say when the program has nobody signed in: the exact command, where there is one.
pub(crate) fn signed_out_message(program: &AcpProgram) -> String {
    match program.sign_in {
        Some(command) => format!("{} isn't signed in. Run `{command}` in a terminal, then try again.", program.name),
        None => format!("{} isn't signed in. Sign in with its own command in a terminal, then try again.", program.name),
    }
}

pub(crate) fn not_installed_message(program: &AcpProgram) -> String {
    format!("Install {} (the `{}` command) to use it here.", program.name, program.command)
}

/// The model and thinking level a new or loaded session says it is on.
pub(crate) fn live_of(opened: &Value) -> Live {
    Live {
        options: opened.get("configOptions").and_then(Value::as_array).cloned().unwrap_or_default(),
        model: opened.pointer("/models/currentModelId").and_then(Value::as_str).map(str::to_owned),
    }
}

/// The setting of a session that is its thinking level, if it offers one.
pub(crate) fn effort_option(options: &[Value]) -> Option<&Value> {
    static SAYS: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)reason|effort|thought|thinking").expect("a fixed pattern"));
    options.iter().find(|option| {
        let text = |key: &str| option.get(key).and_then(Value::as_str).unwrap_or_default();
        text("type") == "select" && SAYS.is_match(&format!("{} {}", text("id"), text("category")))
    })
}

/// The values a setting offers.
pub(crate) fn offered(option: &Value) -> Vec<String> {
    option
        .get("options")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|one| one.get("value").and_then(Value::as_str))
        .map(str::to_owned)
        .collect()
}
