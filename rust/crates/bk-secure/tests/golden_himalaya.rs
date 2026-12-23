//! Himalaya Mail, replayed from the JavaScript (`tests/golden/himalaya.json`).

mod common;

use std::path::{Path, PathBuf};

use bk_base::{Json, Map, Value, json};
use bk_secure::himalaya::{
    Allows, HIMALAYA_APP, HIMALAYA_BUILDS, HIMALAYA_VERSION, MAIL_PROVIDERS, MailSettings, PASSWORD_ENV, account_toml, allows_of, config_path,
    himalaya_message_review, himalaya_path, himalaya_send_account, himalaya_send_kind, mail_settings, password_command, platform_key, provider, read_account,
    server_args, write_account,
};
use common::{cases, check, golden, words};

fn endpoint(value: &Value) -> bk_secure::himalaya::Endpoint {
    bk_secure::himalaya::Endpoint {
        host: value.at("host").as_str().unwrap_or("").to_owned(),
        port: value.at("port").as_u64().and_then(|port| u16::try_from(port).ok()).unwrap_or(0),
    }
}

/// The settings a golden case holds, read back from their JSON.
fn settings_of(value: &Value) -> MailSettings {
    MailSettings {
        provider: provider(value.at("provider").as_str().unwrap_or("")).map_or("other", |found| found.id),
        email: value.at("email").as_str().unwrap_or("").to_owned(),
        username: value.at("username").as_str().unwrap_or("").to_owned(),
        imap: endpoint(value.at("imap")),
        smtp: endpoint(value.at("smtp")),
        starttls: value.at("starttls").as_bool() == Some(true),
        plain: value.at("plain").as_bool() == Some(true),
        aliases: value
            .at("aliases")
            .as_object()
            .map(|map| map.iter().map(|(role, name)| (role.clone(), name.as_str().unwrap_or("").to_owned())).collect())
            .unwrap_or_default(),
    }
}

#[test]
fn an_account_is_checked_and_written_as_the_javascript_does() {
    let file = golden("himalaya");
    let list = cases(&file, "settings");
    assert!(list.len() >= 45);
    for case in list {
        check(case, words(mail_settings(case.at("input"))).map(|settings| settings.to_value()));
    }
    let tomls = cases(&file, "tomls");
    assert!(tomls.len() >= 20);
    for case in tomls {
        let settings = settings_of(case.at("settings"));
        let text = account_toml(&settings, &password_command(case.at("platform").as_str().unwrap_or("")));
        assert_eq!(json!(text), *case.at("toml"), "case {case}");
    }
}

#[test]
fn an_account_is_read_back_without_a_secret() {
    let file = golden("himalaya");
    let held = tempfile::tempdir().expect("a folder");
    let path = held.path().join("account.toml");
    for case in cases(&file, "reads") {
        let Some(text) = case.at("text").as_str() else {
            check(case, Ok(read_account(&held.path().join("none.toml")).map_or(Value::Null, |account| account.to_value())));
            continue;
        };
        std::fs::write(&path, text).expect("a file");
        check(case, Ok(read_account(&path).map_or(Value::Null, |account| account.to_value())));
    }
}

