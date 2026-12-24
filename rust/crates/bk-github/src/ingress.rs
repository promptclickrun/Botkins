//! How a GitHub event becomes a run: the deliveries the relay pushes and the events the poller finds go through one pipeline, and a
//! delivery is worked on once, also when the computer stops in the middle of it.
//!
//! Follows `receiveGithubDelivery`, `processGithubCandidate`, `dequeueNextWaitingGithubDelivery`, `fireGithubEvent`,
//! `replayLastGithubEvent` and `ackGithubMention` of desktop/desktop/workflows.mjs.
//!
//! Where it differs from JavaScript: JavaScript starts the run and then writes the ledger row, so a stop between the two lets the
//! delivery start a second run when the relay sends it again. Here the row is written first, marked as a *claim* (`claiming`, `claimedAt`),
//! the run is started, and the same row is written again as started. A claim that is found later (when the host starts, or when the delivery
//! comes again) is settled first: a run it started is looked up and the row finished; a run it did not start is started then.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time};
use bk_core::Workspace;
use bk_state::{Docs, State};
use bk_workflows::Start;

use crate::{
    agent::GITHUB_MENTION_WORKFLOW_ID,
    events::{
        build_github_trigger_payload, evaluate_github_trigger_filters, handle_values, normalize_github_repos, normalize_raw_github_webhook, trigger_handles,
    },
    feature::GithubFeature,
    jsx::{date, first_truthy, num, number_or_zero, or_empty, template},
    ledger::{
        self, CLAIMED_AT, CLAIMING, RunItem, build_push_poll_fingerprint, check_cross_workflow_chain_cap, check_same_workflow_self_guard, claim_rows,
        clear_claim, find_oldest_waiting_delivery, is_duplicate_delivery, is_event_caused_by_bot, item_is_claimed, record_github_delivery,
        record_github_run_item, remove_delivery_row,
    },
    output::Reaction,
};

/// The runs that are not over.
const ACTIVE: [&str; 2] = ["running", "waiting_approval"];
/// How long a reaction on a mention is not made again.
const ACK_WINDOW_MS: i64 = 60 * 60_000;

/// One event a trigger may start a run for.
pub(crate) struct Incoming {
    pub delivery_id: String,
    pub fingerprint: String,
    pub event: String,
    pub payload: Value,
    pub sender: Value,
    pub author: Value,
    pub object_key: Option<String>,
    pub received_at: String,
    pub now: i64,
}

/// Keeps a delivery from being worked on twice at the same moment, and lets it go when this ends.
struct Flight<'a> {
    feature: &'a GithubFeature,
    key: String,
}

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        self.feature.inner.lock().in_flight.remove(&self.key);
    }
}

