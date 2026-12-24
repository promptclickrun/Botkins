//! The direct apps catalog (`mcp-catalog.mjs`): the table's shape, and adding an app to a real workspace's servers.

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_connects::mcp_catalog::{McpCatalog, catalog, command_line, public_entry};
use bk_core::{Headless, Opening, Registry, Workspace};
use bk_mcp::{
    credentials::Memory,
    feature::{Options, install_with},
    integrations::Integrations,
};
use regex::Regex;
use tokio_util::sync::CancellationToken;

const SECRET: &str = "sk-live-0123456789abcdef";

struct Setup {
    integrations: Arc<Integrations>,
    catalog: McpCatalog,
    _ws: Arc<Workspace>,
    dir: tempfile::TempDir,
}

fn setup() -> Setup {
    let dir = tempfile::tempdir().expect("a folder");
    let opening =
        Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let mut registry = Registry::default();
    let feature = install_with(&ws, &mut registry, Options { credentials: Some(Memory::new()), ..Options::default() });
    let nothing: bk_connects::mcp_catalog::Installer = Arc::new(|_| Box::pin(async { Err(bk_base::Error::new("no downloads in a test")) }));
    let catalog = McpCatalog::new(feature.integrations.clone(), dir.path(), nothing);
    Setup { integrations: feature.integrations.clone(), catalog, _ws: ws, dir }
}

fn entry(list: &Value, id: &str) -> Value {
    list.list("entries").iter().find(|entry| entry.text("id") == Some(id)).cloned().unwrap_or_default()
}

fn said(result: bk_base::Result<Value>) -> String {
    result.expect_err("refused").message().to_owned()
}

#[test]
fn the_entries_are_unique_well_formed_pinned_and_checked() {
    let ids: Vec<&str> = catalog().iter().filter_map(|entry| entry.text("id")).collect();
    let mut unique = ids.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(unique.len(), ids.len(), "unique ids");
    assert!(ids.len() >= 40);
    let id = Regex::new(r"^[a-z0-9][a-z0-9-]{0,47}$").expect("a pattern");
    let version = Regex::new(r"^\d+\.\d+\.\d+$").expect("a pattern");
    let package = Regex::new(r"^(@[a-z0-9-]+/)?[a-z0-9.-]+$").expect("a pattern");
    let date = Regex::new(r"^\d{4}-\d{2}-\d{2}$").expect("a pattern");
    for entry in catalog() {
        let name = entry.text("id").unwrap_or_default();
        assert!(id.is_match(name), "{name}");
        assert!(entry.text("description").is_some_and(|text| !text.is_empty() && text.encode_utf16().count() <= 120), "{name} has a one-line description");
        assert!(["http", "stdio", "program"].contains(&entry.text("transport").unwrap_or_default()), "{name} transport");
        assert!(["none", "oauth", "key", "mail"].contains(&entry.text("auth").unwrap_or_default()), "{name} auth");
        assert!(entry.text("docs").is_some_and(|docs| docs.starts_with("https://")), "{name} docs");
        assert!(date.is_match(entry.text("checked").unwrap_or_default()), "{name} check date");
        assert!(entry.text("verdict").is_some_and(|verdict| !verdict.is_empty()), "{name} records its check");
        match entry.text("transport") {
            Some("http") => {
                let url = url::Url::parse(entry.text("url").unwrap_or_default()).expect("an address");
                assert!(url.scheme() == "https" || (bk_base::json::truthy(entry.at("local")) && url.host_str() == Some("127.0.0.1")), "{name} address");
            }
            Some("stdio") => {
                assert!(version.is_match(entry.text("version").unwrap_or_default()), "{name} pins an exact version");
                assert!(package.is_match(entry.text("package").unwrap_or_default()), "{name} package");
                assert!(["MIT", "Apache-2.0"].contains(&entry.text("license").unwrap_or_default()), "{name} license");
                assert_eq!(command_line(entry), format!("npx -y {}@{}", entry.text("package").unwrap_or_default(), entry.text("version").unwrap_or_default()));
                assert!(entry.list("keys").iter().all(|key| key.has("env")), "{name} keys go in the environment");
            }
            _ => {}
        }
        if entry.text("auth") == Some("key") {
            assert!(!entry.list("keys").is_empty(), "{name} names its keys");
        }
        if entry.text("auth") == Some("oauth") {
            assert_eq!(entry.text("transport"), Some("http"), "{name} signs in on the web");
        }
    }
    let table = serde_json::to_string(catalog()).expect("JSON");
    assert!(!Regex::new("(?i)openbot|nightly-labs").expect("a pattern").is_match(&table));
}

