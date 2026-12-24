//! GitHub trigger events: names, the repositories and filters of a trigger, and the payload an event
//! carries (desktop/desktop/workflow-github-events.mjs).

use bk_base::{Json, JsonMut, Map, Value, js, json, json::truthy};

use crate::{
    jsx::{first, first_truthy, nullish_empty, num, number_or_zero, or_empty},
    mention::{clean_handle, find_mention_in_text, is_handle, parse_mention_handles},
};

pub const WORKFLOW_GITHUB_EVENTS: [&str; 12] = crate::mention::GITHUB_EVENT_KINDS;
pub const WORKFLOW_GITHUB_REPOS_LIMIT: usize = 100;
pub const WORKFLOW_GITHUB_FILTERS: [&str; 4] = ["notBot", "firstTime", "title", "branch"];

/// What a legacy event name stands for.
pub fn legacy_event_map(name: &str) -> Option<&'static [&'static str]> {
    Some(match name {
        "pr_opened" => &["pr.opened"],
        "pr_updated" => &["pr.updated", "pr.merged"],
        "pr_review" => &["pr.reviewSubmitted"],
        "ci_status" => &["pr.checksFailed"],
        "issue_opened" => &["issue.opened"],
        "issue_updated" => &["issue.closed", "issue.labeled"],
        "issue_comment" => &["comment"],
        "user_mentioned" | "bot_mentioned" => &["mention"],
        _ => return None,
    })
}

const FAILING_CHECK_CONCLUSIONS: [&str; 4] = ["failure", "timed_out", "action_required", "startup_failure"];

pattern!(REPO, r"^[0-9A-Za-z_.-]+/[0-9A-Za-z_.-]+$");

/// `/^[\w.-]+\/[\w.-]+$/`.
pub fn is_repo(text: &str) -> bool {
    REPO.is_match(text)
}

fn split_lines_commas(text: &str) -> Vec<String> {
    text.split(['\n', ',']).map(str::to_owned).collect()
}

/// A text with something in it besides white space.
fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !js::trim(text).is_empty())
}

/// `String(value ?? "")`.
fn text_of(value: &Value) -> String {
    nullish_empty(value)
}

/// A trigger's `repos`, `repositories` and `repo`, as a list of valid `owner/repo` texts without repeats (any case), at most 100.
pub fn normalize_github_repos(config: &Value) -> Vec<String> {
    let mut candidates: Vec<Value> = Vec::new();
    for key in ["repos", "repositories"] {
        match config.at(key) {
            Value::Array(items) => candidates.extend(items.iter().cloned()),
            value => {
                if let Some(text) = filled(value) {
                    candidates.extend(split_lines_commas(text).into_iter().map(Value::String));
                }
            }
        }
    }
    if let Some(text) = filled(config.at("repo")) {
        candidates.extend(split_lines_commas(text).into_iter().map(Value::String));
    }
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for raw in candidates {
        let cleaned = js::trim(&text_of(&raw)).trim_matches('/').to_owned();
        if cleaned.is_empty() || !is_repo(&cleaned) {
            continue;
        }
        let key = cleaned.to_lowercase();
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        out.push(cleaned);
        if out.len() >= WORKFLOW_GITHUB_REPOS_LIMIT {
            break;
        }
    }
    out
}

/// One canonical or legacy event name as canonical names; none when it is not one.
pub fn map_github_event_name(raw: &Value) -> Vec<String> {
    let text = text_of(raw);
    let name = js::trim(&text);
    if name.is_empty() {
        return Vec::new();
    }
    let low = name.to_lowercase();
    if let Some(canonical) = WORKFLOW_GITHUB_EVENTS.iter().find(|event| event.to_lowercase() == low) {
        return vec![(*canonical).to_owned()];
    }
    legacy_event_map(&low).map_or_else(Vec::new, |mapped| mapped.iter().map(|name| (*name).to_owned()).collect())
}

