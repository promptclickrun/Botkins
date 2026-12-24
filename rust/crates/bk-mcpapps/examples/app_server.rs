//! A small MCP server with an MCP App, over standard input and output, for the tests of this crate. It is
//! `desktop/test/fixtures/mcp-app-server.mjs` again, so a test here and one of the JavaScript host see the same server.
//!
//!   get_time      a tool with a view (`ui://clock/view.html`); its result has structuredContent and _meta
//!   refresh_time  callable by the view only (visibility ["app"])
//!   echo          a plain tool with no view
//!   set_alarm     a tool that changes something (no readOnlyHint)
//!   send_mail     a Composio-style email send (no readOnlyHint), so a view's call of it needs a ticket
//!
//! With `BOTKINS_TEST_EXTRA` it also lists `flaky_read` and `flaky_write` (the program dies with the first call of each in
//! hand, and answers the next, whichever program that is: `BOTKINS_TEST_MARK` is the file that remembers), and the Composio
//! tools `GMAIL_SEND_EMAIL`, `GMAIL_FETCH_EMAILS` and `COMPOSIO_MULTI_EXECUTE_TOOL`.
//!
//! Every request is written as one line to the file named by `BOTKINS_TEST_LOG`, so a test can count what the server
//! really got. `BOTKINS_TEST_VIEW_MISSING` leaves the view out, `BOTKINS_TEST_PAGE` (`blob`, `other`, `empty`, `huge`, `edge`) gives a page that
//! isn't the usual one, and `BOTKINS_TEST_EXIT_AT_START` makes the program exit before it reads
//! anything (a server that won't start).

use std::{
    fs::OpenOptions,
    io::{BufRead, Write},
};

use serde_json::{Value, json};

fn log(entry: &Value) {
    let Ok(path) = std::env::var("BOTKINS_TEST_LOG") else { return };
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{entry}");
    }
}

fn send(message: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{message}");
    let _ = out.flush();
}

fn tools() -> Vec<Value> {
    let mut all = vec![
        json!({"name":"get_time","title":"Get the time","description":"The time now.","inputSchema":{"type":"object","properties":{"zone":{"type":"string"}}},"annotations":{"readOnlyHint":true},"_meta":{"ui":{"resourceUri":"ui://clock/view.html"}}}),
        json!({"name":"refresh_time","description":"Fresh time for the view.","inputSchema":{"type":"object","properties":{}},"annotations":{"readOnlyHint":true},"_meta":{"ui":{"resourceUri":"ui://clock/view.html","visibility":["app"]}}}),
        json!({"name":"echo","description":"Says it back.","inputSchema":{"type":"object","properties":{"text":{"type":"string"}}}}),
        json!({"name":"set_alarm","description":"Sets an alarm.","inputSchema":{"type":"object","properties":{"at":{"type":"string"}}}}),
    ];
    if std::env::var("BOTKINS_TEST_EXTRA").is_ok() {
        let plain = |name: &str, read: bool| {
            let mut tool = json!({"name": name, "description": name, "inputSchema": {"type": "object"}});
            if read {
                tool["annotations"] = json!({"readOnlyHint": true});
            }
            tool
        };
        all.extend([
            plain("flaky_read", true),
            plain("flaky_write", false),
            plain("GMAIL_SEND_EMAIL", false),
            plain("GMAIL_FETCH_EMAILS", true),
            plain("COMPOSIO_MULTI_EXECUTE_TOOL", false),
        ]);
    }
    all
}

/// Whether this is the first time any program of the test got this call: it then dies with it in hand.
fn dies_now(name: &str) -> bool {
    let Ok(mark) = std::env::var("BOTKINS_TEST_MARK") else { return false };
    let file = format!("{mark}.{name}");
    if std::path::Path::new(&file).exists() {
        return false;
    }
    let _ = std::fs::write(file, "");
    true
}

