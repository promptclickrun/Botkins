//! What the JavaScript GitHub modules answered (tests/generate.mjs), asked of bk-github again. Every case is compared as text, so field
//! order and number spelling count. A stateful case also compares the state it left behind.

use std::{io::Read, sync::Arc};

use bk_base::{Json, Map, Result, Value, js, json};
use bk_core::{BoxFuture, Headless, Opening, Workspace};
use bk_github::{
    agent, events,
    jsx::or_empty,
    ledger::{self, Cursor, RunItem},
    mention,
    output::{self, ActionResult, ActionSpec, ActionStore, GithubClient, OutputError, Reacted, Reaction, Step},
    poll::{self, Batch},
};
use bk_state::Docs;
use flate2::read::GzDecoder;
use tokio_util::sync::CancellationToken;

const NOW: i64 = 1_800_000_000_000;
/// The keys of the state that the ledger and the agent keep.
const STATE_KEYS: [&str; 6] =
    ["workflowGithubDeliveries", "workflowGithubSeen", "workflowGithubActions", "workflowGithubRuns", "workflowGithubCursors", "githubAgent"];
static NULL: Value = Value::Null;

fn arg(args: &[Value], at: usize) -> &Value {
    args.get(at).unwrap_or(&NULL)
}

/// `{}` for nothing, else `{ "v": value }`.
fn answer(value: Option<Value>) -> Value {
    value.map_or_else(|| json!({}), |value| json!({"v": value}))
}

fn refused(message: impl Into<String>) -> Value {
    json!({"e": message.into()})
}

fn text_or_null(text: Option<String>) -> Value {
    text.map_or(Value::Null, Value::String)
}

/// One golden file and what is said about it.
struct Golden {
    cases: Map,
    failures: Vec<String>,
    count: usize,
}

impl Golden {
    fn load(file: &str) -> Self {
        let path = format!("{}/tests/golden/{file}.json.gz", env!("CARGO_MANIFEST_DIR"));
        let bytes = std::fs::read(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
        let mut text = String::new();
        GzDecoder::new(bytes.as_slice()).read_to_string(&mut text).expect("a gzip file");
        let cases = serde_json::from_str::<Value>(&text).expect("JSON").as_object().cloned().expect("an object");
        Self { cases, failures: Vec::new(), count: 0 }
    }

    /// Asks `run` every case of `key`; `keys` are the keys of the state to compare when the case has one.
    fn case(&mut self, key: &str, keys: &[&str], mut run: impl FnMut(&[Value]) -> Value) {
        let list = self.cases.get(key).and_then(Value::as_array).unwrap_or_else(|| panic!("no cases for {key}")).clone();
        assert!(!list.is_empty(), "{key} has no cases");
        for entry in list {
            let parts = entry.as_array().expect("a case");
            let (name, args, expected) = (arg(parts, 0).clone(), arg(parts, 1).clone(), arg(parts, 2).clone());
            // A case that was given one object (not a list of arguments) is asked as that one argument.
            let given = match args.clone() {
                Value::Array(list) => list,
                other => vec![other],
            };
            let mut actual = run(&given);
            let mut expected = expected;
            for answer in [&mut expected, &mut actual] {
                if let Some(state) = answer.get("s").cloned() {
                    let picked: Map = keys.iter().filter_map(|key| state.get(*key).map(|value| ((*key).to_owned(), value.clone()))).collect();
                    answer.as_object_mut().expect("an answer").insert("s".into(), Value::Object(picked));
                }
            }
            self.count += 1;
            let (want, got) = (serde_json::to_string(&expected).expect("text"), serde_json::to_string(&actual).expect("text"));
            if want != got {
                self.failures.push(format!(
                    "{key} / {}\n  args: {}\n  want: {want}\n   got: {got}",
                    js::string(&name),
                    clip(&serde_json::to_string(&args).expect("text"))
                ));
            }
        }
    }

    fn finish(self, file: &str) {
        println!("{file}: {} cases", self.count);
        let shown: Vec<String> = self.failures.iter().take(12).cloned().collect();
        assert!(
            self.failures.is_empty(),
            "{} of {} cases of {file} differ:\n{}",
            self.failures.len(),
            self.count,
            shown.iter().map(|text| clip(text)).collect::<Vec<_>>().join("\n")
        );
    }
}

fn clip(text: &str) -> String {
    let limit = std::env::var("GOLDEN_CLIP").ok().and_then(|text| text.parse().ok()).unwrap_or(1400);
    if text.chars().count() > limit { format!("{}…", text.chars().take(limit).collect::<String>()) } else { text.to_owned() }
}

/// A workspace to hold the state that a case starts from.
struct Lab {
    ws: Arc<Workspace>,
    _dir: tempfile::TempDir,
}

impl Lab {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().to_path_buf(),
            version: "0.0.0-test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        Self { ws, _dir: dir }
    }

