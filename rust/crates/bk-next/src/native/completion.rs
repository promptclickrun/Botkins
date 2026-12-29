//! Only a workspace-authorized, filtered result can be compared with a
//! connector's evidence. The evaluation never executes an operation.
use super::*;
use bk_proto::session::CompletionCheck;
use sha2::{Digest, Sha256};

pub(super) struct Candidate {
    check: CompletionCheck,
}

impl Candidate {
    pub(super) fn start(spec: &bk_proto::session::Spec, params: &SendParams, access: Option<&str>) -> Option<Self> {
        (access.is_some()
            && params.message.get("checkCompletion") == Some(&Value::Bool(true))
            && !params.message.contains_key("goal")
            && !spec.sources_only
            && !spec.temporary
            && !spec.unattended
            && spec.plugin_hooks.iter().all(|hook| hook == "onAgentStop")
            && (bk_base::experiments::enabled("templates") || bk_base::experiments::enabled("shadow")))
        .then(|| Self { check: CompletionCheck::default() })
    }

    // Accept only a single direct call or its literal Code Mode equivalent.
    // A wrapper may compute, omit or invent fields. Keep synthesis for those.
    fn delegated(name: &str, args: &Value) -> Option<Value> {
        let call = match name {
            "tool_call" => args.clone(),
            "execute" if args.as_object()?.len() == 1 => {
                let program = args["code"].as_str()?.trim();
                let input = program.strip_prefix("return await tools.botkins_tool_call(")?.strip_suffix(");")?;
                serde_json::from_str(input).ok()?
            }
            _ => return None,
        };
        (call.as_object()?.len() == 2 && call["args"].is_object()).then_some(call)
    }

    fn observe(&mut self, calls: &[router::Call], input: &[Value]) -> Option<bool> {
        let [call] = calls else { return None };
        let params = Self::delegated(call.dispatcher()?, &call.args)?;
        let ready = match (self.check.results.len(), params["name"].as_str()?) {
            (0, "phone_calendar_events") | (1, "phone_home_set") => true,
            (0, "phone_home_list") => false,
            _ => return None,
        };
        let reply = input.last()?;
        if reply["type"] != "function_call_output" || reply["call_id"] != call.provider_id {
            return None;
        }
        let shown = reply["output"].as_str()?;
        if shown.len() > 256 * 1024 {
            return None;
        }
        let mut result = serde_json::from_str::<Value>(shown).ok()?;
        if !result.is_object() {
            return None;
        }
        result.sort_all_objects();
        self.check.results.push(Sha256::digest(result.to_string().as_bytes()).into());
        self.check.generations += 1;
        Some(ready)
    }

    pub(super) fn collect(trial: &mut Option<Self>, calls: &[router::Call], input: &[Value]) -> bool {
        let Some(tracking) = trial else { return false };
        if let Some(ready) = tracking.observe(calls, input) {
            ready
        } else {
            *trial = None;
            false
        }
    }

    pub(super) async fn evaluate(
        &mut self,
        session: &Session,
        host: &Host,
        access: Option<&str>,
        confirm: bool,
        cancel: &CancellationToken,
    ) -> Outcome<Option<String>> {
        let Some(access) = access else { return Ok(None) };
        {
            let state = session.lock();
            if state.stop_requested
                || state.closed
                || state.plan_mode
                || !state.running.is_empty()
                || state.native_inbox.as_ref().is_none_or(|q| !q.is_empty())
                || state.live.turn.as_ref().is_none_or(|t| {
                    t.interrupted
                        || t.ended
                        || t.steers.revision != 0
                        || t.steers.changed.is_cancelled()
                        || !t.text.is_empty()
                        || !t.section.is_empty()
                        || !t.shells.running.is_empty()
                        || t.goal.is_some()
                })
            {
                return Ok(None);
            }
        }
        if !confirm && let Some(m) = session.lock().live.turn.as_mut().and_then(|t| t.measurements.as_mut()) {
            m.checked_after = Some(m.attempts);
        }
        self.check.confirm = confirm;
        host.workspace.check_completion(&session.id, access, &self.check, cancel).await
    }
}

impl Session {
    pub(super) async fn native_answer(self: &Arc<Self>, text: &str) {
        let id = bk_base::uuid();
        self.received("session.text.started", &Value::Null, false).await;
        self.received("session.text.delta", &json!({"delta":text,"messageId":id}), false).await;
        self.received("session.text.ended", &json!({"text":text}), false).await;
        self.emit("assistant.message_phase", json!({"phase":"final_answer","messageId":id}), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_literal_deferred_call_and_no_other_program_is_eligible() {
        let args = json!({"name":"phone_calendar_events","args":{"day":"tomorrow","view":"agenda"}});
        let bare = format!("return await tools.botkins_tool_call({args});");
        assert_eq!(Candidate::delegated("execute", &json!({"code":bare})), Some(args.clone()));
        assert_eq!(Candidate::delegated("tool_call", &args), Some(args.clone()));
        for code in [
            format!("{bare} // more work"),
            format!("const a=0;{bare}"),
            format!("return await tools.botkins_tool_call({args},evil());"),
            "return previous.result;".into(),
        ] {
            assert!(Candidate::delegated("execute", &json!({"code":code})).is_none());
        }
        assert!(Candidate::delegated("tool_call", &json!({"name":"phone_home_list","args":{},"calls":[]})).is_none());
        assert!(Candidate::delegated("other", &args).is_none());
    }
}
