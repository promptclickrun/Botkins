//! What the routine and script calls of the command line ask that the workspace's calls don't
//! give: the rules of a schedule, how a routine is shown, and what runs a script command.

use std::sync::Arc;

use bk_base::{Error, Json as _, JsonMut as _, Result, Value, js, json, time::now_ms};
use bk_core::{BoxFuture, Workspace};
use bk_plugins::{
    feature::services::{Extras, Integrations},
    script_commands::{self, Typed},
    shown::shown_text,
};
use bk_routines::{cadence, cron, routine_runs, routines::Routines};

use crate::assemble::Assembly;

pub(super) struct Rules(pub Arc<Assembly>);

impl bk_control::Schedules for Rules {
    fn view(&self, ws: &Arc<Workspace>, chat: &str, entry: &Value) -> Result<Value> {
        let state = ws.read();
        let chat = state.chat(chat).ok_or_else(|| Error::new("Unknown routine"))?;
        self.0.routines.routines.view(ws, &state, chat, entry)
    }

    fn fields(&self, input: &Value, now: i64) -> Result<Value> {
        let mut out = json!({});
        Routines::fields(input, now, None)?.put_in(&mut out);
        Ok(out)
    }

    fn next_time(&self, line: &str, zone: &Value, after: i64) -> Result<i64> {
        cron::next_time(&json!(line), zone, after)
    }

    fn slow_enough(&self, line: &str, min_ms: i64, zone: &Value) -> bool {
        cron::slow_enough(line, min_ms, zone.as_str())
    }

    fn describe(&self, value: &Value) -> Result<String> {
        cadence::describe_cadence(value)
    }

    fn compile(&self, value: &Value, zone: &Value, now: i64) -> Result<Value> {
        let compiled = cadence::compile_cadence(value, zone, now)?;
        let mut out = json!({"cadence": compiled.cadence, "timezone": compiled.timezone, "recurring": compiled.recurring});
        if let Some(line) = compiled.cron {
            out.put("cron", line);
        }
        if let Some(at) = compiled.next_at {
            out.put("nextAt", at);
        }
        Ok(out)
    }

    fn delivery(&self, ws: &Arc<Workspace>, wanted: &Value, owner: &str, created_by: &str) -> Result<Value> {
        let state = ws.read();
        let people = ws.people(&state);
        let checked = cadence::delivery_field(wanted, Some(cadence::Where { state: &state, people: &people }), owner, created_by)?;
        Ok(checked.unwrap_or(Value::Null))
    }

    fn notify(&self, value: &Value) -> Result<Option<bool>> {
        cadence::notify_field(value)
    }

    fn delete_after_run(&self, value: &Value, cadence_value: &Value) -> Result<Option<bool>> {
        cadence::delete_after_run_field(value, cadence_value)
    }

    fn notify_channels(&self, ws: &Arc<Workspace>, given: &Value, keep: &Value) -> Result<Value> {
        let keep = keep.as_array().map_or(&[][..], Vec::as_slice);
        self.0.channels.check_notify_targets(ws, given, keep).map(Value::Array)
    }

    fn describe_channels(&self, ws: &Arc<Workspace>, targets: &Value) -> Value {
        let targets = targets.as_array().map_or(&[][..], Vec::as_slice);
        json!(self.0.channels.describe_notify_targets(ws, targets))
    }

    fn same_channels(&self, a: &Value, b: &Value) -> bool {
        let list = |value: &'_ Value| value.as_array().cloned().unwrap_or_default();
        bk_channels::types::same_notify_channels(&list(a), &list(b))
    }

    fn run_detail(&self, ws: &Arc<Workspace>, chat: &str, run: &str) -> Option<Value> {
        routine_runs::routine_run_detail(&ws.read(), chat, run, None)
    }

    fn run(&self, ws: &Arc<Workspace>, chat: &str) -> BoxFuture<Result<()>> {
        let sent = self.0.routines.routines.run_now(ws, chat);
        Box::pin(async move { sent?.finished().await })
    }

    fn set_enabled(&self, ws: &Arc<Workspace>, chat: &str, enabled: bool) -> Result<()> {
        self.0.routines.routines.set_enabled(ws, chat, None, &Value::Bool(enabled), now_ms()).map(drop)
    }
}

