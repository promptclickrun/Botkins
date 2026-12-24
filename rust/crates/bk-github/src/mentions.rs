//! Botkins answering `@botkins-agent` on GitHub: who may ask, the bot that answers, the unattended turn, and the comment it posts back.
//!
//! Follows `handleDelivery`, `checkMentionCollaboratorPermission`, `addEyesReaction`, `postComment` and `runMentionBotTurn` of
//! desktop/desktop/github-agent.mjs.
//!
//! A mention is answered once. The ledger row of the delivery is written first as a claim with a *phase*, and moves on as the work does:
//! `relay` (asking the relay for the team-wide lock), `claimed` (the lock is held; nothing was started), `working` (the turn runs, then the
//! comment is posted). A delivery that comes again finds its row: a claim in `relay` or `claimed` goes on; one in `working` is closed as
//! refused, because the turn may have run and the comment may have been posted, and neither is done twice. JavaScript has no such row, and the
//! relay's lock outlives the stop, so there a stopped mention is never answered; the difference is that here it is closed in the ledger.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, Map, Result, Value, js, json, time};
use bk_core::{BoxFuture, Workspace};
use bk_state::Chat;

use crate::{
    agent::{
        self, AGENT, GITHUB_MENTION_NODE_ID, GITHUB_MENTION_WORKFLOW_ID, MentionPrompt, PERMISSION_TIMEOUT, ensure_github_agent_state,
        find_installation_for_repo, format_github_agent_reply, frame_github_mention_prompt, is_agent_repo, normalize_repo_config, parse_github_bot_mention,
        permission_from_github, permission_without_github, record_delivery_seen,
    },
    feature::GithubFeature,
    jsx::{first_truthy, number_or_zero, or_empty},
    ledger::{self, CLAIMED_AT, CLAIMING, PHASE, claim_rows, clear_claim, find_delivery_row, record_github_delivery},
    output::strip_external_event_frames,
    relay::{Claim, Token},
};

/// The phases of a mention's claim.
const RELAY: &str = "relay";
const CLAIMED: &str = "claimed";
const WORKING: &str = "working";

/// How long the 👀 reaction may take.
const REACTION_TIMEOUT: Duration = Duration::from_secs(10);
/// How long posting the reply may take.
const POST_TIMEOUT: Duration = Duration::from_secs(15);
/// How many mention ids are remembered.
const SEEN_LIMIT: usize = 500;

/// What a mention's turn is asked.
#[derive(Clone, Debug)]
pub struct MentionTurn {
    /// The bot that answers, as the state keeps it.
    pub bot: Value,
    pub prompt: String,
    pub repository: String,
    pub number: i64,
    pub mention_id: String,
}

/// What a mention's turn gave.
#[derive(Clone, Debug)]
pub struct TurnReply {
    pub reply: String,
    pub chat_id: String,
    pub run_id: String,
}

/// Runs the turn of a mention. The default is the host's engine; a test puts in its own.
pub trait MentionRunner: Send + Sync {
    fn run(&self, ws: &Arc<Workspace>, turn: MentionTurn) -> BoxFuture<Result<TurnReply>>;
}

/// The host's engine: a chat of its own for the mention, an unattended turn, and the last reply of that turn.
pub struct EngineRunner;

impl MentionRunner for EngineRunner {
    fn run(&self, ws: &Arc<Workspace>, turn: MentionTurn) -> BoxFuture<Result<TurnReply>> {
        let ws = ws.clone();
        Box::pin(async move {
            let bot_id = turn.bot.text("id").unwrap_or_default().to_owned();
            let chat_id = bk_base::uuid();
            let now = time::now_ms();
            {
                let mut state = ws.write();
                state.add_chat(Chat {
                    id: chat_id.clone(),
                    bot_id,
                    title: Some(format!("GitHub · {}#{}", turn.repository, turn.number)),
                    time: now,
                    created_at: Some(now),
                    established: Some(false),
                    workflow_id: Some(GITHUB_MENTION_WORKFLOW_ID.into()),
                    ..Chat::default()
                });
            }
            let run_label = format!("ghm-{}", turn.mention_id);
            let mut options = Map::new();
            options.insert("workflowRunId".into(), run_label.clone().into());
            options.insert("workflowNodeId".into(), GITHUB_MENTION_NODE_ID.into());
            options.insert("title".into(), format!("GitHub @mention · {}#{}", turn.repository, turn.number).into());
            let sent = ws.engine().send(&ws, &chat_id, &turn.prompt, options)?;
            // Resolves when this turn ends, a retry of the provider included.
            sent.finished().await?;
            let state = ws.read();
            let run = state.runs().iter().find(|run| run.chat_id == chat_id && run.workflow_run_id.as_deref() == Some(run_label.as_str()));
            let Some(run) = run.filter(|run| run.status == "Completed") else {
                let detail = run.and_then(|run| run.detail.clone()).filter(|detail| !detail.is_empty());
                return Err(Error::new(detail.unwrap_or_else(|| "GitHub mention turn did not complete.".to_owned())));
            };
            let reply = state
                .chat(&chat_id)
                .and_then(|chat| {
                    chat.messages
                        .iter()
                        .filter(|message| message.role == "assistant" && message.run_id.as_deref() == Some(run.id.as_str()) && message.interim != Some(true))
                        .last()
                })
                .and_then(|message| message.text.clone())
                .unwrap_or_default();
            Ok(TurnReply { reply: js::trim(&reply).to_owned(), chat_id, run_id: run.id.clone() })
        })
    }
}

