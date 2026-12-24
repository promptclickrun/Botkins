//! The `/` menu of a Botkins session: what its connected MCP servers list, what it falls back to, and what
//! the Botkins session adds to the base menu (`inventory` of the JavaScript provider and the engine's base).

mod support;

use bk_proto::session::call;
use serde_json::{Value, json};
use support::*;

async fn rig_with_servers() -> Rig {
    let rig = Rig::new().await;
    rig.fake.answer("/api/mcp", json!({"data": [{"name": "git", "status": {"status": "connected"}}, {"name": "mail", "status": {"status": "needs_auth"}}, {"name": "web", "status": {"status": "connected"}}]}));
    let mut spec = rig.spec("menu");
    for name in ["git", "mail", "web"] {
        spec.mcp_servers.insert(name.into(), json!({"type": "stdio", "command": format!("{name}-mcp"), "args": []}));
    }
    spec.plugin_commands = Some(vec![
        json!({"key": "deploy", "name": "deploy", "description": "Ship it", "hint": "[where]"}),
        json!({"key": "plan", "name": "plan", "description": "taken by the plan command"}),
        json!({"key": "models", "name": "models", "description": "taken by the model command"}),
        json!({"key": "quiet", "name": "quiet", "description": "Only by hand", "manual": true}),
    ]);
    rig.open_spec(spec).await;
    // A step that named a tool of a server: `git_status` is the tool `status` of `git`.
    let mut steps = vec![Step::Sleep(30), Step::Delivered, Step::Event("session.execution.started", json!({}))];
    steps.push(Step::Event("session.tool.input.started", json!({"id": "c1", "name": "git_status"})));
    steps.push(Step::Event("session.tool.input.started", json!({"id": "c2", "name": "mail_send"})));
    steps.extend(text("Done."));
    steps.push(Step::Event("session.execution.succeeded", json!({})));
    rig.fake.script(steps);
    rig.send("menu", "t", "go").await.expect("a reply");
    rig
}

fn tools_of(menu: &Value, source: &str) -> Vec<(String, String)> {
    menu["choices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|choice| choice["kind"] == "Tool" && choice["source"] == source)
        .map(|choice| (choice["name"].as_str().unwrap_or_default().to_owned(), choice["description"].as_str().unwrap_or_default().to_owned()))
        .collect()
}

#[tokio::test]
async fn a_connected_server_lists_its_own_tools_and_the_others_what_their_steps_named() {
    let rig = rig_with_servers().await;
    rig.workspace
        .server_tools
        .lock()
        .expect("lock")
        .insert("git".into(), vec![json!({"name": "status", "description": "Show status\nmore"}), json!({"name": "log"}), json!({"description": "no name"})]);
    let menu = rig.call(call::INVENTORY, json!({"sessionId": "menu"})).await.expect("a menu");
    assert_eq!(tools_of(&menu, "git"), [("log".into(), "".into()), ("status".into(), "Show status".into())]);
    // The server that needs a sign-in is not connected: only what a step named.
    assert_eq!(tools_of(&menu, "mail"), [("send".into(), "".into())]);
    // A connected server that can't be listed falls back to what was seen (none for it).
    assert!(tools_of(&menu, "web").is_empty());
    let servers: Vec<(&str, &str)> = menu["servers"]
        .as_array()
        .expect("servers")
        .iter()
        .map(|s| (s["name"].as_str().unwrap_or_default(), s["status"].as_str().unwrap_or_default()))
        .collect();
    assert_eq!(servers, [("git", "connected"), ("mail", "needs-auth"), ("web", "connected")]);
}

#[tokio::test]
async fn a_typed_commands_lookup_never_waits_on_a_server() {
    let rig = rig_with_servers().await;
    rig.workspace.server_tools.lock().expect("lock").insert("git".into(), vec![json!({"name": "log"})]);
    let menu = rig.call(call::INVENTORY, json!({"sessionId": "menu", "tools": false})).await.expect("a menu");
    assert_eq!(tools_of(&menu, "git"), [("status".into(), "".into())]);
}

#[tokio::test]
async fn the_botkins_session_adds_goal_plan_and_the_plugins_commands_that_nothing_else_has_taken() {
    let rig = rig_with_servers().await;
    let menu = rig.call(call::INVENTORY, json!({"sessionId": "menu"})).await.expect("a menu");
    let choices = menu["choices"].as_array().expect("choices");
    let find = |name: &str| choices.iter().filter(|choice| choice["name"] == name).collect::<Vec<_>>();
    let goal = find("goal");
    assert_eq!(goal.len(), 1);
    assert_eq!((goal[0]["duringTurn"].clone(), goal[0]["hint"].clone()), (json!(true), json!("[objective | pause | resume | stop]")));
    let plan = find("plan");
    assert_eq!(plan.len(), 1);
    assert_eq!((plan[0]["duringTurn"].clone(), plan[0]["description"].clone()), (json!(false), json!("Draft a plan before making changes.")));
    let deploy = find("deploy");
    assert_eq!(deploy.len(), 1);
    assert_eq!(deploy[0]["source"], "plugin");
    assert_eq!(deploy[0]["hint"], "[where]");
    assert_eq!(deploy[0]["command"], "deploy");
    assert!(find("models").is_empty());
    // The one by hand is there for a person's chat.
    assert_eq!(find("quiet").len(), 1);
    // Plugins that may no longer run leave the menu without their commands.
    *rig.workspace.plugins.lock().expect("lock") = false;
    let menu = rig.call(call::INVENTORY, json!({"sessionId": "menu"})).await.expect("a menu");
    assert!(menu["choices"].as_array().expect("choices").iter().all(|choice| choice["name"] != "deploy"));
}