#[test]
fn a_client_sees_labels_and_names_only() {
    let hidden = Regex::new(r#"Bearer|"header"|"prefix"|"value"|"secret""#).expect("a pattern");
    for entry in catalog() {
        let shown = public_entry(entry);
        for key in shown.list("keys") {
            let extra: Vec<&String> =
                key.as_object().into_iter().flat_map(|map| map.keys()).filter(|name| !["id", "label", "hint"].contains(&name.as_str())).collect();
            assert!(extra.is_empty(), "{:?}", entry.text("id"));
        }
        assert!(!hidden.is_match(&shown.to_string()), "{:?}", entry.text("id"));
    }
}

#[test]
fn an_app_with_no_sign_in_is_added_with_one_call_and_is_on() {
    let setup = setup();
    assert_eq!(entry(&setup.catalog.list("owner"), "deepwiki").at("added"), &json!(false));
    assert!(said(setup.catalog.add(&json!("deepwiki"), &json!({}), "owner")).contains("Choose at least one bot"));
    let added = setup.catalog.add(&json!("deepwiki"), &json!({ "bots": "all" }), "owner").expect("added");
    assert_eq!(added.text("next"), Some("done"));
    let id = added.text("serverId").unwrap_or_default().to_owned();
    let server = setup.integrations.server(&id).expect("a server");
    assert_eq!(server.text("name"), Some("deepwiki"));
    assert_eq!(server.text("type"), Some("http"));
    assert_eq!(server.text("url"), Some("https://mcp.deepwiki.com/mcp"));
    assert_eq!(server.at("enabled"), &json!(true));
    assert!(!server.has("oauth"));
    let shown = entry(&setup.catalog.list("owner"), "deepwiki");
    assert_eq!((shown.at("added"), shown.text("serverId"), shown.at("enabled")), (&json!(true), Some(id.as_str()), &json!(true)));
    // Adding it again changes nothing and makes no second server.
    let again = setup.catalog.add(&json!("deepwiki"), &json!({}), "owner").expect("again");
    assert_eq!(again.text("serverId"), Some(id.as_str()));
    assert_eq!(setup.integrations.servers().len(), 1);
}

#[test]
fn an_oauth_app_turns_on_the_browser_sign_in_and_says_one_comes_next() {
    let setup = setup();
    let added = setup.catalog.add(&json!("linear"), &json!({ "bots": "all" }), "owner").expect("added");
    assert_eq!(added.text("next"), Some("sign-in"));
    let server = setup.integrations.server(added.text("serverId").unwrap_or_default()).expect("a server");
    assert_eq!(server.at("oauth"), &json!({}));
    let shown = entry(&setup.catalog.list("owner"), "linear");
    assert_eq!((shown.at("added"), shown.at("signedIn")), (&json!(true), &json!(false)));

    // A server the person added by hand at the same address counts as the same app.
    let other = self::setup();
    let mine =
        other.integrations.save_server(&json!({ "name": "my-notion", "type": "http", "url": "https://mcp.notion.com/mcp/" }), "owner", None).expect("saved");
    assert_eq!(entry(&other.catalog.list("owner"), "notion").text("serverId"), Some(mine.as_str()));
    assert_eq!(other.catalog.add(&json!("notion"), &json!({}), "owner").expect("added").text("serverId"), Some(mine.as_str()));
    assert_eq!(other.integrations.server(&mine).expect("a server").at("oauth"), &json!({}), "sign-in is turned on for it");
}

#[test]
fn a_key_is_typed_once_kept_out_of_sight_and_replaced_by_configuring() {
    let setup = setup();
    assert_eq!(said(setup.catalog.add(&json!("render"), &json!({}), "owner")), "Enter the API key for Render.");
    let two_lines = said(setup.catalog.add(&json!("render"), &json!({ "keys": { "key": "two\nlines" } }), "owner"));
    assert!(!two_lines.contains("two"), "{two_lines}");
    assert!(said(setup.catalog.add(&json!("render"), &json!({ "keys": { "other": SECRET } }), "owner")).contains("doesn't take that field"));
    assert!(!said(setup.catalog.add(&json!("render"), &json!({ "keys": { "other": SECRET } }), "owner")).contains(SECRET));
    assert_eq!(setup.integrations.servers().len(), 0, "a refusal adds nothing");

    let added = setup.catalog.add(&json!("render"), &json!({ "keys": { "key": SECRET }, "bots": "all" }), "owner").expect("added");
    assert_eq!(added.text("next"), Some("done"));
    let id = added.text("serverId").unwrap_or_default().to_owned();
    assert!(!setup.integrations.server(&id).expect("a server").to_string().contains(SECRET), "the workspace keeps a vault reference");
    assert!(!setup.catalog.list("owner").to_string().contains(SECRET));
    assert!(!added.to_string().contains(SECRET));
    assert_eq!(entry(&setup.catalog.list("owner"), "render").at("keysSet"), &json!(true));
    // Configure without a key keeps it; with one, replaces it, and never makes a second server.
    setup.catalog.add(&json!("render"), &json!({}), "owner").expect("configured");
    setup.catalog.add(&json!("render"), &json!({ "keys": { "key": "sk-new-abcdef123456" } }), "owner").expect("replaced");
    assert_eq!(setup.integrations.servers().len(), 1);
    assert!(!setup.integrations.server(&id).expect("a server").to_string().contains("sk-new-abcdef123456"));
}

#[test]
fn a_program_is_added_only_with_the_yes_of_its_exact_command_line() {
    let setup = setup();
    let line = "npx -y @brave/brave-search-mcp-server@2.1.4";
    let brave = catalog().iter().find(|entry| entry.text("id") == Some("brave-search")).expect("an entry");
    assert_eq!(command_line(brave), line);
    let first = said(setup.catalog.add(&json!("brave-search"), &json!({ "keys": { "key": SECRET } }), "owner"));
    assert!(first.contains(line) && !first.contains(SECRET), "{first}");
    let wrong =
        said(setup.catalog.add(&json!("brave-search"), &json!({ "keys": { "key": SECRET }, "confirm": "npx -y @brave/brave-search-mcp-server" }), "owner"));
    assert!(wrong.contains("Confirm it") && !wrong.contains(SECRET), "{wrong}");
    assert_eq!(setup.integrations.servers().len(), 0, "nothing was added before the yes");
    let listed = entry(&setup.catalog.list("owner"), "brave-search");
    assert_eq!(listed.text("command"), Some(line));
    assert_eq!(listed.at("env"), &json!(["BRAVE_API_KEY"]));

    let added = setup.catalog.add(&json!("brave-search"), &json!({ "keys": { "key": SECRET }, "confirm": line, "bots": "all" }), "owner").expect("added");
    let server = setup.integrations.server(added.text("serverId").unwrap_or_default()).expect("a server");
    assert_eq!(
        (server.text("type"), server.text("command"), server.at("args")),
        (Some("stdio"), Some("npx"), &json!(["-y", "@brave/brave-search-mcp-server@2.1.4"]))
    );
    assert!(!server.to_string().contains(SECRET));
}

#[test]
fn moving_an_older_program_to_the_catalogs_version_needs_its_key_typed_again() {
    let setup = setup();
    let line = "npx -y @brave/brave-search-mcp-server@2.1.4";
    let old = json!(["-y", "@brave/brave-search-mcp-server@2.0.0"]);
    let id = setup
        .integrations
        .save_server(
            &json!({ "name": "brave-search", "type": "stdio", "enabled": true, "command": "npx", "args": old, "env": { "BRAVE_API_KEY": SECRET } }),
            "owner",
            None,
        )
        .expect("saved");
    let listed = entry(&setup.catalog.list("owner"), "brave-search");
    assert_eq!((listed.at("keysSet"), listed.at("commandChanged")), (&json!(true), &json!(true)));
    let refused = said(setup.catalog.add(&json!("brave-search"), &json!({ "confirm": line }), "owner"));
    assert!(refused.contains("Enter the API key for Brave Search again") && refused.contains("newer version") && !refused.contains(SECRET), "{refused}");
    assert_eq!(setup.integrations.server(&id).expect("a server").at("args"), &old, "nothing was changed");

    let fresh = "sk-fresh-0123456789abcdef";
    setup.catalog.add(&json!("brave-search"), &json!({ "confirm": line, "keys": { "key": fresh } }), "owner").expect("moved");
    assert_eq!(setup.integrations.server(&id).expect("a server").at("args"), &json!(["-y", "@brave/brave-search-mcp-server@2.1.4"]));
    assert!(!entry(&setup.catalog.list("owner"), "brave-search").has("commandChanged"));
    setup.catalog.add(&json!("brave-search"), &json!({ "confirm": line }), "owner").expect("configured without a key");
}

#[test]
fn an_unknown_app_and_a_bad_option_are_refused_with_a_sentence() {
    let setup = setup();
    assert!(said(setup.catalog.add(&json!("not-here"), &json!({}), "owner")).contains("isn't in the catalog"));
    assert_eq!(said(setup.catalog.add(&json!("deepwiki"), &Value::Null, "owner")), "Invalid options.");
    assert!(said(setup.catalog.add(&json!(7), &json!({}), "owner")).contains("Choose an app"));
    assert!(said(setup.catalog.add(&json!("deepwiki"), &json!([]), "owner")).contains("Invalid options"));
    let _ = &setup.dir;
}

#[test]
fn a_member_has_an_account_of_their_own_and_only_its_owner_removes_it() {
    use sha2::{Digest, Sha256};
    let setup = setup();
    let shared = setup.catalog.add(&json!("deepwiki"), &json!({ "bots": "all" }), "owner").expect("the shared account");
    let shared_id = shared.text("serverId").unwrap_or_default().to_owned();

    let own = setup.catalog.add(&json!("deepwiki"), &json!({ "bots": "all", "shared": true, "label": "Work" }), "m1").expect("a member's own account");
    let own_id = own.text("serverId").unwrap_or_default().to_owned();
    assert_ne!(own_id, shared_id, "a member never changes the shared account");
    let server = setup.integrations.server(&own_id).expect("a server");
    let mark: String = Sha256::digest(b"m1").iter().take(2).map(|byte| format!("{byte:02x}")).collect();
    assert_eq!(server.text("name"), Some(format!("deepwiki-{mark}").as_str()));
    assert_eq!((server.text("person"), server.text("label"), server.text("app")), (Some("m1"), Some("Work"), Some("deepwiki")));
    assert!(setup.integrations.server(&shared_id).expect("a server").text("person").is_none());

    // The member sees the shared account and their own; the account their turns use is their own.
    let seen = entry(&setup.catalog.list("m1"), "deepwiki");
    assert_eq!(seen.list("accounts").len(), 2);
    assert_eq!(seen.text("serverId"), Some(own_id.as_str()));
    let other = entry(&setup.catalog.list("m2"), "deepwiki");
    assert_eq!(other.list("accounts").len(), 1, "another member's account is not theirs to see");
    assert_eq!(other.text("serverId"), Some(shared_id.as_str()));

    assert_eq!(said(setup.catalog.remove_account(&shared_id, "m1")), "Only its owner can remove deepwiki.");
    assert_eq!(setup.integrations.servers().len(), 2);
    setup.catalog.remove_account(&own_id, "m1").expect("a member removes their own");
    assert_eq!(setup.integrations.servers().len(), 1);
    setup.catalog.remove_account(&shared_id, "owner").expect("the owner removes the shared one");
    assert!(setup.integrations.servers().is_empty());
}