    /// Makes the state what `given` says: its keys of ours, and its `workflows`.
    fn set(&self, given: &Value) {
        let mut state = self.ws.write();
        for key in STATE_KEYS {
            state.remove_key(key);
        }
        for key in STATE_KEYS {
            if let Some(value) = given.get(key) {
                *state.key_mut(key) = value.clone();
            }
        }
        *state.docs_mut(Docs::Workflows) = given.at("workflows").as_array().cloned().unwrap_or_default();
    }

    /// The state as a case's answer says it, in the order of [`STATE_KEYS`].
    fn snapshot(&self) -> Value {
        let state = self.ws.read();
        Value::Object(STATE_KEYS.iter().filter(|key| state.keys().contains_key(**key)).map(|key| ((*key).to_owned(), state.key(key).clone())).collect())
    }

    /// Runs `op` on the state `given` and answers with its value and the state it left.
    fn with_state(&self, given: &Value, op: impl FnOnce(&mut bk_state::State) -> Option<Value>) -> Value {
        self.set(given);
        let value = {
            let mut state = self.ws.write();
            op(&mut state)
        };
        let mut out = answer(value);
        out.as_object_mut().expect("an answer").insert("s".into(), self.snapshot());
        out
    }
}

// ─────────────────────────────────────── mention.json ───────────────────────────────────────

#[test]
fn mention_golden() {
    let mut golden = Golden::load("mention");
    golden.case("parseMentionHandles", &[], |a| {
        let fallback = match a.get(1) {
            Some(Value::String(text)) => text.as_str(),
            _ => "@botkins-agent",
        };
        answer(Some(json!(mention::parse_mention_handles(arg(a, 0), fallback))))
    });
    golden.case("findMentionInText", &[], |a| {
        let handles: &[Value] = arg(a, 1).as_array().map_or(&[], Vec::as_slice);
        answer(Some(text_or_null(mention::find_mention_in_text(arg(a, 0), handles))))
    });
    golden.case("parseGhAuthStatus", &[], |a| answer(Some(mention::parse_gh_auth_status(&or_empty(arg(a, 0))).to_value())));
    golden.case("parseGhDeviceOutput", &[], |a| answer(Some(mention::device_output_value(&or_empty(arg(a, 0))))));
    golden.finish("mention");
}

// ─────────────────────────────────────── events.json ────────────────────────────────────────

