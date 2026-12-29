//! Restore the workspace's complete authorized snapshot. Never make a second
//! plaintext transcript. The workspace's display log is *not* proof of what
//! a provider saw. Only a matching receipt can restore historical tool pairs.
use super::*;
use crate::workspace::NativeHistory;

// Do not compact on guessed token counts, a cold cache, or a fixed number
// of turns. Only the workspace's compaction boundary removes older turns.

/// Older receipts attest only to unlabelled owner text. The attributed format also binds the
/// workspace's speaker projection and its opaque sender identity. Never promote a boolean
/// marker or a legacy raw author object to proof of who spoke.
pub(super) fn receipt(message: &Value) -> Option<String> {
    let id = message.get("runId")?.as_str().filter(|id| !id.is_empty() && !id.contains('\0'))?;
    let text = message.get("text")?.as_str().filter(|t| !t.is_empty())?;
    if message["role"] != "user" || !message["attachments"].is_null() {
        return None;
    }
    if !message["senderDigest"].is_null() || !message["speaker"].is_null() {
        let sender = message["senderDigest"].as_str().filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))?;
        let label = message["speaker"].as_str().filter(|s| !s.is_empty())?;
        let bytes = serde_json::to_vec(&(id, text, sender, label)).ok()?;
        return Some(hex::encode(Sha256::new().chain_update(b"native-speaker\0").chain_update(bytes).finalize()));
    }
    if ["author", "from", "agent", "agentOrigin", "also", "handoffFrom", "channelOwner", "automatic"].iter().any(|k| !message[*k].is_null()) {
        return None;
    }
    let digest = Sha256::new().chain_update(b"native-user\0").chain_update(id.as_bytes()).chain_update([0]).chain_update(text.as_bytes()).finalize();
    Some(hex::encode(digest))
}

// A one-off approval isn't a grant. Hooks can only be replayed as already filtered
// output under the identical plugin revision. Replay never invokes a hook.
fn scope(spec: &Spec, prompt: &str) -> Option<Sha256> {
    if !spec.coding
        || spec.approval != "all"
        || spec.native_plan
        || spec.temporary
        || spec.unattended
        || spec.sources_only
        || (!spec.plugin_hooks.is_empty() && spec.plugin_revision.is_empty())
        || spec.more.get("sharedChat") == Some(&Value::Bool(true))
    {
        return None;
    }
    // A project may keep its folder but change the execution identity.
    // Exclude only the per-turn run id, which changes on every message.
    let execution = spec.execution.as_ref().map(|e| (&e["dir"], &e["project"], &e["bot"], &e["chat"], &e["interactive"]));
    let fields =
        (&spec.session_id, spec.bot_id.as_ref()?, &spec.folder, &spec.model, &spec.profile_tools, &spec.plugin_revision, &spec.shell_home, execution, prompt);
    let mut hash = Sha256::new().chain_update(b"native-tools-v1\0").chain_update(serde_json::to_vec(&fields).ok()?);
    if !spec.plugin_hooks.is_empty() {
        hash.update(serde_json::to_vec(&spec.plugin_hooks).ok()?);
    }
    Some(hash)
}

fn pair(hash: &mut Sha256, id: &str, name: &str, args: &Value, output: &str) -> Option<()> {
    if id.is_empty() || id.contains('\0') || !args.is_object() {
        return None;
    }
    hash.update(serde_json::to_vec(&(id, name, args, output)).ok()?);
    Some(())
}

/// A display log cannot prove a remote account or a one-off approval. Mixed
/// turns may retain the verified *local* pairs only, also bound to the original
/// workspace tools and server configuration. Never persist these settings.
#[derive(Default)]
struct Catalog(std::cell::OnceCell<Option<[u8; 32]>>);

impl Catalog {
    fn mixed(&self, spec: &Spec, mut hash: Sha256) -> Option<String> {
        let stamp = self.0.get_or_init(|| {
            let fields = (&spec.tools, &spec.mcp_servers, &spec.unavailable, &spec.plugins, &spec.plugin_commands, spec.code_mode);
            Some(Sha256::digest(serde_json::to_vec(&fields).ok()?).into())
        });
        hash.update(b"\0mixed-local-v1\0");
        hash.update(stamp.as_ref()?);
        Some(hex::encode(hash.finalize()))
    }
}

