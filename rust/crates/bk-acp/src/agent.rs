//! A program as the harness's agent: its processes and the sessions it keeps.

use std::{collections::HashMap, path::PathBuf, sync::Arc};

use async_trait::async_trait;
use bk_models::ReportedLimits;
use bk_next::{
    agents::{Agent, AgentSession, Desk},
    failure::{Failure, Outcome, PROVIDER_EXIT},
    records::SessionStore,
};
use bk_plans::{
    acp::{ACP_PROGRAMS, AcpProgram},
    resolver::ProviderCli,
    rpc::RpcError,
};
use bk_proto::session::Spec;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    client::{CLOSING, Connection, not_installed_message, signed_out, signed_out_message},
    provider::{finder, limits_file},
    session::AcpSession,
};

/// What [`agents`] is built with.
pub struct AgentOptions {
    /// Botkins' data folder: each program keeps its files in a folder of its own in it.
    pub data_dir: PathBuf,
    /// The version Botkins says it is.
    pub version: String,
    /// The computer the programs are looked for on.
    pub machine: bk_plans::cli::Machine,
}

/// The programs as agents of the harness.
pub fn agents(options: AgentOptions) -> Vec<Arc<dyn Agent>> {
    ACP_PROGRAMS
        .iter()
        .map(|program| {
            Arc::new(AcpAgent(Arc::new(Shared {
                program,
                version: options.version.clone(),
                cli: finder(program, &options.data_dir, options.machine.clone()),
                store: SessionStore::open(Some(options.data_dir.join(program.id).join("sessions.json"))),
                limits: Mutex::new(ReportedLimits::new(Some(limits_file(&options.data_dir, program)))),
                connections: Mutex::default(),
                stopped: CancellationToken::new(),
                bridge: Mutex::default(),
            }))) as Arc<dyn Agent>
        })
        .collect()
}

/// What an agent's sessions share.
pub(crate) struct Shared {
    pub program: &'static AcpProgram,
    pub version: String,
    pub cli: Arc<ProviderCli>,
    pub store: SessionStore,
    pub limits: Mutex<ReportedLimits>,
    /// One process for each bot and member folder. The map is locked only to find a key's place, so a program that
    /// is slow to start holds up only the chats that wait for that one.
    pub connections: Mutex<HashMap<String, Arc<Place>>>,
    /// Cancelled when the host stops: what is starting is ended, and nothing more starts.
    pub stopped: CancellationToken,
    pub bridge: Mutex<Option<Arc<bk_next::bridge::Bridge>>>,
}

/// Where the process of one key is.
#[derive(Default)]
pub(crate) struct Place {
    /// Held while the program is started, so that two chats at once start one.
    starting: tokio::sync::Mutex<()>,
    running: Mutex<Option<Arc<Connection>>>,
}

/// The key of a conversation's address at the bridge: it stays the same from turn to turn.
pub(crate) fn bridge_key(program: &AcpProgram, session: &str) -> String {
    format!("{}:{session}", program.id)
}

/// Which process serves a bot: its caller id when it can reach the host, and its own home.
pub(crate) fn connection_key(bot: Option<&str>, shell_home: &Value) -> String {
    json!([caller(bot), shell_home.get("HOME")]).to_string()
}

fn caller(bot: Option<&str>) -> Option<&str> {
    bot.filter(|_| std::env::var_os("BOTKINS_SOCKET").is_some_and(|socket| !socket.is_empty()))
}

impl Shared {
    /// The failure of a request, in the words a person reads.
    pub fn failure(&self, error: &RpcError) -> Failure {
        let program = self.program;
        if signed_out(error) {
            return Failure::new(signed_out_message(program));
        }
        if error.is("BOTKINS_PROVIDER_EXIT") {
            return Failure::coded(PROVIDER_EXIT, format!("{} stopped: {}", program.name, error.message));
        }
        if error.is("ETIMEDOUT") {
            return Failure::new(format!("{} didn't answer in time. {}", program.name, error.message));
        }
        Failure::new(error.message.clone())
    }

