//! A side question: put to a copy of the chat's thread, which is thrown away. The conversation never
//! hears of it, also while a reply is being written, and the copy changes nothing.
//!
//! Follows `sideQuestion` in desktop/desktop/providers/codex/index.mjs.

use std::time::Duration;

use bk_next::{
    failure::{Failure, Outcome, PROVIDER_EXIT, TURN_TIMEOUT},
    session::Message,
};
use serde_json::{Map, Value, json};
use tokio::time::{Instant, sleep_until};
use tokio_util::sync::CancellationToken;

use super::{Progress, START, STOP_GRACE, Session, begin, told_text};
use crate::{
    server::{Heard, Link, Route, failed, refusal},
    wire::{self, BRIDGE, text},
};

/// How long the copy has to answer.
const ANSWER: Duration = Duration::from_secs(180);

impl Session {
    pub(super) async fn ask_aside(&self, question: &str) -> Outcome<String> {
        let thread = self.thread().await?;
        let params = json!({
            "threadId": thread.id,
            "ephemeral": true,
            "excludeTurns": true,
            "approvalPolicy": "never",
            "sandbox": "read-only",
            "config": self.aside_config(),
        });
        let answer = thread.link.request("thread/fork", params, START).await.map_err(failed)?;
        let copy = text(&answer["thread"], "id").ok_or_else(|| Failure::new("Codex didn't copy the conversation."))?.to_owned();
        let mut route = thread.link.route(&copy);
        let answered = self.hear_aside(&thread.link, &copy, &mut route, question).await;
        thread.link.unload(&copy).await;
        answered
    }

    /// The copy has no tool of Botkins', none of the chat's servers and nothing else that acts outside
    /// Codex's sandbox: the sandbox only holds what Codex runs itself.
    fn aside_config(&self) -> Map<String, Value> {
        // Each of the chat's servers keeps its shape, so that it still merges with one of the same name
        // in the person's Codex settings. Botkins' own gets no address that answers: the conversation's
        // could reach a reply that is running.
        let own = self.spec.mcp_servers.iter().filter(|(name, _)| *name != BRIDGE).map(|(name, server)| (name.as_str(), wire::mcp_server(server)));
        let servers = own.chain([(BRIDGE, json!({"url": "http://127.0.0.1:9/mcp"}))]);
        let mut config: Map<String, Value> = servers
            .map(|(name, mut server)| {
                server["enabled"] = json!(false);
                (format!("mcp_servers.{name}"), server)
            })
            .collect();
        for key in ["features.apps", "features.plugins", "features.computer_use", "features.multi_agent"] {
            config.insert(key.into(), json!(false));
        }
        config
    }

    /// Runs the copy's one turn and answers what it said.
    async fn hear_aside(&self, link: &Link, copy: &str, route: &mut Route, question: &str) -> Outcome<String> {
        let tier = self.tier(link).await;
        // It may read, and whatever it asks to do is turned down: nobody is asked.
        let settings = wire::approval("ask");
        let body = {
            let state = self.state.lock();
            json!({
                "threadId": copy,
                "input": wire::input(question, &Message::default()),
                "model": state.model.get("model"),
                "effort": state.model.get("reasoningEffort"),
                "summary": "auto",
                "approvalPolicy": settings.policy,
                "approvalsReviewer": settings.reviewer,
                "sandboxPolicy": settings.sandbox_policy,
            })
        };
        let deadline = Instant::now() + ANSWER;
        let mut exited = link.rpc.exited();
        let stop = CancellationToken::new();
        let start = begin(link, body, tier, &stop);
        tokio::pin!(start);
        let mut said = Progress::default();
        let mut turn: Option<String> = None;
        let mut started = false;
        loop {
            tokio::select! {
                biased;
                heard = route.heard.recv() => match heard {
                    Some(Heard::Asked { method, answer, .. }) => {
                        let _ = answer.send(refusal(&method));
                    }
                    Some(Heard::Told { method, params }) => {
                        if let Some(ended) = kept(&mut said, turn.as_deref(), &method, &params) {
                            ended?;
                            break;
                        }
                    }
                    None => return Err(gone()),
                },
                answer = &mut start, if !started => {
                    started = true;
                    turn = text(&answer?.0["turn"], "id").map(str::to_owned);
                }
                _ = async { let _ = exited.wait_for(Option::is_some).await; } => return Err(gone()),
                () = sleep_until(deadline) => {
                    if let Some(turn) = &turn {
                        let _ = link.request("turn/interrupt", json!({"threadId": copy, "turnId": turn}), STOP_GRACE).await;
                    }
                    return Err(Failure::coded(TURN_TIMEOUT, "ChatGPT didn't finish in time."));
                }
            }
        }
        match told_text(&said) {
            answer if answer.is_empty() => Err(Failure::new("ChatGPT returned an empty side answer.")),
            answer => Ok(answer),
        }
    }
}

fn gone() -> Failure {
    Failure::coded(PROVIDER_EXIT, "The Codex CLI stopped.")
}

/// Keeps what the copy said. Answers how its turn ended, when it did.
fn kept(said: &mut Progress, turn: Option<&str>, method: &str, params: &Value) -> Option<Outcome<()>> {
    let item = &params["item"];
    match method {
        "item/started" | "item/completed" if item["type"] == "agentMessage" => {
            let id = text(item, "id")?;
            let whole = item["text"].as_str().unwrap_or_default();
            match said.text.iter_mut().find(|(known, _)| known == id) {
                // The finished message is the truth.
                Some((_, words)) if !whole.is_empty() => whole.clone_into(words),
                Some(_) => {}
                None => said.text.push((id.to_owned(), whole.to_owned())),
            }
        }
        "item/agentMessage/delta" => {
            if let Some((_, words)) = said.text.iter_mut().find(|(id, _)| Some(id.as_str()) == text(params, "itemId")) {
                words.push_str(text(params, "delta").unwrap_or_default());
            }
        }
        "error" if params["willRetry"] != true => {
            if let Some(message) = params.pointer("/error/message").and_then(Value::as_str) {
                message.clone_into(&mut said.failure);
            }
        }
        "turn/completed" => {
            let done = &params["turn"];
            if turn.is_some() && text(done, "id") != turn {
                return None;
            }
            if done["status"] != "failed" {
                return Some(Ok(()));
            }
            let why = done.pointer("/error/message").and_then(Value::as_str).filter(|words| !words.is_empty()).unwrap_or(&said.failure);
            return Some(Err(Failure::new(if why.is_empty() { "ChatGPT couldn't finish this reply." } else { why })));
        }
        _ => {}
    }
    None
}
