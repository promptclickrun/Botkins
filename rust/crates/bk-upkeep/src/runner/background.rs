//! The turn a pass with tools runs in: a background turn of the bot in its routine chat or its Main chat, with the tools of its
//! policy that a person's absence allows (`ws.backgroundTurn`, `ws.backgroundSession` and `prepareUpkeepTools`).
//!
//! The same tools are listed as in an unattended turn of the bot: what a policy sets to "always" or "deferred", from the
//! features that give tools and from the MCP servers that may be read in the background.

use std::sync::Arc;

use bk_base::{Map, Result, Value, json, refuse};
use bk_core::{
    Begin, PluginSession, Sender, Tool, Turn, Workspace,
    rules::{self, main_chat},
};
use bk_state::{Doc, Run};

use super::Upkeep;
use crate::passes::Ctx;

/// What a pass with tools is given beside its question.
pub(crate) struct Background {
    pub turn: Arc<Turn>,
    pub tools: Vec<Tool>,
    /// What the session is told besides the question: the servers the harness connects to, and how freely it acts.
    pub session: Map,
    /// The line that tells the model which tools it can look for.
    pub deferred_line: String,
    /// What keeps the turn counted as work that goes on.
    live: Option<Box<dyn Send + Sync>>,
}

impl Background {
    /// The turn ends with the question: nothing of it waits on, and nothing it asked stays open.
    pub fn close(self) {
        self.turn.cancel.cancel();
        drop(self.live);
    }
}

fn listed(setting: &str) -> bool {
    matches!(setting, "always" | "deferred")
}

impl Upkeep {
    /// A background turn for the pass, with its tools: `extras` first (what the pass gives itself), then what the bot may use.
    pub(crate) async fn background_turn(&self, ws: &Arc<Workspace>, ctx: &Ctx, run_id: &str, extras: Vec<Tool>) -> Result<Background> {
        let Some(bot_id) = ctx.bot_id.as_deref() else { refuse!("A pass with tools belongs to a bot.") };
        let (chat, approval) = {
            let state = ws.read();
            let Some(bot) = state.bot(bot_id) else { refuse!("Unknown bot: {bot_id}") };
            let person = bot.created_by.clone().filter(|by| !by.is_empty()).unwrap_or_else(|| "owner".to_owned());
            let routine = self
                .links
                .proactive
                .routine_chat(&state, bot_id, &person)
                .and_then(|id| state.chat(&id))
                .filter(|chat| chat.bot_id == bot_id && chat.person() == person && !chat.is_archived());
            let Some(chat) = routine.or_else(|| main_chat(&state, bot_id, &person)).cloned() else { refuse!("The bot has no chat to work in.") };
            let approval = rules::approval(&state, &chat, &Sender::default(), |chat| ws.channels().tool_profile(chat));
            (chat, approval)
        };
        let run = Run::from_map(
            json!({"id": run_id, "chatId": chat.id.as_str(), "botId": bot_id, "upkeep": ctx.pass_id.as_str(), "scheduleId": run_id, "noViews": true})
                .as_object()
                .cloned()
                .unwrap_or_default(),
        );
        let turn = Turn::new(
            ws,
            Begin {
                chat_id: chat.id.clone(),
                run_id: run_id.to_owned(),
                bot_id: bot_id.to_owned(),
                child_id: Some(run_id.to_owned()),
                view: Some(chat.clone()),
                own_run: Some(run),
                cancel: Some(ctx.cancel.clone()),
                ..Begin::default()
            },
        );
        // Before its tools are asked for: they look whether the turn goes on.
        let live = ws.children().background(ws, &chat.id, &turn);

        // The chat's person's accounts only; a turn whose people may not use MCP gets none of the stored servers.
        let access = {
            let state = ws.read();
            ws.people(&state).access(&chat, &turn.sender)
        };
        let servers = if access.mcp { ws.servers().for_turn(ws, &turn, bot_id, &Map::new(), &PluginSession::default()).await? } else { Default::default() };
        let names: Vec<String> = extras.iter().map(|tool| tool.name.clone()).collect();
        let policy = ws.policy();
        // Asked before the state is taken: a source reads it to say which tools there are.
        let offered: Vec<Tool> = ws.registry().tool_sources().iter().flat_map(|source| source.tools(ws, &turn)).chain(servers.tools.iter().cloned()).collect();
        let (candidates, own) = {
            let state = ws.read();
            let mut seen: Vec<String> = Vec::new();
            let mut candidates: Vec<Tool> = Vec::new();
            for tool in offered {
                if names.contains(&tool.name) || seen.contains(&tool.name) || !listed(policy.of(ws, &state, &turn, bot_id, &tool.name, tool.family)) {
                    continue;
                }
                seen.push(tool.name.clone());
                candidates.push(tool);
            }
            let own: Vec<Tool> = extras.into_iter().filter(|tool| listed(policy.of(ws, &state, &turn, bot_id, &tool.name, tool.family))).collect();
            (candidates, own)
        };
        let prepared = policy.prepare(ws, &turn, bot_id, candidates, &servers, None);
        let mut tools = own;
        tools.extend(prepared.exposed);

        let mut session = Map::new();
        session.insert("approval".into(), approval.into());
        if !servers.direct.is_empty() {
            session.insert("mcpServers".into(), Value::Object(servers.direct.clone()));
        }
        Ok(Background { turn, tools, session, deferred_line: prepared.deferred_line, live })
    }
}

/// The tools of a bot for a pass of upkeep, as an unattended turn sees them (`prepareUpkeepTools`).
pub async fn prepare_upkeep_tools(upkeep: &Arc<Upkeep>, ctx: &Ctx, run_id: &str) -> Result<Vec<Tool>> {
    let ws = upkeep.workspace()?;
    let background = upkeep.background_turn(&ws, ctx, run_id, Vec::new()).await?;
    let tools = background.tools.clone();
    background.close();
    Ok(tools)
}