/// A trigger's events as canonical names, and the legacy names it was saved with.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Events {
    pub canonical: Vec<String>,
    pub legacy: Vec<String>,
    pub explicit: bool,
}

impl Events {
    pub fn to_value(&self) -> Value {
        json!({"canonical": self.canonical, "legacy": self.legacy, "explicit": self.explicit})
    }
}

pub fn normalize_github_events(raw: &Value) -> Events {
    let list: Vec<String> = match raw {
        Value::Array(items) => items.iter().map(|item| js::trim(&text_of(item)).to_owned()).filter(|item| !item.is_empty()).collect(),
        Value::String(text) if !js::trim(text).is_empty() => text.split(',').map(|part| js::trim(part).to_owned()).filter(|part| !part.is_empty()).collect(),
        _ => Vec::new(),
    };
    if list.is_empty() {
        return Events::default();
    }
    let mut events = Events { explicit: true, ..Events::default() };
    for raw in &list {
        let low = raw.to_lowercase();
        if legacy_event_map(&low).is_some() && !events.legacy.contains(&low) {
            events.legacy.push(low);
        }
        for mapped in map_github_event_name(&Value::String(raw.clone())) {
            if !events.canonical.contains(&mapped) {
                events.canonical.push(mapped);
            }
        }
    }
    events
}

fn normalize_names(raw: &Value, pick: &str, strip_at: bool) -> Vec<String> {
    let items: Vec<String> = match raw {
        Value::Array(items) => items.iter().map(|item| if let Some(text) = item.as_str() { text.to_owned() } else { text_of(item.at(pick)) }).collect(),
        value => filled(value).map(split_lines_commas).unwrap_or_default(),
    };
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for item in items {
        let mut text = js::trim(&item);
        if strip_at {
            text = text.strip_prefix('@').unwrap_or(text);
        }
        if text.is_empty() {
            continue;
        }
        let key = text.to_lowercase();
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        out.push(text.to_owned());
    }
    out
}

/// A label list (names, objects with a name, or one text) without empty or repeated labels.
pub fn normalize_label_list(raw: &Value) -> Vec<String> {
    normalize_names(raw, "name", false)
}

/// An assignee list (logins, objects with a login, or one text) without a leading `@`, empty or repeated names.
pub fn normalize_assignee_list(raw: &Value) -> Vec<String> {
    normalize_names(raw, "login", true)
}

