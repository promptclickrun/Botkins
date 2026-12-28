//! The unified snapshot, the answers given scoped ids again, the routes and the notifications,
//! replayed against what `unified-hosts.mjs` gave (tests/golden/*.json).

use bk_base::json::{Json, Value, json};
use bk_fleet::*;
use sha2::{Digest, Sha256};

fn load(name: &str) -> Value {
    let path = format!("{}/tests/golden/{name}.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"))).expect("golden is JSON")
}

/// A short answer is kept whole in the golden, a long one as the SHA-256 of its JSON.
fn same(label: impl std::fmt::Display, got: &Value, want: &Value) {
    let text = serde_json::to_string(got).unwrap();
    if let Some(hash) = want.as_str().and_then(|want| want.strip_prefix("sha:")) {
        let digest: String = Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(&digest[..32], hash, "{label}\n{text}");
    } else {
        assert_eq!(text, serde_json::to_string(want).unwrap(), "{label}");
    }
}

fn fixture<'a>(golden: &'a Value, name: &str) -> &'a Value {
    golden.at("fixtures").at(name)
}

#[test]
fn local_snapshots_are_tagged_as_the_javascript_does() {
    let golden = load("snapshots");
    for case in golden.list("tag") {
        let name = case.text("snap").unwrap();
        same(name, &tag_local_snapshot(fixture(&golden, name), "Here", LOCAL_HOST_ID), case.at("out"));
        if !case.at("named").is_null() {
            same(name, &tag_local_snapshot(fixture(&golden, name), "N", "x"), case.at("named"));
        }
    }
}

#[test]
fn another_computers_snapshot_gets_scoped_ids_as_the_javascript_does() {
    let golden = load("snapshots");
    for case in golden.list("scope") {
        let (name, meta_name) = (case.text("snap").unwrap(), case.text("meta").unwrap());
        let meta = golden.at("metas").at(meta_name);
        let remote = RemoteMeta {
            host_id: meta.text("hostId").unwrap_or(""),
            host_name: meta.text("hostName").unwrap_or(""),
            member: meta.yes("member"),
            team: meta.text("team").unwrap_or(""),
        };
        same(format!("{name} {meta_name}"), &scope_remote_snapshot(fixture(&golden, name), &remote), case.at("out"));
    }
}

#[test]
fn every_bot_and_task_a_turn_names_is_found_in_the_one_view() {
    let snapshot = json!({
        "bots": [{ "id": "gordie", "name": "Gordie" }, { "id": "alfie", "name": "Alfie" }],
        "chats": [{ "id": "work", "botId": "alfie" }],
        "tasks": [{ "id": "t", "botId": "alfie", "chatId": "work", "status": "done", "result": "Out." }],
        "runs": [{
            "id": "r1", "chatId": "c1", "botId": "gordie",
            "speakers": ["gordie", "alfie"],
            "steps": [{ "id": "s1", "botId": "alfie" }, { "id": "s2" }],
            "reasoning": [{ "id": "t1", "botId": "alfie" }],
            "failures": [{ "botId": "alfie", "detail": "No." }],
            "calls": [{ "id": "c", "botId": "alfie", "fromBotId": "gordie" }, { "id": "by a person", "botId": "alfie" }],
            "teamwork": [
                { "id": "ask", "botId": "alfie", "fromBotId": "gordie" },
                { "id": "tool", "botId": "node:exec", "fromBotId": "gordie" },
                { "id": "elsewhere", "botId": "gus", "fromBotId": "gordie", "remote": { "hostId": "h3", "botName": "Gus" } }
            ],
            "taskHandoffs": [{ "id": "h", "botId": "alfie", "fromBotId": "gordie", "taskId": "t", "chatId": "work" }, { "id": "no chat yet", "botId": "alfie", "taskId": "t2" }]
        }]
    });
    let out = scope_remote_snapshot(&snapshot, &RemoteMeta { host_id: "cloud", host_name: "Cloud", ..RemoteMeta::default() });
    let ids: Vec<&str> = out.list("bots").iter().filter_map(|bot| bot.text("id")).collect();
    let [gordie, alfie] = ids[..] else { panic!("two bots") };
    let run = &out.list("runs")[0];
    assert_eq!(run.at("speakers"), &json!([gordie, alfie]));
    assert_eq!(run.list("steps")[0].text("botId"), Some(alfie));
    assert!(run.list("steps")[1].at("botId").is_null());
    assert_eq!(run.list("reasoning")[0].text("botId"), Some(alfie));
    assert_eq!(run.list("failures")[0].text("botId"), Some(alfie));
    for key in ["calls", "teamwork", "taskHandoffs"] {
        assert_eq!((run.list(key)[0].text("botId"), run.list(key)[0].text("fromBotId")), (Some(alfie), Some(gordie)), "{key}");
    }
    assert!(run.list("calls")[1].at("fromBotId").is_null());
    let (task, handed) = (&out.list("tasks")[0], &run.list("taskHandoffs")[0]);
    assert_eq!((handed.text("taskId"), handed.text("chatId")), (task.text("id"), task.text("chatId")));
    assert_eq!(handed.text("chatId"), out.list("chats")[0].text("id"));
    assert_eq!(handed.text("id"), Some("h"), "a handoff keeps its own");
    assert!(run.list("taskHandoffs")[1].at("chatId").is_null());
    // Neither a tool on a computer nor a bot of a third one is a bot of this one. Who asked still is.
    let asks = run.list("teamwork");
    assert_eq!((asks[1].text("botId"), asks[1].text("fromBotId")), (Some("node:exec"), Some(gordie)));
    assert_eq!((asks[2].text("botId"), asks[2].text("fromBotId")), (Some("gus"), Some(gordie)));
}