#[test]
fn events_golden() {
    let mut golden = Golden::load("events");
    golden.case("normalizeGithubRepos", &[], |a| answer(Some(json!(events::normalize_github_repos(arg(a, 0))))));
    golden.case("mapGithubEventName", &[], |a| answer(Some(json!(events::map_github_event_name(arg(a, 0))))));
    golden.case("normalizeGithubEvents", &[], |a| answer(Some(events::normalize_github_events(arg(a, 0)).to_value())));
    golden.case("normalizeLabelList", &[], |a| answer(Some(json!(events::normalize_label_list(arg(a, 0))))));
    golden.case("normalizeAssigneeList", &[], |a| answer(Some(json!(events::normalize_assignee_list(arg(a, 0))))));
    golden.case("normalizeGithubTriggerConfig", &[], |a| answer(Some(events::normalize_github_trigger_config(arg(a, 0)))));
    golden.case("isGithubBotActor", &[], |a| answer(Some(Value::Bool(events::is_github_bot_actor(arg(a, 0), arg(a, 1))))));
    golden.case("evaluateGithubTriggerFilters", &[], |a| {
        answer(Some(events::filters_value(events::evaluate_github_trigger_filters(arg(a, 0), arg(a, 1), arg(a, 2)))))
    });
    golden.case("buildGithubTriggerPayload", &[], |a| {
        let (repo, event) = (js::string(arg(a, 0)), js::string(arg(a, 1)));
        answer(Some(events::build_github_trigger_payload(&repo, &event, arg(a, 2), arg(a, 3))))
    });
    golden.case("extractFailingCheckConclusion", &[], |a| answer(Some(Value::String(events::extract_failing_check_conclusion(arg(a, 0))))));
    golden.case("normalizeRawGithubWebhook", &[], |a| {
        let handles: Vec<Value> = match arg(a, 2).at("mentionHandles").as_array() {
            Some(list) => list.clone(),
            None => Vec::new(),
        };
        let found = events::normalize_raw_github_webhook(&js::string(arg(a, 0)), arg(a, 1), &handles);
        answer(Some(Value::Array(found.iter().map(events::candidate_value).collect())))
    });
    golden.finish("events");
}

// ─────────────────────────────────────── ledger.json ────────────────────────────────────────

fn cursor_from(description: &Value) -> Cursor {
    let pairs = |key: &str| -> Vec<(Value, Map)> {
        description
            .list(key)
            .iter()
            .map(|pair| {
                (
                    pair.as_array().map_or(Value::Null, |pair| arg(pair, 0).clone()),
                    pair.as_array().and_then(|pair| arg(pair, 1).as_object().cloned()).unwrap_or_default(),
                )
            })
            .collect()
    };
    let mut cursor = Cursor {
        initialized: description.truthy("initialized"),
        last_poll_at: bk_github::jsx::number_or_zero(description.at("lastPollAt")),
        ..Cursor::default()
    };
    for (key, entry) in pairs("prs") {
        cursor.prs.insert(js::string(&key), entry);
    }
    for (key, entry) in pairs("issues") {
        cursor.issues.insert(js::string(&key), entry);
    }
    for (key, entry) in pairs("comments") {
        cursor.comments.insert(js::string(&key), entry);
    }
    cursor.recent_fingerprints = description.list("recentFingerprints").to_vec();
    cursor
}