/// A saved trigger's config, brought up to date: `repos`, canonical `events`, `labels`, filters and mention handles.
pub fn normalize_github_trigger_config(raw: &Value) -> Value {
    if raw.is_array() {
        return raw.clone();
    }
    let mut cfg = if raw.is_object() { raw.clone() } else { Value::Object(Map::new()) };
    if raw.is_object() && !raw.at("repos").is_array() && !raw.at("repositories").is_array() && filled(raw.at("repo")).is_some() {
        cfg.put("_legacyRepoOnly", true);
    }
    let repos = normalize_github_repos(&cfg);
    if let Some(first) = repos.first() {
        cfg.put("repos", json!(repos));
        cfg.put("repo", first.clone());
    } else if cfg.at("repos").is_array() {
        cfg.put("repos", json!([]));
    }

    let events = normalize_github_events(cfg.at("events"));
    if events.explicit {
        // Legacy names stay, so a poll emits the names a saved workflow expects; `events` holds the canonical ones.
        if !events.legacy.is_empty() && !cfg.at("_legacyEvents").is_array() {
            cfg.put("_legacyEvents", json!(events.legacy));
        }
        if !events.canonical.is_empty() {
            cfg.put("events", json!(events.canonical));
        }
    }
    if cfg.has("labels") {
        let labels = normalize_label_list(cfg.at("labels"));
        cfg.put("labels", json!(labels));
    }
    let filters: Option<Vec<String>> = cfg.at("filters").as_array().map(|items| items.iter().map(|item| js::trim(&js::string(item)).to_owned()).collect());
    if !cfg.has("notBot") {
        cfg.put("notBot", filters.as_ref().is_none_or(|set| set.iter().any(|filter| filter == "notBot")));
    } else {
        let now = truthy(cfg.at("notBot"));
        cfg.put("notBot", now);
    }
    if !cfg.has("firstTime") && filters.is_some() {
        let on = filters.as_ref().is_some_and(|set| set.iter().any(|filter| filter == "firstTime"));
        cfg.put("firstTime", on);
    } else if cfg.has("firstTime") {
        let now = truthy(cfg.at("firstTime"));
        cfg.put("firstTime", now);
    }
    if !cfg.has("titleContains") && cfg.at("titleText").is_string() {
        let text = js::trim(cfg.at("titleText").as_str().unwrap_or_default()).to_owned();
        cfg.put("titleContains", text);
    } else if let Some(text) = cfg.at("titleContains").as_str() {
        let text = js::trim(text).to_owned();
        cfg.put("titleContains", text);
    }
    if let Some(text) = cfg.at("baseBranch").as_str() {
        let text = js::trim(text).to_owned();
        cfg.put("baseBranch", text);
    }
    // The handle `@botkins-bot` was renamed `@botkins-agent`.
    if let Some(text) = filled(cfg.at("mentionHandle")) {
        let text = replace_botkins_bot(text);
        cfg.put("mentionHandle", text);
    }
    if let Some(handles) = cfg.at("mentionHandles").as_array() {
        let mut out: Vec<String> = Vec::new();
        for handle in handles {
            let mut cleaned = clean_handle(&text_of(handle));
            if cleaned == "botkins-bot" {
                cleaned = "botkins-agent".into();
            }
            if is_handle(&cleaned) && !out.contains(&cleaned) {
                out.push(cleaned);
            }
        }
        cfg.put("mentionHandles", json!(out));
    }
    cfg
}

pattern!(BOTKINS_BOT, r"@?botkins-bot(?-u:\b)");

/// `text.replace(/@?botkins-bot\b/gi, "@botkins-agent")`.
pub fn replace_botkins_bot(text: &str) -> String {
    // Letters of either case alike, for ASCII only, as the flag does: byte offsets stay the same.
    let lowered = text.to_ascii_lowercase();
    let mut out = String::new();
    let mut at = 0;
    for found in BOTKINS_BOT.find_iter(&lowered) {
        out.push_str(&text[at..found.start()]);
        out.push_str("@botkins-agent");
        at = found.end();
    }
    out.push_str(&text[at..]);
    out
}

/// Whether a GitHub user (an object with a login and type) or a login looks like a bot.
pub fn is_github_bot_actor(user_or_login: &Value, explicit_type: &Value) -> bool {
    if truthy(explicit_type) && js::string(explicit_type).to_lowercase() == "bot" {
        return true;
    }
    if user_or_login.is_object() || user_or_login.is_array() {
        if or_empty(user_or_login.at("type")).to_lowercase() == "bot" {
            return true;
        }
        return or_empty(user_or_login.at("login")).to_lowercase().ends_with("[bot]");
    }
    js::trim(&or_empty(user_or_login)).to_lowercase().ends_with("[bot]")
}

/// `mapGithubEventName(event)[0] || event`, as text.
fn canonical_event(event: &Value) -> String {
    map_github_event_name(event).into_iter().next().unwrap_or_else(|| or_empty(event))
}