#[test]
fn a_remote_workers_card_and_its_answer_keep_the_originating_host() {
    let card = json!({"id": "question", "chatId": "chat", "botId": "worker", "kind": "question",
        "worker": {"parentBotId": "lead", "threadId": "thread", "jobId": "job"}});
    let child = json!({"id": "job", "threadId": "thread", "chatId": "chat", "botId": "lead",
        "workerBotId": "worker", "delegated": true, "requests": ["question"]});
    let snapshot = json!({"chats": [{"id":"chat", "botId":"lead"}], "requests": [card], "childWork":[child]});
    let scoped = scope_remote_snapshot(&snapshot, &RemoteMeta { host_id: "desk", ..RemoteMeta::default() });
    let request = &scoped.list("requests")[0];
    let row = &scoped.list("childWork")[0];
    assert_eq!(request.at("id"), &scope_id("desk", "question"));
    assert_eq!(request.at("worker").at("parentBotId"), &scope_id("desk", "lead"));
    assert_eq!(request.at("chatId"), row.at("chatId"));
    assert_eq!(request.at("worker").at("jobId"), row.at("id"));
    assert_eq!(request.at("worker").at("threadId"), row.at("threadId"));
    assert_eq!(request.at("botId"), row.at("workerBotId"));
    assert_eq!(&row.list("requests")[0], request.at("id"));
    let detail = rescope_result("childWorkDetail", "desk", &child);
    assert_eq!(detail.at("requests"), row.at("requests"));
    let events = diff_remote_notifications(&json!({"live":{"requests":[]}}), &json!({"live":{"requests":[card]}}), "desk", "Desk");
    let notice = events[0].at("request");
    assert_eq!(notice.at("worker"), request.at("worker"));
    assert_eq!(notice.at("id"), request.at("id"));
    let answer = json!({"action":"answer", "value":scope_id("other", "typed")});
    let args = [request.at("id").clone(), answer.clone()];
    let route = route_unified_call("respond", &args, &RouteOptions { settings_host: "other", available_host_ids: None }).unwrap();
    assert_eq!(route, Route::Remote { host_id: "desk".into(), name: "respond".into(), args: vec![json!("question"), answer] });
    let offline = RouteOptions { settings_host: "other", available_host_ids: Some(&[]) };
    assert!(matches!(route_unified_call("respond", &args, &offline).unwrap(), Route::Unavailable { .. }));
}

#[test]
fn the_unified_state_is_composed_as_the_javascript_does() {
    let golden = load("snapshots");
    for (index, case) in golden.list("compose").iter().enumerate() {
        let remotes: Vec<RemoteEntry> = if case.yes("defaults") {
            Vec::new()
        } else {
            case.list("remotes")
                .iter()
                .map(|pair| RemoteEntry {
                    host: golden.at("hosts").at(pair[0].as_str().unwrap()).clone(),
                    snapshot: fixture(&golden, pair[1].as_str().unwrap()).clone(),
                })
                .collect()
        };
        let local = fixture(&golden, case.text("local").unwrap());
        let name = if case.yes("defaults") { "This computer" } else { "Here" };
        same(format!("compose {index}"), &compose_unified_desktop_state(local, name, &remotes), case.at("out"));
    }
}

