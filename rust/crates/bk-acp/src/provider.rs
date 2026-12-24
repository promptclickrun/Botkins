//! The account and models of one program, as the workspace asks for them. Each question starts the
//! program, asks and ends it: nothing runs while nobody asks.

use std::{path::PathBuf, sync::Arc};

use bk_base::{Error, Map, Result, Value, json};
use bk_core::BoxFuture;
use bk_models::{ReportedLimits, model_details};
use bk_plans::{
    acp::{ACP_PROGRAMS, AcpProgram},
    provider::{CliInfo, Provider},
    resolver::{CliOptions, ProviderCli},
    rpc::RpcError,
};
use parking_lot::Mutex;

use crate::client::{CLOSING, Connection, STARTING, effort_option, live_of, not_installed_message, offered, signed_out, signed_out_message};

/// What [`providers`] is built with.
pub struct ProviderOptions {
    /// Botkins' data folder: each program keeps its files in a folder of its own in it.
    pub data_dir: PathBuf,
    /// The version Botkins says it is.
    pub version: String,
    /// The computer the programs are looked for on.
    pub machine: bk_plans::cli::Machine,
}

/// The programs as model providers, in the order they are listed.
pub fn providers(options: ProviderOptions) -> Vec<Arc<dyn Provider>> {
    ACP_PROGRAMS.iter().map(|program| Arc::new(AcpProvider::new(program, &options)) as Arc<dyn Provider>).collect()
}

/// The finder of a program's command, with the folder its saved path is kept in.
pub(crate) fn finder(program: &AcpProgram, data_dir: &std::path::Path, machine: bk_plans::cli::Machine) -> Arc<ProviderCli> {
    let mut options = CliOptions::new(program.command, Some(&data_dir.join(program.id)));
    options.id = program.id.to_owned();
    options.machine = machine;
    ProviderCli::new(options)
}

/// The file of the limits the program has reported for its models.
pub(crate) fn limits_file(data_dir: &std::path::Path, program: &AcpProgram) -> PathBuf {
    data_dir.join(program.id).join("model-limits.json")
}

#[derive(Clone, Default)]
struct Known {
    models: Vec<Map>,
    efforts: Vec<String>,
    version: Option<String>,
}

struct State {
    program: &'static AcpProgram,
    data_dir: PathBuf,
    version: String,
    cli: Arc<ProviderCli>,
    known: Mutex<Known>,
}

struct AcpProvider(Arc<State>);

impl AcpProvider {
    fn new(program: &'static AcpProgram, options: &ProviderOptions) -> Self {
        Self(Arc::new(State {
            program,
            data_dir: options.data_dir.clone(),
            version: options.version.clone(),
            cli: finder(program, &options.data_dir, options.machine.clone()),
            known: Mutex::default(),
        }))
    }
}

fn no_session(program: &AcpProgram, error: &RpcError) -> Error {
    Error::new(format!("{} couldn't start a session: {}", program.name, bk_base::js::head(&error.message, 300)))
}

impl State {
    fn account(&self, installed: bool, connected: bool, message: Option<String>, version: Option<&str>) -> Value {
        let mut out = Map::new();
        out.insert("installed".into(), json!(installed));
        if let Some(version) = version {
            out.insert("version".into(), json!(version));
        }
        out.insert("connected".into(), json!(connected));
        out.insert("signIn".into(), Value::Null);
        out.insert("signOut".into(), json!(false));
        if let Some(message) = message {
            out.insert("message".into(), json!(message));
        }
        Value::Object(out)
    }

    /// Keeps what a new session says of the models and thinking levels.
    fn learn(&self, opened: &Value) {
        let mut known = self.known.lock();
        let current = opened.pointer("/models/currentModelId").and_then(Value::as_str);
        if let Some(listed) = opened.pointer("/models/availableModels").and_then(Value::as_array).filter(|listed| !listed.is_empty()) {
            let mut seen = std::collections::HashSet::new();
            known.models = listed
                .iter()
                .filter_map(|model| {
                    let id = model.get("modelId").and_then(Value::as_str).filter(|id| !id.is_empty())?;
                    if !seen.insert(id.to_owned()) {
                        return None;
                    }
                    let mut entry = Map::new();
                    entry.insert("id".into(), json!(id));
                    entry.insert("name".into(), json!(model.get("name").and_then(Value::as_str).filter(|name| !name.is_empty()).unwrap_or(id)));
                    if let Some(description) = model.get("description").filter(|description| !description.is_null()) {
                        entry.insert("description".into(), description.clone());
                    }
                    entry.insert("current".into(), json!(current == Some(id)));
                    Some(entry)
                })
                .collect();
        }
        if let Some(option) = effort_option(&live_of(opened).options) {
            known.efforts = offered(option);
        }
    }

