//! What the plugins' feature asks of the rest of the host: a path a device names, a name for a script command, the
//! bot template files a marketplace holds, the saved credentials it is given, its tools' sign-ins and connections,
//! and what a turn is told of them.

use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use async_trait::async_trait;
use bk_base::{Error, Result, Value, json, refuse};
use bk_core::Workspace;
use bk_credentials::saved::SavedCredentials;
use bk_engine::TurnEngine;
use bk_learning::climber::Climber;
use bk_mcp::{
    feature::McpFeature,
    hub::Server,
    oauth::{Client, Finished, McpOAuth, OpenInfo, SignIn, Target, TokenRequest},
};
use bk_plugins::{
    feature::services::Extras,
    plugin_catalog::Templates,
    plugins::{Credentials, LinkedFolder, PluginCall, SignInOptions},
};
use bk_prefs::templates::{parse_template_file, template_fields};
use bk_projects::browse::Folders;
use bk_skills::SkillKeeper;
use tokio::runtime::Handle;

/// How much of a note the activity of a chat shows.
const NOTE: usize = 180;

pub struct PluginExtras {
    ws: Weak<Workspace>,
    folders: Folders,
    engine: Weak<TurnEngine>,
    skills: Weak<SkillKeeper>,
    mcp: Weak<McpFeature>,
    /// Learning is put in the host after the plugins.
    climber: OnceLock<Weak<Climber>>,
    runtime: Handle,
}

impl PluginExtras {
    pub fn learns(&self, climber: &Arc<Climber>) {
        let _ = self.climber.set(Arc::downgrade(climber));
    }

    fn oauth(&self) -> Option<Arc<McpOAuth>> {
        self.mcp.upgrade().map(|mcp| mcp.integrations.oauth.clone())
    }
}

#[async_trait]
impl Extras for PluginExtras {
    /// A folder a device names is one the folder browser could have shown.
    async fn allowed_folder(&self, path: &str) -> Result<String> {
        let (real, _) = self.folders.allowed(&json!(path)).await?;
        Ok(real.to_string_lossy().into_owned())
    }

    /// A command the model provider of some bot has would win over the script, so its name is refused (`assertScriptName`).
    async fn assert_script_name(&self, ws: &Arc<Workspace>, name: &str, original: Option<&str>) -> Result<()> {
        let trimmed = bk_base::js::trim(name);
        let id = trimmed.strip_prefix('/').unwrap_or(trimmed).to_lowercase();
        if id.is_empty() || Some(id.as_str()) == original {
            return Ok(());
        }
        let Some(engine) = self.engine.upgrade() else { return Err(Error::new("Botkins is closing")) };
        let bots: Vec<(String, String)> = ws.read().bots().iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect();
        for (bot, named) in bots {
            // A bot whose menu can't be listed says nothing.
            if engine.command_names(ws, &bot).await.is_ok_and(|names| names.contains(&id)) {
                refuse!("/{id} is a command of {named}'s model provider, which wins over a script command. Choose another name.");
            }
        }
        Ok(())
    }

    fn linked_folders(&self) -> Vec<LinkedFolder> {
        let Some(skills) = self.skills.upgrade() else { return Vec::new() };
        skills.plugin_folders().into_iter().map(|(id, path)| LinkedFolder { id, path }).collect()
    }

    fn remove_folder(&self, id: &str) {
        if let Some(skills) = self.skills.upgrade()
            && let Err(error) = skills.remove_folder(&json!(id))
        {
            tracing::warn!("A linked plugin folder couldn't be taken away: {error}");
        }
    }

    /// Open sessions connect to their tools again: what they hold is out of date (`releaseServerSessions`).
    fn release_server_sessions(&self, plugin_id: Option<&str>) {
        if let Some(mcp) = self.mcp.upgrade() {
            mcp.hub.auth_changed(plugin_id);
        }
        if let (Some(ws), Some(engine)) = (self.ws.upgrade(), self.engine.upgrade()) {
            // A plugin's folder is also looked at from a thread of its own.
            let _entered = self.runtime.enter();
            engine.release_servers(&ws);
        }
    }

    async fn forget_plugin(&self, id: &str) {
        if let Some(mcp) = self.mcp.upgrade() {
            mcp.hub.forget_plugin(id);
        }
    }

    fn mcp_token(&self, id: &str, name: &str, config: &Value) -> Option<Value> {
        let mcp = self.mcp.upgrade()?;
        let mut server = Server::stored(&json!({ "id": id, "name": name }));
        server.direct = Some(config.clone());
        Some(Value::String(mcp.hub.token(&server)))
    }

    /// One step among those of the chat's turn (`ws.pluginNote`).
    fn plugin_note(&self, chat_id: &str, line: &str) {
        let Some(ws) = self.ws.upgrade() else { return };
        if line.is_empty() {
            return;
        }
        let label = bk_base::js::head(line.split('\n').next().unwrap_or_default(), NOTE).to_owned();
        let now = bk_base::now_ms();
        let mut state = ws.write();
        let Some(id) = state.runs().iter().find(|run| run.chat_id == chat_id && run.is_working()).map(|run| run.id.clone()) else { return };
        let Some(run) = state.run_mut(&id) else { return };
        run.steps.push(bk_state::Step {
            id: format!("plugin-note-{}", bk_base::uuid()),
            name: Some("Botkins".into()),
            label: Some(label),
            status: Some("Done".into()),
            started: Some(now),
            finished: Some(now),
            ..bk_state::Step::default()
        });
    }