    /// The process for this bot and member, started when there is none that lives.
    pub async fn connection(&self, desk: &Desk, bot: Option<&str>, shell_home: &Value) -> Outcome<(String, Arc<Connection>)> {
        let key = connection_key(bot, shell_home);
        let place = self.connections.lock().entry(key.clone()).or_default().clone();
        let found = async {
            let _one = place.starting.lock().await;
            let running = place.running.lock().clone();
            if let Some(connection) = running.filter(|connection| !connection.rpc.is_closed() && !connection.rpc.has_ended()) {
                return Ok(connection);
            }
            // One that fails leaves nothing behind, and the next chat tries again.
            let connection = self.start(desk, bot, shell_home).await?;
            *place.running.lock() = Some(connection.clone());
            Ok::<_, Failure>(connection)
        };
        let connection = tokio::select! {
            // Looked at first, so that nothing starts once the host has stopped.
            biased;
            () = self.stopped.cancelled() => return Err(Failure::new(format!("{} was stopped.", self.program.name))),
            connection = found => connection?,
        };
        Ok((key, connection))
    }

    /// Starts the program for this bot and member. Given up half way, the program is ended.
    async fn start(&self, desk: &Desk, bot: Option<&str>, shell_home: &Value) -> Outcome<Arc<Connection>> {
        let program = self.program;
        let Some(file) = self.cli.locate().await.map_err(|error| Failure::new(error.message()))? else {
            return Err(Failure::new(not_installed_message(program)));
        };
        let mut env = self.cli.environment(&[("BOTKINS_BOT_ID", caller(bot))]).await;
        // A member's own folders keep what the program saves about them apart. HOME stays the host's,
        // where the program's sign-in is.
        for (name, value) in shell_home.as_object().into_iter().flatten() {
            let Some(value) = value.as_str() else { continue };
            if name.starts_with("XDG_") && !(program.data_home_holds_sign_in && name == "XDG_DATA_HOME") {
                env.insert(name.clone(), value.to_owned());
            }
        }
        if let Some(compute) = &desk.compute {
            env = compute.provider_environment(&env);
        }
        Connection::open(program, &file, &env, &self.version).await.map_err(|error| {
            let failure = self.failure(&error);
            Failure { message: format!("{} couldn't start. {}", program.name, failure.message), ..failure }
        })
    }

    /// The process of a key, if one runs. One that is still starting has no conversation yet, and isn't waited for.
    pub fn running(&self, key: &str) -> Option<Arc<Connection>> {
        let place = self.connections.lock().get(key)?.clone();
        place.running.lock().clone().filter(|connection| !connection.rpc.is_closed())
    }
}

struct AcpAgent(Arc<Shared>);

#[async_trait]
impl Agent for AcpAgent {
    fn id(&self) -> &str {
        self.0.program.id
    }

    async fn runs(&self, model: &Map<String, Value>) -> bool {
        model.get("provider").and_then(Value::as_str) == Some(self.0.program.id)
    }

    fn kept_apart(&self) -> bool {
        true
    }

    async fn open(&self, spec: Spec, desk: Desk) -> Outcome<Arc<dyn AgentSession>> {
        *self.0.bridge.lock() = Some(desk.bridge.clone());
        Ok(AcpSession::new(self.0.clone(), spec, desk))
    }

    async fn delete(&self, id: &str) {
        let shared = &self.0;
        let bridge = shared.bridge.lock().clone();
        if let Some(bridge) = bridge {
            bridge.forget(&bridge_key(shared.program, id));
        }
        let Some(record) = shared.store.get(id) else { return };
        shared.store.delete(id);
        let Some(reference) = record.get("ref").and_then(|value| value.as_str()) else { return };
        let bot = record.get("botId").and_then(|value| value.as_str());
        let key = record.get("agentKey").and_then(|value| value.as_str()).map_or_else(|| connection_key(bot, &Value::Null), str::to_owned);
        if let Some(connection) = shared.running(&key) {
            connection.live.lock().remove(reference);
            connection.forget(reference);
            let _ = connection.call("session/close", json!({"sessionId": reference}), CLOSING).await;
        }
    }

    async fn stop(&self) {
        self.0.stopped.cancel();
        let places: Vec<_> = self.0.connections.lock().drain().map(|(_, place)| place).collect();
        for place in places {
            // Free once a start that was under way has let go of its program.
            let _last = place.starting.lock().await;
            let connection = place.running.lock().take();
            if let Some(connection) = connection {
                connection.rpc.close().await;
            }
        }
    }
}
