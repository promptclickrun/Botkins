//! Looking at GitHub from this computer: the default poller that asks `gh` for pull requests, issues and comments, and the comparison of
//! what it found with what the last poll saw, which says which events happened (desktop/desktop/workflow-github.mjs
//! `createDefaultGithubPoller`, workflows.mjs `pollGithubTriggerRepo`, `summarizeCiRollup`, `githubUpdateFingerprint`).
//!
//! Polling needs no relay and no open port. [`diff_batch`] is a plain function from (what was seen, what is seen now) to the events
//! to fire, so that it can be held against the JavaScript.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, Map, Result, Value, js, json, json::truthy};
use bk_core::BoxFuture;

use crate::{
    auth::GithubAuth,
    events::{Events, extract_failing_check_conclusion, normalize_assignee_list, normalize_github_events, normalize_label_list, trigger_handles},
    gh::{GhCall, GhExec},
    jsx::{first, first_truthy, nullish_empty, or_empty},
    ledger::Cursor,
    mention::{COMMENT_EVENTS, ISSUE_EVENTS, PR_EVENTS, extract_labels, find_mention_in_text, issue_number_from_url, parse_mention_handles},
};

const POLL_TIMEOUT: Duration = Duration::from_secs(20);
const POLL_OUTPUT_CAP: usize = 2 * 1024 * 1024;

/// What one look at a repository found.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Batch {
    pub prs: Vec<Value>,
    pub issues: Vec<Value>,
    pub comments: Vec<Value>,
    /// The signed-in login, to match `@mentions` of the person.
    pub viewer_login: String,
}

impl Batch {
    /// What a poller gave: a list of pull requests, or `{ prs, issues, comments, viewerLogin }`.
    pub fn from_raw(raw: &Value) -> Self {
        let list = |key: &str| raw.at(key).as_array().cloned().unwrap_or_default();
        if let Some(prs) = raw.as_array() {
            return Self { prs: prs.clone(), ..Self::default() };
        }
        let viewer = raw.at("viewerLogin").as_str().map(|login| js::trim(login).strip_prefix('@').unwrap_or(js::trim(login)).to_owned()).unwrap_or_default();
        Self { prs: list("prs"), issues: list("issues"), comments: list("comments"), viewer_login: viewer }
    }
}

/// Looks at one repository for what a trigger's config wants.
pub trait Poller: Send + Sync {
    /// `{ prs, issues, comments, viewerLogin }`, or a list of pull requests.
    fn poll(&self, repo: &str, config: &Value) -> BoxFuture<Result<Value>>;
}

/// The poller that asks the person's own `gh`.
pub struct GhPoller {
    auth: Arc<GithubAuth>,
}

impl GhPoller {
    pub fn new(auth: Arc<GithubAuth>) -> Self {
        Self { auth }
    }
}

async fn run_gh_json(gh: &Arc<dyn GhExec>, args: &[String]) -> Result<Value> {
    let bin = gh.find_gh().unwrap_or_else(|| "gh".into());
    let result = gh.run(GhCall { bin, args: args.to_vec(), stdin: None, env: gh.env(), timeout: POLL_TIMEOUT }).await;
    if !result.ok() || result.stdout.len() > POLL_OUTPUT_CAP {
        return Err(Error::new("GitHub CLI did not answer."));
    }
    serde_json::from_str(if js::trim(&result.stdout).is_empty() { "[]" } else { &result.stdout }).map_err(|_| Error::new("GitHub CLI did not answer."))
}

fn comment_row(c: &Value, id_prefix: &str, url_key: &str) -> Value {
    json!({
        "id": format!("{id_prefix}:{}", crate::jsx::template(c.get("id"))),
        "number": issue_number_from_url(first_truthy(&[c.at(url_key), c.at("html_url")])),
        "title": "",
        "body": or_empty(c.at("body")),
        "author": or_empty(c.at("user").at("login")),
        "url": or_empty(c.at("html_url")),
        "branch": "",
        "state": "open",
        "createdAt": or_empty(c.at("created_at")),
        "updatedAt": or_empty(first_truthy(&[c.at("updated_at"), c.at("created_at")])),
        "labels": "",
    })
}

