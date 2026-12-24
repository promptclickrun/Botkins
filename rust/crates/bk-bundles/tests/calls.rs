//! The five `nodeConvert*` calls of `desktop/desktop/runtime.mjs` as the window makes them: what they answer, which
//! name a plan falls back to, and what they refuse.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_bundles::{Hooks, NoHooks};
use bk_core::Registry;
use bk_prefs::{feature::Setup, neighbours::Alone};
use common::{Wire, World, add_bot, add_routine, live_routines, open, put_memory, run};

struct Named;

impl Hooks for Named {
    fn computer_name(&self) -> String {
        "Studio Mac".into()
    }
}

fn plan(name: Option<&str>) -> Value {
    let mut input = json!({"botActions": [{"botId": "bot-a", "action": "move", "targetHostId": "tgt"}, {"botId": "bot-k", "action": "keep"}]});
    if let Some(name) = name {
        input["nodeName"] = json!(name);
    }
    input
}

#[test]
fn the_calls_answer_as_the_window_expects_and_only_the_app_falls_back_to_the_computers_name() {
    run(async {
        let (source, target) = (World::with_hooks("src", Arc::new(Named)), World::new("tgt"));
        source.link(&target);
        add_bot(&source, "bot-a", "Alpha");
        add_bot(&source, "bot-k", "Keeper");
        add_routine(&source, "bot-a", true);
        put_memory(&source, "bot-a", "- Remembers deploy scripts");

        let seen = source.call("nodeConvertInspect", vec![]).await.expect("an inventory");
        assert_eq!(seen.text("suggestedName"), Some("Studio Mac"));
        assert_eq!(seen.list("bots").len(), 2);
        assert_eq!(seen.list("targets").iter().filter_map(|host| host.text("serverId")).collect::<Vec<_>>(), ["tgt"]);
        assert_eq!(seen.at("nodeHost").at("listening"), &json!(false));

        // A plan that names no node takes the suggested name; an empty name is judged as it is.
        let planned = source.call("nodeConvertPlan", vec![plan(None)]).await.expect("a plan");
        assert_eq!(planned.text("nodeName"), Some("Studio Mac"), "{planned}");
        assert_eq!(planned.at("valid"), &json!(true), "{planned}");
        for input in [plan(Some("")), json!({"nodeName": null, "botActions": []})] {
            let refused = source.call("nodeConvertPlan", vec![input]).await.expect_err("no name");
            assert_eq!(refused.message(), "Give this node host a name.");
        }
        let refused = source.call("nodeConvertRun", vec![plan(Some(""))]).await.expect_err("no name");
        assert_eq!(refused.message(), "Give this node host a name.");
        assert!(source.has_bot("bot-a"));

        let result = source.call("nodeConvertRun", vec![plan(None)]).await.expect("a run");
        assert_eq!(result.at("job").text("status"), Some("completed"), "{result}");
        assert_eq!(result.at("job").text("nodeName"), Some("Studio Mac"));
        assert_eq!(result.at("nodeHost").at("listening"), &json!(false));
        assert!(!source.has_bot("bot-a") && source.has_bot("bot-k"));
        let moved = target.bot_ids()[0].clone();
        assert_eq!(live_routines(&target, &moved), 1);
        assert_eq!(target.read(&format!("memory/{moved}/MEMORY.md")).as_deref(), Some("- Remembers deploy scripts\n"));

        let status = source.call("nodeConvertStatus", vec![]).await.expect("a status");
        assert_eq!(status.text("name"), Some("Studio Mac"));
        assert_eq!(status.at("listening"), &json!(false));
        assert_eq!(status.list("jobs").len(), 1);
        assert_eq!(status.list("jobs")[0].text("status"), Some("completed"));

        // Undo takes the snapshot's id as a string or in an object.
        let snapshot = result.at("job").text("snapshotId").expect("a snapshot").to_owned();
        let undone = source.call("nodeConvertUndo", vec![json!({"snapshotId": snapshot})]).await.expect("an undo");
        assert_eq!(undone.at("nodeHost").at("listening"), &json!(false), "{undone}");
        assert!(source.has_bot("bot-a"));
    });
}

/// The registry belongs to the workspace and holds these calls, so a call that held the workspace would keep it for good.
/// No node host here: `bk-node` keeps its own hold.
#[test]
fn the_move_holds_the_workspace_only_while_it_works() {
    run(async {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = open(&dir.path().join("data"));
        let mut registry = Registry::default();
        let prefs =
            bk_prefs::feature::install(&ws, &mut registry, Setup { neighbours: Arc::new(Alone), native_browser_default: false, link_looks: Value::Null });
        let _bundles = bk_bundles::install(&ws, &mut registry, Wire::new("alone"), Arc::new(NoHooks), prefs);
        ws.set_registry(registry);
        let held = Arc::downgrade(&ws);
        drop(ws);
        assert_eq!(held.strong_count(), 0);
    });
}