/// Why an event doesn't pass a trigger's filters, or nothing when it does. `meta` may carry `sender`, `author`, `senderType`, `authorType`.
pub fn evaluate_github_trigger_filters(config: &Value, event: &Value, meta: &Value) -> Option<String> {
    let cfg = normalize_github_trigger_config(config);
    let repos = normalize_github_repos(&cfg);
    if !repos.is_empty() {
        let event_repo = js::trim(&or_empty(first_truthy(&[event.at("repository"), event.at("repo")]))).to_lowercase();
        if event_repo.is_empty() || !repos.iter().any(|repo| repo.to_lowercase() == event_repo) {
            return Some("repo".into());
        }
    }
    let events = normalize_github_events(cfg.at("events"));
    if events.explicit && !events.canonical.is_empty() {
        let incoming = map_github_event_name(event.at("event"));
        if !incoming.iter().any(|name| events.canonical.contains(name)) {
            return Some("event".into());
        }
    }
    if !cfg.no("notBot") {
        let sender_bot = is_github_bot_actor(first(&[meta.at("sender"), event.at("sender")]), meta.at("senderType"));
        let author_bot = is_github_bot_actor(first(&[meta.at("author"), event.at("author")]), meta.at("authorType"));
        if sender_bot || author_bot {
            return Some("notBot".into());
        }
    }
    if cfg.truthy("firstTime") {
        let association = or_empty(event.at("author_association")).to_uppercase();
        if association != "FIRST_TIMER" && association != "FIRST_TIME_CONTRIBUTOR" {
            return Some("firstTime".into());
        }
    }
    let wanted = normalize_label_list(cfg.at("labels"));
    if !wanted.is_empty() {
        let wanted_low: Vec<String> = wanted.iter().map(|label| label.to_lowercase()).collect();
        if canonical_event(event.at("event")) == "issue.labeled" {
            let added = js::trim(&or_empty(event.at("added_label"))).to_lowercase();
            if added.is_empty() || !wanted_low.contains(&added) {
                return Some("labels".into());
            }
        } else if !normalize_label_list(event.at("labels")).iter().any(|label| wanted_low.contains(&label.to_lowercase())) {
            return Some("labels".into());
        }
    }
    let filters = cfg.at("filters").as_array();
    let listed = |name: &str| filters.is_some_and(|list| list.iter().any(|filter| filter.as_str() == Some(name)));
    let needle = js::trim(&or_empty(first_truthy(&[cfg.at("titleContains"), cfg.at("titleText")]))).to_owned();
    if !needle.is_empty()
        && (filters.is_none() || listed("title") || truthy(cfg.at("titleContains")))
        && !or_empty(event.at("title")).to_lowercase().contains(&needle.to_lowercase())
    {
        return Some("title".into());
    }
    let base = js::trim(&or_empty(cfg.at("baseBranch"))).to_owned();
    if !base.is_empty() && (filters.is_none() || listed("branch") || truthy(cfg.at("baseBranch"))) {
        let is_pr = truthy(event.at("pull_request")) || canonical_event(event.at("event")).starts_with("pr.");
        if is_pr && or_empty(event.at("base_branch")) != base {
            return Some("baseBranch".into());
        }
    }
    let head_filter = js::trim(&or_empty(cfg.at("branch"))).to_lowercase();
    if !head_filter.is_empty() && (truthy(event.at("pull_request")) || event.at("item_type").as_str() == Some("pr")) {
        let head = or_empty(first_truthy(&[event.at("head_branch"), event.at("branch")])).to_lowercase();
        if !head.contains(&head_filter) {
            return Some("branch".into());
        }
    }
    let author_filter = js::trim(&or_empty(cfg.at("author"))).to_lowercase();
    if !author_filter.is_empty() && or_empty(event.at("author")).to_lowercase() != author_filter {
        return Some("author".into());
    }
    None
}

/// The filters' answer as a value: `{ pass: true }` or `{ pass: false, reason }`.
pub fn filters_value(reason: Option<String>) -> Value {
    match reason {
        None => json!({"pass": true}),
        Some(reason) => json!({"pass": false, "reason": reason}),
    }
}

