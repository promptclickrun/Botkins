//! The keeper as a part of the host: what it is when the host starts, the call it answers, and the folders that bots linked before this page existed.
//!
//! Follows the constructor of `Integrations` (the shape of `state.skills`, `adoptBotSources`) and `setBotIntegrations` of the `handlers` table of
//! `runtime.mjs`. The rest of the calls about skills are answered by `bk-plugins`, which asks the keeper for them.

use std::sync::Arc;

use bk_base::{Json, JsonMut, Result, Value, js, json};
use bk_core::{Feature, Registry, Workspace};
use bk_plugins::feature::services::Integrations;
use bk_state::State;

use crate::{
    keeper::{Options, SkillKeeper},
    shared::add_folder,
    sheet::{Sheet, list_of, normalized},
};

/// What reading a file of tool servers gives: the servers it names, each with its fields, or why it could not be read.
type ServerFile = Result<Vec<(String, bk_base::Map)>>;

/// Puts the keeper in the host: it is the `Integrations` of the plugins' feature and the `Skills` of learning, hears of the state being opened, and
/// answers `setBotIntegrations`. Call it before the host starts, and give the same keeper to whoever builds the bots' `Neighbours` and learning's `Links`.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, options: Options) -> Arc<SkillKeeper> {
    let keeper = SkillKeeper::new(ws, options);
    ws.services.put::<SkillKeeper>(keeper.clone());
    ws.services.put::<dyn Integrations>(keeper.clone());
    ws.services.put::<dyn bk_learning::links::Skills>(keeper.clone());
    ws.add_feature(keeper.clone());
    let own = keeper.clone();
    registry.answer("setBotIntegrations", move |call| {
        own.set_bot_integrations(call.args.at(0), call.args.at(1))?;
        Ok(Value::Null)
    });
    keeper
}

impl Feature for SkillKeeper {
    /// `state.skills` is kept in one shape, whatever an earlier version wrote.
    fn migrate(&self, state: &mut State) {
        let kept = normalized(state.key("skills"));
        if js::stringify(&kept) != js::stringify(state.key("skills")) {
            *state.key_mut("skills") = kept;
        }
    }

    fn start(&self, _ws: &Arc<Workspace>) {
        self.adopt_bot_sources();
        // What turns ask of the disk is looked at now, on a thread of its own, so the first turn has it.
        self.look_later();
    }
}

impl SkillKeeper {
    /// Before the page of skills existed each bot listed its own skill folders, plugins and MCP files. Keeps existing access on upgrade: a skill
    /// folder and a plugin folder are linked, a file of MCP servers is read, and the bot's list goes. New bots use `initialize_bots` instead.
    pub fn adopt_bot_sources(&self) {
        let Ok(ws) = self.workspace() else { return };
        let listed: Vec<(String, Vec<Value>)> = ws
            .read()
            .bots()
            .iter()
            .filter_map(|bot| bot.extra.get("sources").and_then(Value::as_array).map(|sources| (bot.id.clone(), sources.clone())))
            .collect();
        if listed.is_empty() {
            return;
        }
        // A file of servers needs the tool servers' vault. Without them the bots that name one keep their list, for a start that has them.
        let servers_there = self.mcp.is_some();
        let listed: Vec<_> =
            listed.into_iter().filter(|(_, sources)| servers_there || !sources.iter().any(|source| source.text("kind") == Some("mcp"))).collect();
        let mut servers: Vec<(String, ServerFile)> = Vec::new();
        for (_, sources) in &listed {
            for source in sources {
                let (Some("mcp"), Some(path)) = (source.text("kind"), source.text("path").filter(|path| std::path::Path::new(path).is_absolute())) else {
                    continue;
                };
                servers.push((path.to_owned(), self.read_server_file(path)));
            }
        }
        let mut state = ws.write();
        let mut sheet = Sheet::of(&state);
        let base = sheet.doc.clone();
        let mut found = servers.into_iter();
        let mut added_servers: Vec<Value> = Vec::new();
        for (_, sources) in &listed {
            for source in sources {
                let (kind, path) = (source.text("kind"), source.text("path"));
                let Some(path) = path.filter(|path| std::path::Path::new(path).is_absolute()) else { continue };
                let named = std::path::Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
                let outcome: Result<()> = match kind {
                    Some("skills") => add_folder(sheet.skills().fields().entry("folders").or_insert_with(|| json!([])), path).map(|_| ()),
                    // (No session reads this list any more. Plugins adopt each one as an installed plugin, switched off.)
                    Some("plugin") => add_folder(sheet.skills().fields().entry("plugins").or_insert_with(|| json!([])), path).map(|_| ()),
                    Some("mcp") => found.next().map_or(Ok(()), |(_, read)| {
                        for (id, mut server) in read? {
                            let existing = state.key("mcpServers").as_array().map_or(0, Vec::len) + added_servers.len();
                            let taken = |list: &[Value]| list.iter().any(|held| held.text("name") == server.text("name"));
                            if !taken(state.key("mcpServers").as_array().map_or(&[], Vec::as_slice))
                                && !taken(&added_servers)
                                && existing < bk_mcp::servers::MAX_SERVERS
                            {
                                let mut stored = bk_base::Map::new();
                                stored.insert("id".into(), id.into());
                                stored.append(&mut server);
                                added_servers.push(Value::Object(stored));
                            }
                        }
                        Ok(())
                    }),
                    _ => Ok(()),
                };
                if let Err(error) = outcome {
                    tracing::error!("Bot source {named}: {error}");
                }
            }
        }
        sheet.commit(&base, &mut state);
        if !added_servers.is_empty() {
            list_of(state.key_mut("mcpServers")).extend(added_servers);
        }
        for (id, _) in &listed {
            if let Some(bot) = state.bot_mut(id) {
                bot.extra.shift_remove("sources");
            }
        }
    }

    /// The servers of an MCP file: their ids, and the servers with their secrets in the vault.
    fn read_server_file(&self, path: &str) -> Result<Vec<(String, bk_base::Map)>> {
        let mcp = self.mcp.as_ref().ok_or_else(bk_plugins::feature::services::unsupported)?;
        let source = crate::disk::read_text(std::path::Path::new(path))?;
        let base = std::path::Path::new(path).parent();
        let mut seal = |id: &str, name: &str, value: &str, key: &str, kind: &str| mcp.seal(id, name, value, key, kind);
        let parsed = bk_mcp::servers::parse_servers(&Value::String(source), base, &mut seal)?;
        Ok(parsed.into_iter().map(|parsed| (parsed.id, parsed.server)).collect())
    }
}