/// Called only after a successful final generation. Match the text after
/// gateway filtering and caps, before any per-request meter line. A missing
/// or changed local pair invalidates the whole local receipt.
pub(super) fn completed(spec: &Spec, prompt: &str, items: &[Value], router: &Router, filtered: &HashMap<String, String>) -> Option<String> {
    let mut hash = scope(spec, prompt)?;
    let mut count = 0;
    let mut mixed = false;
    let mut seen = HashSet::new();
    let mut outputs = items.iter().filter(|v| v["type"] == "function_call_output");
    for call in items.iter().filter(|v| v["type"] == "function_call") {
        let id = call["call_id"].as_str()?;
        let name = call["name"].as_str()?;
        let args = call["arguments"].as_str()?;
        let output = outputs.next()?;
        if output["call_id"] != id || !seen.insert(id) {
            return None;
        }
        // For a local-only program the provider saw its reduction, never the
        // intermediate rows. Bind that result to Code Mode and this catalog.
        let name = if router.local_reduction(name) {
            mixed = true;
            "execute"
        } else if router.local_allowed(name) {
            name
        } else {
            mixed = true;
            continue;
        };
        let text = output["output"].as_str()?;
        // The workspace offers finished steps alone. Vouching for a failed one here would leave a
        // receipt that nothing matches, and the turn's other results would be read all over again.
        if text.starts_with(router::FAILED) {
            continue;
        }
        count += 1;
        if filtered.get(&format!("{id}\0{text}")).is_none_or(|s| s != text) {
            return None;
        }
        let args: Value = serde_json::from_str(args).ok()?;
        // An expansion is never a new file observation. Do not sign a
        // receipt that could give this transient handle another lifetime.
        if name == "read" && args.get("snapshot").is_some() {
            return None;
        }
        pair(&mut hash, id, name, &args, text)?;
    }
    if count == 0 || outputs.next().is_some() {
        return None;
    }
    if mixed { Catalog::default().mixed(spec, hash) } else { Some(hex::encode(hash.finalize())) }
}

pub(super) struct Replay<'a> {
    pub spec: &'a Spec,
    pub router: &'a Router,
    pub prompts: HashSet<String>,
    pub tools: HashSet<String>,
    pub scrubber: &'a Scrubber,
}