    fn hill_climber_enabled(&self, bot_id: &str) -> bool {
        let (Some(ws), Some(climber)) = (self.ws.upgrade(), self.climber.get().and_then(Weak::upgrade)) else { return false };
        climber.enabled(&ws.read(), bot_id)
    }

    fn oauth_status(&self, server: &Value) -> Value {
        self.oauth().map_or_else(|| json!({ "signedIn": false }), |oauth| oauth.status(&Target::of(server)))
    }

    fn oauth_cancel(&self, id: &str) {
        if let Some(oauth) = self.oauth() {
            oauth.cancel(id, None);
        }
    }

    fn oauth_entry(&self, server: &Value) -> String {
        McpOAuth::entry(&Target::of(server))
    }

    async fn oauth_sign_out(&self, server: &Value) -> Result<()> {
        let Some(oauth) = self.oauth() else { return Err(Error::new("Botkins is closing")) };
        oauth.sign_out(&Target::of(server)).await;
        Ok(())
    }

    fn oauth_answer(&self, id: &str, address: &str) {
        // An address that is turned away leaves the sign-in open for the right one.
        if let Some(Err(error)) = self.oauth().map(|oauth| oauth.answer(id, address)) {
            tracing::warn!("A sign-in answer was turned away: {error}");
        }
    }

    async fn oauth_sign_in(&self, server: &Value, client: Option<Value>, options: &SignInOptions) -> Result<()> {
        let Some(oauth) = self.oauth() else { return Err(Error::new("Botkins is closing")) };
        let how = SignIn {
            client: client.as_ref().and_then(client_of),
            open: options.open.clone().map(|open| {
                Arc::new(move |url: String, info: OpenInfo| {
                    open(&json!({ "url": url, "redirect": info.redirect, "code": info.code }));
                    Box::pin(async { Ok(()) }) as bk_core::BoxFuture<Result<()>>
                }) as bk_mcp::oauth::Opener
            }),
            patience: options.values.get("patience").and_then(Value::as_u64).map(Duration::from_millis),
            finished: options
                .finished
                .clone()
                .map(|finished| Arc::new(move |said: Finished| finished(&json!({ "account": said.account, "again": said.again }))) as _),
            redirect: options.values.get("redirect").and_then(Value::as_str).map(str::to_owned),
            answer_redirect: options.values.get("answerRedirect").and_then(Value::as_str).map(str::to_owned),
            ..SignIn::default()
        };
        oauth.sign_in(&Target::of(server), how).await.map(drop)
    }

    async fn oauth_token(&self, server: &Value, options: &Value) -> Result<Value> {
        let Some(oauth) = self.oauth() else { return Ok(Value::Null) };
        let how = TokenRequest {
            reason: options.get("reason").and_then(Value::as_str).map(str::to_owned),
            client: options.get("client").and_then(client_of),
            rejected_access_token: options.get("rejectedAccessToken").and_then(Value::as_str).map(str::to_owned),
        };
        let Some(token) = oauth.token(&Target::of(server), &how).await? else { return Ok(Value::Null) };
        let mut said = json!({ "accessToken": token.access_token, "tokenType": token.token_type });
        if let (Some(expires), Some(fields)) = (token.expires_in, said.as_object_mut()) {
            fields.insert("expiresIn".into(), json!(expires));
        }
        Ok(said)
    }

    fn oauth_read(&self, server: &Value) -> Option<Value> {
        self.oauth()?.read(&Target::of(server))
    }

    fn routine_cadence(&self, _ws: &Workspace, _chat_id: &str, entry: &Value) -> String {
        entry.get("cadence").and_then(|cadence| bk_routines::cadence::describe_cadence(cadence).ok()).unwrap_or_default()
    }
}

/// The app registration that a plugin names for its sign-in.
fn client_of(client: &Value) -> Option<Client> {
    let id = client.get("clientId").and_then(Value::as_str).filter(|id| !id.is_empty())?;
    Some(Client { client_id: id.to_owned(), ..Client::default() })
}

/// The saved credentials a plugin is installed or configured with are read here, on this computer (`pluginArgs`).
struct SavedArgs(Arc<SavedCredentials>);

#[async_trait]
impl Credentials for SavedArgs {
    async fn plugin_args(&self, method: &str, args: Vec<Value>) -> Result<PluginCall> {
        let args = match self.0.plugin_args(method, &Value::Array(args)).await? {
            Value::Array(args) => args,
            other => vec![other],
        };
        Ok(PluginCall { args, verify: None })
    }
}

/// A marketplace's bots are template files, checked as an imported one is.
struct TemplateFiles;

impl Templates for TemplateFiles {
    fn parse_file(&self, text: &str, versions: &[i64]) -> Result<Value> {
        parse_template_file(text, versions).map(Value::Object)
    }

    fn fields(&self, data: &Value) -> Result<Value> {
        template_fields(data).map(Value::Object)
    }
}

pub fn install(
    ws: &Arc<Workspace>,
    engine: &Arc<TurnEngine>,
    folders: Folders,
    skills: &Arc<SkillKeeper>,
    mcp: &Arc<McpFeature>,
    saved: &Arc<SavedCredentials>,
) -> Arc<PluginExtras> {
    let extras = Arc::new(PluginExtras {
        ws: Arc::downgrade(ws),
        folders,
        engine: Arc::downgrade(engine),
        skills: Arc::downgrade(skills),
        mcp: Arc::downgrade(mcp),
        climber: OnceLock::new(),
        runtime: Handle::current(),
    });
    ws.services.put::<dyn Extras>(extras.clone());
    ws.services.put::<dyn Templates>(Arc::new(TemplateFiles));
    ws.services.put::<dyn Credentials>(Arc::new(SavedArgs(saved.clone())));
    extras
}
