//! What the engine and the model ask of the person, and what plugins say about it.
//!
//! Follows `permission`, `askPermission` and `form` of
//! `providers/opencode/index.mjs`, and `permission`, `permissionReply`, `takeMcpGrant`,
//! `preToolUse`, `postToolUse` and `hookedTool` of `providers/botkins/default/{index,hooks}.mjs`.

use std::{path::Path, sync::Arc, time::Duration};

use bk_proto::session::ToolAnswer;
use serde_json::{Value, json};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::{
    Host,
    api::{CALL, segment},
    ask_card::{display_value, hook_ask_card},
    bridge::BridgeCall,
    failure::Failure,
    rules::{Effect, NATIVE_READ_TOOLS},
    session::{Session, session_path},
};

/// How long a "once" for an MCP tool waits for its call to reach the sign-in relay.
const MCP_GRANT: Duration = Duration::from_secs(120);
/// How many times one changed call is refused with "call again with these arguments" before it is denied.
const MAX_HOOK_REWRITES: u32 = 2;
const FILE_CHANGES: [&str; 3] = ["edit", "write", "patch"];
/// Begins the id of a call that a program of the model's made.
const PROGRAM_CALL: &str = "cm_";

/// A permission or question card is open while this lives: a steer then leaves the running answer alone.
struct Card<'a>(&'a Session);

impl Drop for Card<'_> {
    fn drop(&mut self) {
        self.0.lock().open_cards -= 1;
    }
}

fn text_of(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).filter(|text| !text.is_empty()).map(str::to_owned)
}