#[test]
fn ledger_golden() {
    let mut golden = Golden::load("ledger");
    let lab = Lab::new();
    let keys = &STATE_KEYS[..5];
    golden.case("triggerKey", &[], |a| answer(Some(Value::String(ledger::trigger_key(&js::string(arg(a, 0)), &js::string(arg(a, 1)))))));
    golden.case("itemScopeKey", &[], |a| answer(Some(Value::String(ledger::item_scope_key(arg(a, 0), arg(a, 1))))));
    golden
        .case("collectEnabledGithubRepos", &[], |a| answer(Some(json!(ledger::collect_enabled_github_repos(arg(a, 0).as_array().map_or(&[], Vec::as_slice))))));
    golden.case("deserializeGithubCursor", &[], |a| {
        answer(Some(ledger::deserialize_github_cursor(arg(a, 0)).map_or(Value::Null, |cursor| ledger::serialize_github_cursor(&cursor, NOW))))
    });
    golden.case("serializeGithubCursor", &[], |a| answer(Some(ledger::serialize_github_cursor(&cursor_from(arg(a, 0)), NOW))));
    golden.case("buildPushPollFingerprint", &[], |a| {
        answer(Some(Value::String(ledger::build_push_poll_fingerprint(arg(a, 0), arg(a, 1), arg(a, 2), arg(a, 3), arg(a, 4)))))
    });
    golden.case("ensureGithubWorkflowStores", keys, |a| {
        lab.with_state(arg(a, 0), |state| {
            ledger::ensure_github_workflow_stores(state);
            None
        })
    });
    golden.case("isDuplicateDelivery", keys, |a| {
        lab.with_state(arg(a, 0), |state| {
            Some(Value::Bool(ledger::is_duplicate_delivery(
                state,
                &js::string(arg(a, 1)),
                &js::string(arg(a, 2)),
                &js::string(arg(a, 3)),
                &js::string(arg(a, 4)),
            )))
        })
    });
    golden.case("pruneDeliveryLedger", &[], |a| {
        let limit = match arg(a, 1) {
            Value::Number(number) => number.as_f64().map_or(ledger::GITHUB_DELIVERY_LEDGER_LIMIT, |limit| limit.max(0.0) as usize),
            _ => ledger::GITHUB_DELIVERY_LEDGER_LIMIT,
        };
        answer(Some(Value::Array(ledger::prune_delivery_ledger(arg(a, 0), limit))))
    });
    golden.case("recordGithubDelivery", keys, |a| lab.with_state(arg(a, 0), |state| Some(ledger::record_github_delivery(state, arg(a, 1).clone()))));
    golden.case("recordGithubOfflineGap", keys, |a| {
        let workflows = arg(a, 1).as_array().cloned().unwrap_or_default();
        let from = arg(a, 2).as_i64().unwrap_or_default();
        let to = arg(a, 3).as_i64().unwrap_or(NOW);
        lab.with_state(arg(a, 0), |state| Some(Value::Bool(ledger::record_github_offline_gap(state, &workflows, from, to, NOW))))
    });
    golden.case("checkSameWorkflowSelfGuard", keys, |a| {
        let options = arg(a, 1);
        lab.with_state(arg(a, 0), |state| {
            let guard = ledger::check_same_workflow_self_guard(
                state,
                &js::string(options.at("workflowId")),
                options.at("repository"),
                options.at("number"),
                options.at("objectKey").as_str(),
                options.truthy("causedByBot"),
                options.at("now").as_i64().unwrap_or(NOW),
            );
            Some(guard.to_value(false))
        })
    });
    golden.case("checkCrossWorkflowChainCap", keys, |a| {
        let options = arg(a, 1);
        lab.with_state(arg(a, 0), |state| {
            let guard = ledger::check_cross_workflow_chain_cap(
                state,
                options.at("repository"),
                options.at("number"),
                options.truthy("causedByBot"),
                options.at("now").as_i64().unwrap_or(NOW),
            );
            Some(guard.to_value(true))
        })
    });
    golden.case("recordGithubRunItem", keys, |a| {
        let entry = arg(a, 1);
        let item = RunItem {
            run_id: js::string(entry.at("runId")),
            workflow_id: js::string(entry.at("workflowId")),
            node_id: js::string(entry.at("nodeId")),
            delivery_id: js::string(entry.at("deliveryId")),
            repository: js::string(entry.at("repository")),
            number: js::to_number(entry.at("number")),
            pull_request: entry.truthy("pullRequest"),
            title: if entry.at("title").is_null() { String::new() } else { js::string(entry.at("title")) },
            caused_by_bot: entry.truthy("causedByBot"),
            started_at: entry.at("startedAt").as_i64().unwrap_or(0),
        };
        lab.with_state(arg(a, 0), |state| {
            ledger::record_github_run_item(state, &item, NOW);
            None
        })
    });
    golden.case("isEventCausedByBot", &[], |a| {
        // `for (const candidate of extra)`: a list gives its items, a text its letters.
        let extra: Vec<Value> = match arg(a, 2) {
            Value::Array(list) => list.clone(),
            Value::String(text) => text.chars().map(|letter| Value::String(letter.to_string())).collect(),
            _ => Vec::new(),
        };
        answer(Some(Value::Bool(ledger::is_event_caused_by_bot(arg(a, 0), arg(a, 1), &extra))))
    });
    golden.case("listGithubDeliveries", keys, |a| {
        let node = arg(a, 2).as_str().map(str::to_owned);
        lab.with_state(arg(a, 0), |state| Some(Value::Array(ledger::list_github_deliveries(state, &js::string(arg(a, 1)), node.as_deref(), arg(a, 3)))))
    });
    golden.case("findOldestWaitingDelivery", keys, |a| {
        lab.with_state(arg(a, 0), |state| {
            Some(ledger::find_oldest_waiting_delivery(state, &js::string(arg(a, 1)), arg(a, 2), arg(a, 3)).unwrap_or(Value::Null))
        })
    });
    golden.finish("ledger");
}

