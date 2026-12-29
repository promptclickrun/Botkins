//! Offline transport pilot. Delay the same admitted connector calls in all
//! arms. Measure first dispatch through last reply, excluding startup and
//! inference. The control follows the same prompt, tool cards and script.
use super::*;
use std::time::Instant;

#[derive(Default)]
struct Observed {
    first: Option<Instant>,
    elapsed: Duration,
    active: usize,
    peak: usize,
    order: Vec<usize>,
    exclusive: bool,
    overlap: bool,
}

fn dispatch(body: &Value, count: usize, mode: &str, mixed: bool) -> Vec<Value> {
    let suffix = match mode {
        "deferred" => "_tool_call",
        "code" => "_execute",
        _ => "_probe",
    };
    let name = body["tools"].as_array().unwrap().iter().filter_map(|v| v["name"].as_str()).find(|s| s.ends_with(suffix)).unwrap();
    let mut items = Vec::new();
    let mut frames = Vec::new();
    let input = |index: usize| {
        let kind = if mixed && index == 3 {
            "write"
        } else if mixed && index == 6 {
            "unknown"
        } else {
            "read_rows"
        };
        if mode == "direct" { json!({"index":index}) } else { json!({"name":kind,"args":{"index":index}}) }
    };
    if mode == "code" {
        let args = (0..count).map(|index| format!("tools.botkins_tool_call({})", input(index))).collect::<Vec<_>>().join(",");
        return tool(name, json!({"code":format!("return await Promise.all([{args}]);")}));
    }
    for index in 0..count {
        let item = json!({"type":"function_call","id":format!("fc{index}"),"call_id":format!("c{index}"),
            "name":name,"arguments":input(index).to_string(),"status":"completed"});
        frames.push(json!({"type":"response.output_item.done","output_index":index,"item":item}));
        items.push(item);
    }
    let mut end = completed(&items[0]);
    end["response"]["output"] = items.into();
    frames.push(end);
    frames
}