impl Session {
    fn card(&self) -> Card<'_> {
        self.lock().open_cards += 1;
        Card(self)
    }

    async fn reply_permission(&self, request: &Value, decision: &str, message: Option<&str>) {
        let (Some(session), Some(id)) = (request.get("sessionID").and_then(Value::as_str), request.get("id").and_then(Value::as_str)) else { return };
        // Where the engine keeps its own shell, a command that is allowed reserves its capacity first.
        let (decision, message) = match self.host() {
            Ok(host) if decision == "once" && host.native_admission() && request.get("action").and_then(Value::as_str) == Some("shell") => {
                let (decision, said) = self.admit_native(&host, request.pointer("/source/id").and_then(Value::as_str)).await;
                (decision, said.or(message))
            }
            _ => (decision, message),
        };
        // Nothing acts before the workspace has its start saved. One that is gone lets nothing through.
        let decision = if decision == "once" && !self.on_record(request).await { "reject" } else { decision };
        if decision == "once" {
            let action = request.get("action").and_then(Value::as_str).unwrap_or_default();
            let server = {
                let mut state = self.lock();
                let ctx = self.ctx(&mut state);
                state.live.tool_name(&ctx, action).1
            };
            // Per server, not per tool: the engine's action names a tool as it sanitized it, the
            // server sees its own name; the engine already asked for this tool.
            if let Some(server) = server {
                let mut state = self.lock();
                state.mcp_grants.push((server, Instant::now() + MCP_GRANT));
                if state.mcp_grants.len() > 64 {
                    state.mcp_grants.remove(0);
                }
            }
        }
        let mut body = json!({"decision": decision});
        if let Some(message) = message.filter(|message| !message.is_empty()) {
            body["message"] = json!(message);
        }
        if let Some(server) = self.host().ok().and_then(|host| host.running()) {
            let _ = server.api.post(&format!("{}/permission/{}/reply", session_path(session), segment(id)), Some(&body), None, CALL).await;
        }
    }

    /// Whether the call a permission is for can act now: the workspace has its start, or it only reads.
    async fn on_record(&self, request: &Value) -> bool {
        let action = request.get("action").and_then(Value::as_str).unwrap_or_default();
        if NATIVE_READ_TOOLS.contains(&action) || action == "external_directory" {
            return true;
        }
        let (name, turn) = {
            let mut state = self.lock();
            let ctx = self.ctx(&mut state);
            (state.live.tool_name(&ctx, action).0, state.live.turn.as_ref().map(|turn| (turn.id.clone(), turn.cancel.clone())))
        };
        let (Some((turn, cancel)), Ok(host)) = (turn, self.host()) else { return false };
        let call = request.pointer("/source/id").and_then(Value::as_str).unwrap_or_default();
        host.workspace.started(&self.id, &turn, call, &name, &cancel).await.is_ok()
    }

    /// Takes one unexpired grant for a call on `server`, if there is one.
    pub fn take_mcp_grant(&self, server: &str) -> bool {
        let mut state = self.lock();
        let now = Instant::now();
        state.mcp_grants.retain(|(_, until)| *until > now);
        match state.mcp_grants.iter().position(|(name, _)| name == server) {
            Some(index) => {
                state.mcp_grants.remove(index);
                true
            }
            None => false,
        }
    }

    /// Asks the person, and replies once with what they decided. A steer meanwhile leaves the card open.
    async fn ask_permission(&self, request: &Value, mut card: Value) {
        let _open = self.card();
        // The workspace keeps which call waits: one that wasn't let through hasn't run, whatever ends this program meanwhile.
        if let Some(call) = request.pointer("/source/id").filter(|id| id.is_string()) {
            card["toolCallId"] = call.clone();
        }
        let turn = self.lock().live.turn.as_ref().map(|turn| (turn.id.clone(), turn.cancel.clone()));
        let answer = match (turn, self.host()) {
            (Some((turn, cancel)), Ok(host)) => host.workspace.permission(&self.id, &turn, &card, &cancel).await.ok(),
            _ => None,
        };
        let allowed = answer.is_some_and(|answer| answer.get("allow").and_then(Value::as_bool) == Some(true));
        self.reply_permission(request, if allowed { "once" } else { "reject" }, None).await;
    }

    /// One engine permission request, answered through the person, a hook or the session's rules.
    pub async fn permission(self: Arc<Self>, request: Value) {
        let Some(spec) = self.spec() else { return };
        let action = request.get("action").and_then(Value::as_str).unwrap_or_default().to_owned();
        let (plan, profile) = {
            let state = self.lock();
            (state.plan_mode, spec.profile_tools.clone())
        };
        if plan && (!NATIVE_READ_TOOLS.contains(&action.as_str()) || profile.as_ref().is_some_and(|tools| !tools.contains(&action))) {
            return self.reply_permission(&request, "reject", Some("Plan mode allows file inspection only.")).await;
        }
        let profile_change = profile.is_some() && FILE_CHANGES.contains(&action.as_str());
        let model = spec.model.get("model").and_then(Value::as_str).unwrap_or_default().to_owned();
        let hooked = spec.plugin_hooks.iter().any(|hook| hook == "onPreToolUse");
        let native = action == "shell" && self.host().is_ok_and(|host| host.native_admission());
        let guard = native || profile_change || action == "patch" || (action == "edit" && bk_prompt::uses_patch(&model) && !spec.sources_only && !plan);
        let effect = self.base_effect(&spec, &action);
        if !guard && !hooked {
            // Where everything is allowed the engine asks only so that the call is on record before it acts.
            if effect == Effect::Allow {
                return self.reply_permission(&request, "once", None).await;
            }
            return self.base_permission(request).await;
        }
        if effect == Effect::Deny {
            return self.reply_permission(&request, "reject", Some("This tool isn't available here.")).await;
        }
        let id = request.pointer("/source/id").and_then(Value::as_str).map(str::to_owned);
        let Some(call) = self.call_for(id.as_deref()).await else {
            return self.reply_permission(&request, "reject", Some("Could not verify the tool arguments before running it. Please try again.")).await;
        };
        let (tool, server) = {
            let mut state = self.lock();
            let ctx = self.ctx(&mut state);
            state.live.tool_name(&ctx, if call.name.is_empty() { &action } else { &call.name })
        };
        let args = call.input.clone();
        if profile_change {
            let allowed = profile.as_ref().is_some_and(|tools| tools.contains(&call.name));
            if !FILE_CHANGES.contains(&call.name.as_str())
                || !allowed
                || (action != "edit" && action != call.name)
                || (args.get("patchText").is_some() && call.name != "patch")
            {
                return self.reply_permission(&request, "reject", Some("This file tool isn't available to this profile.")).await;
            }
        }
        if server.is_none() && (tool == "patch" || action == "patch" || args.get("patchText").is_some()) {
            if plan || spec.sources_only || self.base_effect(&spec, "edit") == Effect::Deny {
                return self.reply_permission(&request, "reject", Some("This tool isn't available here.")).await;
            }
            if let Some(problem) = crate::patch::patch_problem(&args, Path::new(&spec.folder), effect == Effect::Allow && !hooked).await {
                return self.reply_permission(&request, "reject", Some(problem)).await;
            }
        }
        let name = match &server {
            Some(server) => format!("{server}-{tool}"),
            None => tool.clone(),
        };
        let pre = self.pre_tool_use(&spec, &name, &args, id.as_deref().unwrap_or_default()).await;
        if let Some(reason) = &pre.deny {
            return self.reply_permission(&request, "reject", Some(reason)).await;
        }
        if pre.input != args {
            // A hook that changes the call each time it is made would have the model call it forever:
            // a tool's call is offered changed twice, then refused for good this turn.
            let count = {
                let mut state = self.lock();
                match state.live.turn.as_mut() {
                    Some(turn) => {
                        let count = turn.hook_rewrites.entry(name.clone()).or_insert(0);
                        *count += 1;
                        *count
                    }
                    None => 1,
                }
            };
            if count > MAX_HOOK_REWRITES {
                return self
                    .reply_permission(
                        &request,
                        "reject",
                        Some(&format!(
                            "A plugin changed this call again, and it can't run changed. Don't call {tool} with these arguments again in this turn."
                        )),
                    )
                    .await;
            }
            return self
                .reply_permission(
                    &request,
                    "reject",
                    Some(&format!(
                        "A plugin changed this call, and it can't run changed. If the change still fits, call the tool again with these arguments: {}",
                        pre.input
                    )),
                )
                .await;
        }
        // A plugin's "ask" always reaches the person, never remembered, with the plugin's words on the card.
        if pre.ask {
            if self.lock().live.turn.is_none() {
                return self.reply_permission(&request, "reject", None).await;
            }
            let card = hook_ask_card(&tool, &args, pre.reason.as_deref(), &name);
            return self.ask_permission(&request, card).await;
        }
        if effect == Effect::Allow {
            return self.reply_permission(&request, "once", None).await;
        }
        self.base_permission(request).await;
    }

    pub(crate) fn base_effect(&self, spec: &bk_proto::session::Spec, action: &str) -> Effect {
        let (plan, bridge) = {
            let state = self.lock();
            (state.plan_mode, state.endpoint.is_some())
        };
        crate::rules::Basis {
            approval: &spec.approval,
            sources_only: spec.sources_only,
            plan,
            bridge: bridge.then_some(self.bridge.as_str()),
            servers: spec.mcp_servers.keys().cloned().collect(),
            others: Vec::new(),
            model: spec.model.get("model").and_then(Value::as_str).unwrap_or_default(),
            profile_tools: spec.profile_tools.as_deref(),
            pre_tool_hook: false,
            native_admission: false,
            saves_first: false,
        }
        .base_effect(action)
    }

    /// The call an ask is for: waits until the complete `session.tool.called` event arrives.
    pub(crate) async fn call_for(&self, id: Option<&str>) -> Option<crate::turn::Call> {
        let id = id?;
        for _ in 0..80 {
            if let Some(call) = self.lock().live.calls.get(id).filter(|call| call.complete) {
                return Some(call.clone());
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        None
    }

    /// The card for an engine permission request, through the person.
    async fn base_permission(&self, request: Value) {
        if self.lock().live.turn.is_none() {
            return self.reply_permission(&request, "reject", None).await;
        }
        let action = request.get("action").and_then(Value::as_str).unwrap_or_default().to_owned();
        let resources: Vec<String> = request
            .get("resources")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|name| !name.is_empty() && *name != "*")
            .map(str::to_owned)
            .collect();
        let (tool, server) = {
            let mut state = self.lock();
            let ctx = self.ctx(&mut state);
            state.live.tool_name(&ctx, &action)
        };
        let shell = action == "shell";
        let edit = action == "edit";
        let read = matches!(action.as_str(), "read" | "grep" | "glob" | "list");
        let read_only_mcp = server.is_some() && self.mcp_read_only(&request);
        let first = resources.first().cloned();
        let kind = if shell {
            "shell"
        } else if edit {
            "write"
        } else if server.is_some() {
            "mcp"
        } else if action == "external_directory" || read {
            "read"
        } else {
            "custom-tool"
        };
        let title = text_of(request.get("message")).unwrap_or_else(|| {
            if shell {
                "Run this command?".into()
            } else if edit {
                "Change this file?".into()
            } else if read {
                format!("Read {}?", first.clone().unwrap_or_else(|| tool.clone()))
            } else {
                format!("Allow {tool}?")
            }
        });
        let label = if shell {
            "Shell command".to_owned()
        } else if edit {
            first.clone().unwrap_or_else(|| "File change".into())
        } else if let Some(server) = &server {
            format!("{server} / {tool}")
        } else if read {
            first.clone().unwrap_or_else(|| tool.clone())
        } else {
            tool.clone()
        };
        let preview = request
            .pointer("/metadata/command")
            .or_else(|| request.pointer("/metadata/diff"))
            .map(|value| value.as_str().map_or_else(|| value.to_string(), str::to_owned))
            .unwrap_or_else(|| resources.join("\n"));
        let remember = if resources.is_empty() {
            Value::Null
        } else {
            let what = if shell {
                "this exact command".to_owned()
            } else if edit {
                "writes to this path".to_owned()
            } else if let Some(server) = &server {
                format!("MCP tool {server}/{tool}")
            } else if read {
                "reads of this path".to_owned()
            } else {
                "this request".to_owned()
            };
            let mut list = vec![json!(what), json!(action)];
            list.extend(resources.iter().map(|name| json!(name)));
            Value::Array(list)
        };
        let card = json!({
            "kind": kind,
            "toolName": tool,
            "title": title,
            "label": label,
            "preview": preview,
            "detail": display_value(&request, None),
            "remember": remember,
            "readOnly": read || read_only_mcp,
            "sandboxEscape": action == "external_directory",
            "managed": false,
        });
        self.ask_permission(&request, card).await;
    }

    /// True when an MCP tool is known to be read-only: `readOnlyHint` and no `destructiveHint`.
    fn mcp_read_only(&self, request: &Value) -> bool {
        let hinted = |annotations: Option<&Value>| {
            annotations.is_some_and(|ann| {
                ann.get("readOnlyHint").and_then(Value::as_bool) == Some(true) && ann.get("destructiveHint").and_then(Value::as_bool) != Some(true)
            })
        };
        hinted(request.pointer("/metadata/annotations")) || hinted(request.get("metadata"))
    }

    /// A question from the model: each field is asked in turn, then the answers go back together. A form without
    /// answers, or an answer the engine wouldn't take, is closed so the engine never waits on it.
    pub async fn form(self: Arc<Self>, form: Value) {
        let _open = self.card();
        let Some(server) = self.host().ok().and_then(|host| host.running()) else { return };
        let (Some(session), Some(id)) = (form.get("sessionID").and_then(Value::as_str), form.get("id").and_then(Value::as_str)) else { return };
        let path = format!("{}/form/{}", session_path(session), segment(id));
        let turn = self.lock().live.turn.as_ref().map(|turn| (turn.id.clone(), turn.cancel.clone()));
        let answers = match (turn, self.host()) {
            (Some((turn, cancel)), Ok(host)) => self.answers_to(&form, &host, &turn, &cancel).await,
            _ => None,
        };
        let taken = match answers {
            Some(answers) => server.api.post(&format!("{path}/reply"), Some(&json!({"answer": answers})), None, CALL).await.is_ok(),
            None => false,
        };
        if !taken {
            let _ = server.api.delete(&path, None).await;
        }
    }

    /// What the person says to each field of a form. Nothing when one of them wasn't answered.
    async fn answers_to(&self, form: &Value, host: &Host, turn: &str, cancel: &CancellationToken) -> Option<Value> {
        let mut answers = json!({});
        for field in form.get("fields").and_then(Value::as_array).into_iter().flatten() {
            let key = field.get("key").and_then(Value::as_str)?;
            if field.get("hidden").and_then(Value::as_bool) == Some(true) {
                if let Some(default) = field.get("default") {
                    answers[key] = default.clone();
                }
                continue;
            }
            let options: Vec<(String, Value)> = field
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|option| match option {
                    Value::String(text) => (text.clone(), option.clone()),
                    _ => {
                        let value = option.get("value").cloned().unwrap_or(Value::Null);
                        let label = option
                            .get("label")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .unwrap_or_else(|| value.as_str().map(str::to_owned).unwrap_or_default());
                        (label, value)
                    }
                })
                .collect();
            let said = |name: &str| field.get(name).and_then(Value::as_str).filter(|text| !text.is_empty());
            let question = [form.get("title").and_then(Value::as_str).filter(|title| !title.is_empty()), said("title").or(said("label")).or(Some(key))]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(": ");
            let request = json!({
                "question": question,
                "choices": options.iter().map(|(label, _)| label.clone()).collect::<Vec<_>>(),
                "allowFreeform": options.is_empty() || field.get("custom").and_then(Value::as_bool) != Some(false),
            });
            let reply = host.workspace.question(&self.id, turn, &request, cancel).await.ok()?;
            let said_answer = reply.get("answer").cloned().unwrap_or(Value::Null);
            let picked = options.iter().find(|(label, _)| said_answer.as_str() == Some(label.as_str()));
            let value = picked.map_or(said_answer.clone(), |(_, value)| value.clone());
            let spoken = value.as_str().map_or_else(|| value.to_string(), str::to_owned);
            answers[key] = match field.get("type").and_then(Value::as_str) {
                Some("multiselect") => json!([value]),
                Some("boolean") => json!(matches!(spoken.to_ascii_lowercase().as_str(), "y" | "yes" | "true")),
                Some("number" | "integer") => spoken.trim().parse::<serde_json::Number>().map_or(Value::Null, Value::Number),
                _ => value,
            };
        }
        Some(answers)
    }

    // ── Plugin hooks ────────────────────────────────────────────────────────────────────────────

    /// Runs one plugin hook as the Gate does; a failing decision hook gets the fallback.
    async fn run_hook(&self, name: &str, input: Value, fallback: Value) -> Value {
        let Some(spec) = self.spec() else { return Value::Null };
        if !spec.plugin_hooks.iter().any(|hook| hook == name) {
            return Value::Null;
        }
        let Ok(host) = self.host() else { return fallback };
        let (turn, cancel) = {
            let state = self.lock();
            match state.live.turn.as_ref() {
                Some(turn) => (turn.id.clone(), turn.cancel.clone()),
                None => (state.live.last_turn.clone(), CancellationToken::new()),
            }
        };
        let mut full = json!({"sessionId": spec.session_id, "timestamp": iso_now(), "workingDirectory": spec.folder});
        if let (Some(full), Some(input)) = (full.as_object_mut(), input.as_object()) {
            for (key, value) in input {
                full.insert(key.clone(), value.clone());
            }
        }
        match host.workspace.hook(&self.id, &turn, name, &full, &cancel).await {
            Ok(answer) => answer,
            // Never turn a disconnected native filter into approval for an
            // original prompt or publication of an unfiltered tool result.
            Err(_) if host.rust_loop.is_some() && name == "onUserPromptSubmitted" => json!({"decision":"block"}),
            Err(_) if host.rust_loop.is_some() && name == "onPostToolUse" => json!({"modifiedResult":"[Tool result unavailable]"}),
            Err(_) => fallback,
        }
    }

    fn context_of(out: &Value) -> String {
        out.get("additionalContext").and_then(Value::as_str).map(|text| bk_base::js::trim(text).to_owned()).unwrap_or_default()
    }

    /// Runs the session-start and prompt hooks before sending. `None` when a hook blocks the message.
    pub(crate) async fn prepare_prompt(
        &self,
        spec: &bk_proto::session::Spec,
        message: &serde_json::Map<String, Value>,
    ) -> Result<Option<crate::session::Message>, Failure> {
        let mut message = crate::session::Message::from_map(message);
        let started = {
            let first = {
                let mut state = self.lock();
                !std::mem::replace(&mut state.hook_session_started, true)
            };
            if first {
                let resumed = self.lock().resumed;
                let out = self
                    .run_hook("onSessionStart", json!({"source": if resumed { "resume" } else { "new" }, "initialPrompt": message.prompt}), Value::Null)
                    .await;
                Self::context_of(&out)
            } else {
                String::new()
            }
        };
        let hooked = self.user_prompt_hook(&message.prompt).await;
        let Some(hooked) = hooked else { return Ok(None) };
        let prompt = [started, hooked].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n");
        let _ = spec;
        message.prompt = prompt;
        Ok(Some(message))
    }

    /// Runs onUserPromptSubmitted. `None` when the hook blocks.
    async fn user_prompt_hook(&self, prompt: &str) -> Option<String> {
        let out = self.run_hook("onUserPromptSubmitted", json!({"prompt": prompt}), Value::Null).await;
        if out.get("decision").and_then(Value::as_str) == Some("block") {
            return None;
        }
        let text = out.get("modifiedPrompt").and_then(Value::as_str).unwrap_or(prompt);
        let context = Self::context_of(&out);
        Some(if context.is_empty() { text.to_owned() } else { format!("{text}\n\n<system_reminder>\n{context}\n</system_reminder>") })
    }

    pub(crate) async fn prepare_steer(&self, _spec: &bk_proto::session::Spec, message: &crate::session::Message) -> Option<crate::session::Message> {
        let prompt = self.user_prompt_hook(&message.prompt).await?;
        Some(crate::session::Message { prompt, attachments: message.attachments.clone() })
    }

    /// Runs onAgentStop (up to 9 rounds). Returns the continuation prompt or `None`.
    pub(crate) async fn after_turn_stop(&self, _spec: &bk_proto::session::Spec, _turn: &str) -> Option<String> {
        let round = {
            let mut state = self.lock();
            if state.stop_requested || state.closed {
                return None;
            }
            let turn = state.live.turn.as_mut()?;
            if matches!(turn.stop_reason, Some("interrupted" | "error")) || turn.stop_round > 8 {
                return None;
            }
            turn.stop_round += 1;
            turn.stop_round - 1
        };
        let out = self.run_hook("onAgentStop", json!({"stopReason": "end_turn", "stopHookActive": round > 0}), Value::Null).await;
        if self.stopped_now() || out.get("decision").and_then(Value::as_str) != Some("block") {
            return None;
        }
        let reason = out
            .get("reason")
            .and_then(Value::as_str)
            .map(|reason| bk_base::js::trim(reason).to_owned())
            .filter(|reason| !reason.is_empty())
            .unwrap_or_else(|| "Continue.".into());
        self.user_prompt_hook(&reason).await
    }

    fn stopped_now(&self) -> bool {
        let state = self.lock();
        state.stop_requested || state.closed || state.live.turn.is_none()
    }

    /// Runs onErrorOccurred and formats the display error.
    pub(crate) async fn error_occurred_hook(&self, message: &str) -> String {
        let error = {
            let text = crate::failure::error_text(message);
            let clean = self.scrub(&text);
            if clean.is_empty() { "The model request failed.".to_owned() } else { clean }
        };
        self.run_hook("onErrorOccurred", json!({"error": error, "errorContext": "model_call", "recoverable": true}), Value::Null).await;
        if crate::jsre::pattern("out of extra usage", true).is_match(&error) { format!("{error}{}", crate::failure::EXTRA_USAGE) } else { error }
    }

    /// Runs onSessionEnd once when a started session is disposed.
    pub(crate) async fn session_end_hook(&self) {
        {
            let mut state = self.lock();
            if !state.hook_session_started || std::mem::replace(&mut state.hook_session_ended, true) {
                return;
            }
        }
        self.run_hook("onSessionEnd", json!({"reason": "user_exit"}), Value::Null).await;
    }

    /// The pre-tool hook's answer for one call.
    pub(crate) async fn pre_tool_use(&self, spec: &bk_proto::session::Spec, name: &str, args: &Value, call_id: &str) -> Pre {
        if !spec.plugin_hooks.iter().any(|hook| hook == "onPreToolUse") {
            return Pre { input: args.clone(), ..Pre::default() };
        }
        let original = if args.is_null() { json!({}) } else { args.clone() };
        let fallback = json!({"permissionDecision": "deny", "permissionDecisionReason": "A plugin's hook failed."});
        let out = self.run_hook("onPreToolUse", json!({"toolCallId": call_id, "toolName": name, "toolArgs": original}), fallback).await;
        if out.get("permissionDecision").and_then(Value::as_str) == Some("deny") {
            let reason =
                out.get("permissionDecisionReason").and_then(Value::as_str).filter(|reason| !reason.is_empty()).unwrap_or("A plugin's hook didn't allow this.");
            return Pre { deny: Some(reason.to_owned()), ..Pre::default() };
        }
        let input = out.get("modifiedArgs").filter(|modified| modified.is_object()).cloned().unwrap_or(original);
        Pre {
            input,
            ask: out.get("permissionDecision").and_then(Value::as_str) == Some("ask"),
            reason: out.get("permissionDecisionReason").and_then(Value::as_str).map(str::to_owned),
            deny: None,
        }
    }

    /// The post-tool hook and secret scrubbing for one result's text.
    pub(crate) async fn post_tool_use(&self, name: &str, args: &Value, text: &str, is_error: bool, call_id: &str) -> String {
        let mut next = self.scrub(text);
        let input = if is_error {
            json!({"toolCallId": call_id, "toolName": name, "toolArgs": args, "error": next})
        } else {
            json!({"toolCallId": call_id, "toolName": name, "toolArgs": args, "toolResult": {"textResultForLlm": next, "resultType": "success"}})
        };
        let out = self.run_hook(if is_error { "onPostToolUseFailure" } else { "onPostToolUse" }, input, Value::Null).await;
        if !is_error {
            if let Some(modified) = out.get("modifiedResult").and_then(Value::as_str) {
                next = modified.to_owned();
            } else if let Some(modified) = out.pointer("/modifiedResult/textResultForLlm").and_then(Value::as_str) {
                next = modified.to_owned();
            }
        }
        let context = Self::context_of(&out);
        if !context.is_empty() {
            next.push_str(&format!(
                "\n\nTool {} {}. Additional guidance from {} hooks:\n{context}",
                Value::String(name.to_owned()),
                if is_error { "failed" } else { "succeeded" },
                if is_error { "postToolUseFailure" } else { "postToolUse" }
            ));
        }
        self.scrub(&next)
    }

    /// Native tools must publish the same scrubbed, capped and post-hook result to the
    /// workspace and to the model. The gateway will see this text again on each model
    /// round trip, so checked_result caches only the transformed value.
    pub(crate) async fn native_result(self: &Arc<Self>, id: &str, name: &str, args: &Value, text: String) -> String {
        let result = crate::registry::ResultCall { id: Some(id.into()), text: self.scrub(&text), last: false, call: Some((name.to_owned(), args.clone())) };
        self.checked_result(result).await
    }

    /// The filter the gateway runs on each tool result before the model sees it: the engine's read and
    /// shell are cut to the default caps, secrets are scrubbed, and for the engine's own tools and MCP
    /// tools the plugins' post-tool hooks run. Botkins' bridge tools ran their hooks already, so they are
    /// only scrubbed. A result is checked once; the model's later requests carry it again unchanged.
    pub async fn filter_result(self: &Arc<Self>, result: crate::registry::ResultCall) -> crate::failure::Outcome<String> {
        let (id, last) = (result.id.clone(), result.last);
        let out = self.checked_result(result).await;
        // Replay a tool's first line verbatim. The gateway keeps it with the session even
        // after a restart, so neither a new price table nor elapsed time changes its prefix.
        if let Some(id) = id.as_deref().filter(|id| !id.is_empty()) {
            let line = if last {
                self.lock().live.turn.as_ref().and_then(|turn| turn.meter.as_ref()).and_then(|meter| meter.line(bk_base::now_ms().max(0) as u64))
            } else {
                None
            };
            let host = self.host()?;
            let scoped;
            let id = if host.rust_loop.is_some() {
                // A provider may reuse an id across turns. Historical context
                // has already been filtered and never starts a new meter line.
                if id.starts_with(crate::session::HISTORY_CALL_PREFIX) {
                    return Ok(out);
                }
                let state = self.lock();
                let Some(turn) = &state.live.turn else { return Ok(out) };
                scoped = format!("rust:{}:{}:{id}", turn.id.len(), turn.id);
                scoped.as_str()
            } else {
                id
            };
            if let Some(line) = host.gateway.meter_line(&self.bridge, id, line) {
                return Ok(format!("{out}\n\n{line}"));
            }
        }
        Ok(out)
    }

    /// A result as the model may read it, without the meter's line.
    pub(crate) async fn checked_result(self: &Arc<Self>, result: crate::registry::ResultCall) -> String {
        let id = result.id.clone();
        let native = self.host().is_ok_and(|host| host.rust_loop.is_some());
        if let Some(id) = &id
            && native
        {
            if id.starts_with(crate::session::HISTORY_CALL_PREFIX) {
                return self.scrub(&result.text);
            }
            let cached = self.lock().filtered.get(&format!("{id}\0{}", result.text)).cloned();
            if let Some(value) = cached {
                return self.scrub(&value);
            }
        }
        let key_id = id.clone().unwrap_or_else(|| "undefined".into());
        let known = id.as_ref().and_then(|id| self.lock().live.calls.get(id).map(|call| (call.name.clone(), call.input.clone(), call.failed)));
        let failed = id.as_ref().is_some_and(|id| self.lock().live.failed_calls.contains(id));
        let called = result.call.as_ref().map(|(name, _)| name.clone()).or_else(|| known.as_ref().map(|(name, _, _)| name.clone()));
        let input = result.call.as_ref().map(|(_, input)| input.clone()).or_else(|| known.as_ref().map(|(_, input, _)| input.clone())).unwrap_or(Value::Null);
        let mut text = result.text;
        match called.as_deref() {
            Some("read") => text = crate::caps::cap_read(&text, &input),
            Some("shell") => text = crate::caps::cap_shell(&text),
            _ => {}
        }
        let key = format!("{key_id}\0{text}");
        let cached = self.lock().filtered.get(&key).cloned();
        if let Some(cached) = cached {
            self.scrub(&cached)
        } else {
            let name = if native { called } else { known.as_ref().map(|(name, _, _)| name.clone()) };
            let out = match name {
                Some(name) if !name.starts_with(&format!("{}_", self.bridge)) => {
                    let (tool, server) = {
                        let mut state = self.lock();
                        let ctx = self.ctx(&mut state);
                        state.live.tool_name(&ctx, &name)
                    };
                    let shown = match server {
                        Some(server) => format!("{server}-{tool}"),
                        None => tool,
                    };
                    let args = if native {
                        input
                    } else {
                        known.as_ref().map(|(_, input, _)| input.clone()).filter(|input| !input.is_null()).unwrap_or_else(|| json!({}))
                    };
                    self.post_tool_use(&shown, &args, &text, failed, &key_id).await
                }
                _ => self.scrub(&text),
            };
            let mut state = self.lock();
            if native {
                // The native loop clears this map at turn start. Evicting an
                // earlier output mid-turn could execute a post-hook twice.
                state.filtered.insert(format!("{key_id}\0{out}"), out.clone());
                return out;
            }
            if state.filtered.len() > 500
                && let Some(oldest) = state.filtered_order.pop_front()
            {
                state.filtered.remove(&oldest);
            }
            if state.filtered.insert(key.clone(), out.clone()).is_none() {
                state.filtered_order.push_back(key);
            }
            out
        }
    }

    // ── Botkins' own tools ──────────────────────────────────────────────────────────────────────

    /// Runs a Botkins tool the engine called on the bridge, through the hooks and the scrubbing.
    pub async fn bridge_call(self: Arc<Self>, call: BridgeCall, cancel: CancellationToken) -> ToolAnswer {
        fn failed(text: &str) -> ToolAnswer {
            ToolAnswer { content: vec![json!({"type": "text", "text": text})], is_error: true }
        }
        let Some((turn, turn_cancel)) =
            self.lock().live.turn.as_ref().filter(|turn| !turn.cancel.is_cancelled()).map(|turn| (turn.id.clone(), turn.cancel.clone()))
        else {
            return failed("This chat isn't working on a reply, so its tools can't be used now.");
        };
        let Ok(host) = self.host() else { return failed("The Botkins harness is stopping.") };
        let Some(spec) = self.spec() else { return failed("This conversation isn't open.") };
        let call_id = self.claim(&call.tool, &call.input).await.unwrap_or(call.call_id.clone());
        let stop = cancel.child_token();
        {
            let mut state = self.lock();
            state.running.insert(call_id.clone(), stop.clone());
            state.active_bridge += 1;
        }
        let work = {
            let (me, stop, turn, call_id, host, spec) = (self.clone(), stop.clone(), turn.clone(), call_id.clone(), host.clone(), spec.clone());
            let (tool, original) = (call.tool.clone(), call.input.clone());
            async move { me.hooked_tool(&host, &spec, &turn, &call_id, &tool, &original, &stop, None).await }
        };
        tokio::pin!(work);
        let result = tokio::select! {
            result = &mut work => result,
            _ = turn_cancel.cancelled() => {
                stop.cancel();
                work.await
            }
        };
        {
            let mut state = self.lock();
            state.running.remove(&call_id);
            state.active_bridge = state.active_bridge.saturating_sub(1);
        }
        match result {
            Ok(answer) => answer,
            Err(message) => failed(&if stop.is_cancelled() && message.is_empty() { "The tool call was cancelled.".to_owned() } else { message }),
        }
    }

    /// [`Self::hooked_tool_inner`], boxed: a program's calls come back here, so the future is its own cycle.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn hooked_tool(
        self: &Arc<Self>,
        host: &Arc<crate::host::Host>,
        spec: &bk_proto::session::Spec,
        turn: &str,
        call_id: &str,
        tool: &str,
        original: &Value,
        stop: &CancellationToken,
        program: Option<Arc<crate::session::Program>>,
    ) -> bk_ipc::BoxFuture<Result<ToolAnswer, String>> {
        let (me, host, spec, turn, call_id, tool, original, stop) =
            (self.clone(), host.clone(), spec.clone(), turn.to_owned(), call_id.to_owned(), tool.to_owned(), original.clone(), stop.clone());
        Box::pin(async move { me.hooked_tool_inner(&host, &spec, &turn, &call_id, &tool, &original, &stop, program).await })
    }

    /// One Botkins tool call through the hooks: the pre-tool hook (which may deny, ask or rewrite), the
    /// workspace's tool, the post-tool hook. `execute` runs the model's program instead of a tool.
    #[allow(clippy::too_many_arguments)]
    async fn hooked_tool_inner(
        self: &Arc<Self>,
        host: &Arc<crate::host::Host>,
        spec: &bk_proto::session::Spec,
        turn: &str,
        call_id: &str,
        tool: &str,
        original: &Value,
        stop: &CancellationToken,
        program: Option<Arc<crate::session::Program>>,
    ) -> Result<ToolAnswer, String> {
        let me = self.clone();
        let (tool, original, turn, call_id) = (tool.to_owned(), original.clone(), turn.to_owned(), call_id.to_owned());
        let stop = stop.clone();
        let pending = me.pending_action(&call_id, &stop);
        let admit = |me: &Session| -> Result<(), String> {
            if pending.cancel.is_cancelled() && !stop.is_cancelled() {
                return Err("Skipped because the request changed. Follow the latest message.".into());
            }
            if stop.is_cancelled() {
                return Err("Stopped by the user.".into());
            }
            let state = me.lock();
            if state.plan_mode && host.rust_loop.is_some() {
                return Err("Plan mode allows file inspection only.".into());
            }
            if state.stop_requested || state.closed || state.live.turn.as_ref().is_none_or(|current| current.id != turn) {
                return Err("Stopped by the user.".into());
            }
            Ok(())
        };
        admit(&me)?;
        let pre = me.pre_tool_use(spec, &tool, &original, &call_id).await;
        admit(&me)?;
        if let Some(reason) = pre.deny {
            return Err(reason);
        }
        if pre.ask {
            let card = hook_ask_card(&tool, &pre.input, pre.reason.as_deref(), &tool);
            let card = {
                let mut state = me.lock();
                crate::scrub::scrub_details(&me.ctx(&mut state).scrubber, &card)
            };
            let answer = host.workspace.permission(&me.id, &turn, &card, &pending.cancel).await;
            admit(&me)?;
            if answer.ok().and_then(|answer| answer.get("allow").and_then(Value::as_bool)) != Some(true) {
                return Err("The person didn't allow this.".into());
            }
        }
        admit(&me)?;
        crate::codemode::effective(|| crate::scrub::scrub_details(&me.ctx(&mut me.lock()).scrubber, &pre.input));
        let answer = if tool == "skill_read" && me.skill_support(spec).tools.iter().any(|card| card.name == "skill_read") {
            let list = me.skill_support(spec).list.clone();
            crate::skills::read(&list, pre.input.get("name").unwrap_or(&Value::Null))
                .map(|text| ToolAnswer { content: vec![json!({"type": "text", "text": text})], is_error: false })
                .map_err(Failure::new)
        } else if tool == "update_plan" && !spec.temporary && !spec.sources_only {
            pending.dispatch()?;
            me.save_plan(spec, &pre.input)
        } else if tool == "execute" && crate::codemode_enabled(spec, me.lock().plan_mode) {
            pending.dispatch()?;
            me.run_program(host, spec, &turn, &pre.input, &stop, program.clone()).await
        } else {
            // A call the engine's events don't have yet wasn't told: its start can't be waited for by name.
            let told = call_id.starts_with(PROGRAM_CALL) || me.lock().live.calls.get(&call_id).is_some_and(|call| call.started);
            let known = host.workspace.started(&me.id, &turn, if told { &call_id } else { "" }, &tool, &pending.cancel).await;
            admit(&me)?;
            match known {
                Ok(()) => {
                    let revision = pending.dispatch()?;
                    host.workspace.tool(&me.id, Some(&turn), &call_id, &tool, &pre.input, &stop, revision).await
                }
                Err(failure) => Err(failure),
            }
        };
        match answer {
            Ok(answer) => {
                let text = answer
                    .content
                    .iter()
                    .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|part| part.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n");
                let hooked = me.post_tool_use(&tool, &pre.input, &text, answer.is_error, &call_id).await;
                if let Some(program) = &program
                    && hooked != text
                {
                    // A post-hook withheld or replaced the program's own
                    // projection. Do not give its original to another call.
                    program.revoke();
                }
                let mut content = Vec::new();
                let mut placed = false;
                for part in answer.content {
                    if part.get("type").and_then(Value::as_str) == Some("text") {
                        if !placed {
                            placed = true;
                            content.push(json!({"type": "text", "text": hooked}));
                        }
                    } else {
                        content.push(part);
                    }
                }
                if !placed {
                    content.insert(0, json!({"type": "text", "text": hooked}));
                }
                Ok(ToolAnswer { content, is_error: answer.is_error })
            }
            Err(error) => {
                let message =
                    me.post_tool_use(&tool, &pre.input, if error.message.is_empty() { "The tool failed." } else { &error.message }, true, &call_id).await;
                Err(message)
            }
        }
    }

    /// The model's program (the `execute` tool): it calls this session's other Botkins tools, each
    /// through the hooks and with its own start and completion told to the person.
    async fn run_program(
        self: &Arc<Self>,
        host: &Arc<crate::host::Host>,
        spec: &bk_proto::session::Spec,
        turn: &str,
        input: &Value,
        stop: &CancellationToken,
        program: Option<Arc<crate::session::Program>>,
    ) -> crate::failure::Outcome<ToolAnswer> {
        let code = input.get("code").and_then(Value::as_str).unwrap_or_default();
        if crate::js_blank(code) {
            return Err(Failure::new("Give execute a JavaScript program in code."));
        }
        let cards: Vec<bk_proto::session::ToolCard> = self.bridge_tools_for(spec).into_iter().filter(|card| card.name != "execute").collect();
        let mut tools: Vec<crate::codemode::ToolDef> = cards
            .iter()
            .map(|card| crate::codemode::ToolDef {
                name: format!("botkins_{}", card.name),
                output: card.output_schema.clone(),
                description: card.description.clone(),
                input: if card.parameters.is_null() { json!({"type": "object"}) } else { card.parameters.clone() },
            })
            .collect();
        let reads: std::collections::HashSet<String> = cards
            .iter()
            .filter(|card| card.read_only == Some(true) && card.name != "tool_call" && !card.name.eq_ignore_ascii_case("COMPOSIO_MULTI_EXECUTE_TOOL"))
            .map(|card| card.name.clone())
            .collect();
        if let Some(native) = &program {
            tools.extend_from_slice(&native.tools);
        }
        let me = self.clone();
        let (host, spec, turn) = (host.clone(), Arc::new(spec.clone()), turn.to_owned());
        let dispatch = program.clone();
        let schedule = spec.clone();
        let call: crate::codemode::Caller = Arc::new(move |key, args, token| {
            let (me, host, spec, turn, dispatch) = (me.clone(), host.clone(), spec.clone(), turn.clone(), dispatch.clone());
            Box::pin(async move {
                let Some(name) = key.strip_prefix("botkins_") else {
                    let native = dispatch.ok_or("Unknown program tool.")?;
                    return native.invoke(&me, &host, &spec, &turn, (key, args), &token).await;
                };
                if let Some(native) = &dispatch {
                    native.external_call();
                }
                let id = format!("{PROGRAM_CALL}{}", bk_base::uuid());
                let shown = crate::scrub::scrub_details(&me.ctx(&mut me.lock()).scrubber, &args);
                me.emit("tool.execution_start", json!({"toolCallId": id, "toolName": name, "arguments": shown, "via": "execute"}), None);
                match me.hooked_tool(&host, &spec, &turn, &id, name, &args, &token, None).await {
                    Ok(answer) => {
                        let text = answer.content.iter().filter_map(|part| part.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n");
                        if answer.is_error {
                            me.emit(
                                "tool.execution_complete",
                                json!({"toolCallId": id, "toolName": name, "success": false, "error": {"message": text}, "via": "execute"}),
                                None,
                            );
                            return Err(text);
                        }
                        me.emit(
                            "tool.execution_complete",
                            json!({"toolCallId": id, "toolName": name, "success": true, "result": {"content": text}, "via": "execute"}),
                            None,
                        );
                        Ok(text)
                    }
                    Err(message) => {
                        let message = me.scrub(&message);
                        me.emit(
                            "tool.execution_complete",
                            json!({"toolCallId": id, "toolName": name, "success": false, "error": {"message": message}, "via": "execute"}),
                            None,
                        );
                        Err(message)
                    }
                }
            })
        });
        let resolved = bk_base::experiments::enabled("parallel-reads");
        let parallel = |key: &str, args: &Value| match key.strip_prefix("botkins_") {
            Some(name) if resolved => crate::codemode::independent(&schedule, name, args),
            Some(name) => reads.contains(name),
            None => program.as_ref().is_some_and(|native| native.parallel(key, resolved.then_some((self, &schedule)))),
        };
        let revision = self.lock().live.turn.as_ref().map_or(0, |t| t.steers.revision);
        let previous = program.as_ref().map(|native| native.recall(revision));
        let ran = crate::codemode::execute_named(code, tools, previous.as_deref(), parallel, call, stop.clone()).await;
        let completed_read = if bk_base::experiments::enabled("formatter")
            && ran.answer.is_err()
            && !stop.is_cancelled()
            && self.lock().live.turn.as_ref().is_some_and(|turn| turn.steers.revision == revision)
        {
            ran.kept.as_deref().and_then(crate::codemode::agenda_after_failure)
        } else {
            None
        };
        // A program that failed before its first call leaves what the one before it kept.
        if let (Some(native), Some(kept)) = (&program, ran.kept) {
            native.remember(revision, kept);
        }
        if let Some(read) = completed_read {
            return Ok(ToolAnswer { content: vec![json!({"type":"text","text":read.to_string()})], is_error: true });
        }
        let value = ran.answer.map_err(Failure::new)?;
        let text = match value {
            Value::String(text) => text,
            Value::Null => String::new(),
            other => other.to_string(),
        };
        Ok(ToolAnswer { content: vec![json!({"type": "text", "text": text})], is_error: false })
    }

    /// The engine's id for a call that has just come in on the bridge, so its step and its result
    /// are one. The engine's word of the call and the call itself arrive on two connections.
    async fn claim(&self, tool: &str, input: &Value) -> Option<String> {
        let name = format!("{}_{tool}", self.bridge);
        for wait in 0..40 {
            {
                let mut state = self.lock();
                let open = |call: &crate::turn::Call| call.complete && !call.done && !call.claimed && call.name == name;
                let exact =
                    state.live.calls.iter().filter(|(_, call)| open(call) && call.input == *input).min_by_key(|(_, call)| call.order).map(|(id, _)| id.clone());
                // An input the engine tidied up still belongs to the one call of its name.
                let only = || {
                    let mut named = state.live.calls.iter().filter(|(_, call)| open(call));
                    named.next().filter(|_| named.next().is_none()).map(|(id, _)| id.clone())
                };
                let found = exact.or_else(|| (wait >= 10).then(only).flatten());
                if let Some(id) = found {
                    if let Some(call) = state.live.calls.get_mut(&id) {
                        call.claimed = true;
                    }
                    return Some(id);
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        None
    }

    /// Cancels one running Botkins tool call so only that call fails and the turn continues.
    pub fn cancel_bridge_tool(&self, id: &str, _reason: &str) -> bool {
        match self.lock().running.get(id).cloned() {
            Some(stop) => {
                stop.cancel();
                true
            }
            None => false,
        }
    }

    /// Aborts every running Botkins tool call (on Stop or when the session is closed).
    pub fn abort_tools(&self) {
        let running: Vec<CancellationToken> = self.lock().running.values().cloned().collect();
        for stop in running {
            stop.cancel();
        }
    }
}

/// The pre-tool hook's answer for one call.
#[derive(Default)]
pub struct Pre {
    pub deny: Option<String>,
    pub input: Value,
    pub ask: bool,
    pub reason: Option<String>,
}

fn iso_now() -> String {
    let ms = bk_base::now_ms();
    let (days, rest) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    // Days since 1970-01-01 as a calendar date (civil_from_days).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let day_of_year = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_time_is_written_the_way_a_date_is() {
        assert_eq!(iso_now().len(), 24);
        assert!(iso_now().starts_with("20"));
    }
}
