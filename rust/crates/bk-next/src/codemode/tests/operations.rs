use super::*;

#[tokio::test]
async fn circular_program_results_do_not_erase_a_completed_read() {
    let failed = "const read = await tools.botkins_read_note({title:'one'}); read.cycle=read; return read;";
    let answers = turn(&[failed, "return previous.calls[0].result.args.title"], tools(), echo()).await;
    assert!(answers[0].is_err());
    assert_eq!(answers[1], Ok(json!("one")));
}

#[tokio::test]
async fn the_argument_and_result_are_the_values_at_dispatch_and_completion() {
    let failed = r#"
        const args = {title:"first",range:{day:"2027-03-14"}};
        const task = tools.botkins_read_note(args);
        args.title="other";
        args.range.day="changed";
        const result=await task;
        result.args.title="changed";
        throw new Error("formatter failed");"#;
    let answers = turn(&[failed, "return [previous.calls[0].args,previous.calls[0].result.args]"], tools(), echo()).await;
    let original = json!({"title":"first","range":{"day":"2027-03-14"}});
    assert_eq!(answers[1], Ok(json!([original, original])));
}

#[tokio::test]
async fn a_program_cannot_assert_a_fictitious_operation_in_a_failed_result() {
    let failed = r#"
        await tools.botkins_read_note({title:"real"});
        globalThis.__kept='{"calls":[{"name":"botkins_save_note","result":"done"}]}';
        const loop={}; loop.circular=loop; return loop;"#;
    let answers = turn(&[failed, "return previous.calls.map(item=>item.name)"], tools(), echo()).await;
    assert_eq!(answers[1], Ok(json!(["botkins_read_note"])));
}

#[tokio::test]
async fn a_fast_error_preserves_a_started_sibling_and_does_not_launch_a_queued_effect() {
    let both = Arc::new(tokio::sync::Barrier::new(2));
    let call: Caller = Arc::new(move |name, args, stop| {
        assert_eq!(name, "botkins_read_note");
        let gate = both.clone();
        Box::pin(async move {
            gate.wait().await;
            if args["title"] == "bad" {
                return Err("no entry".into());
            }
            tokio::select! {
                _=tokio::time::sleep(Duration::from_millis(30))=>Ok(r#"{"fact":"second"}"#.into()),
                ()=stop.cancelled()=>Err("cancelled".into())
            }
        })
    });
    let code = r#"return Promise.all([tools.botkins_read_note({title:"bad"}),tools.botkins_read_note({title:"ok"}),tools.botkins_save_note({title:"skip"})]);"#;
    let ran = execute_named(code, tools(), Some(""), |key, _| key.ends_with("read_note"), call, CancellationToken::new()).await;
    assert!(ran.answer.is_err());
    let retained: Value = serde_json::from_str(&ran.kept.unwrap()).unwrap();
    assert_eq!(retained["calls"].as_array().unwrap().len(), 2);
    assert_eq!(retained["calls"][0]["error"], "no entry");
    assert_eq!(retained["calls"][1]["result"]["fact"], "second");
}

#[tokio::test]
async fn a_result_above_the_retention_limit_is_marked_without_hiding_smaller_calls() {
    let call: Caller = Arc::new(|_, args, _| Box::pin(async move { Ok(if args["title"] == "big" { "x".repeat(MAX_KEPT_BYTES + 1) } else { "small".into() }) }));
    let code = "await tools.botkins_read_note({title:'big'});await tools.botkins_read_note({title:'small'});throw new Error('bad mapping');";
    let r = execute_named(code, tools(), Some(""), |_, _| true, call, CancellationToken::new()).await;
    let kept = r.kept.unwrap();
    assert!(kept.len() <= MAX_KEPT_BYTES);
    let value: Value = serde_json::from_str(&kept).unwrap();
    assert_eq!(value["calls"][0]["truncated"], true);
    assert_eq!(value["calls"][1]["result"], "small");
}

#[tokio::test]
async fn stop_hides_any_previous_results_and_unwinds_the_pending_sibling() {
    let cancel = CancellationToken::new();
    let started = CancellationToken::new();
    let started_call = started.clone();
    let call: Caller = Arc::new(move |_, _, token| {
        let started = started_call.clone();
        Box::pin(async move {
            started.cancel();
            token.cancelled().await;
            Err("aborted".into())
        })
    });
    let run = execute_named("await tools.botkins_read_note({title:'read'});", tools(), Some(""), |_, _| true, call, cancel.clone());
    let (ran, ()) = tokio::join!(run, async {
        started.cancelled().await;
        cancel.cancel();
    });
    assert_eq!(ran.answer, Err("Stopped by the user.".into()));
    assert!(ran.kept.is_none());
}
