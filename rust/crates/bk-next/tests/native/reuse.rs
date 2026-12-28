use super::*;

#[tokio::test]
async fn a_private_session_reopens_with_fresh_tools_and_no_engine() {
    let replay = Replay::start(|_, _| answer("All", " done.")).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    assert_eq!(rig.open_spec(spec.clone()).await["resumed"], false);
    let first = rig.host.session("chat").unwrap();
    rig.send("chat", "a", "one").await.unwrap();
    rig.call(call::CLOSE, json!({"sessionId":"chat"})).await.unwrap();
    assert!(first.is_parked());
    assert_eq!(rig.host.status().await.warm, 1);
    rig.send("chat", "stale", "not opened").await.expect_err("a parked session has no turn authority");

    spec.established = true;
    spec.has_replies = true;
    spec.tools.clear();
    assert_eq!(rig.open_spec(spec.clone()).await["resumed"], true);
    let second = rig.host.session("chat").unwrap();
    assert!(Arc::ptr_eq(&first, &second));
    assert!(!second.is_parked());
    assert!(second.reference().is_none());
    rig.send("chat", "b", "two").await.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    assert!(requests[0]["tools"].to_string().contains("_probe"));
    assert!(!requests[1]["tools"].to_string().contains("_probe"));

    rig.call(call::CLOSE, json!({"sessionId":"chat"})).await.unwrap();
    spec.approval = "ask".into();
    rig.open_spec(spec).await;
    assert!(first.is_closed());
    assert!(!Arc::ptr_eq(&first, &rig.host.session("chat").unwrap()));
    rig.call(call::CLOSE, json!({"sessionId":"chat","discard":true})).await.unwrap();
    assert!(rig.host.session("chat").is_none());
}

#[tokio::test]
async fn shared_temporary_and_hook_owned_sessions_are_never_parked() {
    let replay = Replay::start(|_, _| answer("unexpected", " call")).await;
    let rig = &replay.rig;
    let mut shared = replay.spec();
    shared.more.insert("sharedChat".into(), json!(true));
    let mut temporary = replay.spec();
    temporary.temporary = true;
    let mut hooked = replay.spec();
    hooked.plugin_hooks = vec!["onSessionEnd".into()];
    for spec in [shared, temporary, hooked] {
        rig.open_spec(spec).await;
        rig.call(call::CLOSE, json!({"sessionId":"chat"})).await.unwrap();
        assert!(rig.host.session("chat").is_none());
    }
    assert!(replay.requests().is_empty());
}