impl Poller for GhPoller {
    fn poll(&self, repo: &str, config: &Value) -> BoxFuture<Result<Value>> {
        let (auth, repo, config) = (self.auth.clone(), repo.to_owned(), config.clone());
        Box::pin(async move {
            let gh = auth.exec().clone();
            let events: Vec<String> = match config.at("events") {
                Value::Array(items) => items.iter().map(|item| js::trim(&js::string(item).to_lowercase()).to_owned()).filter(|item| !item.is_empty()).collect(),
                Value::String(text) if !js::trim(text).is_empty() => {
                    text.split(',').map(|part| js::trim(&part.to_lowercase()).to_owned()).filter(|part| !part.is_empty()).collect()
                }
                _ => Vec::new(),
            };
            let wants_any = events.is_empty();
            let any = |set: &[&str]| events.iter().any(|event| set.contains(&event.as_str()));
            let need_prs = wants_any || any(&PR_EVENTS);
            let need_all_pr_states = any(&["pr_updated", "pr.updated", "pr.merged"]);
            let need_issues = wants_any || any(&ISSUE_EVENTS);
            let need_comments = any(&COMMENT_EVENTS);
            let need_viewer = events.iter().any(|event| event == "user_mentioned" || event == "mention");
            let strings = |list: &[&str]| list.iter().map(|item| (*item).to_owned()).collect::<Vec<String>>();

            let prs = async {
                if !need_prs {
                    return Ok(Vec::new());
                }
                let state = if need_all_pr_states { "all" } else { "open" };
                let mut args = strings(&["pr", "list", "--repo"]);
                args.extend([repo.clone(), "--state".into(), state.into()]);
                args.extend(strings(&[
                    "--limit",
                    "25",
                    "--json",
                    "number,title,body,author,authorAssociation,url,headRefName,baseRefName,headRefOid,state,mergedAt,reviewDecision,reviewRequests,assignees,statusCheckRollup,labels,createdAt,updatedAt",
                ]));
                run_gh_json(&gh, &args).await.map(|data| data.as_array().cloned().unwrap_or_default())
            };
            let issues = async {
                if !need_issues {
                    return Ok(Vec::new());
                }
                let mut args = strings(&["issue", "list", "--repo"]);
                args.extend([repo.clone()]);
                args.extend(strings(&[
                    "--state",
                    "all",
                    "--limit",
                    "25",
                    "--json",
                    "number,title,body,author,authorAssociation,url,state,assignees,labels,createdAt,updatedAt",
                ]));
                run_gh_json(&gh, &args).await.map(|data| data.as_array().cloned().unwrap_or_default())
            };
            let comments = async {
                if !need_comments {
                    return Ok(Vec::new());
                }
                let mut out = Vec::new();
                let issue_comments = run_gh_json(&gh, &["api".into(), format!("repos/{repo}/issues/comments?sort=updated&direction=desc&per_page=30")]).await?;
                out.extend(issue_comments.as_array().into_iter().flatten().map(|c| comment_row(c, "issue", "issue_url")));
                // Pull review comments are best-effort: they do not block the issue comments.
                if let Ok(review) = run_gh_json(&gh, &["api".into(), format!("repos/{repo}/pulls/comments?sort=updated&direction=desc&per_page=20")]).await {
                    out.extend(review.as_array().into_iter().flatten().map(|c| comment_row(c, "review", "pull_request_url")));
                }
                Ok::<_, Error>(out)
            };
            let viewer = async { if need_viewer { auth.get_viewer_login(false).await.unwrap_or_default() } else { String::new() } };
            let (prs, issues, mut comments, viewer_login) = {
                let (prs, issues, comments, viewer) = tokio::join!(prs, issues, comments, viewer);
                (prs?, issues?, comments?, viewer)
            };

            // Titles, branches and states of the comments' items, from the lists that were fetched anyway.
            if !comments.is_empty() && (!prs.is_empty() || !issues.is_empty()) {
                let mut meta: Vec<(Value, Value)> = Vec::new();
                for issue in &issues {
                    meta.push((issue.at("number").clone(), json!({"title": or_empty(issue.at("title")), "branch": "", "state": or_empty(first_truthy(&[issue.at("state"), &Value::String("open".into())])).to_lowercase(), "labels": extract_labels(issue.at("labels"))})));
                }
                for pr in &prs {
                    let branch = or_empty(first_truthy(&[pr.at("headRefName"), pr.at("branch")]));
                    meta.push((pr.at("number").clone(), json!({"title": or_empty(pr.at("title")), "branch": branch, "state": or_empty(first_truthy(&[pr.at("state"), &Value::String("open".into())])).to_lowercase(), "labels": extract_labels(pr.at("labels"))})));
                }
                for comment in &mut comments {
                    // A later entry of the same number replaces an earlier one, as a `Map` does.
                    let found = meta
                        .iter()
                        .rev()
                        .find(|(number, _)| number.is_number() && number.as_f64() == comment.at("number").as_f64())
                        .map(|(_, found)| found.clone());
                    if let Some(found) = found {
                        if !truthy(comment.at("title")) {
                            comment.put_value("title", found.at("title").clone());
                        }
                        if !truthy(comment.at("branch")) {
                            comment.put_value("branch", found.at("branch").clone());
                        }
                        comment.put_value("state", found.at("state").clone());
                        if !truthy(comment.at("labels")) {
                            comment.put_value("labels", found.at("labels").clone());
                        }
                    }
                }
            }
            Ok(json!({"prs": prs, "issues": issues, "comments": comments, "viewerLogin": viewer_login}))
        })
    }
}

