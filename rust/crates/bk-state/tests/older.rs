//! `workspace.json` is brought into the database as the JavaScript host brings it: the folders in
//! `golden/older` hold what that host made of the same file (`node older.mjs` records them).

use std::path::Path;

use bk_base::{Json, Value, json};
use bk_state::{Docs, Options, Store, older};
use rusqlite::{Connection, types::ValueRef};

const CASES: [&str; 4] = ["everything", "grants", "checkpoints", "minimal"];
const TABLES: [(&str, &str); 17] = [
    ("kv", "rowid"),
    ("bots", "sort_order, rowid"),
    ("chats", "sort_order, rowid"),
    ("messages", "chat_id, seq"),
    ("routines", "chat_id, seq"),
    ("runs", "sort_order, rowid"),
    ("run_steps", "run_id, seq"),
    ("tasks", "sort_order, rowid"),
    ("notes", "sort_order, rowid"),
    ("projects", "sort_order, rowid"),
    ("spaces", "sort_order, rowid"),
    ("panels", "sort_order, rowid"),
    ("workflows", "sort_order, rowid"),
    ("workflow_runs", "sort_order, rowid"),
    ("bot_tool_policy", "bot_id, scope, target"),
    ("scope_tool_policy", "scope_kind, scope_id, target"),
    ("tool_usage", "bot_id, tool"),
];

fn golden(case: &str) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden/older").join(case)
}

fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn copy(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_dir() {
            copy(&entry.path(), &to.join(entry.file_name()));
        } else {
            std::fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}

fn names(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

fn rows(database: &Path) -> Value {
    let connection = Connection::open(database).unwrap();
    let mut out = bk_base::Map::new();
    for (table, order) in TABLES {
        let columns = if table == "kv" { "key, value" } else { "*" };
        // The index for searching is marked done when the database is opened, not by the migration.
        let only = if table == "kv" { "WHERE key != '__messages_fts_v1'" } else { "" };
        let mut statement = connection.prepare(&format!("SELECT {columns} FROM {table} {only} ORDER BY {order}")).unwrap();
        let width = statement.column_count();
        let found = statement
            .query_map([], |row| {
                (0..width)
                    .map(|at| {
                        Ok(match row.get_ref(at)? {
                            ValueRef::Null => Value::Null,
                            ValueRef::Integer(number) => number.into(),
                            ValueRef::Real(number) => bk_base::json::number(number),
                            ValueRef::Text(text) | ValueRef::Blob(text) => String::from_utf8_lossy(text).into_owned().into(),
                        })
                    })
                    .collect::<rusqlite::Result<Vec<Value>>>()
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        out.insert(table.into(), found.into_iter().map(Value::Array).collect());
    }
    Value::Object(out)
}

#[test]
fn the_older_file_becomes_the_rows_the_javascript_host_makes() {
    for case in CASES {
        let folder = tempfile::tempdir().unwrap();
        copy(&golden(case).join("input"), folder.path());
        let dry = older::migrate(folder.path(), true).unwrap();
        assert_eq!(names(folder.path()), names(&golden(case).join("input")), "{case}: a dry run changes nothing");

        let done = older::migrate(folder.path(), false).unwrap();
        let expected: Value = serde_json::from_str(&read(&golden(case).join("rows.json"))).unwrap();
        assert_eq!(done.text("status"), Some("migrated"), "{case}");
        assert_eq!(done.at("counts"), expected.at("counts"), "{case}");
        assert_eq!(dry.at("counts"), expected.at("counts"), "{case}");
        let made = rows(&folder.path().join("workspace.db"));
        for (table, _) in TABLES {
            assert_eq!(made.at(table), expected.at("rows").at(table), "{case}: {table}");
        }

        let backup = done.text("backupName").unwrap();
        assert!(backup.starts_with("workspace.json.migrated-"), "{case}: {backup}");
        assert_eq!(read(&folder.path().join(backup)), read(&golden(case).join("input/workspace.json")), "{case}");
        assert!(!folder.path().join("workspace.json").exists() && !folder.path().join("turn-checkpoints").exists(), "{case}");
        let aside = golden(case).join("archived-records.json");
        assert_eq!(folder.path().join("archived-records.json").exists(), aside.exists(), "{case}");
        if aside.exists() {
            assert_eq!(read(&folder.path().join("archived-records.json")), read(&aside), "{case}");
        }
        assert_eq!(older::migrate(folder.path(), false).unwrap().text("status"), Some("already-migrated"), "{case}");

        // The way back: the file as the JavaScript host would write it, byte for byte.
        let back = older::export(folder.path(), None).unwrap();
        assert_eq!(read(&folder.path().join("workspace.json")), read(&golden(case).join("export.json")), "{case}");
        assert_eq!(back.at("counts"), expected.at("counts"), "{case}");
        assert_eq!(older::status(folder.path()).unwrap().text("backend"), Some("sqlite"), "{case}");
    }
}

#[test]
fn opening_a_folder_with_only_the_older_file_brings_it_over() {
    let folder = tempfile::tempdir().unwrap();
    copy(&golden("everything").join("input"), folder.path());
    // An attempt that was cut off left its half-made database behind.
    std::fs::write(folder.path().join("workspace.db.migrating-1-2"), "half").unwrap();
    let store = Store::open(folder.path(), Options::default()).unwrap();
    let state = store.read();
    assert_eq!(state.bots().len(), 4);
    assert_eq!(state.chat("chat-1").unwrap().messages.len(), 26);
    drop(state);
    assert!(!folder.path().join("workspace.json").exists());
}

/// A version that is newer than this one may give a project fields that this one doesn't know. Going
/// through this one and back must not lose them.
#[tokio::test]
async fn a_project_keeps_the_fields_of_a_later_version() {
    let folder = tempfile::tempdir().unwrap();
    let project = json!({"id": "p1", "name": "Site", "todos": [], "channel": {"botIds": ["bot-1"], "chatId": "c"}, "goals": [{"id": "g", "text": "Ship"}], "channelHistory": [{"at": 1}], "repo": {"repository": "a/b"}, "later": null, "areaId": "a1"});
    let file = json!({"bots": [], "chats": [], "areas": [{"id": "a1", "name": "Home"}], "projects": [project]});
    std::fs::write(folder.path().join("workspace.json"), file.to_string()).unwrap();

    let store = Store::open(folder.path(), Options::default()).unwrap();
    let mut expected = project;
    expected.as_object_mut().unwrap().shift_remove("areaId");
    assert_eq!(store.read().docs(Docs::Projects), [expected.clone()]);
    // A change of something else in it writes the whole record again.
    store.write().doc_mut(Docs::Projects, "p1").unwrap()["name"] = json!("Shop");
    store.stop().await.unwrap();

    expected["name"] = json!("Shop");
    older::export(folder.path(), None).unwrap();
    let back: Value = serde_json::from_str(&read(&folder.path().join("workspace.json"))).unwrap();
    assert_eq!(back.at("projects"), &json!([expected]));
    let aside: Value = serde_json::from_str(&read(&folder.path().join("archived-records.json"))).unwrap();
    assert_eq!(aside.at("projects"), &json!([{"id": "p1", "fields": {"areaId": "a1"}}]));
}

#[test]
fn a_file_that_cant_be_read_stays_and_nothing_is_made() {
    for text in ["{\"bots\":[", "{\"bots\":{},\"chats\":[]}", "{\"bots\":[],\"chats\":[{\"id\":\"a\"}]}", "not json"] {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("workspace.json"), text).unwrap();
        assert!(Store::open(folder.path(), Options::default()).is_err(), "{text}");
        assert_eq!(names(folder.path()), [".workspace.lock", "workspace.json"], "{text}");
        assert_eq!(read(&folder.path().join("workspace.json")), text);
    }
    let empty = tempfile::tempdir().unwrap();
    assert_eq!(older::migrate(empty.path(), false).unwrap().at("status"), &json!("empty"));
    assert!(older::export(empty.path(), None).is_err());
}

/// One process of a race: it waits at the gate, then opens the folder as a host or as
/// `botkins workspace migrate` does. It does nothing when the tests are run as usual.
#[test]
fn a_first_open_in_a_process_of_its_own() {
    let (Ok(folder), Ok(gate), Ok(how)) = (std::env::var("BK_FOLDER"), std::env::var("BK_GATE"), std::env::var("BK_HOW")) else { return };
    let (folder, gate) = (Path::new(&folder), Path::new(&gate));
    std::fs::write(gate.join(format!("ready-{}", std::process::id())), "").unwrap();
    while !gate.join("go").exists() {
        std::thread::yield_now();
    }
    if how == "open" {
        let store = Store::open(folder, Options::default()).unwrap();
        let state = store.read();
        assert_eq!((state.bots().len(), state.chat("chat-1").unwrap().messages.len()), (4, 26));
    } else {
        let done = older::migrate(folder, false).unwrap();
        assert!(matches!(done.text("status"), Some("migrated" | "already-migrated")), "{done}");
    }
}

#[test]
fn two_processes_at_the_first_open_leave_one_whole_database() {
    let expected: Value = serde_json::from_str(&read(&golden("everything").join("rows.json"))).unwrap();
    let me = std::env::current_exe().unwrap();
    for round in 0..45 {
        let (folder, gate) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        copy(&golden("everything").join("input"), folder.path());
        let how = [["open", "open"], ["open", "migrate"], ["migrate", "migrate"]][round % 3];
        let children = how.map(|how| {
            std::process::Command::new(&me)
                .args(["--exact", "a_first_open_in_a_process_of_its_own", "--nocapture"])
                .envs([("BK_FOLDER", folder.path()), ("BK_GATE", gate.path())])
                .env("BK_HOW", how)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap()
        });
        while names(gate.path()).len() < 2 {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        std::fs::write(gate.path().join("go"), "").unwrap();
        for (child, how) in children.into_iter().zip(how) {
            let done = child.wait_with_output().unwrap();
            assert!(done.status.success(), "round {round}, {how}: {}", String::from_utf8_lossy(&done.stderr));
        }

        let there = names(folder.path());
        let backups: Vec<&String> = there.iter().filter(|name| name.starts_with("workspace.json.migrated-")).collect();
        assert_eq!(backups.len(), 1, "round {round} {how:?}: {there:?}");
        assert_eq!(read(&folder.path().join(backups[0])), read(&golden("everything").join("input/workspace.json")), "round {round}");
        assert!(there.contains(&"workspace.db".into()) && !there.contains(&"workspace.json".into()), "round {round} {how:?}: {there:?}");
        assert!(!there.iter().any(|name| name.contains("migrating")), "round {round}: {there:?}");
        let made = rows(&folder.path().join("workspace.db"));
        for (table, _) in TABLES {
            assert_eq!(made.at(table), expected.at("rows").at(table), "round {round} {how:?}: {table}");
        }
        let store = Store::open(folder.path(), Options::default()).unwrap();
        assert_eq!(store.read().bots().len(), 4, "round {round}");
    }
}

#[test]
fn an_export_never_writes_over_what_a_workspace_lives_on() {
    let (root, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let folder = root.path().join("data");
    for folder in [folder.as_path(), other.path()] {
        copy(&golden("everything").join("input"), folder);
        older::migrate(folder, false).unwrap();
    }
    let whole = |folder: &Path| {
        let expected: Value = serde_json::from_str(&read(&golden("everything").join("rows.json"))).unwrap();
        for (table, _) in TABLES {
            assert_eq!(rows(&folder.join("workspace.db")).at(table), expected.at("rows").at(table), "{table}");
        }
    };
    // Open, so that there is a WAL and its index to write over.
    let held = Store::open(&folder, Options::default()).unwrap();
    std::fs::create_dir_all(folder.join("inside")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&folder, root.path().join("link")).unwrap();
    let mut outs: Vec<std::path::PathBuf> =
        ["workspace.db", "workspace.db-wal", "workspace.db-shm", "workspace.db-journal", "Workspace.DB", "inside/../workspace.db"]
            .iter()
            .map(|name| folder.join(name))
            .collect();
    outs.push(other.path().join("workspace.db"));
    // The file beside another workspace's database is that workspace's.
    outs.push(other.path().join("workspace.json"));
    #[cfg(unix)]
    outs.push(root.path().join("link/workspace.db"));
    for out in &outs {
        let error = older::export(&folder, Some(out)).expect_err(&out.display().to_string());
        assert!(error.message().contains("Choose another file."), "{}: {}", out.display(), error.message());
    }
    drop(held);
    whole(&folder);
    whole(other.path());
    assert!(!other.path().join("workspace.json").exists());

    // While Botkins runs on the folder, it holds the root's lock: nothing goes to the folder's file.
    std::fs::create_dir_all(root.path().join("run")).unwrap();
    let running = std::fs::File::create(root.path().join("run/host.lock")).unwrap();
    running.lock().unwrap();
    for out in [None, Some(folder.join("workspace.json")), Some(folder.join("inside/../workspace.json"))] {
        let error = older::export(&folder, out.as_deref()).expect_err("Botkins runs");
        assert!(error.message().contains("Quit Botkins first"), "{}", error.message());
    }
    assert!(!folder.join("workspace.json").exists());
    // Anywhere else is a backup, running or not.
    older::export(&folder, Some(&root.path().join("backup.json"))).unwrap();
    drop(running);
    older::export(&folder, None).unwrap();
    // And again over the last one.
    older::export(&folder, Some(&root.path().join("backup.json"))).unwrap();
    older::export(&folder, None).unwrap();
    assert_eq!(read(&folder.join("workspace.json")), read(&golden("everything").join("export.json")));
    whole(&folder);
    Store::open(&folder, Options::default()).unwrap();
}