/// The canonical payload of a GitHub trigger event: 24 typed fields and four aliases old templates use.
pub fn build_github_trigger_payload(repo: &str, event: &str, item: &Value, opts: &Value) -> Value {
    let labels = match opts.at("labelsList") {
        list if list.is_array() => normalize_label_list(list),
        _ => normalize_label_list(first(&[opts.at("labels"), item.at("labels")])),
    };
    let assignees = match opts.at("assigneesList") {
        list if list.is_array() => normalize_assignee_list(list),
        _ => normalize_assignee_list(first(&[opts.at("assignees"), item.at("assignees")])),
    };
    let empty = Value::String(String::new());
    let author: Value = if opts.at("author").is_string() {
        opts.at("author").clone()
    } else if item.at("author").is_string() {
        item.at("author").clone()
    } else {
        first_truthy(&[item.at("author").at("login"), item.at("user").at("login"), &empty]).clone()
    };
    let sender: Value = if opts.at("sender").is_string() {
        opts.at("sender").clone()
    } else if item.at("sender").is_string() {
        item.at("sender").clone()
    } else {
        first_truthy(&[item.at("sender").at("login"), &author]).clone()
    };
    let pull_request = match opts.at("pullRequest").as_bool() {
        Some(flag) => flag,
        None => {
            opts.at("itemType").as_str() == Some("pr")
                || truthy(first_truthy(&[item.at("pull_request"), item.at("headRefName"), item.at("baseRefName"), item.at("base").at("ref")]))
        }
    };
    let head_branch = first(&[opts.at("headBranch"), item.at("headRefName"), item.at("head").at("ref"), item.at("branch"), &empty]).clone();
    let base_branch = first(&[opts.at("baseBranch"), item.at("baseRefName"), item.at("base").at("ref"), &empty]).clone();
    let head_sha = first(&[opts.at("headSha"), item.at("headRefOid"), item.at("head").at("sha"), &empty]).clone();
    let open = Value::String("open".into());
    let state = text_of(first(&[opts.at("state"), item.at("state"), &open])).to_lowercase();
    let merged = match opts.at("merged").as_bool() {
        Some(flag) => flag,
        None => truthy(first_truthy(&[item.at("merged"), item.at("mergedAt"), item.at("merged_at"), &Value::Bool(state == "merged")])),
    };
    let review_state =
        text_of(first(&[opts.at("reviewState"), opts.at("review"), item.at("reviewDecision"), item.at("review").at("state"), &empty])).to_lowercase();
    let review_body = text_of(first(&[opts.at("reviewBody"), item.at("review").at("body"), &empty]));
    let is_comment = opts.at("itemType").as_str() == Some("comment") || event == "comment" || event == "issue_comment";
    let comment_body_default = if is_comment { Value::String(or_empty(item.at("body"))) } else { empty.clone() };
    let comment_body = text_of(first(&[opts.at("commentBody"), &comment_body_default]));
    let comment_url_default = if is_comment { Value::String(or_empty(first_truthy(&[item.at("url"), item.at("html_url")]))) } else { empty.clone() };
    let comment_url = text_of(first(&[opts.at("commentUrl"), &comment_url_default]));
    let check_conclusion = text_of(first(&[opts.at("checkConclusion"), opts.at("ci"), &empty])).to_lowercase();
    let association = text_of(first(&[opts.at("authorAssociation"), item.at("authorAssociation"), item.at("author_association"), &empty])).to_uppercase();
    let added_label = text_of(first(&[opts.at("addedLabel"), &empty]));
    let mention = text_of(first(&[opts.at("mention"), &empty]));
    let item_type: Value = if truthy(opts.at("itemType")) {
        opts.at("itemType").clone()
    } else {
        Value::String(
            if is_comment {
                "comment"
            } else if pull_request {
                "pr"
            } else {
                "issue"
            }
            .into(),
        )
    };
    let ci_status = if opts.at("ci").is_null() {
        Value::String(if check_conclusion.is_empty() { "none".into() } else { check_conclusion.clone() })
    } else {
        opts.at("ci").clone()
    };
    let head_text = js::string(&head_branch);

    let mut payload = Map::new();
    let mut put = |key: &str, value: Value| {
        payload.insert(key.to_owned(), value);
    };
    put("event", event.into());
    put("repository", repo.into());
    put("number", num(number_or_zero(item.at("number"))));
    put("pull_request", pull_request.into());
    put("title", or_empty(item.at("title")).into());
    put("body", or_empty(item.at("body")).into());
    put("url", or_empty(first_truthy(&[item.at("url"), item.at("html_url")])).into());
    put("state", state.into());
    put("author", author);
    put("sender", sender);
    put("author_association", association.into());
    put("labels", json!(labels));
    put("added_label", added_label.into());
    put("assignees", json!(assignees));
    put("base_branch", js::string(&base_branch).into());
    put("head_branch", head_text.clone().into());
    put("head_sha", js::string(&head_sha).into());
    put("merged", merged.into());
    put("review_state", review_state.into());
    put("review_body", review_body.into());
    put("comment_body", comment_body.into());
    put("comment_url", comment_url.into());
    put("check_conclusion", check_conclusion.into());
    put("mention", mention.into());
    // Names old saved templates still use.
    put("repo", repo.into());
    put("branch", head_text.into());
    put("ci_status", ci_status);
    put("item_type", item_type);
    Value::Object(payload)
}

