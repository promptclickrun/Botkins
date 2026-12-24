//! A bot as a portable agent file, for `botkins bots export` and `import-file`: `bk_prefs`'s
//! rules, over what lives beyond the state.

use std::sync::Arc;

use bk_base::{Map, Result, Value, js, json, time::now_ms};
use bk_core::{Args, BoxFuture, Call, Caller, Workspace};
use bk_memory::{memory::Memory, profile_files};
use bk_prefs::bot_export::{self, AgentHost, ExportOptions};
use bk_routines::routines::Opts;
use futures_util::FutureExt as _;
use tokio_util::sync::CancellationToken;

use crate::assemble::Assembly;

pub(super) struct Files(pub Arc<Assembly>);

fn call(ws: &Arc<Workspace>, method: &str, args: Vec<Value>) -> Call {
    Call { ws: ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }
}

/// One of the workspace's own calls that answers at once.
fn at_once(ws: &Arc<Workspace>, method: &str, args: Vec<Value>) -> Result<()> {
    match ws.registry().dispatch(call(ws, method, args)) {
        Some(answer) => answer.now_or_never().unwrap_or_else(|| Err(bk_base::Error::new(format!("{method} did not answer.")))).map(drop),
        None => Err(bk_base::Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet.")),
    }
}

impl AgentHost for Files {
    fn roots(&self, ws: &Workspace) -> Vec<String> {
        [Some(ws.dir().to_path_buf()), bk_rt::env::home_dir()].into_iter().flatten().map(|path| path.to_string_lossy().into_owned()).collect()
    }

    fn read_profile(&self, ws: &Workspace, bot: &str, file: &str) -> Result<String> {
        profile_files::read_known_profile(ws.dir(), bot, file).map_err(bk_base::Error::new)
    }

    fn tool_policy(&self, ws: &Workspace, bot: &str) -> (Map, Map) {
        let policy = bk_tools::data::Data::new(ws.store().clone()).bot_policy(bot);
        let part = |key: &str| policy.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
        (part("families"), part("tools"))
    }

    fn memory(&self, ws: &Workspace, bot: &str) -> String {
        std::fs::read_to_string(ws.dir().join("memory").join(bot).join("MEMORY.md")).unwrap_or_default()
    }

    fn vault_secrets(&self, _ws: &Workspace) -> Vec<(String, String)> {
        let vault = self.0.secure.vault.0.lock();
        if vault.locked() {
            return Vec::new();
        }
        vault
            .list()
            .iter()
            .filter_map(|entry| {
                let id = entry.get("id").and_then(Value::as_str)?;
                let secret = vault.get(&bk_credentials::vault::Vault::reference(id))?;
                let secret = secret.expose();
                (js::len(secret) >= 6).then(|| (secret.to_owned(), js::string(entry.get("label").unwrap_or(&Value::Null))))
            })
            .collect()
    }

    fn set_model(&self, ws: &Arc<Workspace>, bot: &str, model: Option<&Value>, fast: Option<&Value>) -> BoxFuture<Result<()>> {
        let mut args = vec![json!("bot"), json!(bot), model.cloned().unwrap_or(Value::Null)];
        args.extend(fast.cloned());
        let (ws, call) = (ws.clone(), call(ws, "setModel", args));
        Box::pin(async move { ws.call(call).await.map(drop) })
    }

    fn write_profile(&self, ws: &Arc<Workspace>, bot: &str, file: &str, text: &str) -> Result<()> {
        self.0.memory.reading(ws, |live, fx| profile_files::write_profile(live, fx, bot, file, text, Some(""))).map(drop).map_err(bk_base::Error::new)
    }

    fn set_tool_policy(&self, ws: &Arc<Workspace>, bot: &str, target: &str, setting: &str, family: bool) -> Result<()> {
        let scope = if family { "family" } else { "tool" };
        at_once(ws, "setBotToolPolicy", vec![json!(bot), json!(target), json!(setting), json!({"scope": scope})])
    }

    fn set_integrations(&self, ws: &Arc<Workspace>, bot: &str, patch: &Value) -> Result<()> {
        at_once(ws, "setBotIntegrations", vec![json!(bot), patch.clone()])
    }

    fn set_access(&self, ws: &Arc<Workspace>, bot: &str, access: &Value) -> Result<()> {
        at_once(ws, "setBotAccess", vec![json!(bot), access.clone()])
    }

    fn write_memory(&self, ws: &Arc<Workspace>, bot: &str, text: &str) -> Result<()> {
        self.0.memory.reading(ws, |live, fx| Memory::new(live, fx).write(bot, text, false)).map_err(bk_base::Error::new)
    }

    fn make_routine(&self, ws: &Arc<Workspace>, bot: &str, routine: &Value) -> BoxFuture<Result<bool>> {
        let (assembly, ws, bot, routine) = (self.0.clone(), ws.clone(), bot.to_owned(), routine.clone());
        Box::pin(async move {
            let routines = &assembly.routines.routines;
            let mut data = Map::new();
            data.insert("botId".into(), json!(bot));
            data.insert("name".into(), routine.get("name").cloned().unwrap_or(Value::Null));
            data.insert("prompt".into(), routine.get("instructions").cloned().unwrap_or(Value::Null));
            for key in ["cadence", "timezone", "deliver", "notify", "script", "followUp"] {
                if let Some(value) = routine.get(key) {
                    data.insert(key.into(), value.clone());
                }
            }
            let chat = routines.create(&ws, &Value::Object(data), now_ms(), None, &mut Opts::default())?;
            routines.set_enabled(&ws, &chat, None, &Value::Bool(false), now_ms())?;
            let Some(model) = routine.get("model").filter(|model| !model.is_null()) else { return Ok(true) };
            let Ok(chosen) = routines.model_field(&ws, &json!({"model": model})).await else { return Ok(false) };
            if let Some(chat) = ws.write().chat_mut(&chat) {
                chat.model = chosen.as_ref().and_then(Value::as_object).cloned();
            }
            routines.rearm();
            Ok(true)
        })
    }
}

impl bk_control::AgentFiles for Files {
    fn export(&self, ws: &Arc<Workspace>, bot: &str, options: &Value) -> Result<Value> {
        let yes = |key: &str| options.get(key) == Some(&json!(true));
        let options = ExportOptions {
            memory: yes("memory"),
            routines: yes("routines"),
            scripts: yes("scripts"),
            user_profile: options.get("userProfile") != Some(&json!(false)),
            format: options.get("format").and_then(Value::as_str).unwrap_or("bundle").to_owned(),
            now: now_ms(),
        };
        bot_export::export_agent(ws, &ws.read(), self, bot, &options)
    }

    fn preview(&self, ws: &Arc<Workspace>, text: &str, name: Option<&Value>) -> Result<Value> {
        Ok(bot_export::preview_view(&bot_export::preview_agent(&ws.read(), text, name)?))
    }

    fn import(&self, ws: &Arc<Workspace>, text: &str, name: Option<&Value>, scripts: bool) -> BoxFuture<Result<Value>> {
        let (assembly, ws, text, name) = (self.0.clone(), ws.clone(), text.to_owned(), name.cloned());
        Box::pin(async move {
            let host = Files(assembly.clone());
            bot_export::import_agent(&ws, assembly.prefs.bots(), &host, &text, name.as_ref(), scripts).await
        })
    }
}
