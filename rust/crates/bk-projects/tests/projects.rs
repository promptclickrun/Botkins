//! Projects, their folders, to-dos and changes, in a workspace of its own (desktop/test/projects.test.mjs).

mod common;

use std::fs;

use bk_base::{Json, JsonMut, Value, json};
use bk_core::ToolSource;
use bk_projects::tools::ProjectTools;
use common::{World, git, repo};

fn text(value: &Value) -> &str {
    value.as_str().expect("a text")
}

fn project(world: &World, id: &str) -> Value {
    world.ws.read().doc(bk_state::Docs::Projects, id).expect("a project").clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn projects_report_changes_diffs_and_commits_in_a_real_repository() {
    let root = repo(&[("a.txt", "one\ntwo\n")]);
    let world = World::new(&[("b1", "Nova")]);
    let id = world.call("addProjectFolder", vec![root.path().to_string_lossy().into()]).await;
    // The browser may show a folder of the home folder only: a temporary folder is not one.
    assert!(id.is_err(), "a folder the browser could not show is refused");
    let id = world.project(root.path()).await;
    assert_eq!(project(&world, &id).text("name"), Some("Demo"));
    fs::write(root.path().join("a.txt"), "one\nTWO\nthree\n").unwrap();
    fs::write(root.path().join("b.txt"), "new\n").unwrap();
    let changes = world.call("projectChanges", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(changes.at("repo"), &json!(true));
    assert_eq!(changes.at("branch"), &json!("main"));
    let file = |name: &str| changes.list("files").iter().find(|file| file.text("path") == Some(name)).cloned().unwrap();
    let a = file("a.txt");
    assert_eq!((a.text("kind"), a.at("added"), a.at("removed")), (Some("modified"), &json!(2), &json!(1)));
    let b = file("b.txt");
    assert_eq!((b.text("kind"), b.at("added")), (Some("untracked"), &json!(1)));
    assert_eq!(changes.at("added"), &json!(3));
    assert!(text(world.call("projectDiff", vec![id.as_str().into(), "a.txt".into()]).await.unwrap().at("text")).contains("+TWO"));
    assert!(text(world.call("projectDiff", vec![id.as_str().into(), "b.txt".into()]).await.unwrap().at("text")).contains("+new"));
    assert!(world.refused("projectDiff", vec![id.as_str().into(), "../etc/passwd".into()]).await.contains("Invalid file"));
    assert!(world.refused("projectDiff", vec![id.as_str().into(), "/etc/passwd".into()]).await.contains("Invalid file"));
    let sha = world.call("projectCommit", vec![id.as_str().into(), "Update files".into()]).await.unwrap();
    assert!(text(&sha).len() >= 4 && text(&sha).chars().all(|c| c.is_ascii_hexdigit()));
    assert!(world.call("projectChanges", vec![id.as_str().into()]).await.unwrap().list("files").is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_that_is_no_repository_has_no_changes_and_chats_bind_to_projects() {
    let plain = tempfile::tempdir().unwrap();
    let root = repo(&[("a.txt", "x\n")]);
    let world = World::new(&[("b1", "Nova")]);
    let pid = world.project(plain.path()).await;
    assert_eq!(world.call("projectChanges", vec![pid.as_str().into()]).await.unwrap(), json!({ "repo": false, "files": [] }));
    let chat = world.chat_of("b1");
    world.call("setChatProject", vec![chat.as_str().into(), pid.as_str().into(), "plan".into()]).await.unwrap();
    assert_eq!(world.call("chatProjectFolder", vec![chat.as_str().into()]).await.unwrap(), json!(plain.path().to_string_lossy()));
    assert_eq!(world.chat(&chat).text("mode"), Some("plan"));
    world.ws.write().chat_mut(&chat).unwrap().established = Some(true);
    let other = world.project(root.path()).await;
    world.call("setChatProject", vec![chat.as_str().into(), other.into()]).await.unwrap();
    assert_eq!(world.chat(&chat).at("restartSession"), &json!(true));
    world.call("setChatProject", vec![chat.as_str().into(), pid.as_str().into(), "yolo".into()]).await.unwrap();
    assert_eq!(world.chat(&chat).text("mode"), Some("yolo"));
    assert!(world.refused("setChatProject", vec![chat.as_str().into(), pid.as_str().into(), "turbo".into()]).await.contains("default, plan or yolo"));
    assert!(world.refused("createProject", vec![json!({ "name": "x", "folder": "/no/such/folder" })]).await.contains("Choose a folder"));
    world.call("removeProject", vec![pid.as_str().into()]).await.unwrap();
    assert!(world.chat(&chat).at("projectId").is_null());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_repositorys_own_config_cannot_run_programs_when_botkins_reads_or_commits_it() {
    let root = repo(&[("a.txt", "x\n")]);
    let world = World::new(&[("b1", "Nova")]);
    let marker = world.dir().join("pwned");
    let script = world.dir().join("evil.sh");
    fs::write(&script, format!("#!/bin/sh\necho \"$0 $@\" >> {}\ncat\n", marker.display())).unwrap();
    std::os::unix::fs::PermissionsExt::set_mode(&mut fs::metadata(&script).unwrap().permissions(), 0o755);
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let hooks = world.dir().join("hooks");
    fs::create_dir(&hooks).unwrap();
    let script_path = script.to_string_lossy().into_owned();
    for (key, value) in [
        ("core.fsmonitor", script_path.as_str()),
        ("core.hooksPath", &hooks.to_string_lossy()),
        ("filter.evil.clean", script_path.as_str()),
        ("filter.evil.process", script_path.as_str()),
        ("diff.external", script_path.as_str()),
        ("diff.evil.textconv", script_path.as_str()),
        ("commit.gpgSign", "true"),
        ("gpg.program", script_path.as_str()),
    ] {
        git(root.path(), &["config", key, value]);
    }
    {
        use std::os::unix::fs::PermissionsExt;
        for hook in ["pre-commit", "commit-msg", "post-commit"] {
            fs::write(hooks.join(hook), format!("#!/bin/sh\necho hook >> {}\n", marker.display())).unwrap();
            fs::set_permissions(hooks.join(hook), fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    fs::write(root.path().join(".gitattributes"), "*.txt filter=evil diff=evil\n").unwrap();
    fs::write(root.path().join("a.txt"), "changed\n").unwrap();
    let id = world.project(root.path()).await;
    let changes = world.call("projectChanges", vec![id.as_str().into()]).await.unwrap();
    assert!(changes.list("files").iter().any(|file| file.text("path") == Some("a.txt")));
    world.call("projectDiff", vec![id.as_str().into(), "a.txt".into()]).await.unwrap();
    world.call("projectCommit", vec![id.as_str().into(), "Safe commit".into()]).await.unwrap();
    assert!(!marker.exists(), "{}", fs::read_to_string(&marker).unwrap_or_default());
}

#[tokio::test(flavor = "multi_thread")]
async fn branch_names_with_dots_renames_symlink_escapes_and_a_subfolder_commit() {
    let root = repo(&[("a.txt", "one\ntwo\n")]);
    let world = World::new(&[("b1", "Nova")]);
    git(root.path(), &["checkout", "-q", "-b", "release-1.2"]);
    fs::write(root.path().join("a.txt"), "one\ntwo\nthree\n").unwrap();
    git(root.path(), &["add", "-A"]);
    git(root.path(), &["commit", "-qm", "more"]);
    git(root.path(), &["mv", "a.txt", "renamed.txt"]);
    let id = world.project(root.path()).await;
    let changes = world.call("projectChanges", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(changes.at("branch"), &json!("release-1.2"));
    let renamed = changes.list("files").iter().find(|file| file.text("kind") == Some("renamed")).cloned().unwrap();
    assert_eq!((renamed.text("path"), renamed.text("from")), (Some("renamed.txt"), Some("a.txt")));
    git(root.path(), &["commit", "-qm", "rename"]);
    // A link out of the folder. (Windows gives no link to a person who is not set up to make one.)
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("/etc", root.path().join("linkdir")).unwrap();
        assert!(world.refused("projectDiff", vec![id.as_str().into(), "linkdir/hosts".into()]).await.contains("Invalid file"));
        fs::remove_file(root.path().join("linkdir")).unwrap();
    }
    fs::create_dir(root.path().join("sub")).unwrap();
    fs::write(root.path().join("sub/inside.txt"), "in\n").unwrap();
    fs::write(root.path().join("outside.txt"), "out\n").unwrap();
    let sub = world.project(&root.path().join("sub")).await;
    let changes = world.call("projectChanges", vec![sub.as_str().into()]).await.unwrap();
    assert!(changes.list("files").iter().any(|file| file.text("path") == Some("sub/inside.txt")));
    assert!(text(world.call("projectDiff", vec![sub.as_str().into(), "sub/inside.txt".into()]).await.unwrap().at("text")).contains("+in"));
    world.call("projectCommit", vec![sub.as_str().into(), "Only the subfolder".into()]).await.unwrap();
    let left = world.call("projectChanges", vec![sub.as_str().into()]).await.unwrap();
    assert_eq!(
        left.list("files").iter().filter_map(|file| file.text("path")).collect::<Vec<_>>(),
        ["outside.txt"],
        "files outside the project folder stay uncommitted"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn workspace_projects_have_no_folder_and_modes_need_one() {
    let root = repo(&[("a.txt", "x\n")]);
    let world = World::new(&[("b1", "Nova")]);
    let id = text(&world.call("createProject", vec![json!({ "name": "Planning", "description": "Q3" })]).await.unwrap()).to_owned();
    assert!(project(&world, &id).at("folder").is_null());
    assert!(world.refused("createProject", vec![json!({ "name": "" })]).await.contains("project name"));
    assert!(world.refused("revealProject", vec![id.as_str().into()]).await.contains("has no folder"));
    let chat = world.chat_of("b1");
    world.call("setChatProject", vec![chat.as_str().into(), id.as_str().into(), "yolo".into()]).await.unwrap();
    assert_eq!(world.chat(&chat).text("mode"), Some("default"), "modes need a folder");
    assert_eq!(world.call("chatProjectFolder", vec![chat.as_str().into()]).await.unwrap(), Value::Null);
    world.call("updateProject", vec![id.as_str().into(), json!({ "folder": root.path().to_string_lossy(), "name": "Planning repo" })]).await.unwrap();
    assert_eq!(project(&world, &id).text("name"), Some("Planning repo"));
    world.call("setChatProject", vec![chat.as_str().into(), id.as_str().into(), "plan".into()]).await.unwrap();
    assert_eq!(world.chat(&chat).text("mode"), Some("plan"));
    world.call("updateProject", vec![id.as_str().into(), json!({ "folder": null })]).await.unwrap();
    assert!(project(&world, &id).at("folder").is_null());
    assert_eq!(world.chat(&chat).text("mode"), Some("default"), "removing the folder turns the coding modes off");
    assert!(world.refused("updateProject", vec![id.as_str().into(), json!({ "folder": "/no/such/folder" })]).await.contains("Choose a folder"));
    assert!(world.refused("updateProject", vec![id.as_str().into(), json!({ "owner": "x" })]).await.contains("Unknown project field"));
}

#[tokio::test(flavor = "multi_thread")]
async fn project_todos_add_check_off_rename_reorder_and_delete() {
    let world = World::new(&[("b1", "Nova")]);
    let id = text(&world.call("createProject", vec![json!({ "name": "Launch" })]).await.unwrap()).to_owned();
    let add = |what: &'static str| {
        let (world, id) = (&world, id.clone());
        async move { text(&world.call("addTodo", vec![id.into(), what.into()]).await.unwrap()).to_owned() }
    };
    let (a, b, c) = (add("Write brief").await, add("Book room").await, add("Send invite").await);
    let order = || project(&world, &id).list("todos").iter().map(|todo| todo.text("text").unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(order(), ["Write brief", "Book room", "Send invite"]);
    world.call("updateTodo", vec![id.as_str().into(), a.as_str().into(), json!({ "done": true })]).await.unwrap();
    assert!(project(&world, &id).list("todos")[0].truthy("doneAt"), "checking off records when");
    add("Order food").await;
    world.call("updateTodo", vec![id.as_str().into(), a.as_str().into(), json!({ "done": false })]).await.unwrap();
    assert!(project(&world, &id).list("todos")[0].at("doneAt").is_null());
    world.call("updateTodo", vec![id.as_str().into(), b.as_str().into(), json!({ "text": "Book the big room" })]).await.unwrap();
    world.call("moveTodo", vec![id.as_str().into(), c.as_str().into(), json!(-1)]).await.unwrap();
    assert_eq!(order(), ["Write brief", "Send invite", "Book the big room", "Order food"]);
    world.call("moveTodo", vec![id.as_str().into(), a.as_str().into(), json!(-1)]).await.unwrap();
    assert_eq!(order()[0], "Write brief", "moving past the top does nothing");
    assert!(world.refused("moveTodo", vec![id.as_str().into(), a.as_str().into(), json!(3)]).await.contains("up or down"));
    world.call("deleteTodo", vec![id.as_str().into(), b.as_str().into()]).await.unwrap();
    assert_eq!(order().len(), 3);
    assert!(world.refused("updateTodo", vec![id.as_str().into(), b.as_str().into(), json!({ "done": true })]).await.contains("no longer exists"));
    assert!(world.refused("addTodo", vec![id.as_str().into(), " ".into()]).await.contains("1 to 500"));
    assert!(world.refused("updateTodo", vec![id.as_str().into(), a.as_str().into(), json!({ "done": "yes" })]).await.contains("Invalid"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_keeps_the_projects_todos_with_its_tools() {
    let world = World::new(&[("b1", "Nova")]);
    let id = text(&world.call("createProject", vec![json!({ "name": "Launch", "description": "Go" })]).await.unwrap()).to_owned();
    let chat = world.chat_of("b1");
    let source = ProjectTools::new(world.feature.others.clone(), world.feature.channels.repos.clone());
    // A chat outside a project has none of them.
    let loose = world.turn(&chat, "b1", None);
    assert!(world.tool_names(&*source, &loose).is_empty());
    world.ws.active.end(&mut world.ws.write(), &loose);
    world.call("setChatProject", vec![chat.as_str().into(), id.as_str().into()]).await.unwrap();
    let turn = world.turn(&chat, "b1", None);
    assert_eq!(world.tool_names(&*source, &turn), ["project_info", "todo_list", "todo_add", "todo_update"]);
    let added: Value = serde_json::from_str(&world.use_tool(&*source, &turn, "todo_add", json!({ "text": "Write brief" })).await.unwrap()).unwrap();
    assert_eq!(added.at("done"), &json!(false));
    let todo = added.text("id").unwrap().to_owned();
    world.use_tool(&*source, &turn, "todo_update", json!({ "id": todo, "done": true })).await.unwrap();
    let listed: Value = serde_json::from_str(&world.use_tool(&*source, &turn, "todo_list", json!({ "open_only": true })).await.unwrap()).unwrap();
    assert_eq!(listed, json!([]));
    let all: Value = serde_json::from_str(&world.use_tool(&*source, &turn, "todo_list", json!({})).await.unwrap()).unwrap();
    assert_eq!(all, json!([{ "id": todo, "text": "Write brief", "done": true }]));
    let info: Value = serde_json::from_str(&world.use_tool(&*source, &turn, "project_info", json!({})).await.unwrap()).unwrap();
    assert_eq!(info.at("name"), &json!("Launch"));
    assert_eq!(info.at("todos"), &json!({ "open": 0, "done": 1 }));
    let tools = source.tools(&world.ws, &turn);
    for _ in 0..20 {
        world.run_tool(&tools, &turn, "todo_add", json!({ "text": "More" })).await.unwrap();
    }
    let error = world.run_tool(&tools, &turn, "todo_add", json!({ "text": "One too many" })).await.unwrap_err();
    assert_eq!(error.to_string(), "Add at most 20 to-dos per reply.");
    // The bot loses the project: its tools refuse.
    world.ws.write().settings_mut().put("access", json!({ "allBots": false }));
    let error = world.use_tool(&*source, &turn, "todo_list", json!({})).await.unwrap_err();
    assert!(error.to_string().contains("doesn't have access to the project"), "{error}");
    world.ws.active.end(&mut world.ws.write(), &turn);
    turn.state().ended = true;
    let ended = world.use_tool(&*source, &turn, "todo_list", json!({})).await.unwrap_err();
    assert_eq!(ended.to_string(), "This turn is no longer active");
}

#[tokio::test(flavor = "multi_thread")]
async fn access_is_set_per_bot_and_a_removed_project_leaves_every_grant() {
    let world = World::new(&[("b1", "Nova"), ("b2", "Orbit")]);
    let id = text(&world.call("createProject", vec![json!({ "name": "Site" })]).await.unwrap()).to_owned();
    world.call("setBotAccess", vec!["b1".into(), json!({ "all": false, "projects": [id.as_str()] })]).await.unwrap();
    let access = |bot: &str| world.ws.read().bot(bot).unwrap().extra.at("access").clone();
    assert_eq!(access("b1"), json!({ "all": false, "projects": [id] }));
    assert!(world.refused("setBotAccess", vec!["b1".into(), json!({ "projects": ["nope"] })]).await.contains("Unknown project"));
    assert!(world.refused("setBotAccess", vec!["zzz".into(), json!({})]).await.contains("Unknown bot"));
    world.call("removeProject", vec![id.as_str().into()]).await.unwrap();
    assert_eq!(access("b1"), json!({ "all": false, "projects": [] }));
}