// ─────────────────────────────────────── agent.json ─────────────────────────────────────────

fn bots_of(state: &Value) -> Vec<Value> {
    state.at("bots").as_array().cloned().unwrap_or_default()
}

#[test]
fn agent_golden() {
    let mut golden = Golden::load("agent");
    let lab = Lab::new();
    let keys = &STATE_KEYS[5..];
    golden.case("normalizeRepoConfig", &[], |a| answer(Some(agent::normalize_repo_config(arg(a, 0)))));
    golden.case("parseGithubBotMention", &[], |a| {
        let bots: &[Value] = arg(a, 1).as_array().map_or(&[], Vec::as_slice);
        let slug = if a.len() > 2 { arg(a, 2).clone() } else { Value::String(agent::DEFAULT_AGENT_SLUG.into()) };
        let found = agent::parse_github_bot_mention(arg(a, 0), bots, &slug);
        answer(Some(found.map_or(Value::Null, |found| json!({"handle": found.handle, "matchedBot": found.matched_bot, "requestText": found.request_text}))))
    });
    golden.case("frameGithubMentionPrompt", &[], |a| answer(Some(Value::String(agent::frame_github_mention_prompt_value(arg(a, 0))))));
    golden.case("formatGithubAgentReply", &[], |a| {
        let url = arg(a, 2).as_str();
        answer(Some(Value::String(agent::format_github_agent_reply(arg(a, 0), arg(a, 1), url))))
    });
    golden.case("workflowGithubRevoked", &[], |a| answer(Some(agent::workflow_github_revoked(arg(a, 0), arg(a, 1)).unwrap_or(Value::Null))));
    golden.case("checkMentionCollaboratorPermission", &[], |a| {
        // The part that is GitHub's to say is given by the case; the rest is this crate's.
        let o = arg(a, 0);
        let allowlist: Vec<String> = o.list("allowlist").iter().map(js::string).collect();
        let installer = js::string(o.at("installerLogin"));
        let (permission, asked) = if let Some(decided) = agent::permission_without_github(o.at("senderLogin"), &installer, &allowlist) {
            (decided, 0)
        } else if o.at("token").as_str().is_none_or(str::is_empty) {
            (agent::Permission { allowed: false, reason: "no_token".into() }, 0)
        } else if o.truthy("throws") {
            (agent::permission_from_github(None, &Value::Null), 1)
        } else {
            let status = o.at("status").as_u64().and_then(|status| u16::try_from(status).ok());
            let body = if status.is_some_and(|status| (200..300).contains(&status)) { o.at("body").clone() } else { Value::Null };
            (agent::permission_from_github(status, &body), 1)
        };
        answer(Some(json!({"allowed": permission.allowed, "reason": permission.reason, "asked": asked})))
    });

    // The manager's own methods, on the state a case gives.
    let options = |a: &[Value]| -> (bool, usize) {
        let given = arg(a, 1).at("__options");
        (given.truthy("connected"), given.list("subscribed").len())
    };
    let status = |state: &mut bk_state::State, connected: bool, subscribed: usize| agent::status(state, connected, subscribed);
    golden.case("syncInstallations", keys, |a| {
        lab.with_state(arg(a, 0), |state| {
            agent::ensure_github_agent_state(state);
            agent::sync_installations(state, arg(a, 1), NOW, None, &mut |_, _, _| {});
            Some(status(state, false, 0))
        })
    });
    golden.case("status", keys, |a| lab.with_state(arg(a, 0), |state| Some(status(state, false, 0))));
    golden.case("status connected", keys, |a| {
        let (connected, subscribed) = options(a);
        lab.with_state(arg(a, 0), |state| Some(status(state, connected, subscribed)))
    });
    golden.case("setRepoConfig", keys, |a| {
        let bots = bots_of(arg(a, 0));
        let mut failed = None;
        let done = lab.with_state(arg(a, 0), |state| match agent::set_repo_config(state, arg(a, 1), arg(a, 2), &bots) {
            Ok(()) => Some(status(state, false, 0)),
            Err(message) => {
                failed = Some(message);
                None
            }
        });
        failed.map_or(done, refused)
    });
    golden.case("setSettings", keys, |a| {
        lab.with_state(arg(a, 0), |state| {
            agent::set_settings(state, arg(a, 1));
            Some(status(state, false, 0))
        })
    });
    golden.case("mentionEnabledRepos", keys, |a| {
        lab.with_state(arg(a, 0), |state| {
            agent::ensure_github_agent_state(state);
            Some(json!(agent::mention_enabled_repos(state)))
        })
    });
    golden.case("findInstallationForRepo", keys, |a| {
        lab.with_state(arg(a, 0), |state| {
            agent::ensure_github_agent_state(state);
            let wanted = if arg(a, 2).is_null() { None } else { Some(arg(a, 2)) };
            Some(agent::find_installation_for_repo(state, &js::string(arg(a, 1)), wanted).unwrap_or(Value::Null))
        })
    });
    golden.case("recordDeliverySeen", keys, |a| {
        lab.with_state(arg(a, 0), |state| {
            agent::ensure_github_agent_state(state);
            agent::record_delivery_seen(state, arg(a, 1), NOW);
            None
        })
    });
    golden.finish("agent");
}

