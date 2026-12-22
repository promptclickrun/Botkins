//! The calls of the plans, through a workspace of their own on a made-up computer. Ported from
//! desktop/test/providers.test.mjs, providers-codex.test.mjs and provider-cli-ui.test.mjs.
mod common;

use bk_base::Json;
use common::world::{World, codex_script};
use serde_json::{Value, json};

fn find<'a>(list: &'a Value, id: &str) -> &'a Value {
    list.as_array().and_then(|list| list.iter().find(|entry| entry["id"] == id)).unwrap_or_else(|| panic!("no provider {id} in {list}"))
}

#[tokio::test(flavor = "multi_thread")]
async fn lists_every_provider_in_order_when_nothing_is_installed() {
    let world = World::new(&[]);
    let list = world.call("providers", vec![]).await.expect("the providers");
    let ids: Vec<&str> = list.as_array().expect("a list").iter().filter_map(|entry| entry["id"].as_str()).collect();
    assert_eq!(ids, ["copilot", "codex", "claude", "opencode", "openrouter", "foundry", "openai-api"]);
    for id in ["copilot", "codex", "claude"] {
        let entry = find(&list, id);
        assert_eq!(entry["installed"], false, "{id}");
        assert_eq!(entry["connected"], false, "{id}");
        assert!(entry["install"]["command"].is_string(), "{id} says how to install it");
    }
    assert_eq!(find(&list, "codex")["message"], "Install the Codex CLI to use your ChatGPT plan.");
    assert_eq!(find(&list, "claude")["message"], "Install Claude Code to use your Claude plan.");
    // A key provider needs no program, and is off until it has a key.
    assert_eq!(find(&list, "openrouter")["installed"], true);
    assert_eq!(find(&list, "openrouter")["enabled"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_codex_on_the_path_is_found_and_its_sign_in_read() {
    let world = World::new(&["codex"]);
    world.program(
        "codex",
        &codex_script(&[
            ("initialize", r#"{"userAgent":"botkins/0.1.2 (Mac OS)"}"#),
            ("account/read", r#"{"account":{"type":"chatgpt","email":"me@example.com","planType":"plus"},"requiresOpenaiAuth":true}"#),
        ]),
    );
    let list = world.call("providers", vec![]).await.expect("the providers");
    let codex = find(&list, "codex");
    assert_eq!(codex["installed"], true);
    assert_eq!(codex["connected"], true);
    assert_eq!(codex["plan"], "ChatGPT Plus");
    assert_eq!(codex["account"], "me@example.com");
    assert_eq!(codex["signOut"], true);
    assert!(codex.text("message").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_expired_sign_in_is_not_a_missing_installation() {
    let world = World::new(&["codex"]);
    world.program(
        "codex",
        &codex_script(&[("initialize", r#"{"userAgent":"botkins/0.1.2"}"#), ("account/read", r#"{"account":null,"requiresOpenaiAuth":true}"#)]),
    );
    let list = world.call("providers", vec![]).await.expect("the providers");
    let codex = find(&list, "codex");
    assert_eq!(codex["installed"], true);
    assert_eq!(codex["connected"], false);
    assert_eq!(codex["message"], "Sign in with your ChatGPT account.");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unknown_provider_is_refused_in_plain_words() {
    let world = World::new(&[]);
    let error = world.call("providerServices", vec![json!("nope")]).await.expect_err("refused");
    assert_eq!(error.message(), "Unknown model provider");
}

const SUBSCRIBED: &str =
    r#"{"loggedIn":true,"authMethod":"claude.ai","email":"me@example.com","apiProvider":"firstParty","subscriptionType":"max","planTier":"max_20x"}"#;

#[tokio::test(flavor = "multi_thread")]
async fn claude_code_gives_the_plan_its_models_and_its_limits() {
    let world = World::new(&["claude"]);
    let models = r#"{"models":[{"value":"default","displayName":"Default (recommended)","resolvedModel":"claude-opus-4-5","supportedEffortLevels":["low","high"],"description":"Best for hard work"},{"value":"opus","displayName":"Opus","resolvedModel":"claude-opus-4-5"},{"value":"sonnet","displayName":"Sonnet","resolvedModel":"claude-sonnet-4-5"}]}"#;
    let usage = r#"{"rate_limits":{"five_hour":{"utilization":25.5,"resets_at":"2099-01-01T00:00:00Z"},"seven_day":{"utilization":60,"resets_at":"2099-01-02T00:00:00Z"}}}"#;
    world.program("claude", &common::world::claude_script(SUBSCRIBED, models, usage));
    let list = world.call("providers", vec![]).await.expect("the providers");
    let claude = find(&list, "claude");
    assert_eq!(claude["installed"], true);
    assert_eq!(claude["connected"], true);
    assert_eq!(claude["plan"], "Claude Max 20x");
    assert_eq!(claude["account"], "me@example.com");
    assert_eq!(claude["version"], "2.1.0");
    // The models: one entry for each model Claude Code resolves to.
    let catalog = world.plans.models(true, Some(&json!("claude"))).await.expect("the models");
    let names: Vec<&str> = catalog.iter().filter_map(|model| model["name"].as_str()).collect();
    // After them are the ids that Botkins lists itself: the ones it came with, while GitHub can't be asked.
    assert_eq!(names, ["Claude Opus 4.5", "Claude Sonnet 4.5", "Claude Opus 5.6", "Claude Sonnet 5.6"]);
    // "default" is Claude Code's own pick: the model it stands for is listed once, marked.
    assert_eq!(catalog[0]["id"], "opus");
    assert_eq!(catalog[0]["recommended"], true);
    assert_eq!(catalog[0]["provider"], "claude");
    // The limits: only what Claude Code said, with the percent filled in both ways, and one marked primary.
    let usage = world.call("providerUsage", vec![json!({"refresh": true})]).await.expect("usage");
    let claude = usage.as_array().and_then(|list| list.iter().find(|entry| entry["provider"] == "claude")).expect("claude's usage");
    assert_eq!(claude["plan"], "Claude Max 20x");
    assert_eq!(claude["source"], "Claude Code");
    let limits = claude["limits"].as_array().expect("limits");
    assert_eq!(limits.iter().map(|limit| limit["id"].as_str().unwrap_or("")).collect::<Vec<_>>(), ["session", "weekly"]);
    assert_eq!(limits[0]["percentUsed"], 25.5);
    assert_eq!(limits[0]["percentRemaining"], 74.5);
    assert_eq!(limits[1]["primary"], true, "the weekly limit has the least left");
    // What was read is kept in a file of its own, for the moment the app opens again.
    assert!(world.dir.path().join("data/provider-usage.json").exists());
    // The plans' own answer for the gateway has the same limits.
    let answer = bk_core::Plans::usage(world.plans.as_ref(), &world.ws, "claude").await;
    assert_eq!(answer["limits"].as_array().map(Vec::len), Some(2));
}

#[tokio::test(flavor = "multi_thread")]
async fn claude_code_that_doesnt_say_whether_it_is_signed_in_is_a_problem_not_signed_out() {
    let world = World::new(&["claude"]);
    world.program(
        "claude",
        "case \"$1\" in --version) echo '2.1.0 (Claude Code)';; auth) echo 'unknown option';; *) echo '--print --output-format stream-json';; esac",
    );
    let list = world.call("providers", vec![]).await.expect("the providers");
    let claude = find(&list, "claude");
    assert_eq!(claude["connected"], false);
    assert_eq!(claude["error"], "Claude Code didn't say whether it is signed in. Update Claude Code and try again.");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_api_key_is_billed_by_use_and_has_no_plan_limits() {
    let world = World::new(&["claude"]);
    world.program("claude", &common::world::claude_script(r#"{"loggedIn":true,"authMethod":"api-key"}"#, "{}", "{}"));
    let usage = world.call("providerUsage", vec![json!({"refresh": true})]).await.expect("usage");
    let claude = usage.as_array().and_then(|list| list.iter().find(|entry| entry["provider"] == "claude")).expect("claude's usage");
    assert_eq!(claude["account"], "api-key");
    assert_eq!(claude["limits"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn codex_limits_credits_and_reset_credits_come_from_the_app_server() {
    let world = World::new(&["codex"]);
    world.program(
        "codex",
        &codex_script(&[
            ("initialize", r#"{"userAgent":"botkins/0.1.2"}"#),
            ("account/read", r#"{"account":{"type":"chatgpt","email":"me@example.com","planType":"pro"},"requiresOpenaiAuth":true}"#),
            (
                "account/rateLimits/read",
                r#"{"rateLimits":{"limitId":"codex","planType":"pro","primary":{"usedPercent":12,"windowDurationMins":300,"resetsAt":4102444800},"secondary":{"usedPercent":40,"windowDurationMins":10080,"resetsAt":4102444800},"credits":{"hasCredits":true,"unlimited":false,"balance":"10.5"}},"rateLimitResetCredits":{"availableCount":1,"credits":[{"id":"c1","resetType":"codexRateLimits","status":"available"}]}}"#,
            ),
        ]),
    );
    let usage = world.call("providerUsage", vec![json!({"refresh": true})]).await.expect("usage");
    let codex = usage.as_array().and_then(|list| list.iter().find(|entry| entry["provider"] == "codex")).expect("codex's usage");
    assert_eq!(codex["plan"], "ChatGPT Pro");
    let limits = codex["limits"].as_array().expect("limits");
    assert_eq!(limits.iter().map(|limit| limit["id"].as_str().unwrap_or("")).collect::<Vec<_>>(), ["session", "weekly"]);
    assert_eq!(limits[1]["primary"], true);
    assert_eq!(codex["credits"], json!({"label": "Credits", "amount": 10.5, "unit": "credits"}));
    assert_eq!(codex["resetCredits"]["availableCount"], 1);
    // Only Codex has banked resets, and only it is asked.
    let refused = world.call("consumeProviderResetCredit", vec![json!({"provider": "claude"})]).await.expect_err("refused");
    assert_eq!(refused.message(), "Choose a provider that supports banked resets.");
}

#[tokio::test(flavor = "multi_thread")]
async fn limits_a_turn_reported_are_kept_and_what_another_process_added_is_not_lost() {
    let world = World::new(&["claude"]);
    let file = world.dir.path().join("data/claude/model-limits.json");
    let claude = world.plans.claude();
    claude.note_limits(&json!({"claude-opus-4-5": {"contextWindow": 200000, "maxOutputTokens": 32000}, "ignored": "x"}));
    let first: Value = serde_json::from_str(&std::fs::read_to_string(&file).expect("kept")).expect("json");
    assert_eq!(first["claude-opus-4-5"], json!({"contextWindow": 200000, "maxOutput": 32000}));
    // The other process reports a model of its own; the file is written by it.
    let mut both = first.as_object().cloned().expect("an object");
    both.insert("claude-sonnet-4-5".into(), json!({"contextWindow": 1000000}));
    std::thread::sleep(std::time::Duration::from_millis(30));
    std::fs::write(&file, Value::Object(both).to_string()).expect("written by the other process");
    claude.note_limits(&json!({"claude-haiku-4-5": {"contextWindow": 100000}}));
    let kept: Value = serde_json::from_str(&std::fs::read_to_string(&file).expect("kept")).expect("json");
    let models: Vec<&str> = kept.as_object().expect("an object").keys().map(String::as_str).collect();
    assert_eq!(models, ["claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5"]);
    // Claude Code's environment has no variable of the host that started Botkins, and says who asks.
    let env = claude.env().await;
    assert_eq!(env.get("CLAUDE_CODE_ENTRYPOINT").map(String::as_str), Some("botkins"));
    assert!(!env.contains_key("CLAUDECODE"));
}

/// desktop/test/providers-claude.test.mjs: a refresh takes a newer list of ids and no bad one.
#[tokio::test(flavor = "multi_thread")]
async fn a_refresh_takes_a_newer_list_of_claude_ids_and_no_bad_one() {
    const LIST: &str = "https://raw.githubusercontent.com/promptclickrun/Botkins/main/desktop/desktop/providers/supplemental.json";
    let world = World::new(&["claude"]);
    let models = r#"{"models":[{"value":"default","resolvedModel":"claude-opus-5-5"},{"value":"opus","resolvedModel":"claude-opus-5-5"},{"value":"sonnet","resolvedModel":"claude-sonnet-5-5"}]}"#;
    world.program("claude", &common::world::claude_script(SUBSCRIBED, models, "{}"));
    let ids = async || -> Vec<String> {
        let catalog = world.plans.models(true, Some(&json!("claude"))).await.expect("the models");
        catalog.iter().filter_map(|model| model["id"].as_str().map(str::to_owned)).collect()
    };
    world.web.answer(LIST, 200, r#"{"version":1,"claude":["claude-opus-5-6","claude-opus-5-6","claude-opus-5-7","claude-opus-5-5"]}"#);
    let newer = ["opus", "sonnet", "claude-opus-5-6", "claude-opus-5-7"];
    assert_eq!(ids().await, newer);
    let long = "x".repeat(20_000);
    for (status, body) in [(503, ""), (200, "{"), (200, r#"{"version":1,"claude":["opus","--flag"]}"#), (200, r#"{"version":2,"claude":[]}"#), (200, &long)] {
        world.web.answer(LIST, status, body);
        assert_eq!(ids().await, newer, "{status} {body:.40}");
    }
    world.web.routes.lock().clear();
    assert_eq!(ids().await, newer, "offline");
    world.web.answer(LIST, 200, r#"{"version":1,"claude":[]}"#);
    assert_eq!(ids().await, ["opus", "sonnet"]);
    let asked = world.web.seen.lock();
    let asked = asked.iter().find(|request| request.url == LIST).expect("asked");
    assert!(asked.headers.is_empty() && asked.body.is_empty(), "nothing about the person goes with it");
}

/// An id that an alias stands for is listed once, as the alias, and no list is made of the ids alone.
#[test]
fn a_supplemental_id_never_doubles_a_claude_model_or_makes_a_list() {
    let listed = |value: &str, resolved: &str| json!({"value": value, "resolvedModel": resolved});
    let models = [
        listed("claude-opus-5-6", "claude-opus-5-6"),
        listed("default", "claude-opus-5-6"),
        listed("opus", "claude-opus-5-6"),
        listed("sonnet", "claude-sonnet-5-5"),
    ];
    let supplement = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-7"].map(str::to_owned);
    let reported = bk_models::ReportedLimits::new(None);
    let entries = bk_plans::providers::claude::claude_models(&models, &reported, &supplement);
    let ids: Vec<&str> = entries.iter().filter_map(|model| model["id"].as_str()).collect();
    assert_eq!(ids, ["opus", "sonnet", "claude-sonnet-5-6", "claude-opus-5-7"]);
    assert_eq!(entries[0]["recommended"], true);
    assert_eq!(
        entries[2],
        json!({"id": "claude-sonnet-5-6", "name": "Claude Sonnet 5.6", "provider": "claude", "efforts": [], "available": true, "supplemental": true,
            "description": "Supplemental listing. Account access unverified.", "tools": true})
    );
    assert!(bk_plans::providers::claude::claude_models(&[], &reported, &supplement).is_empty());
}
