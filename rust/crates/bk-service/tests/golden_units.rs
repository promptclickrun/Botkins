//! The unit files, their readers and every refusal, against what `units.mjs` answers.
//!
//! There is no service on Windows, as in JavaScript.

#![cfg(unix)]

mod common;

use bk_base::{Error, Json, Value, json};
use bk_service::units::{self, Key, Kind, LaunchdOptions, SystemOptions, UserOptions};
use common::*;

fn key(value: &Value) -> Option<Key> {
    let given = value.as_object()?;
    // A key of the JavaScript is one of the three; the first that is there counts, as in its checks.
    if let Some(path) = given.get("file") {
        return Some(Key::File(path.as_str()?.to_owned()));
    }
    if let Some(path) = given.get("encrypted") {
        return Some(Key::Encrypted(path.as_str()?.to_owned()));
    }
    given.get("groupFile").map(|path| Key::GroupFile(path.as_str().unwrap_or_default().to_owned()))
}

fn system(options: &Value) -> SystemOptions {
    SystemOptions {
        command: strings(options.at("command")),
        data_dir: options.text("dataDir").unwrap_or_default().to_owned(),
        user: options.text("user").unwrap_or("botkins").to_owned(),
        group: options.text("group").map(str::to_owned),
        home: options.text("home").map(str::to_owned),
        key: key(options.at("key")),
        allow_paths: strings(options.at("allowPaths")),
        env: map_pairs(options.at("env")),
    }
}

fn user(options: &Value) -> UserOptions {
    UserOptions {
        command: strings(options.at("command")),
        data_dir: options.text("dataDir").unwrap_or_default().to_owned(),
        key_file: options.text("keyFile").map(str::to_owned),
        env: map_pairs(options.at("env")),
    }
}

fn launchd(options: &Value) -> LaunchdOptions {
    LaunchdOptions {
        command: strings(options.at("command")),
        data_dir: options.text("dataDir").unwrap_or_default().to_owned(),
        log_file: options.text("logFile").unwrap_or_default().to_owned(),
        user: options.text("user").map(str::to_owned),
        env: map_pairs(options.at("env")),
    }
}

/// The base texts a recipe starts from: what the writers make (checked against the JavaScript above).
fn base(name: &str) -> String {
    let command = vec!["/opt/botkins/current/bin/botkins".to_owned()];
    let plain = || SystemOptions {
        key: Some(Key::File("/etc/botkins/host.key".into())),
        allow_paths: vec!["/srv/projects".into()],
        ..SystemOptions::new(command.clone(), "/var/lib/botkins")
    };
    let agent = |user: Option<&str>, env: &[(&str, &str)], data: &str| LaunchdOptions {
        command: command.clone(),
        data_dir: data.into(),
        log_file: format!("{data}/logs/launchd.log"),
        user: user.map(str::to_owned),
        env: env.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect(),
    };
    let mac = "/Users/sam/Library/Application Support/Botkins Terminal";
    match name {
        "plain" => units::system_unit(&plain()).unwrap(),
        "user" => units::user_unit(&UserOptions {
            command,
            data_dir: "/home/sam/.local/share/botkins".into(),
            key_file: Some("/home/sam/.config/botkins/host.key".into()),
            env: vec![],
        })
        .unwrap(),
        "user2" => units::user_unit(&UserOptions {
            command: vec!["/usr/bin/node".into(), "/srv/my botkins/cli/botkins.mjs".into()],
            data_dir: "/home/a b/.local/share/botkins".into(),
            key_file: Some("/home/a b/.config/botkins/host.key".into()),
            env: vec![("PATH".into(), "/a:/b c:/d\"e:/f$g".into())],
        })
        .unwrap(),
        "job" => units::launchd_job(&agent(None, &[], mac)).unwrap(),
        "daemon" => units::launchd_job(&agent(
            Some("sam"),
            &[("BOTKINS_KEY_FILE", "/etc/botkins/host.key"), ("HOME", "/Users/sam")],
            "/Library/Application Support/Botkins Terminal",
        ))
        .unwrap(),
        "proxied" => units::launchd_job(&agent(
            None,
            &[("PATH", "/usr/bin"), ("HTTPS_PROXY", "http://proxy.example:3128"), ("ODD&NAME", "a<b"), ("NODE_ENV", "development")],
            mac,
        ))
        .unwrap(),
        "watch" | "updatejob" => {
            let made = units::update_units(&command, "/var/lib/botkins").unwrap();
            made.into_iter().find(|(file, _)| file.ends_with(if name == "watch" { ".path" } else { ".service" })).unwrap().1
        }
        "encrypted" => units::system_unit(&SystemOptions { key: Some(Key::Encrypted("/etc/botkins/host.key.cred".into())), ..plain() }).unwrap(),
        "group" => units::system_unit(&SystemOptions {
            key: Some(Key::GroupFile("/etc/botkins/host.key".into())),
            user: "bots".into(),
            group: Some("staff".into()),
            home: Some("/var/lib/bot kins/home".into()),
            allow_paths: vec!["/srv/my projects".into(), "/srv/a$b%c".into(), "/srv/quo\"te".into()],
            ..SystemOptions::new(command, "/var/lib/bot kins")
        })
        .unwrap(),
        "odd" => units::system_unit(&SystemOptions { command: vec!["/usr/bin/node".into(), "/srv/my botkins/cli/botkins.mjs".into()], ..plain() }).unwrap(),
        other => panic!("no base {other}"),
    }
}

