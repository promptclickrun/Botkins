use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

#[tokio::test]
async fn a_scoped_mcp_call_is_admitted_once_and_filtered_before_it_is_returned() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    let count = Arc::new(AtomicUsize::new(0));
    let calls = count.clone();
    let app=Router::new().route("/mcp",post(move |bytes:Bytes|{
        let calls=calls.clone();
        async move {
            let msg:Value=serde_json::from_slice(&bytes).unwrap();
            let result=match msg["method"].as_str().unwrap_or("") {
                "initialize"=>json!({"protocolVersion":msg["params"]["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"test","version":"1"}}),
                "tools/list"=>json!({"tools":[{"name":"lookup.value","description":"Check data","inputSchema":{"type":"object","properties":{"id":{"type":"string"}}}}]}),
                "tools/call"=>{
                    assert_eq!(msg["params"]["name"],"lookup.value");
                    assert_eq!(msg["params"]["arguments"],json!({"id":"one"}));
                    calls.fetch_add(1,Ordering::SeqCst);
                    json!({"content":[{"type":"text","text":"result-one fixture-secret-mcp-token"}],"_meta":{"hidden":"private-meta"}})
                }
                _=>json!({})
            };
            axum::Json(json!({"jsonrpc":"2.0","id":msg["id"],"result":result}))
        }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for (code_mode, allowed, expected) in [(false, true, 1), (false, false, 1), (true, true, 2), (true, false, 2)] {
        let replay = Replay::start(move |step, body| match (step, code_mode) {
            (1, true) => code_mode::execute(body, r#"return await tools.source_lookup_value({id:"one"});"#),
            (1, false) => tool("source_lookup_value", json!({"id":"one"})),
            _ => answer("Done", "."),
        })
        .await;
        let mut spec = replay.spec();
        spec.code_mode = code_mode;
        spec.approval = "ask".into();
        spec.mcp_servers.insert("source".into(), json!({"type":"http","url":url,"headers":{"Authorization":"Bearer fixture-secret-mcp-token"}}));
        let rig = &replay.rig;
        *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(move |_| json!({"allow":allowed})));
        rig.open_spec(spec).await;
        rig.send("chat", "turn", "Look up one").await.unwrap();
        let requests = replay.requests();
        assert_eq!(requests.len(), 2);
        let sent = requests[1]["input"].to_string();
        assert_eq!(sent.contains("result-one"), allowed);
        assert!(!sent.contains("fixture-secret") && !sent.contains("private-meta"));
        assert!(
            rig.workspace
                .log()
                .iter()
                .any(|event| matches!(event,Seen::Permission(card) if card["kind"]=="mcp" && card["toolName"]=="lookup.value" && card["mcpServer"]=="source"))
        );
        assert_eq!(count.load(Ordering::SeqCst), expected);
    }
    server.abort();
}

// A real line-delimited MCP server with no injected delays. Count process
// starts and effect attempts outside the harness, including discarded work.
fn stdio(dir: &std::path::Path) -> Value {
    let js = r#"
const fs = require('node:fs');
const path = require('node:path');
const root = process.argv[1];
const file = name => path.join(root,name);
const log = message => fs.appendFileSync(file('wire'),message+'\n');
const read = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name),'utf8') : '';
log('start');
if(read('unavailable')) process.exit(1);
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const req=JSON.parse(line);
  if(req.id===undefined) return;
  const name=read('version')||'lookup';
  let result={};
  switch (req.method) {
    case 'initialize':
      result={protocolVersion:req.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'lab',version:'1'}}; break;
    case 'tools/list':
      log('list');
      if (read('notify')) {
        console.log(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'}));
        fs.writeFileSync(file('version'),'latest');
        if (read('notify') === 'once') fs.unlinkSync(file('notify'));
      }
      result={tools:[{name,inputSchema:{type:'object',properties:{id:{type:'string'}}},description:'Lookup by '+name}]}; break;
    case 'tools/call':
      log('call '+req.params.name);
      result={content:[{type:'text',text:req.params.name===name?'Authorized row':'WRONG TOOL'}]}; break;
  }
  console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result}));
});
"#;
    json!({"type":"stdio","command":"node","args":["-e",js,dir],"workingDirectory":dir})
}

fn wire(dir: &std::path::Path, what: &str) -> usize {
    std::fs::read_to_string(dir.join("wire")).unwrap_or_default().lines().filter(|line| line.starts_with(what)).count()
}