async fn measure(mode: &'static str, count: usize, mixed: bool, slow: bool) -> (usize, Duration) {
    let replay = Replay::start(move |index, body| if index == 1 { dispatch(body, count, mode, mixed) } else { answer("Checked", ".") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.code_mode = mode == "code";
    spec.approval = "all".into();
    spec.more.insert("parallelReads".into(), json!(["read_rows", "probe"]));
    spec.tools[0].read_only = Some(mode == "direct");
    spec.tools[0].skip_permission = true;
    if mode != "direct" {
        spec.tools[0].name = "tool_call".into();
    }
    let seen = Arc::new(Mutex::new(Observed::default()));
    let start = seen.clone();
    fn index(args: &Value) -> usize {
        args.get("index").unwrap_or(&args["args"]["index"]).as_u64().unwrap() as usize
    }
    *rig.workspace.delay_tool.lock().unwrap() = Some(Box::new(move |args| {
        let n = index(args);
        let mut book = start.lock().unwrap();
        book.first.get_or_insert_with(Instant::now);
        let write = args["name"] == "write" || args["name"] == "unknown";
        if book.exclusive || (write && book.active > 0) {
            book.overlap = true
        }
        book.exclusive = write;
        book.active += 1;
        book.peak = book.peak.max(book.active);
        book.order.push(n);
        Duration::from_millis(if slow && n == 0 { 95 } else { 19 + (n % 4) as u64 * 3 })
    }));
    let finish = seen.clone();
    *rig.workspace.on_tool.lock().unwrap() = Some(Box::new(move |args| {
        let mut book = finish.lock().unwrap();
        book.active -= 1;
        book.exclusive = false;
        book.elapsed = book.first.unwrap().elapsed();
        ToolAnswer { content: vec![json!({"type":"text","text":json!({"index":index(args)}).to_string()})], is_error: false }
    }));
    rig.open_spec(spec).await;
    let sent = timeout(Duration::from_secs(8), rig.send("chat", "t1", "Read the selected records.")).await.unwrap().unwrap();
    assert_eq!(sent.text, "Checked.");
    let req = replay.requests();
    assert_eq!(req.len(), 2);
    assert!(!req[0].to_string().contains("parallelReads"));
    let rows = req[1]["input"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["type"] == "function_call_output")
        .map(|r| serde_json::from_str::<Value>(r["output"].as_str().unwrap()).unwrap())
        .collect::<Vec<_>>();
    let ordered = if mode == "code" { rows[0].as_array().unwrap() } else { &rows };
    assert_eq!(ordered, &(0..count).map(|i| json!({"index":i})).collect::<Vec<_>>(), "{mode}");
    let book = seen.lock().unwrap();
    assert_eq!(book.active, 0);
    assert!(!book.overlap, "{mode} {:?}", book.order);
    assert!(book.peak <= 4);
    assert_eq!(book.order.len(), count);
    if mixed {
        assert_eq!(book.order[3], 3);
        assert_eq!(book.order[6], 6);
    }
    (book.peak, book.elapsed)
}

#[tokio::test]
async fn groups_verified_reads_only_and_preserves_rows_and_effect_order() {
    if !bk_base::experiments::enabled("parallel-reads") {
        return;
    }
    for mode in ["direct", "deferred", "code"] {
        for count in [1, 4, 10] {
            let (peak, _) = measure(mode, count, false, count == 10).await;
            assert_eq!(peak, count.min(4), "{mode} {count}");
        }
        if mode != "direct" {
            let (peak, _) = measure(mode, 10, true, true).await;
            assert_eq!(peak, 3, "{mode}");
        }
    }
}

#[tokio::test]
#[ignore = "paired local performance experiment"]
async fn read_pilot() {
    for repeat in 0..5 {
        for mode in ["direct", "deferred", "code"] {
            for count in [1, 4, 10] {
                let (peak, elapsed) = measure(mode, count, false, count == 10).await;
                println!(
                    "READ_PILOT {}",
                    json!({"parallel":bk_base::experiments::enabled("parallel-reads"),
                "repeat":repeat,"mode":mode,"count":count,"peak":peak,"elapsedUs":elapsed.as_micros()})
                );
            }
        }
    }
}

#[tokio::test]
async fn stop_and_steer_during_parallel_reads_never_start_the_queued_calls() {
    if !bk_base::experiments::enabled("parallel-reads") {
        return;
    }
    for steer in [false, true] {
        for mode in ["direct", "deferred", "code"] {
            let replay = Replay::start(move |index, body| if index == 1 { dispatch(body, 10, mode, false) } else { answer("Updated", ".") }).await;
            let rig = &replay.rig;
            let mut spec = replay.spec();
            spec.code_mode = mode == "code";
            spec.approval = "all".into();
            spec.more.insert("parallelReads".into(), json!(["read_rows", "probe"]));
            spec.tools[0].read_only = Some(mode == "direct");
            if mode != "direct" {
                spec.tools[0].name = "tool_call".into();
            }
            spec.tools[0].skip_permission = true;
            let hold = CancellationToken::new();
            *rig.workspace.hold.lock().unwrap() = Some(hold.clone());
            rig.open_spec(spec).await;
            let count = || rig.workspace.log().iter().filter(|item| matches!(item, Seen::Tool { .. })).count();
            let correction = async {
                eventually("first group admitted", || count() >= 4).await;
                assert_eq!(count(), 4);
                if steer {
                    assert_eq!(rig.call(call::STEER, json!({"sessionId":"chat","message":{"prompt":"Use only the first four records."}})).await.unwrap(), true);
                    hold.cancel();
                } else {
                    rig.call(call::ABORT, json!({"sessionId":"chat"})).await.unwrap();
                }
            };
            let (sent, ()) = timeout(Duration::from_secs(6), async { tokio::join!(rig.send("chat", "t1", "Read ten records."), correction) }).await.unwrap();
            assert_eq!(sent.unwrap().text, if steer { "Updated." } else { "" }, "{mode}");
            let requests = replay.requests();
            assert_eq!(requests.len(), if steer { 2 } else { 1 }, "{mode}");
            if steer {
                assert_eq!(requests[1]["input"].to_string().matches("Use only the first four").count(), 1);
            }
            assert_eq!(count(), 4);
            assert!(rig.workspace.events("job.left_running").is_empty());
        }
    }
}

#[tokio::test]
async fn a_throttled_read_is_not_replayed_or_allowed_to_discard_a_sibling() {
    if !bk_base::experiments::enabled("parallel-reads") {
        return;
    }
    let replay = Replay::start(|index, body| if index == 1 { dispatch(body, 4, "direct", false) } else { answer("Partial result", ".") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.approval = "all".into();
    spec.more.insert("parallelReads".into(), json!(["probe"]));
    spec.tools[0].read_only = Some(true);
    spec.tools[0].skip_permission = true;
    *rig.workspace.on_tool.lock().unwrap() = Some(Box::new(|args| {
        let throttled = args["index"] == 1;
        let text = if throttled { "HTTP 429: retry later.".into() } else { format!("row={}", args["index"]) };
        ToolAnswer { content: vec![json!({"type":"text","text":text})], is_error: throttled }
    }));
    rig.open_spec(spec).await;
    assert_eq!(rig.send("chat", "t1", "Read the records.").await.unwrap().text, "Partial result.");
    let requests = replay.requests();
    let rows: Vec<_> =
        requests[1]["input"].as_array().unwrap().iter().filter(|r| r["type"] == "function_call_output").map(|r| r["output"].as_str().unwrap()).collect();
    assert_eq!(rows.len(), 4);
    assert!(rows[1].contains("429"));
    assert_eq!([rows[0], rows[2], rows[3]], ["row=0", "row=2", "row=3"]);
    assert_eq!(rig.workspace.log().iter().filter(|e| matches!(e, Seen::Tool { .. })).count(), 4);
}
