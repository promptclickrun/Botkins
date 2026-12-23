//! The calls this feature answers, by the names the `handlers` table of `runtime.mjs` gives them, and what it shows of the workspace.

use std::sync::Arc;

use bk_base::{Error, Json, Result, Value, json};
use bk_core::{Call, Registry, Workspace};
use bk_state::State;
use serde_json::Map;

use super::{
    Core, bots_value,
    services::{Added, Integrations, unsupported},
};
use crate::{
    install_bots::install_bots,
    plugins::{LinkedFolder, plugin_handler},
    skill_import::{picked_skill, upload_skill},
    template_bundle::template_for_reader,
};

/// The calls of `plugins.mjs` (`pluginHandlers`), which the apps make as `plugins.<name>`.
pub const PLUGIN_CALLS: [&str; 13] = [
    "plugins.marketplaces",
    "plugins.addMarketplace",
    "plugins.removeMarketplace",
    "plugins.refresh",
    "plugins.browse",
    "plugins.preview",
    "plugins.install",
    "plugins.addFolder",
    "plugins.configure",
    "plugins.setBots",
    "plugins.setEnabled",
    "plugins.update",
    "plugins.uninstall",
];

/// The calls of `hooks.mjs` (`hookHandlers`).
pub const HOOK_CALLS: [&str; 7] = crate::hooks::HOOK_METHODS;

fn integrations(ws: &Workspace) -> Result<Arc<dyn Integrations>> {
    ws.get::<dyn Integrations>().ok_or_else(unsupported)
}

/// A folder that a paired device names is one that the folder browser could have shown (`deviceArgs` of `folders.mjs`).
async fn allowed_path(core: &Core, call: &Call, args: &mut Vec<Value>) -> Result<()> {
    if call.caller.is_local() {
        return Ok(());
    }
    // As `path.isAbsolute`, and as the handler reads a folder: on Windows `\dir` is one, though it names no drive.
    let absolute = |text: &str| std::path::Path::new(text).has_root();
    let named = match (&*call.method, args.first().and_then(Value::as_str)) {
        ("plugins.addFolder", _) => Some(args.first().and_then(Value::as_str).unwrap_or_default().to_owned()),
        ("plugins.addMarketplace", Some(path)) if absolute(path) => Some(path.to_owned()),
        _ => None,
    };
    if let Some(path) = named {
        *args = vec![json!(core.extras().allowed_folder(&path).await?)];
    }
    Ok(())
}

/// A folder that was chosen: skills are added; a plugin goes the plugins' way instead, which copies it and shows what it starts. It arrives
/// switched on, as an installed plugin does. `options.plugins: false` refuses a plugin folder, for a caller that shows nothing before it links.
async fn add_folder_or_plugin(core: &Core, ws: &Arc<Workspace>, path: &Value, options: &Value) -> Result<Value> {
    let bots = install_bots(&bots_value(ws), options.at("bots"))?;
    let integrations = integrations(ws)?;
    let path = path.as_str().unwrap_or_default();
    match integrations.add_from_folder(path, &bots)? {
        Added::Skills(added) => Ok(added),
        Added::Plugin(_) if options.at("plugins") == &Value::Bool(false) => {
            Err(Error::coded("PLUGIN_FOLDER", "This folder is a plugin, which can run commands on this computer. It is not added as a folder of skills."))
        }
        Added::Plugin(folder) => {
            let added = core.plugins.add_folder(&json!(folder), &json!({ "bots": bots })).await?;
            Ok(json!({"kind": "plugin", "name": added.at("name"), "id": added.at("id"), "enabled": added.at("enabled") == &Value::Bool(true)}))
        }
    }
}