/// What the ledger says of a mention, in every row it writes.
struct Seen {
    delivery_id: String,
    repository: String,
    number: i64,
    pull_request: bool,
    title: String,
    /// The comment's address, else the item's.
    url: String,
    received_at: String,
}

impl Seen {
    fn row(&self, more: &[(&str, Value)]) -> Value {
        let mut row = Map::new();
        for (key, value) in [
            ("workflowId", Value::from(GITHUB_MENTION_WORKFLOW_ID)),
            ("nodeId", GITHUB_MENTION_NODE_ID.into()),
            ("deliveryId", self.delivery_id.clone().into()),
            ("event", "mention".into()),
            ("repository", self.repository.clone().into()),
            ("number", self.number.into()),
            ("pullRequest", self.pull_request.into()),
            ("title", self.title.clone().into()),
            ("url", if self.url.is_empty() { Value::Null } else { self.url.clone().into() }),
            ("receivedAt", self.received_at.clone().into()),
        ] {
            row.insert(key.to_owned(), value);
        }
        for (key, value) in more {
            row.insert((*key).to_owned(), value.clone());
        }
        Value::Object(row)
    }

    fn skipped(&self, reason: &str, detail: &str) -> Value {
        self.row(&[
            ("outcome", "skipped".into()),
            ("reason", reason.into()),
            ("reasonDetail", detail.into()),
            ("runId", Value::Null),
            ("payloadJson", Value::Null),
        ])
    }
}

/// What a supported event says of a mention.
struct Extracted {
    text: String,
    number: i64,
    pull_request: bool,
    title: String,
    item_url: String,
    comment_url: String,
    comment_id: Option<i64>,
    review_comment_id: Option<i64>,
    sender: Value,
}

fn whole(value: &Value) -> i64 {
    number_or_zero(value) as i64
}

fn extract(raw_event: &str, action: &str, payload: &Value) -> Option<Extracted> {
    let who =
        |first: &Value| if first_truthy(&[first, payload.at("sender")]).is_null() { json!({}) } else { first_truthy(&[first, payload.at("sender")]).clone() };
    let truthy_object = |key: &str| bk_base::json::truthy(payload.at(key));
    match (raw_event, action) {
        ("issue_comment", "created") if truthy_object("issue") && truthy_object("comment") => {
            let (issue, comment) = (payload.at("issue"), payload.at("comment"));
            Some(Extracted {
                text: or_empty(comment.at("body")),
                number: whole(issue.at("number")),
                pull_request: issue.truthy("pull_request"),
                title: or_empty(issue.at("title")),
                item_url: or_empty(issue.at("html_url")),
                comment_url: or_empty(comment.at("html_url")),
                comment_id: Some(whole(comment.at("id"))).filter(|id| *id != 0),
                review_comment_id: None,
                sender: who(comment.at("user")),
            })
        }
        ("pull_request_review_comment", "created") if truthy_object("pull_request") && truthy_object("comment") => {
            let (pr, comment) = (payload.at("pull_request"), payload.at("comment"));
            Some(Extracted {
                text: or_empty(comment.at("body")),
                number: whole(pr.at("number")),
                pull_request: true,
                title: or_empty(pr.at("title")),
                item_url: or_empty(pr.at("html_url")),
                comment_url: or_empty(comment.at("html_url")),
                comment_id: None,
                review_comment_id: Some(whole(comment.at("id"))).filter(|id| *id != 0),
                sender: who(comment.at("user")),
            })
        }
        ("issues", "opened") if truthy_object("issue") => {
            let issue = payload.at("issue");
            Some(Extracted {
                text: format!("{}\n{}", or_empty(issue.at("title")), or_empty(issue.at("body"))),
                number: whole(issue.at("number")),
                pull_request: issue.truthy("pull_request"),
                title: or_empty(issue.at("title")),
                item_url: or_empty(issue.at("html_url")),
                comment_url: String::new(),
                comment_id: None,
                review_comment_id: None,
                sender: who(issue.at("user")),
            })
        }
        ("pull_request", "opened") if truthy_object("pull_request") => {
            let pr = payload.at("pull_request");
            Some(Extracted {
                text: format!("{}\n{}", or_empty(pr.at("title")), or_empty(pr.at("body"))),
                number: whole(pr.at("number")),
                pull_request: true,
                title: or_empty(pr.at("title")),
                item_url: or_empty(pr.at("html_url")),
                comment_url: String::new(),
                comment_id: None,
                review_comment_id: None,
                sender: who(pr.at("user")),
            })
        }
        _ => None,
    }
}

