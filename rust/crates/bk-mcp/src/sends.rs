//! Emails a connected service or the managed Mail account would send, approved by their recipients (the send branches
//! of `callVerified` and `sendHimalaya` of `mcp-apps.mjs`).
//!
//! The ordinary question ("Use Composio / GMAIL_SEND_EMAIL?") can be answered "always" for the tool, which says nothing
//! of who is written to. These sends go by the recipient instead, and their arguments are what the person is shown.

use std::sync::Arc;

use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::{Turn, Workspace};
use bk_credentials::recipients::is_composio_email_send_tool;
use bk_secure::himalaya::{allows_of, himalaya_message_review, himalaya_send_account, himalaya_send_kind, is_himalaya_server};
use bk_tools::scope::{composio_toolkit_from_slug, raw_mcp_operation_name};

use crate::hub::{Hub, Server};

const ACCOUNT_CHANGED: &str = "The Himalaya Mail account changed or couldn't be verified. Open the account settings and try again.";

/// One call a model makes, as far as sending goes.
pub(crate) struct Call<'a> {
    pub ws: &'a Arc<Workspace>,
    pub turn: &'a Arc<Turn>,
    pub hub: &'a Hub,
    pub server: &'a Server,
    pub name: &'a str,
    pub found: &'a Value,
    pub args: &'a Value,
    /// Every tool the server lists now.
    pub live: &'a [Value],
    /// Nobody watches this turn.
    pub background: bool,
    /// The managed Mail account the connection was started with.
    pub connected: Option<&'a str>,
    /// Composio as the person set it up, the only one standing approvals are good for.
    pub trusted_composio: bool,
    /// How the generic card shows arguments.
    pub preview: fn(&Value) -> String,
}

/// What was approved of a call that sends, to be asked again right before it goes.
pub(crate) struct Decided {
    /// Each send with its decision.
    sends: Vec<(Value, Value)>,
    /// The approval by recipients stands for the whole call: nothing more is asked.
    pub covers: bool,
    /// The arguments to call with, when they were made exact for the review.
    pub args: Option<Value>,
    /// The managed mail account that was reviewed, which must stay the one that sends.
    account: Option<String>,
}

impl Decided {
    /// Fails once what was approved may no longer go.
    pub(crate) fn stands(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, server: &Server) -> std::result::Result<(), String> {
        if let Some(account) = &self.account
            && himalaya_send_account(ws.dir(), &server.row).is_none_or(|now| &now.key != account)
        {
            return Err(ACCOUNT_CHANGED.to_owned());
        }
        for (send, decision) in &self.sends {
            if let Some(refusal) = ws.recipients().connector_refusal(ws, turn, send, decision) {
                return Err(refusal);
            }
        }
        Ok(())
    }
}

/// The account a standing approval of a Composio send is bound to: this connection, and the account the arguments name.
fn grant_account(server: &str, args: &Value) -> String {
    let named = ["connected_account_id", "connectedAccountId", "account", "from", "mailbox", "user_id"]
        .iter()
        .map(|key| args.at(key))
        .find(|value| !value.is_null())
        .and_then(Value::as_str)
        .map(|text| js::trim(text).to_lowercase())
        .unwrap_or_default();
    let server = js::trim(server).to_lowercase();
    if named.is_empty() { format!("conn:{server}") } else { format!("conn:{server}:{named}") }
}

fn slug_of(item: &Value) -> String {
    let slug = ["tool_slug", "toolSlug", "slug", "name"].iter().map(|key| item.at(key)).find(|value| !value.is_null());
    slug.and_then(Value::as_str).map(js::trim).unwrap_or_default().to_owned()
}

fn sends_email(slug: &str) -> bool {
    is_composio_email_send_tool(&Value::from(slug))
}

pub(crate) fn contains_email(name: &str, args: &Value) -> bool {
    sends_email(name)
        || (raw_mcp_operation_name(Some(name), None).eq_ignore_ascii_case("COMPOSIO_MULTI_EXECUTE_TOOL")
            && args.list("tools").iter().any(|item| sends_email(&slug_of(item))))
}

