//! Observe the resolved tool inside the policy boundary. Only an explicit
//! transient signal on an approved, noninteractive read can cause a retry.
//! The regular wrappers (including the live grant check) run on each attempt.
use std::{future::Future, time::Duration};

use bk_base::{Error, Json, Value};
use bk_core::{
    Instruction, Tool, Use,
    operations::{Definition, Kind, retry_after},
};

tokio::task_local! {
    static PARENT:u64;
}

pub(crate) fn parent() -> Option<u64> {
    PARENT.try_with(|id| *id).ok()
}

pub(crate) async fn within<T>(id: Option<u64>, work: impl Future<Output = T>) -> T {
    match id {
        Some(id) => PARENT.scope(id, work).await,
        None => work.await,
    }
}

pub(crate) fn observe(tool: Tool, shown: &Value) -> Tool {
    // Native phone and Mac tools always reserve a change after resolving
    // the device or building the actual command. Never reserve it twice.
    let guarded = tool.read_only == Some(false) && matches!(tool.family, Some("phone" | "mac")) && tool.about.at("sourceMeta").text("kind") == tool.family;
    if !bk_base::experiments::enabled("operations") || guarded {
        return tool;
    }
    let known_read = crate::bridge::parallel_read_tool(shown);
    let kind = if known_read {
        Kind::Read
    } else if matches!(tool.name.as_str(), "phone_home_set" | "phone_home_run_scene" | "phone_mail_compose" | "phone_messages_compose" | "mail_send")
        || tool.about.yes("oncePerObjective")
    {
        Kind::Once
    } else {
        Kind::Other
    };
    let can_retry = known_read && tool.skip_permission;
    let schema = shown.get("fullParameters").unwrap_or(&tool.parameters);
    let def = Definition::new(&tool.name, schema, kind);
    tool.wrap(move |used: Use, inner| {
        let def = def.clone();
        Box::pin(async move {
            let gate = Instruction::active().unwrap_or_else(|| used.turn.instructions().snapshot());
            let book = used.turn.instructions().operations.clone();
            let scope = format!(
                "{}\0{}\0{}\0{}",
                used.turn.chat_id,
                used.turn.bot_id,
                used.turn.sender.member().unwrap_or(bk_core::OWNER),
                used.ws.policy().authority_for(&used.ws, &used.ws.read(), &used.turn)
            );
            let mut record = book.begin(&def, gate.revision(), parent(), &scope, &used.args)?;
            record.reserve(&used.ws, &used.turn).await?;
            let mut retries = 0;
            loop {
                if used.cancel.is_cancelled() || used.turn.cancel.is_cancelled() {
                    return Err(Error::coded("SKIPPED", "Stopped by the user."));
                }
                gate.admit(gate.revision()).await?;
                record.attempt();
                let answer = PARENT.scope(record.index(), async { inner(used.clone()).await }).await;
                if can_retry
                    && retries < 2
                    && let Err(error) = &answer
                    && let Some(backoff) = retry_after(error)
                {
                    retries += 1;
                    let pause = backoff.max(Duration::from_millis(25 << (retries - 1)));
                    tokio::select! {
                        biased;
                        ()=used.cancel.cancelled()=>return Err(Error::coded("SKIPPED","Stopped by the user.")),
                        ()=used.turn.cancel.cancelled()=>return Err(Error::coded("SKIPPED","Stopped by the user.")),
                        ()=gate.withdrawn()=>return Err(Error::coded("SKIPPED","Skipped because the request changed.")),
                        ()=tokio::time::sleep(pause)=>continue,
                    }
                }
                record.finish(&answer);
                return answer;
            }
        })
    })
}