// ─────────────────────────────────────── output.json ────────────────────────────────────────

/// A GitHub that records what it is asked and answers from a script.
struct Scripted {
    calls: Arc<parking_lot::Mutex<Vec<Value>>>,
    labels: Vec<String>,
    assignees: Vec<String>,
    fail: Value,
    result: Value,
}

impl GithubClient for Scripted {
    fn list_labels(&self, repo: &str) -> BoxFuture<std::result::Result<Vec<String>, OutputError>> {
        self.calls.lock().push(json!(["listLabels", repo]));
        let labels = self.labels.clone();
        Box::pin(async move { Ok(labels) })
    }

    fn list_assignees(&self, repo: &str) -> BoxFuture<std::result::Result<Vec<String>, OutputError>> {
        self.calls.lock().push(json!(["listAssignees", repo]));
        let people = self.assignees.clone();
        Box::pin(async move { Ok(people) })
    }

    fn add_reaction(&self, _repo: &str, _reaction: Reaction) -> BoxFuture<std::result::Result<Reacted, OutputError>> {
        Box::pin(async { Ok(Reacted::Skipped) })
    }

    fn execute_action(&self, spec: ActionSpec) -> BoxFuture<std::result::Result<ActionResult, OutputError>> {
        let mut as_json = json!({
            "action": spec.action,
            "repository": spec.repository,
            "number": spec.number,
            "pullRequest": spec.pull_request,
            "title": spec.title,
            "body": spec.body,
            "labels": spec.labels,
            "assignees": spec.assignees,
            "reviewers": spec.reviewers,
        });
        if let Some(reason) = &spec.state_reason {
            as_json.as_object_mut().expect("an object").insert("stateReason".into(), reason.clone().into());
        }
        self.calls.lock().push(json!(["executeAction", as_json]));
        let outcome = if self.fail.is_null() {
            Ok(ActionResult {
                auth_mode: "app".into(),
                object_ids: self.result.list("objectIds").iter().map(js::string).collect(),
                url: self.result.at("url").as_str().unwrap_or_default().to_owned(),
                number: self.result.at("number").clone(),
            })
        } else {
            let fail = &self.fail;
            Err(OutputError {
                code: fail.text("code").map(str::to_owned),
                message: js::string(fail.at("message")),
                http_status: fail.at("httpStatus").as_i64(),
                from_github: fail.at("fromGitHub").as_bool(),
                definite_not_sent: fail.at("definiteNotSent").as_bool() == Some(true),
                github_uncertain: None,
            })
        };
        Box::pin(async move { outcome })
    }
}