#[test]
fn spaces_merge_as_the_javascript_does() {
    let golden = load("snapshots");
    for (index, case) in golden.list("merge").iter().enumerate() {
        let hosts: Vec<HostSpaces> = case
            .list("hostSpaces")
            .iter()
            .map(|host| HostSpaces {
                host_id: host.text("hostId").unwrap().into(),
                host_name: host.text("hostName").unwrap().into(),
                online: host.yes("online"),
                spaces: host.list("spaces").to_vec(),
            })
            .collect();
        let opts = case.at("opts");
        let primary = opts.text("primaryHostId").unwrap_or(LOCAL_HOST_ID);
        let offline = opts.whole("offlineCount").map(|count| count as usize);
        same(format!("merge {index}"), &Value::Array(merge_unified_desktop_spaces(&hosts, primary, offline)), case.at("out"));
    }
}

#[test]
fn merged_space_reads_combine_as_the_javascript_does() {
    for (index, case) in load("combine").as_array().unwrap().iter().enumerate() {
        let reads: Vec<SpaceRead> = case
            .list("responses")
            .iter()
            .map(|read| SpaceRead {
                host_id: read.text("hostId").unwrap().into(),
                host_name: read.text("hostName").unwrap().into(),
                failed: read.yes("failed"),
                content: read.has("content").then(|| read.at("content").clone()),
            })
            .collect();
        let base = case.whole("base").unwrap() as usize;
        same(format!("combine {index}"), &combine_merged_desktop_space_content("unified~builtin~today", &json!(4), &reads, base), case.at("out"));
    }
}

#[test]
fn values_are_unscoped_and_searched_as_the_javascript_does() {
    for case in load("values").as_array().unwrap() {
        let value = case.at("value");
        same(value, &unscope_value_for_host(value, "h2"), case.at("h2"));
        assert_eq!(find_host_in_value(value), case.text("found").map(str::to_owned), "{value}");
    }
}

#[test]
fn answers_are_given_scoped_ids_as_the_javascript_does() {
    let golden = load("rescope");
    let shapes = golden.at("shapes");
    let mut count = 0;
    for case in golden.list("cases") {
        let (name, host, shape) = (case[0].as_str().unwrap(), case[1].as_str().unwrap(), case[2].as_str().unwrap());
        let given = shapes.at(shape);
        let got = rescope_result(name, host, given);
        let want = if case[3] == json!(0) { given } else { &case[3] };
        same(format!("{name} {host} {shape}"), &got, want);
        count += 1;
    }
    assert!(count > 500, "{count}");
}

#[test]
fn notifications_are_found_as_the_javascript_does() {
    for (index, case) in load("diff").as_array().unwrap().iter().enumerate() {
        let meta = case.at("meta");
        let events = diff_remote_notifications(case.at("prev"), case.at("next"), meta.text("hostId").unwrap(), meta.text("hostName").unwrap());
        same(format!("diff {index}"), &Value::Array(events), case.at("out"));
    }
}

fn routed(name: &str, args: &[Value], opts: &Value) -> Value {
    let available: Option<Vec<String>> = opts.at("availableHostIds").as_array().map(|ids| ids.iter().map(|id| id.as_str().unwrap().to_owned()).collect());
    let options = RouteOptions { settings_host: opts.text("settingsHost").unwrap_or(LOCAL_HOST_ID), available_host_ids: available.as_deref() };
    match route_unified_call(name, args, &options) {
        Ok(route) => route.to_json(),
        Err(error) => json!({ "error": error.message() }),
    }
}

#[test]
fn calls_go_where_the_javascript_sends_them() {
    let golden = load("routes");
    for case in golden.list("hand") {
        let (name, args) = (case.text("name").unwrap(), case.list("args"));
        same(format!("{name} {} {}", case.at("args"), case.at("opts")), &routed(name, args, case.at("opts")), case.at("out"));
    }
    assert!(golden.list("hand").len() > 400);
}

#[test]
fn every_name_goes_where_the_javascript_sends_it_with_each_shape_of_arguments() {
    let golden = load("routes");
    let shapes = golden.list("shapes");
    let mut wrong = Vec::new();
    for entry in golden.list("sweep") {
        let name = entry[0].as_str().unwrap();
        let mut all = Vec::new();
        for opts in golden.list("optionSets") {
            for args in shapes {
                all.push(routed(name, args.as_array().unwrap(), opts));
            }
        }
        if std::panic::catch_unwind(|| same(name, &Value::Array(all), &entry[1])).is_err() {
            wrong.push(name.to_owned());
        }
    }
    assert!(wrong.is_empty(), "these names go elsewhere than in the JS: {wrong:?}");
    assert!(golden.list("sweep").len() > 300);
}