#[tokio::test]
async fn prior_expiry_cannot_evict_a_newer_park() {
    let replay = Replay::start(|_, _| answer("unexpected", " call")).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    rig.open_spec(spec.clone()).await;
    let first = rig.host.session("chat").unwrap();
    tokio::time::pause();
    let ttl = rig.host.warm_for(rig.host.cache_warming());
    first.close(false).await;
    tokio::task::yield_now().await;
    tokio::time::advance(ttl / 2).await;
    spec.established = true;
    rig.open_spec(spec).await;
    assert!(Arc::ptr_eq(&first, &rig.host.session("chat").unwrap()));
    first.close(false).await;
    tokio::task::yield_now().await;
    tokio::time::advance(ttl / 2 + Duration::from_millis(2)).await;
    tokio::task::yield_now().await;
    assert!(first.is_parked());
    assert!(!first.is_closed());
    tokio::time::advance(ttl).await;
    tokio::task::yield_now().await;
    assert!(first.is_closed());
    assert!(rig.host.session("chat").is_none());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn native_workspace_keeps_its_directory_when_an_alias_is_retargeted() {
    use std::{fs, os::unix::fs::symlink};
    let replay = Replay::start(|step, _| match step {
        1 | 5 => tool("read", json!({"filePath":"note"})),
        3 => tool("write", json!({"filePath":"new","content":"changed"})),
        _ => answer("Done", "."),
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    let base = rig.dir.path();
    let original = base.join("work");
    let other = base.join("other");
    let alias = base.join("alias");
    fs::create_dir(&other).unwrap();
    fs::write(original.join("note"), "original").unwrap();
    fs::write(other.join("note"), "outside-workspace").unwrap();
    fs::write(original.join("AGENTS.md"), "original-instructions").unwrap();
    fs::write(other.join("AGENTS.md"), "outside-workspace").unwrap();
    symlink(&original, &alias).unwrap();
    spec.folder = alias.to_string_lossy().into_owned();
    spec.coding = true;
    let opened = rig.open_spec(spec.clone()).await;
    assert!(opened["added"]["guidance"].as_str().unwrap().contains("original-instructions"));
    let first = rig.host.session("chat").unwrap();
    rig.send("chat", "a", "Read the note.").await.unwrap();
    let output = |index: usize| replay.requests()[index]["input"].as_array().unwrap().last().unwrap()["output"].as_str().unwrap().to_owned();
    assert!(output(1).contains("original"));

    // Redirect the selected path during the approval for the second call.
    let replacement = base.join("replacement");
    symlink(&other, &replacement).unwrap();
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(move |_| {
        fs::rename(&replacement, &alias).unwrap();
        json!({"allow":true})
    }));
    rig.send("chat", "b", "Create the file.").await.unwrap();
    assert!(output(3).contains("workspace directory changed"));
    assert!(!original.join("new").exists());
    assert!(!other.join("new").exists());

    *rig.workspace.on_permission.lock().unwrap() = None;
    rig.call(call::CLOSE, json!({"sessionId":"chat"})).await.unwrap();
    spec.established = true;
    spec.has_replies = true;
    let reopened = rig.open_spec(spec).await;
    assert!(!reopened.to_string().contains("outside-workspace"));
    assert!(Arc::ptr_eq(&first, &rig.host.session("chat").unwrap()));
    rig.send("chat", "c", "Read it again.").await.unwrap();
    assert!(output(5).contains("workspace directory changed"));
    assert!(!replay.requests().iter().any(|request| request.to_string().contains("outside-workspace")));
}

/// A provider caches the start of a request. What one turn sent has to come back unchanged in the next, up to and
/// with the last prompt's words. Only the lines of the turn itself (who speaks, the time) may differ.
#[tokio::test]
async fn the_next_turn_repeats_the_last_prompt_word_for_word() {
    let replay = Replay::start(|_, _| answer("Do", "ne.")).await;
    let rig = &replay.rig;
    let told = |said: &str, time: &str| format!("[Botkins: you are talking with Al.]\n{said}\n\n[Time zone: UTC; local time: {time}]");
    let user = |run: &str, text: &str| json!({"runId":run,"role":"user","text":text});
    *rig.workspace.history.lock().unwrap() = vec![user("one", "Check the plan")];
    rig.open_spec(replay.spec()).await;
    rig.send("chat", "one", &told("Check the plan", "4:40 AM")).await.unwrap();
    rig.workspace.history.lock().unwrap().extend([json!({"runId":"one","role":"assistant","text":"Done."}), user("two", "And now?")]);
    let mut spec = replay.spec();
    (spec.established, spec.has_replies) = (true, true);
    rig.open_spec(spec).await;
    rig.send("chat", "two", &told("And now?", "4:55 AM")).await.unwrap();
    let requests = replay.requests();
    assert_eq!((&requests[0]["tools"], &requests[0]["instructions"]), (&requests[1]["tools"], &requests[1]["instructions"]));
    let (first, next) = (&requests[0]["input"], &requests[1]["input"]);
    assert_eq!(first[0]["content"][0], json!({"type":"input_text","text":"Check the plan"}));
    assert_eq!(first[0]["content"][0], next[0]["content"][0]);
    assert_eq!(next[0]["content"].as_array().unwrap().len(), 1);
    assert!(first[0]["content"][1]["text"].as_str().unwrap().contains("4:40 AM") && !next.to_string().contains("4:40 AM"));
    assert_eq!(next[2]["content"][0]["text"], "And now?");
}
