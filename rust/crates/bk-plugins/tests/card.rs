//! `plugin-card.mjs` against what Node answers.

mod common;

use bk_base::{Json, Value, json};
use bk_plugins::card::{CardOptions, plugin_card, shown_cut};
use bk_plugins::util::sha256_hex;
use common::{expand_deep, golden, same};

/// A long line is kept as its length and the SHA-256 of its text.
fn line_kept(line: &str) -> Value {
    if bk_base::js::len(line) > 300 { Value::from(format!("@@{}:{}", bk_base::js::len(line), sha256_hex(line.as_bytes()))) } else { Value::from(line) }
}

fn undefined_or(value: &Value) -> Option<Value> {
    if value.get("undef").is_some() { None } else { Some(expand_deep(value)) }
}

#[test]
fn the_card_reads_as_node_writes_it() {
    let golden = golden("plugin-card");
    for case in golden.list("cards") {
        let plugin = if case.get("undef").is_some() { None } else { Some(expand_deep(case.at("plugin"))) };
        let options = case.at("options");
        let (bots, action, id) =
            (options.get("bots").and_then(undefined_or), options.get("action").and_then(undefined_or), options.get("id").and_then(undefined_or));
        let card = plugin_card(plugin.as_ref(), CardOptions { bots: bots.as_ref(), action: action.as_ref(), id: id.as_ref() });
        let lines: Vec<Value> = card.lines.iter().map(|line| line_kept(line)).collect();
        let shown = if lines.len() > 60 {
            let joined: Vec<&str> = lines.iter().map(|line| line.as_str().unwrap()).collect();
            let mut kept: Vec<Value> = lines[..20].to_vec();
            kept.extend_from_slice(&lines[lines.len() - 5..]);
            json!({ "lines": kept, "count": lines.len(), "sha": sha256_hex(joined.join("\n").as_bytes()), "whole": card.whole })
        } else {
            json!({ "lines": lines, "whole": card.whole })
        };
        same(&format!("card {}", bk_base::js::stringify(case.at("plugin")).chars().take(120).collect::<String>()), &json!({ "ok": shown }), case.at("out"));
    }
}

#[test]
fn free_text_is_cut_as_node_cuts_it() {
    let golden = golden("plugin-card");
    for case in golden.list("cut") {
        let value = undefined_or(case.at("value")).unwrap_or(Value::Null);
        let value = if case.at("value").get("undef").is_some() { Value::Null } else { value };
        let out = shown_cut(&value, case.at("limit").as_u64().unwrap() as usize, case.yes("mark"));
        same(&format!("cut {}", bk_base::js::stringify(case.at("value"))), &Value::from(out), case.at("out"));
    }
}