/// Puts every call, and every field shown, in the registry.
pub(super) fn register(core: &Arc<Core>, registry: &mut Registry) {
    for method in PLUGIN_CALLS {
        let core = core.clone();
        registry.call(method, move |call| {
            let core = core.clone();
            async move {
                let mut args = call.args.0.clone();
                allowed_path(&core, &call, &mut args).await?;
                let credentials = core.credentials();
                plugin_handler(&core.plugins, &*credentials, &call.method, args).await.unwrap_or_else(|| Err(unsupported()))
            }
        });
    }
    for method in HOOK_CALLS {
        let core = core.clone();
        registry.call(method, move |call| {
            let core = core.clone();
            async move { core.hooks.call(&call.method, &call.args.0).await }
        });
    }

    // Skill upload.
    registry.call("pickSkillUpload", |call| async move {
        let options = json!({"title": "Upload skill", "properties": ["openFile"], "filters": [{"name": "Skills", "extensions": ["md", "zip"]}]});
        match call.ws.host.choose_open(options).await?.and_then(|paths| paths.into_iter().next()) {
            Some(path) => picked_skill(&path).map(|picked| json!({"filename": picked.filename, "data": picked.data})),
            None => Ok(Value::Null),
        }
    });
    registry.work("skills.upload", |call| {
        let file = call.args.at(0);
        let bots = install_bots(&bots_value(&call.ws), file.at("bots"))?;
        let mut upload = file.as_object().cloned().unwrap_or_default();
        upload.insert("bots".into(), bots);
        upload_skill(&*integrations(&call.ws)?, Some(&Value::Object(upload)))
    });

    // Packages of Pi run in its harness, which this host doesn't have. Those an earlier version installed stay in their
    // folder, for a workspace that moves back.
    registry.answer("piPackages.list", |_| Ok(json!([])));

    // The agent templates that the marketplaces offer: reads only.
    let own = core.clone();
    registry.call("agents.browse", move |call| {
        let core = own.clone();
        async move { core.plugins.catalog().agents(call.args.at(0)).await }
    });
    let own = core.clone();
    registry.call("agents.template", move |call| {
        let core = own.clone();
        async move {
            let template = core.plugins.catalog().agent_template(call.args.at(0)).await?;
            template_for_reader(&template, call.args.whole(1))?;
            Ok(template)
        }
    });
    registry.call("pickPluginFolder", |call| async move {
        let paths = call.ws.host.choose_open(json!({"title": "Choose a plugin folder", "properties": ["openDirectory"]})).await?;
        Ok(paths.and_then(|paths| paths.into_iter().next()).map_or(Value::Null, |path| json!(path.to_string_lossy())))
    });

    // The skills themselves, which the integrations keep.
    registry.answer("skills", |call| {
        let integrations = integrations(&call.ws)?;
        let mut shown = Map::new();
        shown.insert("skills".into(), Value::Array(integrations.skills()));
        if let Some(folders) = integrations.folders().as_object() {
            shown.extend(folders.clone());
        }
        Ok(Value::Object(shown))
    });
    registry.answer("readSkill", |call| integrations(&call.ws)?.read_skill(call.args.at(0)));
    registry.answer("saveSkill", |call| {
        let data = call.args.at(0);
        if !bk_base::json::truthy(data.at("original")) {
            install_bots(&bots_value(&call.ws), data.at("bots"))?;
        }
        integrations(&call.ws)?.save_skill(data)
    });
    registry.answer("removeSkill", |call| integrations(&call.ws)?.remove_skill(call.args.at(0)));
    registry.answer("setSkillEnabled", |call| integrations(&call.ws)?.set_skill_enabled(call.args.at(0), call.args.at(1) == &Value::Bool(true)));
    registry.answer("removeSkillFolder", |call| integrations(&call.ws)?.remove_folder(call.args.at(0)));
    registry.answer("skills.readScript", |call| integrations(&call.ws)?.read_script_command(call.args.at(0)));
    let own = core.clone();
    registry.call("skills.saveScript", move |call| {
        let core = own.clone();
        async move {
            // A name that a model provider's own command has can never run: it is refused here, not later.
            let data = call.args.at(0);
            let name = if data.at("name").is_null() { String::new() } else { bk_base::js::string(data.at("name")) };
            core.extras().assert_script_name(&call.ws, &name, data.at("original").as_str()).await?;
            integrations(&call.ws)?.save_script_command(&if data.is_null() { json!({}) } else { data.clone() })
        }
    });
    let own = core.clone();
    registry.call("addSkillFolder", move |call| {
        let core = own.clone();
        async move {
            let options = json!({"title": "Add a skill, a folder of skills or a plugin", "buttonLabel": "Add", "properties": ["openDirectory"]});
            match call.ws.host.choose_open(options).await?.and_then(|paths| paths.into_iter().next()) {
                Some(path) => add_folder_or_plugin(&core, &call.ws, &json!(path.to_string_lossy()), call.args.at(0)).await,
                None => Ok(Value::Null),
            }
        }
    });
    let own = core.clone();
    registry.call("addSkillFolderAt", move |call| {
        let core = own.clone();
        async move {
            let path = core.extras().allowed_folder(call.args.text(0).unwrap_or_default()).await?;
            add_folder_or_plugin(&core, &call.ws, &json!(path), call.args.at(1)).await
        }
    });
    registry.answer("revealSkill", |call| {
        let name = call.args.at(0);
        let skills = integrations(&call.ws)?.skills();
        let Some(skill) = skills.iter().find(|skill| skill.at("name") == name) else { return Err(Error::new("This skill no longer exists.")) };
        call.ws.host.show_in_folder(&std::path::Path::new(skill.text("path").unwrap_or_default()).join("SKILL.md").to_string_lossy())?;
        Ok(Value::Null)
    });

    // What the apps are shown: the installed plugins, and a number that says when the hooks changed.
    let own = core.clone();
    registry.show("plugins", &["plugins"], move |_, state| Value::Array(own.plugins.list_with(|| linked_in(state))));
    let own = core.clone();
    registry.show("hooks", &["hooks"], move |_, _| json!({"revision": own.hooks.revision(), "count": own.hooks.list().len()}));
}

/// The plugin folders that an earlier version linked live, from the skill settings.
fn linked_in(state: &State) -> Vec<LinkedFolder> {
    let links = state.key("skills").at("plugins").as_array();
    links.into_iter().flatten().filter_map(|link| Some(LinkedFolder { id: link.text("id")?.to_owned(), path: link.text("path")?.to_owned() })).collect()
}
