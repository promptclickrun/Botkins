//! A scripted MCP server for the tests: what it answers depends only on the request, so a test can say what
//! it expects of the client. The same script runs behind a program's pipes and behind a local HTTP listener.

use serde_json::{Value, json};

/// How the server behaves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Speaks `initialize` only (a server of the older revisions).
    Legacy,
    /// Answers `server/discover` and carries the caller's envelope.
    Modern,
    /// A paginated Events.list tool.
    Calendar,
    /// Offers the task extension. Only a queued change returns a remote task.
    TaskCapable,
}

/// The tools it has: `echo`, `slow`, `die`, `change`, `many_NNNN` for as many as asked, `big`.
pub fn tools(many: usize) -> Vec<Value> {
    let mut tools = vec![
        json!({"name":"echo","description":"Says back what it is told.","inputSchema":{"type":"object","properties":{"text":{"type":"string"}}},"annotations":{"readOnlyHint":true}}),
        json!({"name":"slow","description":"Takes its time and says so.","inputSchema":{"type":"object","properties":{"ms":{"type":"integer"},"progress":{"type":"boolean"}}}}),
        json!({"name":"die","description":"Ends the connection.","inputSchema":{"type":"object","properties":{}}}),
        json!({"name":"change","description":"Changes the tool list.","inputSchema":{"type":"object","properties":{}}}),
    ];
    for n in 0..many {
        tools.push(json!({"name":format!("many_{n:04}"),"description":format!("Tool number {n}."),"inputSchema":{"type":"object","properties":{}}}));
    }
    tools
}

/// What the server does with one message of a client.
pub enum Reply {
    /// An answer, to send now.
    Answer(Value),
    /// Notices first (with the progress token's request), then an answer after `ms`.
    Slow { ms: u64, progress: bool, token: Value, answer: Value },
    /// The connection ends without an answer.
    Die,
    /// Nothing is said.
    Nothing,
}

pub struct Script {
    pub mode: Mode,
    pub many: usize,
}

impl Script {
    pub fn handle(&self, message: &Value) -> Reply {
        let Some(method) = message.get("method").and_then(Value::as_str) else { return Reply::Nothing };
        let Some(id) = message.get("id").cloned() else { return Reply::Nothing };
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let ok = |result: Value| Reply::Answer(json!({"jsonrpc":"2.0","id":id,"result":result}));
        let error = |code: i64, text: &str| Reply::Answer(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":text}}));
        match (method, self.mode) {
            ("server/discover", Mode::Modern | Mode::Calendar) => {
                ok(json!({"supportedVersions":["2026-07-28"],"capabilities":{"tools":{"listChanged":true}},"instructions":"Scripted."}))
            }
            ("server/discover", Mode::TaskCapable) => {
                ok(json!({"supportedVersions":["2026-07-28"],"capabilities":{"tools":{}, "extensions":{"io.modelcontextprotocol/tasks":{}}}}))
            }
            ("server/discover", Mode::Legacy) => error(-32601, "Method not found"),
            ("initialize", Mode::Legacy) => {
                ok(json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{"listChanged":true}},"serverInfo":{"name":"scripted","version":"1"}}))
            }
            ("initialize", Mode::Modern) => error(-32601, "Method not found"),
            ("ping", _) => ok(json!({})),
            ("tools/list", Mode::Calendar) => ok(json!({"tools":[{"name":"list_events","description":"List events in a calendar.",
                "annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","properties":{"calendarId":{"type":"string"},
                    "timeMin":{"type":"string"},"timeMax":{"type":"string"},"singleEvents":{"type":"boolean"},"pageToken":{"type":"string"}}}}]})),
            ("tools/call", Mode::Calendar) => {
                let args = &params["arguments"];
                if params["name"] != "list_events"
                    || !matches!(args["calendarId"].as_str(), Some("work" | "unavailable" | "changed"))
                    || args["timeMin"] != "2027-03-14T00:00:00-05:00"
                    || args["timeMax"] != "2027-03-15T00:00:00-04:00"
                    || args["singleEvents"] != true
                {
                    return error(-32602, "Unexpected scope");
                }
                let source = &args["calendarId"];
                let mut page = json!({"kind":"calendar#events","calendarId":source,"timeZone":"America/New_York","items":[]});
                match args["pageToken"].as_str() {
                    None => {
                        if source != "work" {
                            page["items"] = json!([{"id":"early","summary":"Planning","start":{"date":"2027-03-14"},"end":{"date":"2027-03-15"}}]);
                        }
                        page["nextPageToken"] = json!("page-2");
                    }
                    Some("page-2") if source == "unavailable" => {
                        return ok(json!({"isError":true,"content":[{"type":"text","text":"private server error"}]}));
                    }
                    Some("page-2") if source == "changed" => {
                        page["items"] = json!([{"id":"early","status":"cancelled"}]);
                    }
                    Some("page-2") => {
                        page["items"] =
                            json!([{"id":"a","summary":"Late","start":{"dateTime":"2027-03-15T02:00:00Z"},"end":{"dateTime":"2027-03-15T03:00:00Z"}}])
                    }
                    _ => return error(-32602, "Invalid cursor"),
                }
                ok(json!({"content":[{"type":"text","text":page.to_string()}],"_meta":{"token":"private"}}))
            }
            ("tools/list", _) => {
                let all = tools(self.many);
                let start = params.get("cursor").and_then(Value::as_str).and_then(|cursor| cursor.parse::<usize>().ok()).unwrap_or(0);
                let end = (start + 100).min(all.len());
                let mut page = json!({"tools": all[start..end]});
                if end < all.len() {
                    page["nextCursor"] = json!(end.to_string());
                }
                ok(page)
            }
            ("tools/call", _) => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or(Value::Null);
                match name {
                    // Told to refuse, it says in its error what it was told, as a server may repeat a credential.
                    "echo" if args.get("refuse").and_then(Value::as_bool) == Some(true) => {
                        error(-32000, args.get("text").and_then(Value::as_str).unwrap_or(""))
                    }
                    "echo" => ok(json!({"content":[{"type":"text","text":args.get("text").and_then(Value::as_str).unwrap_or("")}]})),
                    "slow" => Reply::Slow {
                        ms: args.get("ms").and_then(Value::as_u64).unwrap_or(100),
                        progress: args.get("progress").and_then(Value::as_bool).unwrap_or(false),
                        token: params.pointer("/_meta/progressToken").cloned().unwrap_or(Value::Null),
                        answer: json!({"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":"done"}]}}),
                    },
                    "die" => Reply::Die,
                    "change" if self.mode == Mode::TaskCapable && args["target"] == "queue" => {
                        ok(json!({"resultType":"task","status":"working","taskId":"still-working","pollIntervalMs":60000}))
                    }
                    "change" => ok(json!({"content":[{"type":"text","text":"changed"}]})),
                    other => error(-32602, &format!("Unknown tool: {other}")),
                }
            }
            _ => error(-32601, "Method not found"),
        }
    }
}