/// The edits of a recipe, as the generator makes them.
fn edit(text: String, op: &Value) -> String {
    let pair = |name: &str| -> Option<(String, String)> {
        let list = op.get(name)?.as_array()?;
        Some((list[0].as_str()?.to_owned(), list[1].as_str()?.to_owned()))
    };
    if let Some((from, to)) = pair("r") {
        assert!(text.contains(&from), "the recipe's {from:?} is in the text");
        return text.replacen(&from, &to, 1);
    }
    if let Some((from, to)) = pair("ra") {
        return text.replace(&from, &to);
    }
    if let Some(prefix) = op.text("dl") {
        return text.split('\n').filter(|line| !line.starts_with(prefix)).collect::<Vec<_>>().join("\n");
    }
    if let Some(parts) = op.get("rx").and_then(Value::as_array) {
        let found = regex::RegexBuilder::new(parts[0].as_str().unwrap()).multi_line(parts[1].as_str().unwrap().contains('m')).build().unwrap();
        assert!(found.is_match(&text), "the recipe's pattern {} is in the text", parts[0]);
        let to = parts[2].as_str().unwrap().to_owned();
        return found.replacen(&text, 1, regex::NoExpand(&to)).into_owned();
    }
    if let Some(suffix) = op.text("sfx") {
        return text + suffix;
    }
    panic!("an edit nobody knows: {op}")
}

fn text_of(golden: &Value, name: &str) -> String {
    if let Some(file) = name.strip_prefix("fixture:") {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/test/fixtures/service-files").join(file);
        return std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    }
    let recipe = golden.at("recipes").at(name);
    recipe.list("ops").iter().fold(base(recipe.text("base").unwrap()), edit)
}

fn kind_of(name: &str) -> Kind {
    if name.starts_with("job") || ["job", "daemon", "proxied"].contains(&name) || name.ends_with(".plist") { Kind::Launchd } else { Kind::Systemd }
}

/// What the reader made again, as the JavaScript's own pipeline writes it.
fn remade(name: &str, text: &str) -> Option<String> {
    match kind_of(name) {
        Kind::Launchd => units::read_launchd_job(text).and_then(|chosen| units::launchd_job(&chosen)).ok(),
        Kind::Systemd if name.starts_with("user") || name.ends_with("user.service") => {
            units::read_user_unit(&units::without_odd(text)).and_then(|chosen| units::user_unit(&chosen)).ok()
        }
        Kind::Systemd => units::read_system_unit(&units::without_odd(text)).and_then(|chosen| units::system_unit(&chosen)).ok(),
    }
}