fn batch_email(item: &Value) -> Option<(String, &Value)> {
    let slug = slug_of(item);
    if !sends_email(&slug) {
        return None;
    }
    let args = ["arguments", "args", "input"].iter().map(|key| item.at(key)).find(|v| !v.is_null()).unwrap_or(&Value::Null);
    Some((slug, args))
}

/// A send inside a batch is still the same effect when proposed again
/// outside it. Changing another batch entry cannot erase the first send.
pub(crate) fn changes<'a>(name: &str, args: &'a Value) -> Vec<(String, &'a Value)> {
    let operation = raw_mcp_operation_name(Some(name), None);
    if operation.eq_ignore_ascii_case("COMPOSIO_MULTI_EXECUTE_TOOL") {
        let emails = args.list("tools").iter().filter_map(batch_email).map(|(slug, values)| (slug.to_ascii_uppercase(), values)).collect::<Vec<_>>();
        if !emails.is_empty() {
            return emails;
        }
    }
    vec![(if sends_email(name) { operation.to_ascii_uppercase() } else { name.to_owned() }, args)]
}

pub(crate) fn mail_review(server: &Server, args: &Value) -> Result<bk_secure::himalaya::MessageReview> {
    let allows = allows_of(&server.row.list("args").iter().map(js::string).collect::<Vec<_>>());
    himalaya_message_review(args, allows.organize)
}