impl GithubFeature {
    /// Whether a delivery is being worked on: gives the hold that says so, or nothing when it already is.
    pub(crate) fn enter(&self, workflow: &str, node: &str, delivery: &str) -> Option<impl Drop + '_> {
        let key = format!("{workflow}\u{1}{node}\u{1}{delivery}");
        self.inner.lock().in_flight.insert(key.clone()).then(|| Flight { feature: self, key })
    }

    fn has_active_item_run(state: &State, workflow_id: &str, repository: &str, number: f64) -> bool {
        let repo_low = js::trim(repository).to_lowercase();
        if repo_low.is_empty() || number == 0.0 {
            return false;
        }
        state.docs(Docs::WorkflowRuns).iter().any(|run| {
            let context = run.at("context");
            run.text("workflowId") == Some(workflow_id)
                && run.text("status").is_some_and(|status| ACTIVE.contains(&status))
                && js::trim(&or_empty(first_truthy(&[context.at("repository"), context.at("repo")]))).to_lowercase() == repo_low
                && number_or_zero(context.at("number")) == number
        })
    }

    /// The summary of a delivery the pipeline decided, as `receiveGithubDelivery` returns it.
    fn outcome(workflow_id: &str, node_id: &str, delivery_id: &str, outcome: &str, reason: Option<&str>, run_id: Option<&str>) -> Value {
        let mut out = Map::new();
        out.insert("workflowId".into(), workflow_id.into());
        out.insert("nodeId".into(), node_id.into());
        out.insert("deliveryId".into(), delivery_id.into());
        out.insert("outcome".into(), outcome.into());
        if let Some(reason) = reason {
            out.insert("reason".into(), reason.into());
        } else if run_id.is_none() {
            out.insert("reason".into(), Value::Null);
        }
        if let Some(run) = run_id {
            out.insert("runId".into(), run.into());
        }
        Value::Object(out)
    }

    /// A row of the ledger: the base with more fields on it, a field that is there already keeping its place.
    fn row(base: &Value, more: &[(&str, Value)]) -> Value {
        let mut row = base.as_object().cloned().unwrap_or_default();
        for (key, value) in more {
            row.insert((*key).to_owned(), value.clone());
        }
        Value::Object(row)
    }

    // ── from the relay ──────────────────────────────────────────────────────────────────────────

    /// Gives a verified delivery to every enabled GitHub trigger that watches its repository. The outcome of each.
    pub fn receive_delivery(&self, frame: &Value, now: i64) -> Result<Vec<Value>> {
        if !frame.is_object() {
            return Ok(Vec::new());
        }
        let delivery_id = js::trim(&or_empty(frame.at("deliveryId"))).to_owned();
        let raw_event = js::trim(&or_empty(frame.at("event"))).to_lowercase();
        let payload_object = if frame.at("payload").is_object() { frame.at("payload").clone() } else { json!({}) };
        let repository = js::trim(&or_empty(first_truthy(&[frame.at("repository"), payload_object.at("repository").at("full_name")]))).to_owned();
        if delivery_id.is_empty() || raw_event.is_empty() || repository.is_empty() {
            return Ok(Vec::new());
        }
        // A push may move the base of a repository that a channel follows. Told before the state is taken again.
        if raw_event == "push"
            && let Ok(ws) = self.ws()
        {
            ws.tell(bk_core::Event::Told { name: "github.push", about: json!({ "repository": repository, "ref": payload_object.at("ref") }) });
        }
        // A claim this delivery left when the host stopped is settled before the delivery is looked at again.
        self.recover();

        let repo_lower = repository.to_lowercase();
        let received_at = match frame.at("receivedAt").as_str() {
            Some(at) if !at.is_empty() => at.to_owned(),
            _ => time::iso(now),
        };
        let mut results = Vec::new();
        for workflow in self.all_workflows() {
            if !workflow.truthy("enabled") {
                continue;
            }
            for node in workflow.list("nodes") {
                if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("github") {
                    continue;
                }
                let config = node.at("config");
                if !normalize_github_repos(config).iter().any(|repo| repo.to_lowercase() == repo_lower) {
                    continue;
                }
                let handles = handle_values(&trigger_handles(config));
                let mut payload = payload_object.clone();
                if payload.at("repository").is_null() {
                    payload.put("repository", json!({"full_name": repository}));
                }
                let candidates = normalize_raw_github_webhook(&raw_event, &payload, &handles);
                for (index, candidate) in candidates.into_iter().enumerate() {
                    let candidate_delivery = if index == 0 { delivery_id.clone() } else { format!("{delivery_id}:{}", candidate.event) };
                    let fingerprint = build_push_poll_fingerprint(
                        &json!(repository),
                        &json!(candidate.event),
                        candidate.payload.at("number"),
                        &json!(or_empty(&candidate.updated_at)),
                        &json!(candidate.object_key.clone().unwrap_or_default()),
                    );
                    let incoming = Incoming {
                        delivery_id: candidate_delivery,
                        fingerprint,
                        event: candidate.event,
                        payload: candidate.payload,
                        sender: candidate.sender,
                        author: candidate.author,
                        object_key: candidate.object_key,
                        received_at: received_at.clone(),
                        now,
                    };
                    if let Some(outcome) = self.process_candidate(&workflow, node, incoming)? {
                        results.push(outcome);
                    }
                }
            }
        }
        Ok(results)
    }

    // ── the pipeline ────────────────────────────────────────────────────────────────────────────

    /// The unified ingress of the relay's pushes and the poller's finds: it deduplicates, filters, guards against loops, and then
    /// queues the event behind the open run on the same item or starts a run.
    pub(crate) fn process_candidate(&self, workflow: &Value, node: &Value, incoming: Incoming) -> Result<Option<Value>> {
        if !workflow.truthy("enabled") {
            return Ok(None);
        }
        let ws = self.ws()?;
        let workflow_id = workflow.text("id").unwrap_or_default();
        let node_id = node.text("id").unwrap_or_default();
        let Incoming { delivery_id, fingerprint, event, payload, sender, author, object_key, received_at, now } = incoming;
        let Some(_flight) = self.enter(workflow_id, node_id, &delivery_id) else { return Ok(None) };

        let repository = js::trim(&or_empty(first_truthy(&[payload.at("repository"), payload.at("repo")]))).to_owned();
        let number = number_or_zero(payload.at("number"));
        let pull_request = payload.truthy("pull_request");
        let title = js::head(&or_empty(payload.at("title")), 240).to_owned();
        let payload_sender = payload.at("sender");
        let payload_author = payload.at("author");
        let caused_by_bot = is_event_caused_by_bot(
            if sender.is_null() { payload_sender } else { &sender },
            if author.is_null() { payload_author } else { &author },
            &self.bot_logins,
        );
        let base = json!({
            "workflowId": workflow_id,
            "nodeId": node_id,
            "deliveryId": delivery_id,
            "fingerprint": fingerprint,
            "event": event,
            "repository": if repository.is_empty() { Value::Null } else { json!(repository) },
            "number": if number == 0.0 { Value::Null } else { num(number) },
            "pullRequest": pull_request,
            "title": if title.is_empty() { Value::Null } else { json!(title) },
            "url": match payload.at("url") { Value::String(url) if !url.is_empty() => json!(url), _ => Value::Null },
            "receivedAt": received_at,
            "causedByBot": caused_by_bot,
            "objectKey": object_key.clone().map_or(Value::Null, Value::String),
            "payloadJson": js::stringify(&payload),
        });
        let summary = |outcome: &str, reason: Option<&str>| Self::outcome(workflow_id, node_id, &delivery_id, outcome, reason, None);

        enum Decision {
            Queued,
            Claimed,
        }
        let repo_value = json!(repository);
        let number_value = num(number);
        let decision = {
            let mut state = ws.write();
            if is_duplicate_delivery(&mut state, workflow_id, node_id, &delivery_id, &fingerprint) {
                return Ok(None);
            }
            // 1. The trigger's filters.
            let meta = json!({"sender": sender, "author": author});
            if let Some(reason) = evaluate_github_trigger_filters(node.at("config"), &payload, &meta) {
                if reason == "repo" || reason == "event" {
                    return Ok(None);
                }
                record_github_delivery(
                    &mut state,
                    Self::row(
                        &base,
                        &[
                            ("outcome", "skipped".into()),
                            ("reason", "filter".into()),
                            ("reasonDetail", reason.into()),
                            ("runId", Value::Null),
                            ("payloadJson", Value::Null),
                        ],
                    ),
                );
                return Ok(Some(summary("skipped", Some("filter"))));
            }
            // 2. The guard against a workflow answering its own writes.
            let guard = check_same_workflow_self_guard(&mut state, workflow_id, &repo_value, &number_value, object_key.as_deref(), caused_by_bot, now);
            if guard.blocked {
                let detail = guard.detail.clone().map_or(Value::Null, Value::String);
                record_github_delivery(
                    &mut state,
                    Self::row(
                        &base,
                        &[
                            ("outcome", "skipped".into()),
                            ("reason", "self".into()),
                            ("reasonDetail", detail),
                            ("runId", Value::Null),
                            ("payloadJson", Value::Null),
                        ],
                    ),
                );
                return Ok(Some(summary("skipped", Some("self"))));
            }
            // 3. The cap on a chain of bots answering each other.
            if check_cross_workflow_chain_cap(&mut state, &repo_value, &number_value, caused_by_bot, now).blocked {
                record_github_delivery(
                    &mut state,
                    Self::row(
                        &base,
                        &[
                            ("outcome", "skipped".into()),
                            ("reason", "chain".into()),
                            ("reasonDetail", Value::Null),
                            ("runId", Value::Null),
                            ("payloadJson", Value::Null),
                        ],
                    ),
                );
                return Ok(Some(summary("skipped", Some("chain"))));
            }
            // 4. One run at a time on one item of one workflow: a claim holds the item as a run does.
            if Self::has_active_item_run(&state, workflow_id, &repository, number) || item_is_claimed(&state, workflow_id, &repo_value, &number_value) {
                record_github_delivery(
                    &mut state,
                    Self::row(&base, &[("outcome", "waiting".into()), ("reason", Value::Null), ("reasonDetail", Value::Null), ("runId", Value::Null)]),
                );
                Decision::Queued
            } else {
                // 5. The claim: written before the run starts, so that a stop in between leaves a trace.
                record_github_delivery(
                    &mut state,
                    Self::row(
                        &base,
                        &[
                            ("outcome", "waiting".into()),
                            ("reason", Value::Null),
                            ("reasonDetail", Value::Null),
                            ("runId", Value::Null),
                            (CLAIMING, true.into()),
                            (CLAIMED_AT, now.into()),
                        ],
                    ),
                );
                Decision::Claimed
            }
        };
        match decision {
            Decision::Queued => {
                self.ack_github_mention(&event, &repository, &number_value, object_key.as_deref(), caused_by_bot);
                Ok(Some(summary("waiting", None)))
            }
            Decision::Claimed => {
                self.crash_point()?;
                let run = self.start_claimed(&ws, workflow, node, &payload, (workflow_id, node_id, &delivery_id))?;
                self.ack_github_mention(&event, &repository, &number_value, object_key.as_deref(), caused_by_bot);
                let run_id = run.text("id").unwrap_or_default().to_owned();
                self.finish_started(&ws, &base, &run_id, now, now)?;
                Ok(Some(Self::outcome(workflow_id, node_id, &delivery_id, "started", None, Some(&run_id))))
            }
        }
    }

    /// Starts the run of a claim. When it cannot start, the claim goes, so that the delivery may come again.
    fn start_claimed(&self, ws: &Arc<Workspace>, workflow: &Value, node: &Value, payload: &Value, key: (&str, &str, &str)) -> Result<Value> {
        let (workflow_id, node_id, delivery_id) = key;
        let started = self.workflows().and_then(|workflows| workflows.start_run(workflow, node, payload, Start::default()));
        match started {
            Ok(run) => {
                self.crash_point()?;
                Ok(run)
            }
            Err(error) => {
                let mut state = ws.write();
                remove_delivery_row(&mut state, workflow_id, node_id, delivery_id);
                Err(error)
            }
        }
    }

    /// Writes down that a claim's run started: the run item, and the row without the marks of a claim.
    fn finish_started(&self, ws: &Arc<Workspace>, base: &Value, run_id: &str, started_at: i64, now: i64) -> Result<()> {
        {
            let mut state = ws.write();
            let workflow_id = base.text("workflowId").unwrap_or_default();
            let node_id = base.text("nodeId").unwrap_or_default();
            let delivery_id = base.text("deliveryId").unwrap_or_default();
            clear_claim(&mut state, workflow_id, node_id, delivery_id);
            record_github_run_item(
                &mut state,
                &RunItem {
                    run_id: run_id.to_owned(),
                    workflow_id: workflow_id.to_owned(),
                    node_id: node_id.to_owned(),
                    delivery_id: delivery_id.to_owned(),
                    repository: or_empty(base.at("repository")),
                    number: number_or_zero(base.at("number")),
                    pull_request: base.truthy("pullRequest"),
                    title: or_empty(base.at("title")),
                    caused_by_bot: base.truthy("causedByBot"),
                    started_at,
                },
                now,
            );
            record_github_delivery(
                &mut state,
                Self::row(base, &[("outcome", "started".into()), ("reason", Value::Null), ("reasonDetail", Value::Null), ("runId", run_id.into())]),
            );
        }
        self.crash_point()
    }

    /// Acknowledges an accepted `@mention` with an 👀 reaction on the summoning comment or item, so the person sees the workflow picked it up
    /// before its steps finish. Once per object an hour; best effort, never blocks or fails the run.
    pub(crate) fn ack_github_mention(&self, event: &str, repository: &str, number: &Value, object_key: Option<&str>, caused_by_bot: bool) {
        let Some(object_key) = object_key.filter(|key| !key.is_empty()) else { return };
        if event != "mention" || caused_by_bot || repository.is_empty() {
            return;
        }
        let key = format!("{}|{object_key}", repository.to_lowercase());
        let now = time::now_ms();
        {
            let mut inner = self.inner.lock();
            inner.acked.retain(|_, at| now - *at <= ACK_WINDOW_MS);
            if inner.acked.contains_key(&key) {
                return;
            }
            inner.acked.insert(key, now);
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let client = self.client();
        let reaction = Reaction { object_key: object_key.to_owned(), number: number.clone(), content: "eyes".into() };
        let repository = repository.to_owned();
        runtime.spawn(async move {
            let _ = client.add_reaction(&repository, reaction).await;
        });
    }

    // ── the queue ───────────────────────────────────────────────────────────────────────────────

    /// A run settled: the oldest delivery that waited for its item starts.
    pub(crate) fn dequeue_next_waiting(&self, ws: &Arc<Workspace>, settled: &Value, now: i64) -> Result<Option<Value>> {
        if settled.text("triggerKind") != Some("github") {
            return Ok(None);
        }
        let workflow_id = settled.text("workflowId").unwrap_or_default().to_owned();
        let Some(workflow) = self.all_workflows().into_iter().find(|workflow| workflow.text("id") == Some(workflow_id.as_str())) else { return Ok(None) };
        if !workflow.truthy("enabled") {
            return Ok(None);
        }
        let context = settled.at("context");
        let repository = js::trim(&or_empty(first_truthy(&[context.at("repository"), context.at("repo")]))).to_owned();
        let number = number_or_zero(context.at("number"));
        if repository.is_empty() || number == 0.0 {
            return Ok(None);
        }
        let repo_value = json!(repository);
        let number_value = num(number);
        if Self::has_active_item_run(&ws.read(), &workflow_id, &repository, number) {
            return Ok(None);
        }
        loop {
            let next = {
                let mut state = ws.write();
                match find_oldest_waiting_delivery(&mut state, &workflow_id, &repo_value, &number_value) {
                    Some(next) => next,
                    None => return Ok(None),
                }
            };
            let node_id = next.text("nodeId").unwrap_or_default().to_owned();
            let delivery_id = next.text("deliveryId").unwrap_or_default().to_owned();
            let Some(_flight) = self.enter(&workflow_id, &node_id, &delivery_id) else { return Ok(None) };
            // Another settling may have started it between the look and the hold: the row is read again, and only a queued one goes on.
            let still_queued = ledger::find_delivery_row(&ws.read(), &workflow_id, &node_id, &delivery_id)
                .is_some_and(|row| row.text("outcome") == Some("waiting") && !row.truthy(CLAIMING));
            if !still_queued {
                continue;
            }
            let trigger = workflow
                .list("nodes")
                .iter()
                .find(|node| node.text("id") == Some(node_id.as_str()) && node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("github"));
            let refuse = |extra: &[(&str, Value)]| {
                let mut state = ws.write();
                let mut more = vec![("outcome", Value::from("skipped")), ("reason", Value::from("refused"))];
                more.extend(extra.iter().cloned());
                record_github_delivery(&mut state, Self::row(&next, &more));
            };
            let Some(trigger) = trigger.filter(|_| next.truthy("payloadJson")) else {
                refuse(&[]);
                continue;
            };
            let caused = next.truthy("causedByBot");
            // The cap is looked at again: it may have filled while this waited.
            {
                let mut state = ws.write();
                if check_cross_workflow_chain_cap(&mut state, &repo_value, &number_value, caused, now).blocked {
                    record_github_delivery(
                        &mut state,
                        Self::row(&next, &[("outcome", "skipped".into()), ("reason", "chain".into()), ("runId", Value::Null), ("payloadJson", Value::Null)]),
                    );
                    continue;
                }
            }
            let Ok(payload) = serde_json::from_str::<Value>(next.text("payloadJson").unwrap_or_default()) else {
                refuse(&[]);
                continue;
            };
            // The waiting row becomes a claim, then the run starts.
            {
                let mut state = ws.write();
                record_github_delivery(&mut state, Self::row(&next, &[(CLAIMING, true.into()), (CLAIMED_AT, now.into())]));
            }
            self.crash_point()?;
            let run = self.start_claimed(ws, &workflow, trigger, &payload, (&workflow_id, &node_id, &delivery_id))?;
            let run_id = run.text("id").unwrap_or_default().to_owned();
            let finished = Self::row(&next, &[("receivedAt", time::iso(now).into())]);
            self.finish_started(ws, &finished, &run_id, now, now)?;
            return Ok(Some(run));
        }
    }

    // ── a claim left by a stop ──────────────────────────────────────────────────────────────────

    /// Settles the claims the ledger holds: the host stopped between writing the claim and writing the run.
    pub fn recover(&self) {
        let Ok(ws) = self.ws() else { return };
        let claims: Vec<Value> = claim_rows(&ws.read()).into_iter().filter(|row| row.text("workflowId") != Some(GITHUB_MENTION_WORKFLOW_ID)).collect();
        for claim in claims {
            if let Err(error) = self.settle_claim(&ws, &claim) {
                tracing::warn!("GitHub delivery recovery: {}", error.message());
            }
        }
        self.recover_mentions(&ws);
    }

    fn settle_claim(&self, ws: &Arc<Workspace>, claim: &Value) -> Result<()> {
        let workflow_id = claim.text("workflowId").unwrap_or_default().to_owned();
        let node_id = claim.text("nodeId").unwrap_or_default().to_owned();
        let delivery_id = claim.text("deliveryId").unwrap_or_default().to_owned();
        let Some(_flight) = self.enter(&workflow_id, &node_id, &delivery_id) else { return Ok(()) };
        // The row may have been finished while this waited for its turn.
        match ledger::find_delivery_row(&ws.read(), &workflow_id, &node_id, &delivery_id) {
            Some(row) if row.truthy(CLAIMING) => {}
            _ => return Ok(()),
        }
        let claimed_at = number_or_zero(claim.at("claimedAt")) as i64;
        let workflow = self.all_workflows().into_iter().find(|workflow| workflow.text("id") == Some(workflow_id.as_str()));
        let trigger = workflow.as_ref().and_then(|workflow| {
            workflow
                .list("nodes")
                .iter()
                .find(|node| node.text("id") == Some(node_id.as_str()) && node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("github"))
                .cloned()
        });
        let payload = serde_json::from_str::<Value>(claim.text("payloadJson").unwrap_or_default()).ok();
        let (Some(workflow), Some(trigger), Some(payload)) = (workflow, trigger, payload) else {
            let mut state = ws.write();
            clear_claim(&mut state, &workflow_id, &node_id, &delivery_id);
            record_github_delivery(
                &mut state,
                Self::row(claim, &[("outcome", "skipped".into()), ("reason", "refused".into()), ("runId", Value::Null), ("payloadJson", Value::Null)]),
            );
            return Ok(());
        };
        // Did the run start before the stop?
        let started = ws
            .read()
            .docs(Docs::WorkflowRuns)
            .iter()
            .find(|run| {
                run.text("workflowId") == Some(workflow_id.as_str())
                    && run.text("triggerNodeId") == Some(node_id.as_str())
                    && number_or_zero(run.at("startedAt")) as i64 >= claimed_at
                    && run.at("context") == &payload
            })
            .cloned();
        let mut base = Self::row(claim, &[]);
        if let Some(map) = base.as_object_mut() {
            for own in [CLAIMING, CLAIMED_AT, ledger::PHASE] {
                map.shift_remove(own);
            }
        }
        if let Some(run) = started {
            return self.finish_started(ws, &base, run.text("id").unwrap_or_default(), number_or_zero(run.at("startedAt")) as i64, time::now_ms());
        }
        let repository = or_empty(claim.at("repository"));
        let number = number_or_zero(claim.at("number"));
        if Self::has_active_item_run(&ws.read(), &workflow_id, &repository, number) {
            // Another run holds the item: this delivery is a queued one, as it would have been.
            let mut state = ws.write();
            clear_claim(&mut state, &workflow_id, &node_id, &delivery_id);
            return Ok(());
        }
        let run = self.start_claimed(ws, &workflow, &trigger, &payload, (&workflow_id, &node_id, &delivery_id))?;
        self.finish_started(ws, &base, run.text("id").unwrap_or_default(), time::now_ms(), time::now_ms())
    }

    // ── from the poller ─────────────────────────────────────────────────────────────────────────

    /// Gives an event the poller found to the pipeline.
    pub(crate) fn fire_github_event(&self, workflow: &Value, node: &Value, repo: &str, event: &str, item: &Value, opts: &Value) -> Result<Option<Value>> {
        if !workflow.truthy("enabled") {
            return Ok(None);
        }
        let payload = build_github_trigger_payload(repo, event, item, opts);
        let updated_at = or_empty(first_truthy(&[item.at("updatedAt"), item.at("updated_at")]));
        let mut object_key = Some(or_empty(opts.at("objectKey"))).filter(|key| opts.truthy("objectKey") && !key.is_empty());
        if object_key.is_none() {
            let number = payload.at("number");
            object_key = if opts.text("itemType") == Some("comment") && item.truthy("id") {
                Some(format!("comment:{}", template(item.get("id"))))
            } else if opts.truthy("addedLabel") {
                Some(format!("label:{}", or_empty(opts.at("addedLabel")).to_lowercase()))
            } else if event == "issue.opened" && bk_base::json::truthy(number) {
                Some(format!("issue:{}", template(Some(number))))
            } else if event == "pr.opened" && bk_base::json::truthy(number) {
                Some(format!("pr:{}", template(Some(number))))
            } else if event == "issue.closed" || event == "pr.merged" {
                Some("close".to_owned())
            } else {
                None
            };
        }
        let extra_id = object_key.clone().unwrap_or_else(|| if item.truthy("id") { or_empty(item.at("id")) } else { String::new() });
        let fingerprint = build_push_poll_fingerprint(&json!(repo), &json!(event), payload.at("number"), &json!(updated_at), &json!(extra_id));
        let delivery_id = match opts.at("deliveryId") {
            Value::String(id) if !id.is_empty() => id.clone(),
            _ => format!("poll:{fingerprint}:{}", time::now_ms()),
        };
        let nullish = |value: &Value| !value.is_null();
        let sender =
            [opts.at("sender"), item.at("sender"), item.at("user"), item.at("author")].into_iter().find(|value| nullish(value)).cloned().unwrap_or(Value::Null);
        let author = [item.at("author"), item.at("user")].into_iter().find(|value| nullish(value)).cloned().unwrap_or(Value::Null);
        let now = time::now_ms();
        self.process_candidate(
            workflow,
            node,
            Incoming { delivery_id, fingerprint, event: event.to_owned(), payload, sender, author, object_key, received_at: time::iso(now), now },
        )
    }

    // ── replay ──────────────────────────────────────────────────────────────────────────────────

    /// Runs the last event that started a trigger again, under a new delivery id, with the trigger's filters as they are now.
    pub fn replay_last(&self, workflow_id: &str, node_id: Option<&str>, team_member: Option<&str>) -> Result<Value> {
        let ws = self.ws()?;
        let workflows = self.workflows()?;
        {
            let mut state = ws.write();
            ledger::ensure_github_workflow_stores(&mut state);
        }
        let workflow = workflows.get(workflow_id)?;
        let latest = {
            let state = ws.read();
            let mut rows: Vec<&Value> = state
                .key(ledger::DELIVERIES)
                .as_array()
                .into_iter()
                .flatten()
                .filter(|row| {
                    row.is_object()
                        && row.text("workflowId") == Some(workflow_id)
                        && node_id.is_none_or(|node| node.is_empty() || row.text("nodeId") == Some(node))
                        && row.text("outcome") == Some("started")
                        && row.text("reason") != Some("offline")
                        && row.truthy("payloadJson")
                })
                .collect();
            rows.sort_by_key(|row| std::cmp::Reverse(date(row.at("receivedAt"))));
            rows.first().map(|row| (*row).clone())
        };
        let Some(latest) = latest else { return Err(Error::new("No previous GitHub event is available to replay for this trigger.")) };
        let latest_node = latest.text("nodeId").unwrap_or_default();
        let Some(trigger) = workflow
            .list("nodes")
            .iter()
            .find(|node| node.text("id") == Some(latest_node) && node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("github"))
        else {
            return Err(Error::new("GitHub trigger node no longer exists on this workflow."));
        };
        let payload: Value =
            serde_json::from_str(latest.text("payloadJson").unwrap_or_default()).map_err(|_| Error::new("Stored GitHub event payload could not be parsed."))?;
        // The filters as they are now are looked at again, so that an edit (notBot, baseBranch, labels) is respected.
        let sender = if payload.truthy("sender") { payload.at("sender").clone() } else { payload.at("author").clone() };
        let meta = json!({"sender": sender, "author": payload.at("author").clone()});
        if let Some(reason) = evaluate_github_trigger_filters(trigger.at("config"), &payload, &meta) {
            let reason = if reason.is_empty() { "filter".to_owned() } else { reason };
            return Err(Error::new(format!("Last GitHub event no longer matches this trigger's filters ({reason}).")));
        }
        // `manual` stays off so that the framing of outside events and the echo guards still hold; `replay` is for the record and the display.
        let run = workflows.start_run(
            &workflow,
            trigger,
            &payload,
            Start { manual: false, replay: true, team_member: team_member.map(str::to_owned), ..Start::default() },
        )?;
        let mut state = ws.write();
        let keep = |key: &str| latest.get(key).filter(|value| !value.is_null()).cloned().unwrap_or(Value::Null);
        record_github_delivery(
            &mut state,
            json!({
                "workflowId": workflow.at("id"),
                "nodeId": trigger.at("id"),
                "deliveryId": format!("replay:{}", &bk_base::uuid()[..12]),
                "event": latest.at("event"),
                "repository": keep("repository"),
                "number": keep("number"),
                "pullRequest": keep("pullRequest"),
                "title": keep("title"),
                "url": keep("url"),
                "receivedAt": time::iso(time::now_ms()),
                "outcome": "started",
                "reason": Value::Null,
                "reasonDetail": Value::Null,
                "runId": run.at("id"),
                "payloadJson": latest.at("payloadJson"),
            }),
        );
        Ok(run)
    }
}