    async fn status(&self) -> Result<Value> {
        let program = self.program;
        let Some(file) = self.cli.locate().await? else {
            return Ok(self.account(false, false, Some(not_installed_message(program)), None));
        };
        let env = self.cli.environment(&[]).await;
        let home = self.data_dir.join(program.id).join("home");
        std::fs::create_dir_all(&home).map_err(|error| Error::new(format!("{} has no folder to start in: {error}", program.name)))?;
        let signed_out_now = |version: Option<&str>| self.account(true, false, Some(signed_out_message(program)), version);
        let connection = match Connection::open(program, &file, &env, &self.version).await {
            Ok(connection) => connection,
            Err(error) if signed_out(&error) => return Ok(signed_out_now(None)),
            Err(error) => return Err(no_session(program, &error)),
        };
        let version = connection.agent_info.get("version").and_then(Value::as_str).map(str::to_owned);
        self.known.lock().version = version.clone();
        let opened = connection.call("session/new", json!({"cwd": home.to_string_lossy(), "mcpServers": []}), STARTING).await;
        let status = match opened {
            Ok(opened) => {
                self.learn(&opened);
                if let Some(session) = opened.get("sessionId").and_then(Value::as_str) {
                    let _ = connection.call("session/close", json!({"sessionId": session}), CLOSING).await;
                }
                let message = (!connection.takes_http_tools()).then(|| {
                    format!("{} can't connect to Botkins' tools, so its bots can chat but can't use panels, the wiki, memory or tasks.", program.name)
                });
                Ok(self.account(true, true, message, version.as_deref()))
            }
            Err(error) if signed_out(&error) => Ok(signed_out_now(version.as_deref())),
            Err(error) => Err(no_session(program, &error)),
        };
        connection.rpc.close().await;
        status
    }

    async fn models(&self) -> Result<Vec<Value>> {
        if self.known.lock().models.is_empty() {
            self.status().await?;
        }
        let known = self.known.lock().clone();
        let limits = ReportedLimits::new(Some(limits_file(&self.data_dir, self.program)));
        let mut list = known.models;
        if list.is_empty() {
            let mut entry = Map::new();
            entry.insert("id".into(), json!("default"));
            entry.insert("name".into(), json!(format!("{} default", self.program.name)));
            entry.insert("current".into(), json!(true));
            list.push(entry);
        }
        Ok(list
            .into_iter()
            .map(|model| {
                let id = model.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
                let mut facts = limits.for_model(&id);
                if let Some(description) = model.get("description") {
                    facts.insert("description".into(), description.clone());
                }
                let mut entry = Map::new();
                entry.insert("id".into(), json!(id));
                entry.insert("name".into(), model.get("name").cloned().unwrap_or(Value::Null));
                entry.insert("provider".into(), json!(self.program.id));
                entry.insert("efforts".into(), json!(known.efforts));
                entry.extend(model_details(&Value::Object(facts)));
                if model.get("current") == Some(&Value::Bool(true)) {
                    entry.insert("recommended".into(), json!(true));
                }
                entry.insert("available".into(), json!(true));
                Value::Object(entry)
            })
            .collect())
    }
}

impl Provider for AcpProvider {
    fn id(&self) -> &str {
        self.0.program.id
    }

    fn name(&self) -> String {
        self.0.program.name.to_owned()
    }

    fn description(&self) -> String {
        self.0.program.description.to_owned()
    }

    fn default_enabled(&self) -> bool {
        false
    }

    fn status(&self) -> BoxFuture<Result<Value>> {
        let state = self.0.clone();
        Box::pin(async move { state.status().await })
    }

    fn models(&self) -> BoxFuture<Result<Vec<Value>>> {
        let state = self.0.clone();
        Box::pin(async move { state.models().await })
    }

    fn refresh_models(&self) -> BoxFuture<Result<()>> {
        self.0.known.lock().models.clear();
        bk_plans::provider::ready(Ok(()))
    }

    fn sign_in_command(&self) -> Option<String> {
        self.0.program.sign_in.map(str::to_owned)
    }

    fn cli(&self) -> Option<Arc<ProviderCli>> {
        Some(self.0.cli.clone())
    }

    fn cli_info(&self) -> Option<CliInfo> {
        Some(CliInfo { command: self.0.program.command.to_owned(), bundled: false, install: Default::default(), version_args: vec!["--version".into()] })
    }

    fn tool_version(&self, _binary: Option<&str>) -> BoxFuture<Option<String>> {
        bk_plans::provider::ready(self.0.known.lock().version.clone())
    }
}