trait PutValue {
    fn put_value(&mut self, key: &str, value: Value);
}

impl PutValue for Value {
    fn put_value(&mut self, key: &str, value: Value) {
        if let Some(map) = self.as_object_mut() {
            map.insert(key.to_owned(), value);
        }
    }
}

/// `none`, `failing`, `pending`, `passing` or `mixed`: what a pull request's checks add up to.
pub fn summarize_ci_rollup(rollup: &Value) -> &'static str {
    let Some(items) = rollup.as_array().filter(|items| !items.is_empty()) else { return "none" };
    let states: Vec<String> =
        items.iter().map(|item| or_empty(first_truthy(&[item.at("conclusion"), item.at("state"), item.at("status")])).to_uppercase()).collect();
    let any = |names: &[&str]| states.iter().any(|state| names.contains(&state.as_str()));
    if any(&["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED"]) {
        "failing"
    } else if any(&["PENDING", "IN_PROGRESS", "QUEUED", "EXPECTED", "WAITING"]) {
        "pending"
    } else if states.iter().all(|state| ["SUCCESS", "NEUTRAL", "SKIPPED"].contains(&state.as_str())) {
        "passing"
    } else {
        "mixed"
    }
}

/// What changed in an item that has no event of its own: its time, state, title, body and labels, as one text.
pub fn github_update_fingerprint(item: &Value, labels: &str) -> String {
    let updated = first_truthy(&[item.at("updatedAt"), item.at("updated_at"), &Value::String(String::new())]).clone();
    let blank = Value::String(String::new());
    let or_blank = |value: &Value| if truthy(value) { value.clone() } else { blank.clone() };
    js::stringify(&json!([
        if truthy(&updated) { updated } else { blank.clone() },
        or_empty(item.at("state")).to_lowercase(),
        or_blank(item.at("title")),
        or_blank(item.at("body")),
        labels
    ]))
}

/// One event to fire: its name, the item it is about and the facts about it.
#[derive(Clone, Debug, PartialEq)]
pub struct Emission {
    pub event: String,
    pub item: Value,
    pub opts: Value,
}

/// Which names of events a trigger wants: the legacy names it was saved with, or the canonical ones.
struct Wants {
    use_legacy: bool,
    all: bool,
    legacy: Vec<String>,
    canonical: Vec<String>,
}

impl Wants {
    fn of(config: &Value) -> Self {
        let legacy: Vec<String> = config.list("_legacyEvents").iter().map(|event| js::string(event).to_lowercase()).collect();
        let info: Events = normalize_github_events(config.at("events"));
        let explicit_canonical = config.at("events").as_array().is_some_and(|events| !events.is_empty()) && legacy.is_empty();
        let use_legacy = !legacy.is_empty() || (!explicit_canonical && config.at("_legacyRepoOnly").as_bool() == Some(true));
        Self { use_legacy, all: !info.explicit, legacy, canonical: info.canonical }
    }

    fn legacy(&self, event: &str) -> bool {
        self.use_legacy && (self.all || self.legacy.iter().any(|known| known == event))
    }

    fn canonical(&self, event: &str) -> bool {
        !self.use_legacy && (self.all || self.canonical.iter().any(|known| known == event))
    }
}

fn lowers(items: &[String]) -> Vec<Value> {
    items.iter().map(|item| Value::String(item.to_lowercase())).collect()
}

