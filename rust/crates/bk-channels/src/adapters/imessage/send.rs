//! A dispatch acknowledgement is not an Apple send receipt. See openclaw/imsg docs/rpc.md,
//! send.tracked and message.send_status. Never match by text, timestamp, or the last row of a chat.

use std::time::Duration;

use bk_base::{Error, Json, Result, Value, json};
use tokio::time::{sleep, timeout};

use super::{Delivery, Imsg, is_automation_permission_block, is_full_disk_permission_block, missing, option, permission_waiting_detail, supports};
use crate::imsg::Run;

pub const AUTOMATION: &str = "automation";
pub const FULL_DISK: &str = "full_disk";
pub const UNKNOWN: &str = "iMessage send outcome unknown. Check Messages before sending again.";
const PENDING: &str = "iMessage is still pending. Check Messages before sending again.";

fn permission(diagnostic: &str, node: &str) -> Option<Error> {
    let kind = if is_automation_permission_block(diagnostic) {
        AUTOMATION
    } else if is_full_disk_permission_block(diagnostic) {
        FULL_DISK
    } else {
        return None;
    };
    Some(Error::coded(kind, permission_waiting_detail(node)))
}

fn rpc_answer(run: &Run) -> Option<Value> {
    if run.timed_out || run.too_big || run.code != 0 {
        return None;
    }
    let mut answer = None;
    for value in run.stdout.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()) {
        if value.text("jsonrpc") != Some("2.0") || value.at("id") != 1 {
            continue;
        }
        // Duplicate frames are harmless. Contradictory answers cannot authorize another send.
        if value.has("result") == value.has("error") || answer.as_ref().is_some_and(|held| *held != value) {
            return None;
        }
        answer = Some(value);
    }
    answer
}

fn request(method: &str, params: Value) -> Value {
    json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params})
}

/// Query only this GUID, including when the tracked mutation lost its response. Bound both
/// the number and total duration of reads. No watcher, retries or timers survive this call.
async fn receipt(imsg: &dyn Imsg, program: &str, guid: &str, acknowledged: bool) -> Result<Delivery> {
    let mut pending = acknowledged;
    let mut sent = false;
    let check = async {
        for delay in [0, 200, 600, 1500] {
            if delay > 0 {
                sleep(Duration::from_millis(delay)).await;
            }
            let query = request("message.send_status", json!({"guid":guid}));
            let run = imsg.rpc(program, query, Duration::from_secs(2)).await;
            let Some(answer) = rpc_answer(&run) else { continue };
            let result = answer.at("result");
            if !result.yes("ok") || result.text("guid") != Some(guid) {
                continue;
            }
            match result.text("send_state") {
                Some("failed") => return Some(Err(Error::new("Messages reported a failed send."))),
                Some("pending") => pending |= result.at("status_fields").is_object(),
                Some("delivered") => return Some(Ok(Delivery { id: guid.into(), delivered: true })),
                // Allow one more read for delivery. A missing receipt cannot undo a confirmed send.
                Some("sent") if sent => break,
                Some("sent") => sent = true,
                _ => {}
            }
        }
        None
    };
    if let Ok(Some(result)) = timeout(Duration::from_secs(5), check).await {
        return result;
    }
    if sent {
        return Ok(Delivery { id: guid.into(), delivered: false });
    }
    Err(Error::new(if pending { PENDING } else { UNKNOWN }))
}

async fn bridge_send(imsg: &dyn Imsg, program: &str, params: Value, tracked: bool, limit: Duration, node: &str) -> Result<Delivery> {
    let attempt = bk_base::uuid().to_ascii_uppercase();
    let mut request = request(if tracked { "send.tracked" } else { "send" }, params);
    if tracked {
        request["params"]["attempt_id"] = json!(attempt);
    }
    let dispatch = async {
        let mut retried = false;
        loop {
            let run = imsg.rpc(program, request.clone(), limit).await;
            if run.missing {
                return Err(missing());
            }
            let Some(answer) = rpc_answer(&run) else {
                if let Some(error) = permission(&run.stderr, node) {
                    return Err(error);
                }
                return Ok(None);
            };
            if let Some(error) = answer.get("error") {
                let data = error.at("data");
                if data.no("retry_safe") || error.at("code") == -32001 {
                    return Ok(None);
                }
                if let Some(denied) = permission(&error.to_string(), node) {
                    return Err(denied);
                }
                if error.at("code") == -32603 && data.text("disposition") == Some("not_started") && data.yes("retry_safe") {
                    if retried {
                        return Err(Error::new("The iMessage bridge could not start the send."));
                    }
                    retried = true;
                    sleep(Duration::from_millis(200)).await;
                    continue;
                }
                if error.at("code") == -32002 {
                    return Err(Error::new("The Messages database is unavailable. Check Full Disk Access."));
                }
                return Ok(None);
            }
            let result = answer.at("result");
            let guid = result.text("guid").filter(|g| !g.trim().is_empty());
            if !result.yes("ok")
                || result.text("transport") != Some("bridge")
                || (tracked && (guid != Some(&attempt) || result.text("attempt_id") != Some(&attempt)))
            {
                return Ok(None);
            }
            return Ok(guid.map(str::to_owned));
        }
    };
    let guid = timeout(limit, dispatch).await.unwrap_or(Ok(None))?;
    match guid {
        Some(guid) => receipt(imsg, program, &guid, true).await,
        None if tracked => receipt(imsg, program, &attempt, false).await,
        None => Err(Error::new(UNKNOWN)),
    }
}

/// Select the transport *before* dispatch. Never fall through to another transport on failure.
pub async fn run_imsg_send(chat: &str, text: &str, imsg: &dyn Imsg, status: &Value, limit: Duration, node: &str) -> Result<Delivery> {
    let chat = chat.trim();
    let id = chat.parse::<i64>().ok().filter(|id| *id > 0).ok_or_else(|| Error::new("iMessage send requires a chat number."))?;
    if text.trim().is_empty() {
        return Err(Error::new("iMessage send requires text."));
    }
    let program = imsg.find().ok_or_else(missing)?;
    if supports(status, "send-rich") {
        let tracked = status.yes("trackedSend");
        let params = json!({"chat_id":id, "text":text, "transport":"bridge"});
        return bridge_send(imsg, &program, params, tracked, limit, node).await;
    }

    // Basic Macs use Messages automation, which cannot supply a correlation ID in advance.
    let mut args = vec!["send".to_owned()];
    args.extend(option("--chat-id", chat));
    args.extend(option("--text", text));
    args.push("--json".into());
    let run = timeout(limit, imsg.launch(&program, args, limit)).await.map_err(|_| Error::new(UNKNOWN))?;
    if run.missing {
        return Err(missing());
    }
    if run.timed_out || run.too_big {
        return Err(Error::new(UNKNOWN));
    }
    if run.code != 0 {
        return Err(permission(&format!("{}\n{}", run.stderr, run.stdout), node).unwrap_or_else(|| Error::new(UNKNOWN)));
    }
    let response: Value = serde_json::from_str(&run.stdout).unwrap_or_default();
    let Some(guid) = response.text("guid").filter(|g| !g.trim().is_empty() && response.text("status") == Some("sent")) else {
        return Err(Error::new(UNKNOWN));
    };
    receipt(imsg, &program, guid, true).await
}