/// The ledger of a step, in the order it was written.
#[derive(Default)]
struct Records(parking_lot::Mutex<indexmap::IndexMap<String, Value>>);

impl ActionStore for Records {
    fn get(&self, key: &str) -> Option<Value> {
        self.0.lock().get(key).cloned()
    }

    fn set(&self, key: &str, record: Value) {
        self.0.lock().insert(key.to_owned(), record);
    }

    fn delete(&self, key: &str) {
        self.0.lock().shift_remove(key);
    }

    fn list(&self) -> Vec<Value> {
        self.0.lock().values().cloned().collect()
    }
}

fn masked(record: &Value) -> Value {
    let mut record = record.clone();
    if let Some(map) = record.as_object_mut() {
        for key in ["createdAt", "finishedAt"] {
            if map.contains_key(key) {
                map.insert(key.into(), 0.into());
            }
        }
    }
    record
}

fn run_step(spec: &Value, runtime: &tokio::runtime::Runtime) -> Value {
    let calls = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let strings = |key: &str, fallback: &[&str]| -> Vec<String> {
        match spec.at(key).as_array() {
            Some(list) => list.iter().map(js::string).collect(),
            None => fallback.iter().map(|text| (*text).to_owned()).collect(),
        }
    };
    let client = Scripted {
        calls: calls.clone(),
        labels: strings("labels", &["bug", "docs"]),
        assignees: strings("assignees", &["alice", "bob"]),
        fail: spec.at("fail").clone(),
        result: spec.at("result").clone(),
    };
    let store = Records::default();
    for (key, record) in spec.at("store").as_object().into_iter().flatten() {
        store.set(key, record.clone());
    }
    let outputs = if spec.has("outputs") {
        spec.at("outputs").clone()
    } else {
        json!({"repository": "acme/app", "number": 7, "pull_request": false, "event": "mention", "comment_url": "u"})
    };
    let mut run = json!({"id": "r1", "workflowId": "w", "triggerNodeId": "t", "triggerKind": "github", "steps": {"t": {"outputs": outputs}, "o": {}}, "context": outputs});
    for (key, value) in spec.at("run").as_object().into_iter().flatten() {
        run.as_object_mut().expect("an object").insert(key.clone(), value.clone());
    }
    let workflow = json!({"id": if spec.has("workflowId") { spec.at("workflowId").clone() } else { json!("w") }, "name": "WF"});
    let mut config = json!({"destination": "github"});
    for (key, value) in spec.at("config").as_object().into_iter().flatten() {
        config.as_object_mut().expect("an object").insert(key.clone(), value.clone());
    }
    let node = json!({"id": "o", "kind": "output", "config": config});
    let model: Option<bk_workflows::collab::AskModel> = spec.at("model").as_str().map(|answer| {
        let (answer, calls) = (answer.to_owned(), calls.clone());
        let ask: bk_workflows::collab::AskModel = Arc::new(move |prompt: String| -> BoxFuture<Result<String>> {
            calls.lock().push(json!(["model", prompt]));
            let answer = answer.clone();
            Box::pin(async move { Ok(answer) })
        });
        ask
    });
    let pass = match spec.at("pass") {
        Value::Number(number) if number.as_f64().is_some_and(|pass| pass.fract() == 0.0 && pass >= 0.0) => number.as_i64().unwrap_or(-1),
        _ => -1,
    };
    let scrub = |text: &str| text.to_owned();
    let step = Step {
        workflow: &workflow,
        run: &run,
        node: &node,
        client: &client,
        store: &store,
        run_model: model,
        pass,
        allow_uncertain_retry: spec.at("allowUncertainRetry").as_bool() == Some(true),
        scrub: &scrub,
    };
    let outcome = runtime.block_on(output::execute_github_output_node(step));
    let tail: Vec<Value> = store.0.lock().iter().map(|(key, record)| json!([key, masked(record)])).collect();
    let calls = Value::Array(calls.lock().clone());
    match outcome {
        Ok(result) => json!({"v": {"result": result, "calls": calls, "store": tail}}),
        Err(error) => json!({
            "e": error.message,
            "code": text_or_null(error.code.clone()),
            "httpStatus": error.http_status,
            "githubUncertain": error.github_uncertain.as_deref().cloned().unwrap_or(Value::Null),
            "calls": calls,
            "store": tail,
        }),
    }
}