impl Replay<'_> {
    /// A program that reached the workspace or a server leaves its turn with no signed program at
    /// all (see `completed`), while the workspace still offers its step. The direct calls of such a
    /// turn are signed without it.
    fn verified(&self, prompt: &str, steps: &Value, catalog: &Catalog) -> Option<Vec<Value>> {
        self.matching(prompt, steps, catalog, true).or_else(|| if self.spec.code_mode { self.matching(prompt, steps, catalog, false) } else { None })
    }

    fn matching(&self, prompt: &str, steps: &Value, catalog: &Catalog, programs: bool) -> Option<Vec<Value>> {
        let mut hash = scope(self.spec, prompt)?;
        let steps = steps.as_array()?;
        if self.tools.is_empty() || steps.is_empty() {
            return None;
        }
        let mut parsed = Vec::new();
        for step in steps {
            let name = step["name"].as_str()?;
            let replay_name = if name == "execute" && self.spec.code_mode {
                if !programs {
                    continue;
                }
                self.router.program_name()?
            } else if self.router.local_allowed(name) {
                name
            } else {
                return None;
            };
            let args: Value = serde_json::from_str(step["input"].as_str()?).ok()?;
            if name == "read" && args.get("snapshot").is_some() {
                return None;
            }
            let text = step["output"].as_str()?;
            pair(&mut hash, step["id"].as_str()?, name, &args, text)?;
            // Rotate the scrubber with the workspace. Never send even part of
            // the pair if a newly configured secret is present in its arguments.
            if crate::scrub::scrub_details(self.scrubber, &args) != args {
                return None;
            }
            parsed.push((replay_name, args, text));
        }
        if parsed.is_empty() {
            return None;
        }
        let mut digest = hex::encode(hash.clone().finalize());
        if !self.tools.contains(&digest) {
            digest = catalog.mixed(self.spec, hash)?;
            if !self.tools.contains(&digest) {
                return None;
            }
        }
        let prefix = hex::encode(Sha256::digest(digest.as_bytes()));
        let mut items = Vec::new();
        for (index, (name, args, text)) in parsed.into_iter().enumerate() {
            // Providers may reuse the same id on different turns. Never pass
            // an old id back to a live handler, hook, approval or meter.
            let id = format!("{HISTORY_CALL_PREFIX}{}_{index}", &prefix[..32]);
            items.push(json!({"type":"function_call", "call_id":id, "name":name, "arguments":args.to_string()}));
            items.push(tool_result(&id, &self.scrubber.replace(text)));
        }
        Some(items)
    }

    pub(super) fn input(&self, snapshot: &NativeHistory) -> Vec<Value> {
        let said: Vec<_> = snapshot.messages.iter().filter(|m| m.get("modelSwitch").is_none()).collect();
        let mut items = Vec::new();
        if let Some(summary) = snapshot.summary.as_deref().filter(|s| !s.trim().is_empty()) {
            items.push(user_message(&format!("Earlier conversation summary (context only):\n{}", self.scrubber.replace(summary))));
        }
        let catalog = Catalog::default();
        let mut previous = None;
        let mut restored = HashSet::new();
        let prior = if snapshot.manual { said.as_slice() } else { before_the_last(&said) };
        for &m in prior {
            let Some(text) = m.get("text").or_else(|| m.get("content")).and_then(Value::as_str).filter(|s| !s.is_empty()) else { continue };
            match m["role"].as_str() {
                Some("user") => {
                    let approved = receipt(m).filter(|digest| self.prompts.contains(digest));
                    let Some(digest) = approved else {
                        items.push(user_message("[Earlier user message omitted]"));
                        previous = None;
                        continue;
                    };
                    let text = self.scrubber.replace(text);
                    if let Some(speaker) = m["speaker"].as_str() {
                        let label = crate::ask_card::shown_text(&self.scrubber.replace(speaker));
                        items.push(user_message(&format!("[{label}] {text}")));
                        previous = None;
                    } else {
                        items.push(user_message(&text));
                        previous = Some((&m["runId"], digest));
                    }
                }
                Some("assistant") if m["interim"] != true => {
                    if m["otherBot"].is_string() {
                        previous = None;
                        items.push(user_message(&format!("[Another bot's earlier reply] {}", self.scrubber.replace(text))));
                        continue;
                    }
                    if let Some((run, prompt)) = previous.take()
                        && &m["runId"] == run
                        && let Some(id) = run.as_str()
                        && restored.insert(id)
                        && let Some(steps) = snapshot.steps.get(id)
                        && let Some(pairs) = self.verified(&prompt, steps, &catalog)
                    {
                        items.extend(pairs);
                    }
                    items.push(json!({"role":"assistant","content":self.scrubber.replace(text)}));
                }
                _ => {}
            }
        }
        items
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn coding() -> Spec {
        Spec { bot_id: Some("bot".into()), session_id: "s".to_owned(), coding: true, approval: "all".into(), ..Default::default() }
    }

    fn evidence() -> (Vec<Value>, Value, HashMap<String, String>) {
        let output = "result-1";
        let call = json!({"type":"function_call", "name":"shell", "arguments": r#"{"command":"echo hello"}"#, "call_id":"c"});
        let steps = json!([{"id":"c", "name":"shell", "input": "{\n  \"command\": \"echo hello\"\n}", "output":output}]);
        (vec![call, tool_result("c", output)], steps, HashMap::from([(format!("c\0{output}"), output.into())]))
    }

    #[test]
    fn only_a_completed_filtered_result_with_the_same_authority_can_be_restored() {
        let spec = coding();
        let router = Router::catalog(&spec, false, "bridge", vec![]).unwrap();
        let (items, steps, mut filtered) = evidence();
        let digest = completed(&spec, "one", &items, &router, &filtered).unwrap();
        let tools = HashSet::from([digest]);
        let check = |s: &Spec, prompt: &str, rows: &Value, scrubber: &Scrubber| {
            Replay { spec: s, router: &router, prompts: Default::default(), tools: tools.clone(), scrubber }.verified(prompt, rows, &Catalog::default())
        };
        let clean = Scrubber::default();
        let restored = check(&spec, "one", &steps, &clean).unwrap();
        assert_eq!(restored[0]["call_id"], restored[1]["call_id"]);
        assert!(restored[0]["call_id"].as_str().unwrap().starts_with(HISTORY_CALL_PREFIX));
        assert_eq!(restored[0]["arguments"], items[0]["arguments"]);
        assert_eq!(restored[1]["output"], "result-1");
        assert_eq!(check(&spec, "one", &steps, &Scrubber::new(&["result-1"])).unwrap()[1]["output"], "•••");
        assert!(check(&spec, "one", &steps, &Scrubber::new(&["echo hello"])).is_none());
        assert!(check(&spec, "other", &steps, &clean).is_none());
        for changed in [
            Spec { approval: "ask".into(), ..coding() },
            Spec { folder: "other".into(), ..coding() },
            Spec { bot_id: Some("other".into()), ..coding() },
            Spec { native_plan: true, ..coding() },
            Spec { execution: Some(json!({"project":"other"})), ..coding() },
            Spec { shell_home: json!({"home":"different"}), ..coding() },
            Spec { plugin_hooks: vec!["onPostToolUse".into()], ..coding() },
            Spec { profile_tools: Some(vec!["read".into()]), ..coding() },
        ] {
            assert!(check(&changed, "one", &steps, &clean).is_none());
        }
        for (key, val) in [("id", "other"), ("name", "other"), ("input", "{}"), ("output", "forged")] {
            let mut changed = steps.clone();
            changed[0][key] = json!(val);
            assert!(check(&spec, "one", &changed, &clean).is_none());
        }
        *filtered.values_mut().next().unwrap() = "replacement".to_owned();
        assert!(completed(&spec, "one", &items, &router, &filtered).is_none());
        assert!(completed(&spec, "one", &items, &router, &HashMap::new()).is_none());
    }

    #[test]
    fn a_failed_call_does_not_cost_the_turn_its_other_results() {
        let spec = coding();
        let router = Router::catalog(&spec, false, "bridge", vec![]).unwrap();
        let (mut items, steps, mut filtered) = evidence();
        let failed = "Tool failed: This file does not exist.";
        items.splice(0..0, [json!({"type":"function_call","name":"read","arguments":r#"{"filePath":"gone"}"#,"call_id":"f"}), tool_result("f", failed)]);
        filtered.insert(format!("f\0{failed}"), failed.into());
        // The workspace offers finished steps only, so `steps` has no row for the failure.
        let digest = completed(&spec, "one", &items, &router, &filtered).unwrap();
        let replay = Replay { spec: &spec, router: &router, prompts: Default::default(), tools: HashSet::from([digest]), scrubber: &Scrubber::default() };
        let restored = replay.verified("one", &steps, &Catalog::default()).expect("the result that did arrive");
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[1]["output"], "result-1");
        // A failure alone leaves nothing to vouch for.
        assert!(completed(&spec, "one", &items[..2], &router, &filtered).is_none());
    }

    #[test]
    fn local_code_mode_replay_requires_an_intact_reduction_and_current_authority() {
        let spec = Spec { code_mode: true, ..coding() };
        let catalog = |s: &Spec, bridge: &str| Router::catalog(s, false, bridge, vec![crate::codemode::tool_card()]).unwrap();
        let mut router = catalog(&spec, "one");
        router.enforce_code_mode("one").unwrap();
        let args = json!({"code":"return (await tools.read({filePath:'note'})).slice(0,10)"});
        let call = json!({"type":"function_call","name":"one_execute","arguments":args.to_string(),"call_id":"c"});
        let items = vec![call, tool_result("c", "receipt-42")];
        let filtered = HashMap::from([("c\0receipt-42".to_owned(), "receipt-42".to_owned())]);
        let digest = completed(&spec, "first", &items, &router, &filtered).unwrap();
        let rows = json!([{"id":"c","name":"execute","input":args.to_string(),"output":"receipt-42"}]);
        let read = |spec: &Spec, rows: &Value| {
            let router = catalog(spec, "two");
            Replay { spec, router: &router, prompts: Default::default(), tools: HashSet::from([digest.clone()]), scrubber: &Scrubber::default() }.verified(
                "first",
                rows,
                &Catalog::default(),
            )
        };
        let restored = read(&spec, &rows).unwrap();
        assert_eq!(restored[0]["name"], "two_execute");
        assert_eq!(restored[1]["output"], "receipt-42");
        assert!(read(&Spec { code_mode: false, ..spec.clone() }, &rows).is_none());
        assert!(read(&Spec { approval: "ask".into(), ..spec.clone() }, &rows).is_none());
        let mut tampered = rows;
        tampered[0]["output"] = json!("other");
        assert!(read(&spec, &tampered).is_none());
    }

    #[test]
    fn a_program_that_left_the_folder_does_not_cost_the_turn_its_direct_calls() {
        let spec = Spec { code_mode: true, ..coding() };
        let sealed = || {
            let mut router = Router::catalog(&spec, false, "one", vec![crate::codemode::tool_card()]).unwrap();
            router.enforce_code_mode("one").unwrap();
            router
        };
        let (mut items, direct, mut filtered) = evidence();
        let args = json!({"code":"return 1"}).to_string();
        items.extend([json!({"type":"function_call","name":"one_execute","arguments":args,"call_id":"p"}), tool_result("p", "1")]);
        filtered.insert("p\x001".into(), "1".into());
        let mut steps = direct.clone();
        steps.as_array_mut().unwrap().push(json!({"id":"p","name":"execute","input":args,"output":"1"}));
        for external in [false, true] {
            let router = sealed();
            if external {
                router.program_left_the_folder();
            }
            let digest = completed(&spec, "one", &items, &router, &filtered).unwrap();
            let next = sealed();
            let replay = Replay { spec: &spec, router: &next, prompts: Default::default(), tools: HashSet::from([digest]), scrubber: &Scrubber::default() };
            let restored = replay.verified("one", &steps, &Catalog::default()).unwrap();
            // The program's result comes back only when nothing outside the folder is in it.
            assert_eq!(restored.len(), if external { 2 } else { 4 });
            assert_eq!((&restored[0]["name"], &restored[1]["output"]), (&json!("shell"), &json!("result-1")));
            let mut forged = steps.clone();
            forged[0]["output"] = json!("forged");
            assert!(replay.verified("one", &forged, &Catalog::default()).is_none());
        }
    }

    #[test]
    fn mixed_calls_restore_only_filtered_local_pairs_under_the_original_policy() {
        let mut spec = coding();
        spec.plugin_revision = "first".into();
        spec.plugin_hooks.push("onPostToolUse".into());
        spec.mcp_servers.insert("docs".into(), json!({"account":"original"}));
        spec.tools.push(bk_proto::session::ToolCard { name: "probe".into(), ..Default::default() });
        let router = Router::catalog(&spec, false, "bridge", spec.tools.clone()).unwrap();
        let (mut items, steps, filtered) = evidence();
        let call = |id: &str, name: &str| json!({"type":"function_call","call_id":id,"name":name,"arguments":"{}"});
        let remote = [
            call("workspace", "bridge_probe"),
            tool_result("workspace", "private bridge result"),
            call("server", "docs_lookup"),
            tool_result("server", "private MCP result"),
        ];
        assert!(completed(&spec, "prompt", &remote, &router, &filtered).is_none());
        items.splice(0..0, remote);
        let digest = completed(&spec, "prompt", &items, &router, &filtered).unwrap();
        let read = |spec: &Spec| {
            Replay { spec, router: &router, prompts: Default::default(), tools: HashSet::from([digest.clone()]), scrubber: &Scrubber::default() }.verified(
                "prompt",
                &steps,
                &Catalog::default(),
            )
        };
        let restored = read(&spec).unwrap();
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[0]["name"], "shell");
        assert_eq!(restored[1]["output"], "result-1");
        for wrong in [
            Spec { approval: "ask".into(), ..spec.clone() },
            Spec { plugin_revision: "second".into(), ..spec.clone() },
            Spec { mcp_servers: Default::default(), ..spec.clone() },
            Spec { tools: vec![], ..spec.clone() },
            Spec { more: serde_json::Map::from_iter([("sharedChat".to_owned(), json!(true))]), ..spec.clone() },
        ] {
            assert!(read(&wrong).is_none());
        }
        items[0]["call_id"] = json!("c");
        items[1]["call_id"] = json!("c");
        assert!(completed(&spec, "prompt", &items, &router, &filtered).is_none());
    }

    #[test]
    fn manual_history_keeps_the_final_user_and_scrubs_the_summary_and_attribution() {
        let spec = coding();
        let router = Router::default();
        let scrubber = Scrubber::new(&["secret-value"]);
        let user = json!({"role":"user","runId":"r","text":"A secret-value","speaker":"Team member: secret-value","senderDigest":"a".repeat(64)});
        let mut history = NativeHistory { summary: Some("Remember secret-value".into()), messages: vec![user.clone()], manual: true, ..Default::default() };
        let replay = Replay { spec: &spec, router: &router, prompts: HashSet::from([receipt(&user).unwrap()]), tools: Default::default(), scrubber: &scrubber };
        let items = replay.input(&history);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0], user_message("Earlier conversation summary (context only):\nRemember •••"));
        assert_eq!(items[1], user_message("[Team member: •••] A •••"));
        history.manual = false;
        assert_eq!(replay.input(&history), items[..1]);
        history.manual = true;
        for (key, wrong) in [("runId", "another"), ("speaker", "Owner"), ("senderDigest", &"b".repeat(64)), ("text", "changed")] {
            history.messages[0] = user.clone();
            history.messages[0][key] = json!(wrong);
            assert_eq!(replay.input(&history)[1], user_message("[Earlier user message omitted]"));
        }
    }

    #[test]
    fn legacy_history_cannot_vouch_for_a_blocked_prompt_or_inject_a_tool_call() {
        let spec = coding();
        let router = Router::default();
        let scrubber = Scrubber::default();
        let replay = Replay { spec: &spec, router: &router, prompts: Default::default(), tools: Default::default(), scrubber: &scrubber };
        let history = NativeHistory {
            messages: vec![
                json!({"role":"user","text":"private original","runId":"old","eventId":"legacy","nativeSteps":[{"name":"shell"}]}),
                json!({"role":"assistant","content":"old answer","tool_calls":[{"name":"shell"}]}),
                json!({"role":"user","text":"current"}),
            ],
            ..Default::default()
        };
        assert_eq!(replay.input(&history), vec![user_message("[Earlier user message omitted]"), json!({"role":"assistant","content":"old answer"})]);
    }

    #[test]
    fn older_results_survive_many_intervening_turns_and_a_cold_reopen() {
        let spec = coding();
        let router = Router::catalog(&spec, false, "bridge", vec![]).unwrap();
        let mut history = NativeHistory::default();
        let mut prompts = HashSet::new();
        let mut tools = HashSet::new();
        for n in 0..150 {
            let user = json!({"role":"user","runId":n.to_string(),"text":format!("check {n}")});
            let prompt = receipt(&user).unwrap();
            let (mut items, mut steps, mut filtered) = evidence();
            let output = format!("receipt {n} {}", "x".repeat(1000));
            items[1]["output"] = json!(output);
            steps[0]["output"] = json!(output);
            filtered.insert(format!("c\0{output}"), output);
            tools.insert(completed(&spec, &prompt, &items, &router, &filtered).unwrap());
            prompts.insert(prompt);
            history.messages.extend([user, json!({"role":"assistant","runId":n.to_string(),"text":"done"})]);
            history.steps.insert(n.to_string(), steps);
        }
        history.messages.push(json!({"role":"user","runId":"now","text":"What did the first check find?"}));
        let replay = Replay { spec: &spec, router: &router, prompts, tools, scrubber: &Scrubber::default() };
        let input = replay.input(&history);
        assert_eq!(input.len(), 600);
        let (groups, remainder) = input.as_chunks::<4>();
        assert!(remainder.is_empty());
        let ids: HashSet<_> = groups
            .iter()
            .enumerate()
            .map(|(n, group)| {
                assert_eq!(group[0], user_message(&format!("check {n}")));
                assert_eq!(group[1]["call_id"], group[2]["call_id"]);
                assert_eq!(group[2]["output"], format!("receipt {n} {}", "x".repeat(1000)));
                group[1]["call_id"].as_str().unwrap()
            })
            .collect();
        assert_eq!(ids.len(), 150);
    }
}