/// The first failing conclusion of a check rollup, or "".
pub fn extract_failing_check_conclusion(rollup: &Value) -> String {
    let Some(items) = rollup.as_array() else { return String::new() };
    for item in items {
        let conclusion = or_empty(first_truthy(&[item.at("conclusion"), item.at("state")])).to_lowercase();
        if FAILING_CHECK_CONCLUSIONS.contains(&conclusion.as_str()) {
            return conclusion;
        }
        if conclusion == "error" {
            return "failure".into();
        }
    }
    String::new()
}

/// One event a webhook delivery stands for.
#[derive(Clone, Debug)]
pub struct Candidate {
    pub event: String,
    pub payload: Value,
    pub sender: Value,
    pub author: Value,
    pub object_key: Option<String>,
    pub updated_at: Value,
}

/// The candidate as a value, for goldens.
pub fn candidate_value(candidate: &Candidate) -> Value {
    json!({
        "event": candidate.event,
        "payload": candidate.payload,
        "sender": candidate.sender,
        "author": candidate.author,
        "objectKey": candidate.object_key,
        "updatedAt": candidate.updated_at,
    })
}

fn pairs(list: &[(&str, Value)]) -> Map {
    list.iter().map(|(key, value)| ((*key).to_owned(), value.clone())).collect()
}

/// `` `${prefix}${login.toLowerCase()}` `` for a user that has a login, else null.
fn login_key(prefix: &str, user: &Value) -> Value {
    match user.at("login") {
        login if truthy(login) => Value::String(format!("{prefix}{}", js::string(login).to_lowercase())),
        _ => Value::Null,
    }
}