fn reviewer_set(pr: &Value) -> Vec<String> {
    let requests = if pr.at("reviewRequests").is_array() { pr.at("reviewRequests") } else { pr.at("requested_reviewers") };
    let mut out: Vec<String> = Vec::new();
    for request in requests.as_array().into_iter().flatten() {
        let name = or_empty(first_truthy(&[request.at("login"), request.at("name"), request])).to_lowercase();
        if !name.is_empty() && !out.contains(&name) {
            out.push(name);
        }
    }
    out
}

fn extended(base: &Value, extra: &[(&str, Value)]) -> Value {
    let mut map = base.as_object().cloned().unwrap_or_default();
    for (key, value) in extra {
        map.insert((*key).to_owned(), value.clone());
    }
    Value::Object(map)
}

fn is_merged(pr: &Value) -> bool {
    truthy(pr.at("merged")) || truthy(pr.at("mergedAt")) || truthy(pr.at("merged_at")) || or_empty(pr.at("state")).to_lowercase() == "merged"
}

fn contains_all(have: &Value, name: &str) -> bool {
    have.as_array().is_some_and(|items| items.iter().any(|item| item.as_str() == Some(name)))
}

/// Compares what a poll found with what the last one saw (nothing: the first poll, which only learns, unless `fireInitial`), and
/// says which events to fire. Gives the new cursor too.
pub fn diff_batch(config: &Value, batch: &Batch, cursor: Option<Cursor>, now: i64) -> (Cursor, Vec<Emission>) {
    let wants = Wants::of(config);
    let bot_handles = trigger_handles(config);
    let user_handles = if batch.viewer_login.is_empty() { Vec::new() } else { parse_mention_handles(&Value::String(batch.viewer_login.clone()), "") };
    let mut combined = bot_handles.clone();
    for handle in &user_handles {
        if !combined.contains(handle) {
            combined.push(handle.clone());
        }
    }
    let handle_values = |handles: &[String]| handles.iter().map(|handle| Value::String(handle.clone())).collect::<Vec<_>>();
    let (user_values, bot_values, combined_values) = (handle_values(&user_handles), handle_values(&bot_handles), handle_values(&combined));
    let check_user = |text: &Value| if wants.legacy("user_mentioned") && !user_values.is_empty() { find_mention_in_text(text, &user_values) } else { None };
    let check_bot = |text: &Value| if wants.legacy("bot_mentioned") && !bot_values.is_empty() { find_mention_in_text(text, &bot_values) } else { None };
    let check_canonical =
        |text: &Value| if wants.canonical("mention") && !combined_values.is_empty() { find_mention_in_text(text, &combined_values) } else { None };
    let mut emitted: Vec<Emission> = Vec::new();
    let mut emit = |event: &str, item: &Value, opts: Value| emitted.push(Emission { event: event.to_owned(), item: item.clone(), opts });
    let fire_initial = truthy(config.at("fireInitial"));
    let flag = |matched: &Option<String>| Value::Bool(matched.is_some());

    let seeded = cursor.is_none();
    let mut cursor = cursor.unwrap_or_else(|| Cursor { initialized: true, ..Cursor::default() });
    cursor.last_poll_at = now as f64;

    // Pull requests.
    for pr in &batch.prs {
        let ci = summarize_ci_rollup(pr.at("statusCheckRollup"));
        let fail = extract_failing_check_conclusion(pr.at("statusCheckRollup"));
        let review = or_empty(first_truthy(&[pr.at("reviewDecision"), &Value::String("NONE".into())])).to_lowercase();
        let labels_list = normalize_label_list(pr.at("labels"));
        let labels_str = labels_list.join(", ");
        let assignees_list = normalize_assignee_list(pr.at("assignees"));
        let reviewers = reviewer_set(pr);
        let merged = is_merged(pr);
        let fp = github_update_fingerprint(pr, &labels_str);
        let text = Value::String(format!("{}\n{}", or_empty(pr.at("title")), or_empty(pr.at("body"))));
        let (user_match, bot_match, canon_match) = (check_user(&text), check_bot(&text), check_canonical(&text));
        let number = crate::ledger::item_key(pr.get("number"));
        let seed = |entry: &mut Map| {
            entry.insert("review".into(), review.clone().into());
            entry.insert("ci".into(), ci.into());
            entry.insert("failConclusion".into(), fail.clone().into());
            entry.insert("fp".into(), fp.clone().into());
            entry.insert("merged".into(), merged.into());
            entry.insert("labels".into(), Value::Array(lowers(&labels_list)));
            entry.insert("assignees".into(), Value::Array(lowers(&assignees_list)));
            entry.insert("reviewers".into(), json!(reviewers));
            entry.insert("userMentioned".into(), flag(&user_match));
            entry.insert("botMentioned".into(), flag(&bot_match));
            entry.insert("canonicalMentioned".into(), flag(&canon_match));
        };
        if seeded {
            let mut entry = Map::new();
            seed(&mut entry);
            cursor.prs.insert(number, entry);
            if fire_initial {
                let opts =
                    json!({"itemType": "pr", "pullRequest": true, "review": review, "ci": ci, "labelsList": labels_list, "assigneesList": assignees_list});
                if wants.legacy("pr_opened") {
                    emit("pr_opened", pr, opts.clone());
                } else if wants.canonical("pr.opened") {
                    emit("pr.opened", pr, opts.clone());
                }
                for (matched, event) in [(&user_match, "user_mentioned"), (&bot_match, "bot_mentioned"), (&canon_match, "mention")] {
                    if let Some(mention) = matched {
                        emit(event, pr, extended(&opts, &[("mention", mention.clone().into())]));
                    }
                }
            }
            continue;
        }
        let common = json!({
            "itemType": "pr", "pullRequest": true, "review": review, "ci": ci,
            "checkConclusion": if fail.is_empty() { ci.to_owned() } else { fail.clone() },
            "labelsList": labels_list, "assigneesList": assignees_list, "merged": merged,
        });
        if !cursor.prs.contains_key(&number) {
            let mut entry = Map::new();
            seed(&mut entry);
            cursor.prs.insert(number, entry);
            if wants.legacy("pr_opened") {
                emit("pr_opened", pr, common.clone());
            } else if wants.canonical("pr.opened") {
                emit("pr.opened", pr, common.clone());
            }
            if wants.canonical("assigned") && !assignees_list.is_empty() {
                emit("assigned", pr, common.clone());
            }
            if wants.canonical("pr.reviewRequested") && !reviewers.is_empty() {
                emit("pr.reviewRequested", pr, common.clone());
            }
            for (matched, event) in [(&user_match, "user_mentioned"), (&bot_match, "bot_mentioned"), (&canon_match, "mention")] {
                if let Some(mention) = matched {
                    emit(event, pr, extended(&common, &[("mention", mention.clone().into())]));
                }
            }
            continue;
        }
        let Some(prev) = cursor.prs.get_mut(&number) else { continue };
        if prev.at("review").as_str() != Some(review.as_str()) {
            prev.insert("review".into(), review.clone().into());
            if wants.legacy("pr_review") {
                emit("pr_review", pr, common.clone());
            } else if wants.canonical("pr.reviewSubmitted") {
                emit("pr.reviewSubmitted", pr, common.clone());
            }
        }
        if prev.at("ci").as_str() != Some(ci) || prev.at("failConclusion").as_str() != Some(fail.as_str()) {
            prev.insert("ci".into(), ci.into());
            prev.insert("failConclusion".into(), fail.clone().into());
            if wants.legacy("ci_status") {
                emit("ci_status", pr, common.clone());
            } else if wants.canonical("pr.checksFailed") && (!fail.is_empty() || ci == "failing") {
                emit(
                    "pr.checksFailed",
                    pr,
                    extended(&common, &[("checkConclusion", if fail.is_empty() { "failure".to_owned() } else { fail.clone() }.into())]),
                );
            }
        }
        if !prev.truthy("merged") && merged {
            prev.insert("merged".into(), true.into());
            if wants.canonical("pr.merged") {
                emit("pr.merged", pr, extended(&common, &[("state", "merged".into()), ("merged", true.into())]));
            }
        }
        let known_reviewers = prev.get("reviewers").cloned().unwrap_or(Value::Null);
        if reviewers.iter().any(|reviewer| !contains_all(&known_reviewers, reviewer)) {
            prev.insert("reviewers".into(), json!(reviewers));
            if wants.canonical("pr.reviewRequested") {
                emit("pr.reviewRequested", pr, common.clone());
            }
        }
        let known_assignees = prev.get("assignees").cloned().unwrap_or(Value::Null);
        if assignees_list.iter().any(|assignee| !contains_all(&known_assignees, &assignee.to_lowercase())) {
            prev.insert("assignees".into(), Value::Array(lowers(&assignees_list)));
            if wants.canonical("assigned") {
                emit("assigned", pr, common.clone());
            }
        }
        if prev.at("fp").as_str() != Some(fp.as_str()) {
            prev.insert("fp".into(), fp.clone().into());
            if wants.legacy("pr_updated") {
                emit("pr_updated", pr, common.clone());
            } else if wants.canonical("pr.updated") {
                emit("pr.updated", pr, common.clone());
            }
        }
        for (matched, event, key) in
            [(&user_match, "user_mentioned", "userMentioned"), (&bot_match, "bot_mentioned", "botMentioned"), (&canon_match, "mention", "canonicalMentioned")]
        {
            match matched {
                Some(mention) if !prev.truthy(key) => {
                    prev.insert(key.into(), true.into());
                    emit(event, pr, extended(&common, &[("mention", mention.clone().into())]));
                }
                None => {
                    prev.insert(key.into(), false.into());
                }
                Some(_) => {}
            }
        }
    }

    // Issues.
    for issue in &batch.issues {
        let labels_list = normalize_label_list(issue.at("labels"));
        let labels_str = labels_list.join(", ");
        let assignees_list = normalize_assignee_list(issue.at("assignees"));
        let state = or_empty(first_truthy(&[issue.at("state"), &Value::String("open".into())])).to_lowercase();
        let fp = github_update_fingerprint(issue, &labels_str);
        let text = Value::String(format!("{}\n{}", or_empty(issue.at("title")), or_empty(issue.at("body"))));
        let (user_match, bot_match, canon_match) = (check_user(&text), check_bot(&text), check_canonical(&text));
        let number = crate::ledger::item_key(issue.get("number"));
        let seed = |entry: &mut Map| {
            entry.insert("fp".into(), fp.clone().into());
            entry.insert("state".into(), state.clone().into());
            entry.insert("labels".into(), Value::Array(lowers(&labels_list)));
            entry.insert("assignees".into(), Value::Array(lowers(&assignees_list)));
            entry.insert("userMentioned".into(), flag(&user_match));
            entry.insert("botMentioned".into(), flag(&bot_match));
            entry.insert("canonicalMentioned".into(), flag(&canon_match));
        };
        if seeded {
            let mut entry = Map::new();
            seed(&mut entry);
            cursor.issues.insert(number, entry);
            if fire_initial {
                let opts = json!({"itemType": "issue", "pullRequest": false, "labelsList": labels_list, "assigneesList": assignees_list});
                if wants.legacy("issue_opened") {
                    emit("issue_opened", issue, opts.clone());
                } else if wants.canonical("issue.opened") {
                    emit("issue.opened", issue, opts.clone());
                }
                for (matched, event) in [(&user_match, "user_mentioned"), (&bot_match, "bot_mentioned"), (&canon_match, "mention")] {
                    if let Some(mention) = matched {
                        emit(event, issue, extended(&opts, &[("mention", mention.clone().into())]));
                    }
                }
            }
            continue;
        }
        let common = json!({"itemType": "issue", "pullRequest": false, "labelsList": labels_list, "assigneesList": assignees_list, "state": state});
        if !cursor.issues.contains_key(&number) {
            let mut entry = Map::new();
            seed(&mut entry);
            cursor.issues.insert(number, entry);
            if wants.legacy("issue_opened") {
                emit("issue_opened", issue, common.clone());
            } else if wants.canonical("issue.opened") {
                emit("issue.opened", issue, common.clone());
            }
            if wants.canonical("assigned") && !assignees_list.is_empty() {
                emit("assigned", issue, common.clone());
            }
            for (matched, event) in [(&user_match, "user_mentioned"), (&bot_match, "bot_mentioned"), (&canon_match, "mention")] {
                if let Some(mention) = matched {
                    emit(event, issue, extended(&common, &[("mention", mention.clone().into())]));
                }
            }
            continue;
        }
        let Some(prev) = cursor.issues.get_mut(&number) else { continue };
        if prev.at("state").as_str() != Some("closed") && state == "closed" && wants.canonical("issue.closed") {
            emit("issue.closed", issue, common.clone());
        }
        prev.insert("state".into(), state.clone().into());
        let known_labels = prev.get("labels").cloned().unwrap_or(Value::Null);
        let added: Vec<&String> = labels_list.iter().filter(|label| !contains_all(&known_labels, &label.to_lowercase())).collect();
        if !added.is_empty() {
            prev.insert("labels".into(), Value::Array(lowers(&labels_list)));
            if wants.canonical("issue.labeled") {
                for label in added {
                    emit("issue.labeled", issue, extended(&common, &[("addedLabel", label.clone().into())]));
                }
            }
        }
        let known_assignees = prev.get("assignees").cloned().unwrap_or(Value::Null);
        if assignees_list.iter().any(|assignee| !contains_all(&known_assignees, &assignee.to_lowercase())) {
            prev.insert("assignees".into(), Value::Array(lowers(&assignees_list)));
            if wants.canonical("assigned") {
                emit("assigned", issue, common.clone());
            }
        }
        if prev.at("fp").as_str() != Some(fp.as_str()) {
            prev.insert("fp".into(), fp.clone().into());
            if wants.legacy("issue_updated") {
                emit("issue_updated", issue, common.clone());
            }
        }
        for (matched, event, key) in
            [(&user_match, "user_mentioned", "userMentioned"), (&bot_match, "bot_mentioned", "botMentioned"), (&canon_match, "mention", "canonicalMentioned")]
        {
            match matched {
                Some(mention) if !prev.truthy(key) => {
                    prev.insert(key.into(), true.into());
                    emit(event, issue, extended(&common, &[("mention", mention.clone().into())]));
                }
                None => {
                    prev.insert(key.into(), false.into());
                }
                Some(_) => {}
            }
        }
    }

    // Issue and pull request comments.
    for comment in &batch.comments {
        let id = nullish_empty(first(&[comment.at("id"), comment.at("url")]));
        if id.is_empty() {
            continue;
        }
        let labels_list = normalize_label_list(comment.at("labels"));
        let labels_str = labels_list.join(", ");
        let fp = github_update_fingerprint(comment, &labels_str);
        let body = if truthy(comment.at("body")) { comment.at("body").clone() } else { Value::String(String::new()) };
        let (user_match, bot_match, canon_match) = (check_user(&body), check_bot(&body), check_canonical(&body));
        let common = json!({"itemType": "comment", "labelsList": labels_list});
        let seed = |entry: &mut Map| {
            entry.insert("fp".into(), fp.clone().into());
            entry.insert("userMentioned".into(), flag(&user_match));
            entry.insert("botMentioned".into(), flag(&bot_match));
            entry.insert("canonicalMentioned".into(), flag(&canon_match));
        };
        if seeded {
            let mut entry = Map::new();
            seed(&mut entry);
            cursor.comments.insert(id, entry);
            if fire_initial {
                if wants.legacy("issue_comment") {
                    emit("issue_comment", comment, common.clone());
                } else if wants.canonical("comment") {
                    emit("comment", comment, common.clone());
                }
                for (matched, event) in [(&user_match, "user_mentioned"), (&bot_match, "bot_mentioned"), (&canon_match, "mention")] {
                    if let Some(mention) = matched {
                        emit(event, comment, extended(&common, &[("mention", mention.clone().into())]));
                    }
                }
            }
            continue;
        }
        if !cursor.comments.contains_key(&id) {
            let mut entry = Map::new();
            seed(&mut entry);
            cursor.comments.insert(id, entry);
            if wants.legacy("issue_comment") {
                emit("issue_comment", comment, common.clone());
            } else if wants.canonical("comment") {
                emit("comment", comment, common.clone());
            }
            for (matched, event) in [(&user_match, "user_mentioned"), (&bot_match, "bot_mentioned"), (&canon_match, "mention")] {
                if let Some(mention) = matched {
                    emit(event, comment, extended(&common, &[("mention", mention.clone().into())]));
                }
            }
            continue;
        }
        let Some(prev) = cursor.comments.get_mut(&id) else { continue };
        if prev.at("fp").as_str() != Some(fp.as_str()) {
            prev.insert("fp".into(), fp.clone().into());
        }
        for (matched, event, key) in
            [(&user_match, "user_mentioned", "userMentioned"), (&bot_match, "bot_mentioned", "botMentioned"), (&canon_match, "mention", "canonicalMentioned")]
        {
            match matched {
                Some(mention) if !prev.truthy(key) => {
                    prev.insert(key.into(), true.into());
                    emit(event, comment, extended(&common, &[("mention", mention.clone().into())]));
                }
                None => {
                    prev.insert(key.into(), false.into());
                }
                Some(_) => {}
            }
        }
    }
    (cursor, emitted)
}