fn main() {
    if std::env::var("BOTKINS_TEST_EXIT_AT_START").is_ok() {
        std::process::exit(1);
    }
    let view = std::env::var("BOTKINS_TEST_VIEW_MISSING").is_err();
    let mut calls = 0;
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        let Some(id) = message.get("id").cloned() else { continue };
        let method = message["method"].as_str().unwrap_or("");
        let params = &message["params"];
        let mut entry = json!({"method": method});
        if method == "tools/call" {
            entry["tool"] = params["name"].clone();
            entry["args"] = params["arguments"].clone();
        }
        if method == "initialize" {
            entry["ui"] = params["capabilities"]["extensions"]["io.modelcontextprotocol/ui"].clone();
        }
        log(&entry);
        let result = |value: Value| send(&json!({"jsonrpc":"2.0","id":id,"result":value}));
        match method {
            "initialize" => result(
                json!({"protocolVersion": params.get("protocolVersion").cloned().unwrap_or(json!("2025-06-18")), "capabilities":{"tools":{"listChanged":true},"resources":{}}, "serverInfo":{"name":"clock","version":"1.0.0"}}),
            ),
            "ping" => result(json!({})),
            "tools/list" => {
                let all = tools();
                if params["cursor"] == "2" { result(json!({"tools": all[2..]})) } else { result(json!({"tools": all[..2], "nextCursor": "2"})) }
            }
            "resources/list" => result(json!({"resources": []})),
            "resources/read" => {
                if params["uri"] != "ui://clock/view.html" || !view {
                    send(&json!({"jsonrpc":"2.0","id":id,"error":{"code":-32002,"message":"Resource not found"}}));
                } else {
                    let page = "<!doctype html><title>Clock</title><p id=t>…</p><script>/* the view */</script>";
                    let meta = json!({"ui":{"csp":{"connectDomains":["https://api.clock.example","http://insecure.example","*"],"resourceDomains":["https://cdn.clock.example"]},"prefersBorder":true}});
                    // How the page is given, when a test wants a page that isn't the usual one.
                    let content = match std::env::var("BOTKINS_TEST_PAGE").as_deref() {
                        Ok("blob") => {
                            json!({"uri":params["uri"],"mimeType":"Text/HTML; Profile=MCP-App","blob":"PCFkb2N0eXBlIGh0bWw+PHRpdGxlPkJsb2I8L3RpdGxlPg==","_meta":meta})
                        }
                        Ok("other") => json!({"uri":params["uri"],"mimeType":"text/html","text":page,"_meta":meta}),
                        Ok("empty") => json!({"uri":params["uri"],"mimeType":"text/html;profile=mcp-app","text":"  \n ","_meta":meta}),
                        Ok("huge") => json!({"uri":params["uri"],"mimeType":"text/html;profile=mcp-app","text":"x".repeat(2_000_001),"_meta":meta}),
                        Ok("edge") => json!({"uri":params["uri"],"mimeType":"text/html;profile=mcp-app","text":"x".repeat(2_000_000),"_meta":meta}),
                        _ => json!({"uri":params["uri"],"mimeType":"text/html;profile=mcp-app","text":page,"_meta":meta}),
                    };
                    result(json!({"contents":[content]}));
                }
            }
            "tools/call" => {
                calls += 1;
                let text = |text: String| result(json!({"content":[{"type":"text","text":text}]}));
                match params["name"].as_str().unwrap_or("") {
                    name @ ("get_time" | "refresh_time") => {
                        let zone = params["arguments"]["zone"].as_str().unwrap_or("UTC");
                        result(
                            json!({"content":[{"type":"text","text":format!("It is 12:0{calls}.")}],"structuredContent":{"time":format!("12:0{calls}"),"zone":zone},"_meta":{"secret":format!("view-only-{calls}")}}),
                        );
                        let _ = name;
                    }
                    name @ ("flaky_read" | "flaky_write") => {
                        if dies_now(name) {
                            std::process::exit(0);
                        }
                        text(format!("ran {name}"));
                    }
                    "GMAIL_SEND_EMAIL" => text("sent".to_owned()),
                    "GMAIL_FETCH_EMAILS" => text("mail".to_owned()),
                    "COMPOSIO_MULTI_EXECUTE_TOOL" => text("batch ran".to_owned()),
                    "echo" => text(params["arguments"]["text"].as_str().unwrap_or("").to_owned()),
                    "set_alarm" => text("Alarm set.".to_owned()),
                    _ => result(json!({"content":[{"type":"text","text":"Unknown tool"}],"isError":true})),
                }
            }
            _ => send(&json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}})),
        }
    }
}