impl GithubFeature {
    fn api_headers(&self, request: reqwest::RequestBuilder, token: &Token) -> reqwest::RequestBuilder {
        request
            .bearer_auth(token.expose())
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "Botkins-Agent")
    }

    /// Whether `sender` may summon Botkins on `repository`: on the repository's allowlist, the installer of the app, or a collaborator with
    /// write, maintain or admin permission. Denied by default: no token, a refusal of GitHub, a network error.
    async fn check_permission(&self, repository: &str, sender: &Value, installer: &str, allowlist: &[String], token: Option<&Token>) -> agent::Permission {
        if let Some(decided) = permission_without_github(sender, installer, allowlist) {
            return decided;
        }
        let Some(token) = token else { return agent::Permission { allowed: false, reason: "no_token".into() } };
        let login = js::trim(&or_empty(sender)).to_lowercase();
        let url = format!("{}/repos/{repository}/collaborators/{}/permission", self.api_base(), encode_component(&login));
        let http = bk_trust::client().build().unwrap_or_default();
        let answer = self.api_headers(http.get(url), token).timeout(PERMISSION_TIMEOUT).send().await;
        match answer {
            Ok(answer) => {
                let status = answer.status().as_u16();
                let body = if (200..300).contains(&status) { answer.json::<Value>().await.unwrap_or(Value::Null) } else { Value::Null };
                permission_from_github(Some(status), &body)
            }
            Err(_) => permission_from_github(None, &Value::Null),
        }
    }

    /// Acknowledges the mention with 👀 right away. Best effort.
    async fn add_eyes_reaction(&self, token: &Token, repository: &str, comment_id: Option<i64>, review_comment_id: Option<i64>, number: i64) {
        let endpoint = if let Some(id) = review_comment_id {
            format!("repos/{repository}/pulls/comments/{id}/reactions")
        } else if let Some(id) = comment_id {
            format!("repos/{repository}/issues/comments/{id}/reactions")
        } else if number != 0 {
            format!("repos/{repository}/issues/{number}/reactions")
        } else {
            return;
        };
        let http = bk_trust::client().build().unwrap_or_default();
        let _ = self
            .api_headers(http.post(format!("{}/{endpoint}", self.api_base())), token)
            .json(&json!({"content": "eyes"}))
            .timeout(REACTION_TIMEOUT)
            .send()
            .await;
    }

    /// Posts the reply as a comment on the item the mention came from, and nowhere else. Gives GitHub's answer (`html_url`).
    async fn post_comment(&self, token: &Token, repository: &str, number: i64, body: &str) -> Result<Value> {
        let http = bk_trust::client().build().unwrap_or_default();
        let answer = self
            .api_headers(http.post(format!("{}/repos/{repository}/issues/{number}/comments", self.api_base())), token)
            .json(&json!({"body": body}))
            .timeout(POST_TIMEOUT)
            .send()
            .await
            .map_err(|_| Error::new("GitHub comment post failed (fetch failed)."))?;
        if !answer.status().is_success() {
            return Err(Error::new(format!("GitHub comment post failed ({}).", answer.status().as_u16())));
        }
        Ok(answer.json::<Value>().await.unwrap_or_else(|_| json!({})))
    }

    fn write_row(&self, ws: &Arc<Workspace>, row: Value) {
        let mut state = ws.write();
        ledger::ensure_github_workflow_stores(&mut state);
        record_github_delivery(&mut state, row);
    }

    fn write_claim(&self, ws: &Arc<Workspace>, seen: &Seen, phase: &str, now: i64) -> Result<()> {
        self.write_row(
            ws,
            seen.row(&[
                ("outcome", "waiting".into()),
                ("reason", Value::Null),
                ("reasonDetail", Value::Null),
                ("runId", Value::Null),
                ("payloadJson", Value::Null),
                (CLAIMING, true.into()),
                (CLAIMED_AT, now.into()),
                (PHASE, phase.into()),
            ]),
        );
        self.crash_point()
    }

    /// Closes a mention's row for good (the claim marks go).
    fn close_row(&self, ws: &Arc<Workspace>, seen: &Seen, row: Value) {
        let mut state = ws.write();
        clear_claim(&mut state, GITHUB_MENTION_WORKFLOW_ID, GITHUB_MENTION_NODE_ID, &seen.delivery_id);
        record_github_delivery(&mut state, row);
    }

    /// Mention claims in `working` that a stop left: their turn may have run, so they are closed, not run again.
    pub(crate) fn recover_mentions(&self, ws: &Arc<Workspace>) {
        let stuck: Vec<Value> = claim_rows(&ws.read())
            .into_iter()
            .filter(|row| row.text("workflowId") == Some(GITHUB_MENTION_WORKFLOW_ID) && row.text(PHASE) == Some(WORKING))
            .collect();
        for row in stuck {
            let seen = Seen {
                delivery_id: row.text("deliveryId").unwrap_or_default().to_owned(),
                repository: or_empty(row.at("repository")),
                number: whole(row.at("number")),
                pull_request: row.truthy("pullRequest"),
                title: or_empty(row.at("title")),
                url: or_empty(row.at("url")),
                received_at: or_empty(row.at("receivedAt")),
            };
            self.close_row(ws, &seen, seen.skipped("refused", INTERRUPTED));
        }
    }

    /// Handles a verified delivery for `@botkins-agent` mention answering.
    /// Gives `{ handled, outcome, reason?, botId?, botName?, runId?, commentUrl? }`.
    pub async fn handle_delivery(&self, frame: &Value, now: i64) -> Result<Value> {
        let ws = self.ws()?;
        let ignored = || Ok(json!({"handled": false, "outcome": "ignored"}));
        if !frame.is_object() {
            return ignored();
        }
        {
            let mut state = ws.write();
            record_delivery_seen(&mut state, frame, now);
        }
        let delivery_id = js::trim(&or_empty(frame.at("deliveryId"))).to_owned();
        let raw_event = js::trim(&or_empty(frame.at("event"))).to_lowercase();
        let payload = if frame.at("payload").is_object() { frame.at("payload").clone() } else { json!({}) };
        let action = js::trim(&or_empty(first_truthy(&[frame.at("action"), payload.at("action")]))).to_lowercase();
        let repository = js::trim(&or_empty(first_truthy(&[frame.at("repository"), payload.at("repository").at("full_name")]))).to_owned();
        let repo_lower = repository.to_lowercase();
        if delivery_id.is_empty() || !is_agent_repo(&repo_lower) {
            return ignored();
        }
        let (repo_config, bots, slug) = {
            let mut state = ws.write();
            ensure_github_agent_state(&mut state);
            let config = normalize_repo_config(state.key(AGENT).at("repos").at(&repo_lower));
            let bots: Vec<Value> = state.bots().iter().filter_map(|bot| serde_json::to_value(bot).ok()).collect();
            (config, bots, agent::app_slug(&state))
        };
        if !repo_config.truthy("answerMentions") {
            return Ok(json!({"handled": false, "outcome": "disabled"}));
        }
        let Some(event) = extract(&raw_event, &action, &payload) else { return ignored() };
        if event.number == 0 || js::trim(&event.text).is_empty() {
            return ignored();
        }

        // Never respond to bots (the app's own `[bot]` included): that would be a loop.
        let sender_login = js::trim(&or_empty(event.sender.at("login"))).to_owned();
        let sender_type = js::trim(&or_empty(event.sender.at("type"))).to_lowercase();
        if sender_login.is_empty() || sender_type == "bot" || sender_login.to_lowercase().ends_with("[bot]") {
            return Ok(json!({"handled": false, "outcome": "skipped", "reason": "bot"}));
        }
        let Some(parsed) = parse_github_bot_mention(&Value::String(event.text.clone()), &bots, &Value::String(slug)) else {
            return Ok(json!({"handled": false, "outcome": "no_mention"}));
        };
        {
            let mut inner = self.inner.lock();
            if inner.seen_mentions.contains(&delivery_id) {
                return Ok(json!({"handled": false, "outcome": "duplicate"}));
            }
            inner.seen_mentions.push_back(delivery_id.clone());
            while inner.seen_mentions.len() > SEEN_LIMIT {
                inner.seen_mentions.pop_front();
            }
        }
        let Some(_flight) = self.enter(GITHUB_MENTION_WORKFLOW_ID, GITHUB_MENTION_NODE_ID, &delivery_id) else {
            return Ok(json!({"handled": false, "outcome": "duplicate"}));
        };
        let seen = Seen {
            delivery_id: delivery_id.clone(),
            repository: repository.clone(),
            number: event.number,
            pull_request: event.pull_request,
            title: event.title.clone(),
            url: if event.comment_url.is_empty() { event.item_url.clone() } else { event.comment_url.clone() },
            received_at: time::iso(now),
        };

        // What the ledger already says of this delivery: a row that is closed means it was answered (or refused); a claim goes on or is closed.
        let existing = find_delivery_row(&ws.read(), GITHUB_MENTION_WORKFLOW_ID, GITHUB_MENTION_NODE_ID, &delivery_id);
        let mut phase = RELAY;
        if let Some(row) = existing {
            if !row.truthy(CLAIMING) {
                return Ok(json!({"handled": false, "outcome": "duplicate"}));
            }
            match row.text(PHASE) {
                Some(WORKING) => {
                    self.close_row(&ws, &seen, seen.skipped("refused", INTERRUPTED));
                    return Ok(json!({"handled": false, "outcome": "skipped", "reason": "refused"}));
                }
                Some(CLAIMED) => phase = CLAIMED,
                _ => {}
            }
        } else {
            self.write_claim(&ws, &seen, RELAY, now)?;
        }

        // The team-wide lock on the relay, so that the computers bound to one installation act once.
        if phase == RELAY {
            let claim = self.relay().claim_delivery(&delivery_id).await.unwrap_or(Claim::Lost);
            if claim != Claim::Won {
                self.close_row(&ws, &seen, seen.skipped("claimed_elsewhere", "Another host in your team claimed this mention."));
                return Ok(json!({"handled": false, "outcome": "skipped", "reason": "claimed_elsewhere"}));
            }
            self.write_claim(&ws, &seen, CLAIMED, now)?;
        }

        // A token for this repository alone, to read and write issues and pull requests.
        let permissions = json!({"issues": "write", "metadata": "read", "pull_requests": "write"});
        let token = self.relay().installation_token(&repo_lower, Some(&permissions)).await.ok().flatten();

        // Security: the sender is the installer, on the repository's allowlist, or has write permission.
        let installer = {
            let state = ws.read();
            find_installation_for_repo(&state, &repo_lower, Some(frame.at("installationId")))
                .map(|inst| or_empty(inst.at("installerLogin")))
                .unwrap_or_default()
        };
        let allowlist: Vec<String> = repo_config.list("allowlist").iter().map(or_empty).collect();
        let allowed = self.check_permission(&repo_lower, &event.sender.at("login").clone(), &installer, &allowlist, token.as_ref()).await;
        if !allowed.allowed {
            self.close_row(&ws, &seen, seen.skipped("unauthorized", &format!("Ignored @{sender_login} ({}).", allowed.reason)));
            return Ok(json!({"handled": false, "outcome": "skipped", "reason": "unauthorized"}));
        }

        // The bot: the one named after the mention, else the repository's, else the primary one, else the first.
        let visible: Vec<&Value> = bots.iter().filter(|bot| bk_base::json::truthy(bot) && !bot.truthy("hidden")).collect();
        let bot = parsed
            .matched_bot
            .clone()
            .or_else(|| {
                repo_config
                    .text("defaultBotId")
                    .filter(|id| !id.is_empty())
                    .and_then(|id| visible.iter().find(|bot| bot.text("id") == Some(id)).map(|bot| (*bot).clone()))
            })
            .or_else(|| visible.iter().find(|bot| bot.truthy("primary")).map(|bot| (*bot).clone()))
            .or_else(|| visible.first().map(|bot| (*bot).clone()));
        let Some(bot) = bot else {
            self.close_row(&ws, &seen, seen.skipped("refused", "No bot configured on this host."));
            return Ok(json!({"handled": false, "outcome": "skipped", "reason": "refused"}));
        };
        let Some(token) = token else {
            self.close_row(&ws, &seen, seen.skipped("refused", "Could not mint GitHub installation token."));
            return Ok(json!({"handled": false, "outcome": "skipped", "reason": "refused"}));
        };
        let bot_name = or_empty(bot.at("name"));

        // From here a turn may run and a comment may be posted: a stop is not retried.
        self.write_claim(&ws, &seen, WORKING, now)?;

        // 1. Acknowledge right away with 👀.
        self.add_eyes_reaction(&token, &repo_lower, event.comment_id, event.review_comment_id, event.number).await;

        // 2. The bot answers in a turn of its own that no person watches.
        let mention_id = bk_base::uuid()[..12].to_owned();
        let prompt = frame_github_mention_prompt(&MentionPrompt {
            repository: repository.clone(),
            number: event.number,
            pull_request: event.pull_request,
            title: event.title.clone(),
            url: event.item_url.clone(),
            sender: sender_login.clone(),
            comment_body: event.text.clone(),
            comment_url: event.comment_url.clone(),
            request_text: parsed.request_text.clone(),
            bot_name: bot_name.clone(),
        });
        let runner = self.parts.read().runner.clone();
        let turn = MentionTurn { bot: bot.clone(), prompt, repository: repository.clone(), number: event.number, mention_id };
        let reply = match runner.run(&ws, turn).await {
            Ok(reply) => reply,
            Err(error) => {
                let message = error.message().to_owned();
                self.close_row(&ws, &seen, seen.skipped("refused", js::head(&message, 200)));
                return Ok(json!({"handled": false, "outcome": "failed", "reason": message}));
            }
        };

        // 3. What the bot wrote is not allowed to repeat the event it was given.
        let echo = json!({"body": event.text, "comment_body": event.text, "title": event.title});
        let safe = match strip_external_event_frames(&Value::String(reply.reply.clone()), Some(&echo)) {
            Ok(text) if !text.is_empty() => text,
            checked => {
                let detail = match checked {
                    Err((_, message)) => message.to_owned(),
                    Ok(_) => "Bot produced an empty reply.".to_owned(),
                };
                self.close_row(
                    &ws,
                    &seen,
                    seen.row(&[
                        ("outcome", "skipped".into()),
                        ("reason", "refused".into()),
                        ("reasonDetail", detail.into()),
                        ("runId", reply.run_id.clone().into()),
                        ("payloadJson", Value::Null),
                    ]),
                );
                return Ok(json!({"handled": false, "outcome": "skipped", "reason": "githubEventText"}));
            }
        };

        // 4. The reply goes to the thread the event came from, with nothing a token or a saved secret could be in.
        let text = crate::output::redact_secrets(&ws.scrub(&safe));
        let formatted = format_github_agent_reply(&Value::String(bot_name.clone()), &Value::String(text), None);
        let posted = match self.post_comment(&token, &repo_lower, event.number, &formatted).await {
            Ok(posted) => posted,
            Err(error) => {
                self.close_row(&ws, &seen, seen.skipped("refused", js::head(error.message(), 200)));
                return Err(error);
            }
        };
        let comment_url = or_empty(posted.at("html_url"));
        let url = if !comment_url.is_empty() { comment_url.clone() } else { seen.url.clone() };
        self.close_row(
            &ws,
            &seen,
            seen.row(&[
                ("url", if url.is_empty() { Value::Null } else { url.into() }),
                ("outcome", "started".into()),
                ("reason", Value::Null),
                ("reasonDetail", format!("Answered by {bot_name}").into()),
                ("runId", reply.run_id.clone().into()),
                ("payloadJson", Value::Null),
            ]),
        );
        Ok(json!({"handled": true, "outcome": "started", "botId": bot.at("id"), "botName": bot_name, "runId": reply.run_id, "commentUrl": comment_url}))
    }
}

/// Why a mention that was being answered when the host stopped is closed.
const INTERRUPTED: &str = "Botkins stopped while answering this mention, so it was not answered again.";

/// `encodeURIComponent` for a login (letters, digits and hyphens; anything else is escaped).
fn encode_component(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => (byte as char).to_string(),
            other => format!("%{other:02X}"),
        })
        .collect()
}