impl Call<'_> {
    /// Approves what this call would send. Nothing when it sends no email, or this host keeps no rules for recipients:
    /// the ordinary approval applies.
    pub(crate) async fn approve(&self) -> Result<Option<Decided>> {
        if is_himalaya_server(&self.server.row) {
            return if himalaya_send_kind(self.found, self.args) == "message" { self.approve_mail().await } else { Ok(None) };
        }
        if !self.trusted_composio {
            return Ok(None);
        }
        let server = &self.server.name;
        if sends_email(self.name) {
            let label = format!("{server} / {}", self.name);
            let send = self.composio(self.name, self.args, format!("Send email via {server}?"), &label);
            let Some(decision) = self.ask(&send, &format!("The person didn't allow {label}.")).await? else { return Ok(None) };
            return Ok(Some(Decided { sends: vec![(send, decision)], covers: true, args: None, account: None }));
        }
        if raw_mcp_operation_name(Some(self.name), None).to_uppercase() != "COMPOSIO_MULTI_EXECUTE_TOOL" {
            return Ok(None);
        }
        let batch = self.args.at("tools").as_array().map(Vec::as_slice).unwrap_or_default();
        let mut sends = Vec::new();
        for item in batch {
            let Some((slug, inner)) = batch_email(item) else { continue };
            let none = json!({});
            let inner = if inner.is_null() { &none } else { inner };
            let label = format!("{server} / {slug}");
            let send = self.composio(&slug, inner, format!("Send email via {server} ({slug})?"), &label);
            let Some(decision) = self.ask(&send, &format!("The person didn't allow {label}.")).await? else { return Ok(None) };
            sends.push((send, decision));
        }
        if sends.is_empty() {
            return Ok(None);
        }
        // The batch is still asked about when something else in it may change things.
        let covers = batch.iter().all(|item| {
            let slug = slug_of(item);
            sends_email(&slug)
                || self
                    .live
                    .iter()
                    .find(|tool| tool.text("name").is_some_and(|name| name == slug || name.to_uppercase() == slug.to_uppercase()))
                    .is_some_and(|tool| tool.at("annotations").yes("readOnlyHint") && !tool.at("annotations").yes("destructiveHint"))
        });
        Ok(Some(Decided { sends, covers, args: None, account: None }))
    }

    fn composio(&self, slug: &str, args: &Value, title: String, label: &str) -> Value {
        let toolkit = composio_toolkit_from_slug(Some(slug), None);
        let toolkit = if toolkit.is_empty() { "email" } else { toolkit.as_str() };
        json!({"connector": format!("composio:{toolkit}"), "args": args, "account": grant_account(&self.server.id, args),
            "title": title, "label": label, "preview": (self.preview)(args), "allowAngleBracket": true, "recheckGrants":true})
    }

    /// The decision of an allowed send; nothing when there are no rules for recipients here.
    async fn ask(&self, send: &Value, refusal: &str) -> Result<Option<Value>> {
        let Some(asked) = self.ws.recipients().decide_connector(self.ws, self.turn, send) else { return Ok(None) };
        let decision = asked.await?;
        if !decision.yes("allow") {
            return Err(Error::new(refusal));
        }
        Ok(Some(decision))
    }

    /// The managed Mail account's send: the whole message is shown, and only an attended turn may ask.
    async fn approve_mail(&self) -> Result<Option<Decided>> {
        let over = self.turn.state().stopped || self.turn.state().ended;
        if over || !self.turn.is_live() || self.ws.is_closing() {
            return Err(Error::new("Himalaya Mail needs an active turn for host approval."));
        }
        let unattended = self.background || {
            let state = self.ws.read();
            let chat = state.chat(&self.turn.chat_id);
            let of_run = self
                .turn
                .run(&state, |run| !run.extra.at("taskReviewId").is_null() || run.extra.truthy("widgetId") || run.extra.truthy("reaction"))
                .unwrap_or(false);
            of_run || chat.is_some_and(|chat| chat.extra.truthy("readOnlyWorker") || chat.extra.truthy("hostDispatch"))
        };
        if unattended {
            return Err(Error::new("This turn is not allowed to send mail."));
        }
        let account = himalaya_send_account(self.ws.dir(), &self.server.row).filter(|account| self.connected == Some(account.key.as_str()));
        let Some(account) = account else { return Err(Error::new(ACCOUNT_CHANGED)) };
        let review = mail_review(self.server, self.args)?;
        let detail = format!("Account: {} ({})\n{}", account.email, account.smtp, review.detail);
        if self.hub.scrub_for(Some(self.server))(&detail) != detail {
            return Err(Error::new("This mail contains a saved credential and cannot be sent."));
        }
        // A grant is bound to this installation and checked configuration: a different mailbox, even one with the same
        // display name or From header, must not inherit it.
        let send = json!({"connector": "himalaya", "account": format!("{}:{}", self.server.id, account.key), "args": review.envelope,
            "title": "Send email with Himalaya Mail?", "label": account.email, "detail": detail, "recheckGrants": true});
        let Some(decision) = self.ask(&send, "The owner didn't allow this Himalaya Mail send.").await? else { return Ok(None) };
        Ok(Some(Decided { sends: vec![(send, decision)], covers: true, args: Some(review.args), account: Some(account.key) }))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use bk_core::{Begin, BoxFuture, Headless, Opening, Recipients, Registry};
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::{
        credentials::Memory,
        feature::{Options, install_with},
    };

    #[test]
    fn changing_the_wrapper_does_not_change_the_send() {
        let body = json!({"to":"a@example.com","subject":"Hi","body":"hello"});
        let wrapped = json!({"tools":[{"tool_slug":"GMAIL_FETCH_EMAILS","arguments":{}},{"name":"GMAIL_SEND_EMAIL","args":body}]});
        let twice = json!({"tools":[{"toolSlug":"GMAIL_SEND_EMAIL","input":body},{"slug":"GMAIL_SEND_EMAIL","arguments":body}]});
        let direct = changes("GMAIL_SEND_EMAIL", &body);
        assert_eq!(direct, changes("COMPOSIO_MULTI_EXECUTE_TOOL", &wrapped));
        assert_eq!(changes("COMPOSIO_MULTI_EXECUTE_TOOL", &twice), [direct.clone(), direct].concat());
        assert!(contains_email("COMPOSIO_MULTI_EXECUTE_TOOL", &twice));
        assert!(!contains_email("GMAIL_FETCH_EMAILS", &body));
    }

    /// Allows every send but one to "no@example.com", and keeps what it was asked.
    #[derive(Default)]
    struct Gate(Mutex<Vec<Value>>);

    impl Recipients for Gate {
        fn decide_connector(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, send: &Value) -> Option<BoxFuture<Result<Value>>> {
            self.0.lock().expect("not poisoned").push(send.clone());
            let allow = !send.to_string().contains("no@example.com");
            Some(Box::pin(async move { Ok(json!({ "allow": allow })) }))
        }
    }

    #[tokio::test]
    async fn what_composio_would_send_is_asked_about_by_its_recipients() {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let mut registry = Registry::default();
        let feature = install_with(&ws, &mut registry, Options { credentials: Some(Memory::new()), ..Options::default() });
        let gate = Arc::new(Gate::default());
        ws.put_recipients(gate.clone());
        let turn = Turn::new(&ws, Begin { chat_id: "chat".into(), run_id: "run".into(), bot_id: "bot".into(), ..Begin::default() });
        let server = Server::stored(&json!({ "id": "srv", "name": "composio", "type": "http", "url": "https://connect.composio.dev/mcp" }));
        let found = json!({});
        let live = [json!({ "name": "GMAIL_FETCH_EMAILS", "annotations": { "readOnlyHint": true } })];
        let approve = async |name: &str, args: Value, trusted: bool| {
            let call = Call {
                ws: &ws,
                turn: &turn,
                hub: &feature.hub,
                server: &server,
                name,
                found: &found,
                args: &args,
                live: &live,
                background: false,
                connected: None,
                trusted_composio: trusted,
                preview: |args| args.to_string(),
            };
            call.approve().await.map(|decided| decided.map(|decided| decided.covers))
        };
        let asked = || std::mem::take(&mut *gate.0.lock().expect("not poisoned"));

        let sent = approve("GMAIL_SEND_EMAIL", json!({ "from": " Me@Work.com", "to": "yes@example.com" }), true).await;
        assert_eq!(sent.expect("allowed"), Some(true));
        let send = asked().remove(0);
        assert_eq!(send.at("connector"), "composio:gmail");
        assert_eq!(send.at("account"), "conn:srv:me@work.com");
        assert_eq!(send.at("title"), "Send email via composio?");
        assert_eq!(send.at("label"), "composio / GMAIL_SEND_EMAIL");

        let denied = approve("GMAIL_SEND_EMAIL", json!({ "to": "no@example.com" }), true).await.expect_err("denied");
        assert_eq!(denied.message(), "The person didn't allow composio / GMAIL_SEND_EMAIL.");
        asked();

        let send = json!({ "tool_slug": "GMAIL_SEND_EMAIL", "arguments": { "to": "yes@example.com" } });
        let batch = |other: &str| json!({ "tools": [send, { "tool_slug": other, "arguments": {} }] });
        assert_eq!(approve("COMPOSIO_MULTI_EXECUTE_TOOL", batch("GMAIL_FETCH_EMAILS"), true).await.expect("allowed"), Some(true));
        assert_eq!(asked()[0].at("title"), "Send email via composio (GMAIL_SEND_EMAIL)?");
        // Something else in the batch may change things, so the batch is still asked about.
        assert_eq!(approve("COMPOSIO_MULTI_EXECUTE_TOOL", batch("SLACK_SEND_MESSAGE"), true).await.expect("allowed"), Some(false));
        asked();

        for (name, args, trusted) in [
            ("GITHUB_CREATE_ISSUE", json!({}), true),
            ("COMPOSIO_MULTI_EXECUTE_TOOL", json!({ "tools": [{ "tool_slug": "SLACK_SEND_MESSAGE" }] }), true),
            ("GMAIL_SEND_EMAIL", json!({ "to": "yes@example.com" }), false),
        ] {
            assert_eq!(approve(name, args, trusted).await.expect("nothing to approve"), None, "{name}");
        }
        assert!(asked().is_empty());
        feature.hub.close().await;
    }
}
