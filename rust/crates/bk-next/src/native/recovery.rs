//! A restart continues one unfinished run. A successful effect is neither a
//! new instruction nor permission to repeat it. The workspace keeps the
//! digest with the run until it finishes, never a second copy of the result.
use super::*;

fn digest(spec: &Spec, turn: &str, id: &str, name: &str, args: &Value, output: &str) -> Option<String> {
    if spec.approval != "all"
        || spec.temporary
        || spec.native_plan
        || spec.sources_only
        || spec.more.get("sharedChat") == Some(&Value::Bool(true))
        || spec.more.get("helper") == Some(&Value::Bool(true))
        || (!spec.plugin_hooks.is_empty() && spec.plugin_revision.is_empty())
        || !matches!(name, "shell" | "edit" | "write")
        || !args.is_object()
        || id.is_empty()
        || turn.is_empty()
    {
        return None;
    }
    let scope = (
        &spec.session_id,
        spec.bot_id.as_ref()?,
        &spec.folder,
        &spec.model,
        &spec.profile_tools,
        &spec.shell_home,
        &spec.execution,
        &spec.plugin_revision,
        &spec.plugin_hooks,
        spec.unattended,
        spec.code_mode,
    );
    let payload = serde_json::to_vec(&(scope, turn, id, name, args, output)).ok()?;
    Some(hex::encode(Sha256::new().chain_update(b"native-recovery-v1\0").chain_update(payload).finalize()))
}

/// Called only on the actual filtered result, never a launch acknowledgement.
/// Losing this event still blocks further writes, even on a legacy workspace.
pub(in crate::session) fn record(session: &Session, spec: &Spec, turn: &str, id: &str, name: &str, args: &Value, output: &str) {
    if let Some(digest) = digest(spec, turn, id, name, args, output) {
        session.emit("native.receipt", json!({"toolCallId":id,"digest":digest}), None);
    }
}

#[derive(Default)]
pub(super) struct Recovery {
    blocked: bool,
    verified: Vec<(String, Value, String)>,
}

impl Recovery {
    pub fn restore(&mut self, packet: &Value, spec: &Spec, router: &Router, turn: &str, scrubber: &Scrubber) -> Outcome<()> {
        if packet.is_null() {
            return Ok(());
        }
        let invalid = || Failure::new("Could not verify the interrupted turn.");
        if packet["run"] != turn {
            return Err(invalid());
        }
        self.blocked = packet["blocked"].as_bool().ok_or_else(invalid)?;
        for step in packet["steps"].as_array().ok_or_else(invalid)? {
            let parse = || {
                let name = step["name"].as_str()?;
                let args: Value = serde_json::from_str(step["input"].as_str()?).ok()?;
                let output = step["output"].as_str()?;
                let proof = digest(spec, turn, step["id"].as_str()?, name, &args, output)?;
                if step["digest"] != proof || !router.local_allowed(name) || crate::scrub::scrub_details(scrubber, &args) != args {
                    return None;
                }
                Some((name.to_owned(), args, scrubber.replace(output)))
            };
            if let Some(pair) = parse() {
                self.verified.push(pair);
            } else {
                self.blocked = true;
            }
        }
        Ok(())
    }

    pub fn append(&self, input: &mut Vec<Value>) {
        for (index, (name, args, output)) in self.verified.iter().enumerate() {
            let id = format!("{HISTORY_CALL_PREFIX}resume_{index}");
            input.push(json!({"type":"function_call","call_id":id,"name":name,"arguments":args.to_string()}));
            input.push(tool_result(&id, output));
        }
    }

    // Even a different provider call id, shell description or background flag
    // must not cause a second execution. Unverified effects cannot authorize
    // new mutations through a different tool or nested code execution either.
    pub fn previous(&self, name: &str, args: &Value) -> Outcome<Option<&str>> {
        if let Some((_, _, output)) = self
            .verified
            .iter()
            .rev()
            .find(|(n, a, _)| n == name && (a == args || (name == "shell" && a["command"].is_string() && a["command"] == args["command"])))
        {
            return Ok(Some(output));
        }
        if (self.blocked || !self.verified.is_empty()) && !NATIVE_READ_TOOLS.contains(&name) {
            return Err(Failure::new("An earlier action may already have taken effect. Check the result before asking Botkins to do more."));
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_same_unfinished_run_can_resume_a_filtered_effect_without_repeating_it() {
        let spec = Spec { bot_id: Some("bot".into()), session_id: "s".into(), approval: "all".into(), unattended: true, ..Default::default() };
        let args = json!({"command":"echo sent >> effects"});
        let original = "ok token-123";
        let proof = digest(&spec, "run", "first", "shell", &args, original).unwrap();
        let step = json!({"name":"shell","id":"first","input":args.to_string(),"output":original,"digest":proof});
        let packet = json!({"run":"run","blocked":false,"steps":[step]});
        let router = Router::catalog(&spec, false, "bridge", vec![]).unwrap();
        let scrubber = Scrubber::new(&["token-123"]);
        let restore = |spec: &Spec, packet: &Value| {
            let mut recovery = Recovery::default();
            recovery.restore(packet, spec, &router, "run", &scrubber).unwrap();
            recovery
        };
        let recovered = restore(&spec, &packet);
        let mut items = Vec::new();
        recovered.append(&mut items);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["call_id"], items[1]["call_id"]);
        assert_eq!(items[1]["output"], "ok •••");
        assert_eq!(recovered.previous("shell", &json!({"command":args["command"],"description":"again","background":true})).unwrap(), Some("ok •••"));
        assert!(recovered.previous("execute", &json!({})).is_err());
        assert_eq!(recovered.previous("read", &json!({})).unwrap(), None);
        assert!(Recovery::default().restore(&packet, &spec, &router, "different", &scrubber).is_err());
        let mut forged = packet.clone();
        forged["steps"][0]["output"] = json!("forged");
        for changed in [
            restore(&spec, &forged),
            restore(&Spec { approval: "ask".into(), ..spec.clone() }, &packet),
            restore(&Spec { code_mode: true, ..spec.clone() }, &packet),
            restore(&Spec { plugin_revision: "changed".into(), ..spec.clone() }, &packet),
            restore(&Spec { model: Map::from_iter([("model".into(), json!("changed"))]), ..spec.clone() }, &packet),
        ] {
            assert!(changed.verified.is_empty());
            assert!(changed.previous("shell", &args).is_err());
        }
        // A direct command of a Code Mode turn resumes in Code Mode, like any other.
        let program = Spec { code_mode: true, ..spec.clone() };
        let mut packet = packet;
        packet["steps"][0]["digest"] = json!(digest(&program, "run", "first", "shell", &args, original));
        assert_eq!(restore(&program, &packet).previous("shell", &args).unwrap(), Some("ok •••"));
        assert!(restore(&spec, &packet).previous("shell", &args).is_err());
    }
}
