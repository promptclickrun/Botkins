//! What a bot is told about its team and subagents, and the tools it gets with them, held to what the
//! JavaScript host says (tests/golden/briefs.json).

mod common;

use bk_base::{Json, Value, json};
use bk_core::{Begin, Tool, Turn};
use bk_state::{Doc, Run};
use bk_teamwork::{Hub, port::Ports, teamwork::helper_note};

use common::{golden, load, workspace};

fn shape(tools: Vec<Tool>) -> Value {
    Value::Array(tools.into_iter().map(|tool| json!({"name": tool.name, "description": tool.description, "parameters": tool.parameters})).collect())
}

#[test]
fn the_team_brief_and_tools_match_the_reviewed_contract() {
    let golden = golden("briefs.json");
    assert_eq!(helper_note(), golden.text("note").unwrap_or_default());
    assert!(golden.list("cases").len() >= 5);
    for case in golden.list("cases") {
        let name = case.text("name").unwrap_or_default();
        let dir = tempfile::tempdir().expect("a folder");
        let ws = workspace(dir.path());
        load(&ws, case.at("input"));
        let hub = Hub::new(Ports::default());
        let (chat_id, bot_id) = (case.text("chat").unwrap_or_default(), case.text("bot").unwrap_or_default());
        let turn = Turn::new(&ws, Begin { chat_id: chat_id.into(), run_id: "r".into(), bot_id: bot_id.into(), ..Begin::default() });
        let (chat, bot, run) = {
            let state = ws.read();
            let run = state.run("r").cloned().unwrap_or_else(|| Run::from_map(Default::default()));
            (state.chat(chat_id).cloned().expect("the chat"), state.bot(bot_id).cloned().expect("the bot"), run)
        };
        let state = ws.read();
        assert_eq!(hub.brief(&ws, &state, &bot, &chat), case.text("brief").unwrap_or_default(), "the team brief: {name}");
        assert_eq!(hub.subagent_brief(&state, Some(&chat), Some(&run)), case.text("subagentBrief").unwrap_or_default(), "the subagents brief: {name}");
        drop(state);
        assert_eq!(shape(hub.teamwork_tools(&ws, &turn, false)), *case.at("tools"), "teamwork tools: {name}");
        assert_eq!(shape(hub.subagent_tools(&ws, &turn)), *case.at("subagentTools"), "subagent tools: {name}");
    }
}