fn texts_value(texts: Vec<(&'static str, String)>) -> Value {
    Value::Object(texts.into_iter().map(|(name, text)| (name.to_owned(), Value::String(text))).collect())
}

#[test]
fn units_answer_as_the_javascript_does() {
    let golden = golden("units");
    let mut counts = std::collections::BTreeMap::<String, usize>::new();
    for case in golden.list("cases") {
        let (function, input) = (case.text("f").unwrap(), case.at("in"));
        *counts.entry(function.to_owned()).or_default() += 1;
        let args = input.at("args");
        let arg = |at: usize| args.as_array().and_then(|list| list.get(at)).unwrap_or(&Value::Null).clone();
        let got: Result<Value, Error> = match function {
            "systemUnit" => units::system_unit(&system(&arg(0))).map(Value::from),
            "userUnit" => units::user_unit(&user(&arg(0))).map(Value::from),
            "launchdJob" => units::launchd_job(&launchd(&arg(0))).map(Value::from),
            "updateUnits" => {
                let options = arg(0);
                units::update_units(&strings(options.at("command")), options.text("dataDir").unwrap_or_default()).map(texts_value)
            }
            "sameForm" => Ok(Value::Bool(units::same_form(arg(0).as_str().unwrap(), arg(1).as_bool().unwrap()))),
            "unitWords" => Ok(json!(units::unit_words(arg(0).as_str().unwrap(), arg(1).as_bool().unwrap()))),
            "strangePair" => {
                let (kind, a, b) =
                    (Kind::parse(input.text("kind").unwrap()), text_of(&golden, input.text("a").unwrap()), text_of(&golden, input.text("b").unwrap()));
                match kind {
                    Some(kind) => units::strange(kind, &a, &b).map(|lines| json!(lines)),
                    // A kind nobody knows is, in the JavaScript, the systemd reading of the text.
                    None => units::strange(Kind::Systemd, &a, &b).map(|lines| json!(lines)),
                }
            }
            _ => {
                let name = input.text("name").unwrap();
                let text = text_of(&golden, name);
                match function {
                    "readSystemUnit" => units::read_system_unit(&text).map(|chosen| chosen.to_value()),
                    "readUserUnit" => units::read_user_unit(&text).map(|chosen| chosen.to_value()),
                    "readLaunchdJob" => units::read_launchd_job(&text).map(|chosen| chosen.to_value()),
                    "odd" => units::odd(Kind::parse(input.text("kind").unwrap()).unwrap(), &text).map(|lines| json!(lines)),
                    "withoutOdd" => {
                        let stripped = units::without_odd(&text);
                        let want = case.at("out");
                        if want.yes("same") {
                            assert_eq!(stripped, text, "{name}: withoutOdd changes nothing");
                        } else {
                            assert_eq!(Some(sha(&stripped).as_str()), want.text("sha"), "{name}: withoutOdd");
                        }
                        continue;
                    }
                    "remade" => {
                        let made = remade(name, &text).unwrap_or_else(|| panic!("{name}: JavaScript read it, Rust didn't"));
                        assert_eq!(Some(sha(&made).as_str()), case.at("out").text("ok"), "{name}: the file made again");
                        continue;
                    }
                    "strange" => {
                        let made = remade(name, &text).expect("it is made again");
                        units::strange(kind_of(name), &text, &made).map(|lines| json!(lines))
                    }
                    other => panic!("no function {other}"),
                }
            }
        };
        // A refusal of the JavaScript with a kind we parse as nothing is the same sentence; compare as is.
        same(case, got);
    }
    println!("{counts:?}");
}

/// Texts of the JavaScript that Rust can't read must not be read by Rust either.
#[test]
fn what_javascript_cannot_read_is_refused_here_too() {
    let golden = golden("units");
    for case in golden.list("cases").iter().filter(|case| matches!(case.text("f"), Some("readSystemUnit" | "readLaunchdJob"))) {
        let refused = case.at("out").has("error");
        let text = text_of(&golden, case.at("in").text("name").unwrap());
        let read = if case.text("f") == Some("readLaunchdJob") { units::read_launchd_job(&text).is_err() } else { units::read_system_unit(&text).is_err() };
        assert_eq!(refused, read, "{}", case.at("in"));
    }
}
