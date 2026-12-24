//! The two tools that let a bot check for a newer Botkins and, when the person asks, install it
//! (`updateTools` of updates.mjs).

use std::sync::Arc;

use bk_base::{Error, Json, js};
use bk_core::{Answer, BoxFuture, Event, Tool, ToolSource, Turn, Use, Workspace};
use parking_lot::Mutex;
use serde_json::json;
use tokio::sync::oneshot;

use crate::updates::{AppUpdates, Words};

fn schema() -> bk_base::Value {
    json!({"type": "object", "properties": {}, "additionalProperties": false})
}

/// Resolves when the turn is over: it ended, was stopped, or the host is closing.
fn turn_over(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> BoxFuture<()> {
    let (tell, told) = oneshot::channel::<()>();
    let tell = Mutex::new(Some(tell));
    let run = turn.run_id.clone();
    let listening = ws.events.on(move |_, event| {
        if let Event::Turn { run: over, .. } = event
            && *over == run
            && let Some(tell) = tell.lock().take()
        {
            let _ = tell.send(());
        }
    });
    let (ws, turn) = (ws.clone(), turn.clone());
    Box::pin(async move {
        if turn.is_live() {
            tokio::select! {
                _ = told => {}
                () = turn.cancel.cancelled() => {}
                () = ws.closing().cancelled() => {}
            }
        }
        ws.events.off(listening);
    })
}

/// The bots' tools to check for an update and to install it.
pub struct UpdateTools {
    updates: Arc<AppUpdates>,
}

impl UpdateTools {
    pub fn new(updates: &Arc<AppUpdates>) -> Arc<Self> {
        Arc::new(Self { updates: updates.clone() })
    }

    /// The two tools as the tool catalog lists them, whether or not this copy can update.
    pub fn catalog() -> Vec<Tool> {
        let words = Words::default();
        let unavailable = |name: &str, description: &str, skip: bool| {
            let tool = Tool::new(name, description, schema(), |_| async { Err::<Answer, _>(Error::new("This copy of Botkins doesn't look for updates.")) })
                .family("updates");
            if skip { tool } else { tool.asks() }
        };
        vec![unavailable("check_app_update", &words.check, true), unavailable("install_app_update", &words.install, false)]
    }
}

impl ToolSource for UpdateTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        {
            let state = ws.read();
            let helper = turn.see(&state, |chat| chat.extra.truthy("helper"));
            let apart = turn
                .run(&state, |run| {
                    !run.field("scheduleId").is_null()
                        || run.panel_id.as_deref().is_some_and(|id| !id.is_empty())
                        || run.task_id.as_deref().is_some_and(|id| !id.is_empty())
                })
                .unwrap_or(false);
            if helper || apart {
                return Vec::new();
            }
        }
        let words = self.updates.words().clone();
        let make = |name: &str, description: &str, install: bool| {
            let updates = self.updates.clone();
            let tool = Tool::new(name, description, schema(), move |used: Use| {
                let updates = updates.clone();
                async move {
                    let live = used.turn.is_live() && used.ws.active.is(&used.turn) && used.turn.run(&used.ws.read(), |_| ()).is_some();
                    if !live {
                        return Err(Error::new("This turn has ended."));
                    }
                    let answer = if install { updates.install(Some(turn_over(&used.ws, &used.turn)), false).await? } else { updates.check().await? };
                    Ok(Answer::Text(js::stringify(&answer)))
                }
            })
            .family("updates");
            if install { tool.asks() } else { tool }
        };
        vec![make("check_app_update", &words.check, false), make("install_app_update", &words.install, true)]
    }
}