#[test]
fn output_golden() {
    let mut golden = Golden::load("output");
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    golden.case("buildGithubTargetUrl", &[], |a| answer(Some(text_or_null(output::build_github_target_url(arg(a, 0), arg(a, 1), arg(a, 2).as_bool())))));
    golden.case("stripExternalEventFrames", &[], |a| {
        let trigger = if a.len() > 1 { Some(arg(a, 1)) } else { None };
        answer(Some(match output::strip_external_event_frames(arg(a, 0), trigger) {
            Ok(text) => json!({"ok": true, "text": text}),
            Err((error, message)) => json!({"ok": false, "error": error, "message": message}),
        }))
    });
    golden.case("extractGithubItemNumber", &[], |a| answer(Some(output::extract_github_item_number(arg(a, 0)).map_or(Value::Null, Value::from))));
    golden.case("mapGithubHttpError", &[], |a| {
        let from_github = arg(a, 3).as_bool().unwrap_or(true);
        let error = output::map_github_http_error(arg(a, 0).as_i64().unwrap_or_default(), &js::string(arg(a, 1)), arg(a, 2).as_str(), from_github);
        let mut out = Map::new();
        out.insert("message".into(), error.message.clone().into());
        if let Some(code) = &error.code {
            out.insert("code".into(), code.clone().into());
        }
        if let Some(status) = error.http_status {
            out.insert("httpStatus".into(), status.into());
        }
        if let Some(flag) = error.from_github {
            out.insert("fromGitHub".into(), flag.into());
        }
        if error.definite_not_sent {
            out.insert("definiteNotSent".into(), true.into());
        }
        if let Some(uncertain) = &error.github_uncertain {
            out.insert("githubUncertain".into(), (**uncertain).clone());
        }
        answer(Some(Value::Object(out)))
    });
    golden.case("filterByCatalog", &[], |a| answer(Some(json!(output::filter_by_catalog(arg(a, 0), arg(a, 1))))));
    golden.case("resolveGithubOutputTarget", &[], |a| match output::resolve_github_output_target(arg(a, 0), arg(a, 1)) {
        Ok(target) => answer(Some(json!({"repository": target.repository, "number": target.number, "pullRequest": target.pull_request}))),
        Err(error) => refused(error.message),
    });
    golden.case("executeGithubOutputNode", &[], |a| run_step(arg(a, 0), &runtime));
    golden.finish("output");
}

// ─────────────────────────────────────── poll.json ──────────────────────────────────────────

#[test]
fn poll_golden() {
    let mut golden = Golden::load("poll");
    golden.case("pollGithubTriggerRepo", &[], |a| {
        let spec = arg(a, 0);
        let (batches, config) = (spec.list("batches").to_vec(), spec.at("config"));
        let mut cursor: Option<Cursor> = None;
        let mut fired: Vec<Value> = Vec::new();
        for look in 0..spec.at("looks").as_u64().unwrap_or(1) as usize {
            let raw = batches.get(look).or_else(|| batches.last()).unwrap_or(&NULL);
            let (next, emissions) = poll::diff_batch(config, &Batch::from_raw(raw), cursor.take(), NOW);
            fired.extend(
                emissions.into_iter().map(|emission| json!({"repo": "acme/app", "event": emission.event, "item": emission.item, "opts": emission.opts})),
            );
            cursor = Some(next);
        }
        let last = cursor.map_or(Value::Null, |cursor| ledger::serialize_github_cursor(&cursor, NOW));
        answer(Some(json!({"fired": fired, "cursor": last})))
    });
    golden.finish("poll");
}