/// A raw webhook `(event, payload)` as zero or more canonical candidate events. `handles` are the mention handles to look for.
pub fn normalize_raw_github_webhook(raw_event: &str, payload: &Value, handles: &[Value]) -> Vec<Candidate> {
    let repo = or_empty(payload.at("repository").at("full_name"));
    if repo.is_empty() {
        return Vec::new();
    }
    let action = or_empty(payload.at("action")).to_lowercase();
    let sender = if truthy(payload.at("sender")) { payload.at("sender").clone() } else { json!({}) };
    let empty = Value::String(String::new());
    let sender_login = first_truthy(&[sender.at("login"), &empty]).clone();
    let mut out: Vec<Candidate> = Vec::new();

    let mut push = |event: &str, item: &Value, extra: Map| {
        let mut opts = Map::new();
        opts.insert("sender".into(), sender_login.clone());
        opts.extend(extra.clone());
        let object_key = extra.get("objectKey").filter(|key| truthy(key)).map(js::string);
        let updated_at = first_truthy(&[extra.at("updatedAt"), item.at("updated_at"), item.at("updatedAt"), &empty]).clone();
        let author = first_truthy(&[item.at("user"), item.at("author"), &json!({})]).clone();
        let payload = build_github_trigger_payload(&repo, event, item, &Value::Object(opts.clone()));
        out.push(Candidate {
            event: event.to_owned(),
            payload,
            sender: sender.clone(),
            author: author.clone(),
            object_key: object_key.clone(),
            updated_at: updated_at.clone(),
        });
        let default_text = Value::String(format!("{}\n{}", or_empty(item.at("title")), or_empty(item.at("body"))));
        let text = first(&[extra.at("mentionText"), &default_text]);
        if !handles.is_empty()
            && truthy(text)
            && let Some(hit) = find_mention_in_text(text, handles)
        {
            opts.insert("mention".into(), hit.into());
            let payload = build_github_trigger_payload(&repo, "mention", item, &Value::Object(opts));
            out.push(Candidate { event: "mention".into(), payload, sender: sender.clone(), author, object_key, updated_at });
        }
    };

    match raw_event {
        "issues" if truthy(payload.at("issue")) => {
            let issue = payload.at("issue");
            let common = [("pullRequest", Value::Bool(truthy(issue.at("pull_request")))), ("itemType", "issue".into())];
            let with = |more: &[(&str, Value)]| pairs(&[&common[..], more].concat());
            match action.as_str() {
                "opened" => push("issue.opened", issue, with(&[("objectKey", format!("issue:{}", js::string(issue.at("number"))).into())])),
                "closed" => push("issue.closed", issue, with(&[("state", "closed".into()), ("objectKey", "close".into())])),
                "reopened" => push("issue.opened", issue, with(&[("state", "open".into()), ("objectKey", "reopen".into())])),
                "labeled" => {
                    let label = or_empty(payload.at("label").at("name"));
                    let key = if label.is_empty() { Value::Null } else { Value::String(format!("label:{}", label.to_lowercase())) };
                    push("issue.labeled", issue, with(&[("addedLabel", label.into()), ("objectKey", key)]));
                }
                "assigned" => push("assigned", issue, with(&[("objectKey", login_key("assign:", payload.at("assignee")))])),
                _ => {}
            }
        }
        "pull_request" if truthy(payload.at("pull_request")) => {
            let pr = payload.at("pull_request");
            let common = [("pullRequest", Value::Bool(true)), ("itemType", "pr".into())];
            let with = |more: &[(&str, Value)]| pairs(&[&common[..], more].concat());
            match action.as_str() {
                "opened" => push("pr.opened", pr, with(&[("objectKey", format!("pr:{}", js::string(pr.at("number"))).into())])),
                "synchronize" | "edited" => push("pr.updated", pr, with(&[])),
                "review_requested" => push("pr.reviewRequested", pr, with(&[("objectKey", login_key("reviewer:", payload.at("requested_reviewer")))])),
                "assigned" => push("assigned", pr, with(&[("objectKey", login_key("assign:", payload.at("assignee")))])),
                "closed" if pr.at("merged") == &Value::Bool(true) => {
                    push("pr.merged", pr, with(&[("merged", true.into()), ("state", "merged".into()), ("objectKey", "close".into())]));
                }
                _ => {}
            }
        }
        "pull_request_review" if truthy(payload.at("pull_request")) && truthy(payload.at("review")) && action == "submitted" => {
            let (pr, review) = (payload.at("pull_request"), payload.at("review"));
            let body = first_truthy(&[review.at("body"), &empty]).clone();
            let by = first_truthy(&[review.at("user").at("login"), pr.at("user").at("login"), &empty]).clone();
            let key = if truthy(review.at("id")) { Value::String(format!("review:{}", js::string(review.at("id")))) } else { Value::Null };
            let at = first_truthy(&[review.at("submitted_at"), pr.at("updated_at"), &empty]).clone();
            push(
                "pr.reviewSubmitted",
                pr,
                pairs(&[
                    ("pullRequest", true.into()),
                    ("itemType", "pr".into()),
                    ("reviewState", or_empty(review.at("state")).to_lowercase().into()),
                    ("reviewBody", body.clone()),
                    ("mentionText", body),
                    ("author", by),
                    ("objectKey", key),
                    ("updatedAt", at),
                ]),
            );
        }
        "issue_comment" if truthy(payload.at("issue")) && truthy(payload.at("comment")) && action == "created" => {
            let (issue, comment) = (payload.at("issue"), payload.at("comment"));
            let body = first_truthy(&[comment.at("body"), &empty]).clone();
            let mut merged = issue.as_object().cloned().unwrap_or_default();
            merged.insert("body".into(), body.clone());
            merged.insert("user".into(), comment.at("user").clone());
            merged.insert("author_association".into(), first(&[comment.at("author_association"), issue.at("author_association")]).clone());
            let key = if truthy(comment.at("id")) { Value::String(format!("comment:{}", js::string(comment.at("id")))) } else { Value::Null };
            let at = first_truthy(&[comment.at("updated_at"), comment.at("created_at"), &empty]).clone();
            push(
                "comment",
                &Value::Object(merged),
                pairs(&[
                    ("pullRequest", Value::Bool(truthy(issue.at("pull_request")))),
                    ("itemType", "comment".into()),
                    ("commentBody", body.clone()),
                    ("commentUrl", first_truthy(&[comment.at("html_url"), &empty]).clone()),
                    ("mentionText", body),
                    ("author", first_truthy(&[comment.at("user").at("login"), &empty]).clone()),
                    ("objectKey", key),
                    ("updatedAt", at),
                ]),
            );
        }
        "check_suite" if truthy(payload.at("check_suite")) => {
            let suite = payload.at("check_suite");
            let conclusion = or_empty(suite.at("conclusion")).to_lowercase();
            if action == "completed" && FAILING_CHECK_CONCLUSIONS.contains(&conclusion.as_str()) {
                for pr in suite.list("pull_requests") {
                    push(
                        "pr.checksFailed",
                        pr,
                        pairs(&[
                            ("pullRequest", true.into()),
                            ("itemType", "pr".into()),
                            ("headBranch", first_truthy(&[pr.at("head").at("ref"), suite.at("head_branch"), &empty]).clone()),
                            ("baseBranch", first_truthy(&[pr.at("base").at("ref"), &empty]).clone()),
                            ("headSha", first_truthy(&[pr.at("head").at("sha"), suite.at("head_sha"), &empty]).clone()),
                            ("checkConclusion", conclusion.clone().into()),
                            ("updatedAt", first_truthy(&[suite.at("updated_at"), &empty]).clone()),
                        ]),
                    );
                }
            }
        }
        _ => {}
    }
    out
}

/// The mention handles a trigger looks for: its `mentionHandles`, else its `mentionHandle`.
pub fn trigger_handles(config: &Value) -> Vec<String> {
    let listed = config.at("mentionHandles").as_array().filter(|list| !list.is_empty());
    match listed {
        Some(list) => parse_mention_handles(&Value::String(list.iter().map(js::string).collect::<Vec<_>>().join(",")), crate::mention::DEFAULT_BOT_MENTION),
        None => parse_mention_handles(config.at("mentionHandle"), crate::mention::DEFAULT_BOT_MENTION),
    }
}

/// A list of handles as the values `find_mention_in_text` takes.
pub fn handle_values(handles: &[String]) -> Vec<Value> {
    handles.iter().map(|handle| Value::String(handle.clone())).collect()
}