#[test]
fn arguments_paths_and_platforms_are_the_javascripts() {
    let file = golden("himalaya");
    for case in cases(&file, "args") {
        let allows = Allows {
            read: true,
            organize: case.at("allows").at("organize").as_bool() == Some(true),
            send: case.at("allows").at("send").as_bool() == Some(true),
        };
        let args = server_args(Path::new("/c.toml"), allows);
        assert_eq!(json!(args), *case.at("args"), "case {case}");
        let back = allows_of(&args);
        assert_eq!(json!({"read": back.read, "organize": back.organize, "send": back.send}), *case.at("back"), "case {case}");
    }
    let data = Path::new("/data");
    // `join` uses the separators of the system it runs on, which may not be the one the answers were recorded on.
    let flat = |text: &str| if cfg!(windows) { text.replace('\\', "/") } else { text.to_owned() };
    for case in cases(&file, "paths") {
        let path = config_path(Path::new("/@data"), case.at("person").as_str().unwrap_or(""), case.at("id").as_str().unwrap_or(""));
        assert_eq!(flat(&path.to_string_lossy().replacen("/@data", "@data", 1)), flat(case.at("path").as_str().unwrap_or("")), "case {case}");
    }
    for case in cases(&file, "keys") {
        let (platform, arch) = (case.at("platform").as_str().unwrap_or(""), case.at("arch").as_str().unwrap_or(""));
        assert_eq!(json!(platform_key(platform, arch)), *case.at("key"), "case {case}");
        assert_eq!(flat(&himalaya_path(data, platform).to_string_lossy()), flat(case.at("path").as_str().unwrap_or("")), "case {case}");
    }
    let constants = &cases(&file, "builds")[0];
    assert_eq!(json!(HIMALAYA_VERSION), *constants.at("version"));
    assert_eq!(json!(HIMALAYA_APP), *constants.at("app"));
    assert_eq!(json!(PASSWORD_ENV), *constants.at("env"));
    let builds: Vec<Value> = HIMALAYA_BUILDS.iter().map(|build| json!({"key": build.key, "file": build.file, "sha256": build.sha256})).collect();
    assert_eq!(json!(builds), *constants.at("builds"));
    let providers: Vec<Value> = MAIL_PROVIDERS
        .iter()
        .map(|found| {
            let mut out = Map::new();
            out.insert("key".into(), found.id.into());
            out.insert("name".into(), found.name.into());
            for (key, value) in [("imap", found.imap), ("smtp", found.smtp)] {
                if let Some(value) = value {
                    out.insert(key.into(), value.into());
                }
            }
            if let Some(starttls) = found.starttls {
                out.insert("starttls".into(), starttls.into());
            }
            if found.plain {
                out.insert("plain".into(), true.into());
            }
            if let Some(hint) = found.hint {
                out.insert("hint".into(), hint.into());
            }
            if !found.aliases.is_empty() {
                out.insert("aliases".into(), Value::Object(found.aliases.iter().map(|(role, name)| ((*role).to_owned(), Value::from(*name))).collect()));
            }
            Value::Object(out)
        })
        .collect();
    let mut want = constants.at("providers").clone();
    // The JavaScript lists each provider's fields in the order it wrote them; the comparison is of the content.
    for item in want.as_array_mut().into_iter().flatten() {
        if let Some(map) = item.as_object_mut() {
            let mut keys: Vec<String> = map.keys().cloned().collect();
            keys.sort();
            let sorted: Map = keys.iter().filter_map(|key| map.get(key).map(|value| (key.clone(), value.clone()))).collect();
            *map = sorted;
        }
    }
    let mut got = Value::Array(providers);
    for item in got.as_array_mut().into_iter().flatten() {
        if let Some(map) = item.as_object_mut() {
            let mut keys: Vec<String> = map.keys().cloned().collect();
            keys.sort();
            let sorted: Map = keys.iter().filter_map(|key| map.get(key).map(|value| (key.clone(), value.clone()))).collect();
            *map = sorted;
        }
    }
    assert_eq!(got, want);
    for platform in ["darwin", "win32"] {
        assert_eq!(json!(password_command(platform)), *constants.at("passwordCommands").at(platform));
    }
}

#[test]
fn a_tool_that_may_send_is_told_from_one_that_cannot() {
    let file = golden("himalaya");
    let list = cases(&file, "kinds");
    assert!(list.len() > 100);
    for case in list {
        assert_eq!(json!(himalaya_send_kind(case.at("tool"), case.at("args"))), *case.at("kind"), "case {case}");
    }
}

#[test]
fn a_send_is_reviewed_in_full_or_refused() {
    let file = golden("himalaya");
    let list = cases(&file, "reviews");
    assert!(list.len() >= 60);
    let mut kept = 0;
    for case in list {
        let got = words(himalaya_message_review(case.at("args"), case.at("organize").as_bool() == Some(true))).map(|review| {
            kept += 1;
            json!({"envelope": review.envelope, "detail": review.detail, "args": review.args})
        });
        check(case, got);
    }
    assert!(kept >= 15, "the cases must include real sends: {kept}");
}

fn data_dir_of(case: &Value, data: &Path) -> Value {
    // The folder goes into JSON text, where a Windows path's backslashes are written doubled.
    let written = serde_json::to_string(&data.to_string_lossy()).unwrap_or_default();
    let text = serde_json::to_string(case.at("server")).unwrap_or_default().replace("@data", written.trim_matches('"'));
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

#[test]
fn the_account_a_send_goes_out_through_is_the_one_botkins_wrote() {
    let file = golden("himalaya");
    let list = cases(&file, "accounts");
    assert!(list.len() >= 17);
    let held = tempfile::tempdir().expect("a folder");
    let data: PathBuf = bk_base::os::realpath(held.path()).expect("a path");
    let mut found = 0;
    for case in list {
        let _ = std::fs::remove_dir_all(data.join("people"));
        for config in case.at("files").as_array().into_iter().flatten() {
            let path = config_path(&data, config.at("person").as_str().unwrap_or(""), config.at("id").as_str().unwrap_or(""));
            write_account(&path, config.at("text").as_str().unwrap_or("")).expect("a config");
        }
        let server = data_dir_of(case, &data);
        let got = himalaya_send_account(&data, &server).map_or(Value::Null, |account| {
            found += 1;
            json!({"email": account.email, "smtp": account.smtp, "key": account.key})
        });
        check(case, Ok(got));
    }
    assert!(found >= 3, "{found}");
}