pub(super) struct Scripts(pub Arc<Assembly>);

impl Scripts {
    fn keeper(&self) -> Option<Arc<dyn Integrations>> {
        self.0.ws.get::<dyn Integrations>()
    }
}

/// The script command that a text invokes, if a command of that name is kept. A reserved name is a
/// provider's command, not this.
fn invoked(assembly: &Assembly, text: &str) -> Option<Typed> {
    let typed = script_commands::match_script_command(text).filter(|typed| !script_commands::is_reserved(&typed.name))?;
    let kept = assembly.ws.get::<dyn Integrations>()?.script_commands();
    kept.iter().any(|command| command.get("name").and_then(Value::as_str) == Some(typed.name.as_str())).then_some(typed)
}

/// The saved script of a command, or nothing when it can't be read now.
pub(super) fn script_text(assembly: &Arc<Assembly>, name: &str) -> Option<String> {
    let saved = assembly.ws.get::<dyn Integrations>()?.read_script_command(&json!(name)).ok()?;
    saved.get("script").and_then(Value::as_str).map(str::to_owned)
}

impl bk_control::Scripting for Scripts {
    fn assert_name(&self, name: &str, original: Option<&str>) -> BoxFuture<Result<()>> {
        let ws = self.0.ws.clone();
        let (name, original) = (name.to_owned(), original.map(str::to_owned));
        Box::pin(async move {
            match ws.get::<dyn Extras>() {
                Some(extras) => extras.assert_script_name(&ws, &name, original.as_deref()).await,
                None => Ok(()),
            }
        })
    }

    fn what_runs(&self, name: &str) -> Vec<String> {
        let ws = &self.0.ws;
        if self.keeper().is_none() {
            return Vec::new();
        }
        let invokes = |text: &str| script_commands::match_script_command(text).is_some_and(|typed| typed.name == name);
        let cut = |text: &str| shown_text(js::head(text, 200));
        let state = ws.read();
        let mut lines = Vec::new();
        for (chat_id, entry) in Routines::list(&state, None) {
            let prompt = js::string(entry.at("prompt"));
            if !entry.truthy("script") && invokes(&prompt) {
                let cadence = state
                    .chat(&chat_id)
                    .and_then(|chat| self.0.routines.routines.view(ws, &state, chat, &entry).ok())
                    .map(|view| js::string(view.at("cadence")))
                    .unwrap_or_default();
                let paused = if entry.get("enabled") == Some(&json!(false)) { " (paused)" } else { "" };
                lines.push(format!("Routine {}, {}{paused}: {}", shown_text(&js::string(entry.at("name"))), shown_text(&cadence), cut(&prompt)));
            }
        }
        for chat in state.chats() {
            for entry in chat.schedules.iter().flatten() {
                let prompt = js::string(entry.at("prompt"));
                if !entry.truthy("routine") && invokes(&prompt) {
                    let often = if entry.truthy("recurring") { ", repeating" } else { ", once" };
                    lines.push(format!("A schedule in the chat {}: {}{often}", shown_text(chat.title.as_deref().unwrap_or("")), cut(&prompt)));
                }
            }
        }
        for task in bk_tasks::util::tasks(&state) {
            let text = |key: &str| task.get(key).and_then(Value::as_str).unwrap_or("");
            let body = js::trim(text("body"));
            if !matches!(text("status"), "done" | "archived") && invokes(if body.is_empty() { text("title") } else { body }) {
                lines.push(format!("Task {} ({})", shown_text(text("title")), text("status")));
            }
        }
        lines
    }

    fn invocation(&self, text: &str) -> Option<Value> {
        invoked(&self.0, text).map(|typed| json!({"name": typed.name, "args": typed.args}))
    }

    fn invocation_lines(&self, invocation: &Value) -> Vec<String> {
        let text = |key: &str| invocation.get(key).and_then(Value::as_str).unwrap_or("").to_owned();
        let typed = Typed { name: text("name"), args: text("args") };
        script_commands::invocation_lines(&typed, script_text(&self.0, &typed.name).as_deref())
    }
}