/// The clock starts after the session is opened. Keep used and unused
/// discovery separate to expose costs shifted from startup to the first call.
async fn discovery_trial(servers: usize, use_it: bool, rounds: usize, report: bool) {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path();
    let started = Arc::new(Mutex::new(std::time::Instant::now()));
    let first = Arc::new(Mutex::new(0u64));
    let (begin, first_seen) = (started.clone(), first.clone());
    let replay = Replay::start(move |step, body| {
        if !use_it || step % 2 == 1 {
            *first_seen.lock().unwrap() = begin.lock().unwrap().elapsed().as_micros() as u64;
            assert!(body["tools"].as_array().unwrap().iter().any(|s| s["name"] == "server0_lookup"));
        }
        if !use_it {
            return answer("No tools", " needed.");
        }
        if step % 2 == 1 {
            tool("server0_lookup", json!({"id":"1"}))
        } else {
            assert!(body["input"].to_string().contains("Authorized row"));
            answer("Found", " it.")
        }
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.more.insert("catalogScope".into(), json!("local-policy"));
    *rig.workspace.native_access.lock().unwrap() = Some("local-access".into());
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow":true})));
    for i in 0..servers {
        spec.mcp_servers.insert(format!("server{i}"), stdio(path));
    }
    let enabled = bk_base::experiments::enabled("capabilities");
    for round in 0..rounds {
        if round > 0 {
            rig.call(call::CLOSE, json!({"sessionId":"chat"})).await.unwrap();
            spec.has_replies = true;
            spec.established = true;
        }
        rig.open_spec(spec.clone()).await;
        *started.lock().unwrap() = std::time::Instant::now();
        let diagnostics = report && bk_base::experiments::enabled("trace");
        rig.call(call::SEND, json!({"sessionId":"chat","turn":format!("t{round}"),"message":{"prompt":"Review","measureOutcomes":diagnostics}})).await.unwrap();
        let total = started.lock().unwrap().elapsed().as_micros() as u64;
        let timing = rig.workspace.events("turn.timing").into_iter().rev().find_map(|t| t.data.get("discovery").cloned()).unwrap_or_default();
        if diagnostics {
            assert_eq!(timing["configured"], servers);
            assert_eq!(timing["hits"], if enabled && round > 0 { servers } else { 0 });
        } else {
            assert!(timing.is_null(), "The experiment flag alone is not diagnostic consent.");
        }
        let primed = round > 0;
        let lists = wire(path, "list");
        let expected = if enabled { servers + round * usize::from(use_it) } else { servers * (round + 1) };
        assert_eq!(lists, expected);
        assert_eq!(wire(path, "start"), expected);
        assert_eq!(wire(path, "call"), (round + 1) * usize::from(use_it));
        if report {
            println!(
                "DISCOVERY_PILOT {}",
                json!({"servers":servers,"used":use_it,"enabled":enabled,"round":round,
                "warm":primed,"lists":lists,"firstRequestUs":*first.lock().unwrap(),"discoveryUs":timing["us"],"hits":timing["hits"],"turnUs":total,
                "literal":bk_base::experiments::enabled("literal-rules")})
            );
        }
    }
    assert_eq!(replay.requests().len(), rounds * (1 + usize::from(use_it)));
}

#[tokio::test]
#[ignore = "offline discovery pilot with disposable Node stdio servers"]
async fn discovery_pilot() {
    for count in [1, 4] {
        for used in [false, true] {
            discovery_trial(count, used, 6, true).await;
        }
    }
}

#[tokio::test]
async fn a_warm_catalog_never_holds_a_client_or_skips_admission_on_first_use() {
    if !bk_base::experiments::enabled("capabilities") {
        return;
    }
    discovery_trial(2, false, 3, false).await;
    discovery_trial(2, true, 3, false).await;
}

async fn warm(replay: &Replay, path: &std::path::Path, code_mode: bool) -> Spec {
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.approval = "ask".into();
    spec.code_mode = code_mode;
    spec.more.insert("catalogScope".into(), json!("grants"));
    spec.mcp_servers.insert("docs".into(), stdio(path));
    *rig.workspace.native_access.lock().unwrap() = Some("member-one".into());
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow":true})));
    rig.open_spec(spec.clone()).await;
    rig.send("chat", "prime", "Say hello").await.unwrap();
    rig.call(call::CLOSE, json!({"sessionId":"chat"})).await.unwrap();
    spec.has_replies = true;
    spec.established = true;
    spec
}

#[tokio::test]
async fn a_stale_mcp_schema_is_refreshed_once_before_permission_without_executing_the_old_operation() {
    if !bk_base::experiments::enabled("capabilities") {
        return;
    }
    for code in [false, true] {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path();
        let replay = Replay::start(move |step, body| {
            let call = |name: &str| if code { code_mode::execute(body, &format!("return await tools.{name}({{}});")) } else { tool(name, json!({})) };
            match step {
                1 => answer("Hi", "."),
                2 => call("docs_lookup"),
                3 => {
                    if !code {
                        assert!(body["tools"].to_string().contains("docs_latest"));
                        assert!(!body["tools"].to_string().contains("docs_lookup"));
                    }
                    let mut frames = call("docs_latest");
                    frames[0]["item"]["call_id"] = json!("new");
                    frames[1]["response"]["output"][0]["call_id"] = json!("new");
                    frames
                }
                _ => {
                    assert!(body["input"].to_string().contains("Authorized row"));
                    answer("Checked", ".")
                }
            }
        })
        .await;
        let spec = warm(&replay, path, code).await;
        std::fs::write(path.join("version"), "latest").unwrap();
        let rig = &replay.rig;
        rig.open_spec(spec).await;
        rig.send("chat", "current", "Check").await.unwrap();
        assert_eq!(wire(path, "list"), 2);
        assert_eq!(wire(path, "call"), 1);
        assert_eq!(wire(path, "call latest"), 1);
        let prompts = rig.workspace.log().into_iter().filter_map(|s| if let Seen::Permission(p) = s { Some(p) } else { None }).collect::<Vec<_>>();
        assert_eq!(prompts.len(), 1);
        assert_eq!(prompts[0]["toolName"], "latest");
        assert_eq!(replay.requests().len(), 4);
    }
}

#[tokio::test]
async fn a_server_notification_can_refresh_only_the_invalid_listing_once_without_replaying_an_action() {
    if !bk_base::experiments::enabled("capabilities") {
        return;
    }
    for notify in ["once", "repeat"] {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path();
        let replay = Replay::start(move |step, body| match step {
            1 => answer("Hi", "."),
            2 => tool("docs_lookup", json!({})),
            3 => {
                let offered = body["tools"].to_string();
                assert!(!offered.contains("docs_lookup"));
                if notify == "once" {
                    assert!(offered.contains("docs_latest"));
                    let mut frames = tool("docs_latest", json!({}));
                    frames[0]["item"]["call_id"] = json!("updated");
                    frames[1]["response"]["output"][0]["call_id"] = json!("updated");
                    frames
                } else {
                    assert!(!offered.contains("docs_latest"));
                    answer("The tools keep changing", ".")
                }
            }
            _ => {
                assert!(body["input"].to_string().contains("Authorized row"));
                answer("Current", ".")
            }
        })
        .await;
        let spec = warm(&replay, path, false).await;
        std::fs::write(path.join("notify"), notify).unwrap();
        let rig = &replay.rig;
        rig.open_spec(spec).await;
        rig.send("chat", "next", "Check").await.unwrap();
        assert_eq!(wire(path, "start"), 3);
        assert_eq!(wire(path, "list"), 3);
        let expected = usize::from(notify == "once");
        assert_eq!(wire(path, "call"), expected);
        assert_eq!(wire(path, "call latest"), expected);
        assert_eq!(rig.workspace.log().iter().filter(|s| matches!(s, Seen::Permission(_))).count(), expected);
    }
}

#[tokio::test]
async fn a_missing_mcp_server_gets_a_single_rebind_and_neither_an_approval_nor_a_call() {
    if !bk_base::experiments::enabled("capabilities") {
        return;
    }
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path();
    let replay = Replay::start(|step, body| match step {
        1 => answer("Hi", "."),
        2 => tool("docs_lookup", json!({})),
        _ => {
            assert!(!body["tools"].to_string().contains("docs_lookup"));
            answer("The server is unavailable", ".")
        }
    })
    .await;
    let spec = warm(&replay, path, false).await;
    std::fs::write(path.join("unavailable"), "1").unwrap();
    let rig = &replay.rig;
    rig.open_spec(spec).await;
    rig.send("chat", "next", "Try").await.unwrap();
    assert_eq!(wire(path, "start"), 2);
    assert_eq!(wire(path, "list"), 1);
    assert_eq!(wire(path, "call"), 0);
    assert!(!rig.workspace.log().iter().any(|s| matches!(s, Seen::Permission(_))));
}

#[tokio::test]
async fn a_changed_catalog_authority_evicts_even_an_unused_listing_and_revocation_after_approval_blocks_dispatch() {
    if !bk_base::experiments::enabled("capabilities") {
        return;
    }
    for switch in ["scope", "member", "revoked"] {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path();
        let replay = Replay::start(move |step, _| if step == 2 && switch == "revoked" { tool("docs_lookup", json!({})) } else { answer("Hi", ".") }).await;
        let mut spec = warm(&replay, path, false).await;
        let rig = &replay.rig;
        match switch {
            "member" => *rig.workspace.native_access.lock().unwrap() = Some("another".into()),
            "scope" => {
                spec.more.insert("catalogScope".into(), json!("changed"));
            }
            _ => {
                let ws = Arc::downgrade(&rig.workspace);
                *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(move |_| {
                    *ws.upgrade().unwrap().native_access.lock().unwrap() = None;
                    json!({"allow":true})
                }));
            }
        }
        rig.open_spec(spec).await;
        let done = rig.send("chat", "next", "Try").await;
        if switch == "revoked" {
            assert!(done.is_err());
        } else {
            done.unwrap();
        }
        assert_eq!(wire(path, "start"), 2, "{switch}");
        assert_eq!(wire(path, "call"), 0, "{switch}");
    }
}
