//! The providers that answer on a key (OpenRouter, Azure Foundry, an OpenAI endpoint): their settings, their key in the
//! vault, and what is said when something is missing. Ported from desktop/test/keyed-providers.test.mjs and providers-keyed.test.mjs.
mod common;

use common::world::World;
use serde_json::{Value, json};

const KEY: &str = "sk-or-v1-0123456789abcdef-made-up-key";

async fn entry(world: &World, id: &str) -> Value {
    let list = world.call("providers", vec![json!(true)]).await.expect("the providers");
    list.as_array().and_then(|list| list.iter().find(|entry| entry["id"] == id)).cloned().expect("the provider")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pasted_key_goes_to_the_vault_only_and_signing_out_keeps_the_settings() {
    let world = World::new(&["openrouter", "foundry", "openai-api", "codex"]);
    // Without a key the provider says what is missing and holds no key.
    let first = entry(&world, "openrouter").await;
    assert_eq!(first["connected"], false);
    assert_eq!(first["keyed"]["hasKey"], false);
    assert!(first["message"].as_str().is_some_and(|message| message.contains("sk-or-")));
    // A wrong key is refused with the reason, and nothing is kept.
    let wrong = world.call("providerUseToken", vec![json!("openrouter"), json!("sk-wrong")]).await.expect_err("refused");
    assert!(wrong.message().contains("start with sk-or-"), "{}", wrong.message());
    assert!(world.safe.kept.lock().is_empty());
    // A key with spaces is not a key.
    let spaced = world.call("providerUseToken", vec![json!("foundry"), json!("two words")]).await.expect_err("refused");
    assert_eq!(spaced.message(), "That isn't a token or key: it is one word with no spaces.");
    // The right key, with the white space a paste brings, is kept in the vault and shown nowhere.
    let done = world.call("providerUseToken", vec![json!("openrouter"), json!(format!(" {KEY}\n"))]).await.expect("the key is taken");
    assert_eq!(done, json!({"connected": true, "account": null, "plan": "API key"}));
    assert_eq!(world.safe.kept.lock().values().cloned().collect::<Vec<_>>(), [KEY]);
    let now = entry(&world, "openrouter").await;
    assert_eq!(now["connected"], true);
    assert_eq!(now["signOut"], true);
    assert_eq!(now["enabled"], true, "a first-time key switches the provider on");
    assert!(!now.to_string().contains(KEY), "the key is never in a status");
    // The host's other process is told the key, and only for a plan that has one.
    assert_eq!(world.plans.keys().get("openrouter").and_then(Value::as_str), Some(KEY));
    assert_eq!(world.plans.keys().len(), 1);
    // Foundry takes its key, says what else it needs, and stays off.
    let foundry = world.call("providerUseToken", vec![json!("foundry"), json!("azure-key")]).await.expect("the key is taken");
    assert_eq!(foundry["connected"], false);
    assert!(foundry["needs"].as_str().is_some_and(|needs| needs.contains("endpoint")), "{foundry}");
    assert_eq!(entry(&world, "foundry").await["enabled"], false);
    assert!(world.plans.keys().get("foundry").is_none(), "a plan that isn't complete gives no key");
    // A provider with a key has no sign-in page.
    let page = world.call("providerSignInStart", vec![json!("foundry")]).await.expect_err("no page");
    assert!(page.message().contains("no sign-in page: it takes a key"), "{}", page.message());
    // Settings keep their own file and replace as a whole; a provider that has none says so.
    let set = world
        .call("providerConfigure", vec![json!("foundry"), json!({"endpoint": "https://n.openai.azure.com", "models": [{"id": "a"}]})])
        .await
        .expect("configured");
    assert_eq!(set["connected"], true);
    assert_eq!(set["keyed"]["config"], json!({"endpoint": "https://n.openai.azure.com/openai/v1", "models": [{"id": "a"}]}));
    assert!(world.dir.path().join("data/keyed/foundry.json").exists());
    let none = world.call("providerConfigure", vec![json!("codex"), json!({})]).await.expect_err("no settings");
    assert_eq!(none.message(), "ChatGPT has no settings.");
    // Nothing of a key is in a file of the plans.
    for file in std::fs::read_dir(world.dir.path().join("data/keyed")).expect("the folder") {
        let text = std::fs::read_to_string(file.expect("a file").path()).expect("text");
        assert!(!text.contains(KEY) && !text.contains("azure-key"));
    }
    // Signing out removes the key and keeps the settings.
    world.call("signOut", vec![json!("foundry")]).await.expect("signed out");
    let out = entry(&world, "foundry").await;
    assert_eq!(out["keyed"]["hasKey"], false);
    assert_eq!(out["keyed"]["config"]["models"].as_array().map(Vec::len), Some(1));
    assert!(world.plans.keys().get("foundry").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn each_provider_takes_only_its_own_settings() {
    let world = World::new(&["openrouter", "foundry", "openai-api"]);
    let refused = |id: &str, config: Value| {
        let (world, id) = (&world, id.to_owned());
        async move { world.call("providerConfigure", vec![json!(id), config]).await.expect_err("refused").message().to_owned() }
    };
    assert!(refused("openrouter", json!({"baseUrl": "https://x.example"})).await.contains("doesn't take \"baseUrl\""));
    assert!(refused("foundry", json!({"api": "responses"})).await.contains("doesn't take \"api\""));
    assert!(refused("openai-api", json!({"apiVersion": "1"})).await.contains("doesn't take \"apiVersion\""));
    assert!(refused("foundry", json!({"endpoint": "http://bad"})).await.contains("https"));
    // A refused setting changes nothing.
    assert_eq!(entry(&world, "foundry").await["keyed"]["config"], json!({"models": []}));
    // An endpoint of any of the Azure host forms is kept as <origin>/openai/v1.
    for host in ["https://n.openai.azure.com", "https://n.cognitiveservices.azure.com/openai/v1/", "https://n.services.ai.azure.com"] {
        let set = world.call("providerConfigure", vec![json!("foundry"), json!({"endpoint": host})]).await.expect("configured");
        let kept = set["keyed"]["config"]["endpoint"].as_str().expect("an endpoint").to_owned();
        assert!(kept.starts_with("https://n.") && kept.ends_with("/openai/v1"), "{host} became {kept}");
    }
    // An OpenAI endpoint: https anywhere, http only for this computer.
    let local = world.call("providerConfigure", vec![json!("openai-api"), json!({"baseUrl": "http://localhost:11434/v1"})]).await.expect("local is fine");
    assert_eq!(local["keyed"]["needs"], Value::Null, "a local server needs no key");
    assert_eq!(local["connected"], true);
    let remote = refused("openai-api", json!({"baseUrl": "http://api.example.com/v1"})).await;
    assert!(remote.to_lowercase().contains("http"), "{remote}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_switched_off_provider_still_shows_its_settings_and_the_flag_is_kept() {
    let world = World::new(&["openrouter", "foundry"]);
    world.call("setProviderEnabled", vec![json!("openrouter"), json!(true)]).await.expect("on");
    // The last provider that is on can't be switched off.
    let last = world.call("setProviderEnabled", vec![json!("openrouter"), json!(false)]).await.expect_err("kept on");
    assert_eq!(last.message(), "Keep at least one model provider on.");
    world.call("setProviderEnabled", vec![json!("foundry"), json!(true)]).await.expect("on");
    assert_eq!(
        world.ws.read().settings().get("providers").and_then(|providers| providers.get("openrouter")).and_then(|each| each.get("enabled")),
        Some(&json!(true))
    );
    world.call("setProviderEnabled", vec![json!("openrouter"), json!(false)]).await.expect("off");
    assert_eq!(entry(&world, "openrouter").await["enabled"], false);
    assert!(entry(&world, "openrouter").await["keyed"].is_object());
}

#[tokio::test(flavor = "multi_thread")]
async fn held_settings_say_what_is_switched_on_as_the_workspace_does() {
    let world = World::new(&["openrouter", "foundry"]);
    let providers = world.plans.providers();
    let on = json!({"providers": {"openrouter": {"enabled": true}, "foundry": {"enabled": false}}});
    assert!(providers.is_enabled_in(&on, "openrouter"));
    assert!(!providers.is_enabled_in(&on, "foundry"));
    // Nothing said: the provider's own default.
    let nothing = json!({});
    assert!(!providers.is_enabled_in(&nothing, "openrouter"), "a key provider is off until it is switched on");
    assert!(!providers.is_enabled_in(&on, "no-such-provider"));
    // The same answer as the one the workspace gives for the settings it holds.
    world.call("setProviderEnabled", vec![json!("openrouter"), json!(true)]).await.expect("on");
    let held = world.ws.read().settings().clone();
    for id in ["openrouter", "foundry"] {
        let provider = providers.require(id).expect("a provider").clone();
        assert_eq!(providers.is_enabled_in(&held, id), providers.is_enabled(provider.as_ref()), "{id}");
    }
}
