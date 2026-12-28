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
