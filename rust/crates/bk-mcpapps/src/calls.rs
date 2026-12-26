//! What a view asks of its server: tools it may call, with the person's approval, and resources it reads.
//!
//! Follows `callTool`, `readResource`, `checkResourceScopeAllowed` and the helpers they use in
//! `desktop/desktop/mcp-apps.mjs`. A view's call goes to the server its card came from and nowhere else. It
//! passes the same checks as a bot's own call, and a tool that may change something asks the person first. An
//! email send names its recipients and account in the question, and the answer is a ticket good once, for those
//! recipients, that account and exactly those arguments.

use std::sync::Arc;

use bk_base::{Error, Json, Result, Value, js, json, refuse};
use bk_core::{
    approval_mode::approves,
    people::{agent_origin, is_routine_chat},
};
use bk_credentials::recipients::{
    People, SendWorkspace, can_use_recipient_grants_for_card, extract_email_send_targets, is_composio_email_send_tool, mode_allows_recipient_send,
    normalize_recipient_account,
};
use bk_mcp::{
    hooks::Asked,
    hub::{Commit, Server},
    names::{Fault, clip, sha256_hex},
    upstream::Alive,
};
use bk_secure::himalaya::{himalaya_send_kind, is_himalaya_server};
use bk_state::Chat;
use bk_tools::{
    background::{composio_server, composio_tool_blocked_in_background, is_background_turn, is_composio_endpoint, is_composio_server},
    scope::{composio_toolkit_from_slug, raw_mcp_operation_name},
};

use crate::{
    csp::visibility_of,
    views::{Found, MAX_VIEW_HTML, Views},
};

/// The most the arguments of a view's call may be, in characters of JSON.
pub const MAX_ARGS: usize = 200_000;
/// How long the person has to answer the question of an email send.
pub const TICKET_MS: i64 = 5 * 60_000;
/// The most questions waiting for an answer at once.
pub const MAX_TICKETS: usize = 128;

/// What a question about an email send was given for.
pub(crate) struct Ticket {
    chat_id: String,
    card_id: String,
    caller: String,
    server_id: String,
    tool: String,
    digest: String,
    expires: i64,
}

/// How a view's call is made.
#[derive(Clone, Copy, Debug, Default)]
pub struct CallOptions<'a> {
    /// The person said yes to the question this call came back with.
    pub approved: bool,
    /// The ticket of that question, for an email send.
    pub approval_id: &'a str,
    /// Who asks: the owner, or a member's id.
    pub caller: &'a str,
}

/// An outbound email a view's call would send.
struct Send {
    slug: String,
    connector: String,
    account: String,
    display_account: String,
    valid: bool,
    recipients: Vec<String>,
}

fn plain(error: Fault) -> Error {
    Error::new(error.to_string())
}

fn fault(error: Error) -> Fault {
    Fault::Plain(error.shown().to_owned())
}

/// `String(item?.tool_slug ?? item?.toolSlug ?? item?.slug ?? item?.name ?? "").trim()`: the tool a batch item names.
fn slug_of(item: &Value) -> String {
    let first = ["tool_slug", "toolSlug", "slug", "name"].iter().map(|key| item.at(key)).find(|value| !value.is_null());
    js::trim(&first.map(js::string).unwrap_or_default()).to_owned()
}

/// The first of these fields that is there (null and absent are not), as `a ?? b ?? c`.
fn first_of<'a>(args: &'a Value, keys: &[&str]) -> &'a Value {
    keys.iter().map(|key| args.at(key)).find(|value| !value.is_null()).unwrap_or(&Value::Null)
}

/// Whether a batch tool is verified to only read (it says so, and doesn't say it destroys).
fn read_only(tool: Option<&Value>) -> bool {
    tool.is_some_and(|tool| tool.at("annotations").yes("readOnlyHint") && !tool.at("annotations").yes("destructiveHint"))
}

/// The tool of a batch by its slug, in any case.
fn inner<'a>(live: &'a [Value], slug: &str) -> Option<&'a Value> {
    live.iter().find(|item| item.text("name").is_some_and(|name| name == slug || name.to_uppercase() == slug.to_uppercase()))
}

fn is_batch(tool: &str) -> bool {
    raw_mcp_operation_name(Some(tool), None).to_uppercase() == "COMPOSIO_MULTI_EXECUTE_TOOL"
}

fn batch_items(args: &Value) -> &[Value] {
    args.list("tools")
}

/// Sorted-key JSON, so a ticket is bound to the exact recipients, account and arguments.
fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!("{{{}}}", keys.into_iter().map(|key| format!("{}:{}", js::quoted(key), canonical(&fields[key.as_str()]))).collect::<Vec<_>>().join(","))
        }
        other => js::stringify(other),
    }
}

/// The account a standing grant of a Composio connection is bound to: the connection and, when named, the mailbox.
fn grant_account(server_id: &str, args: &Value) -> String {
    let account = normalize_recipient_account(first_of(args, &["connected_account_id", "connectedAccountId", "account", "from", "mailbox", "user_id"]));
    let id = js::trim(server_id).to_lowercase();
    if account.is_empty() { format!("conn:{id}") } else { format!("conn:{id}:{account}") }
}

/// Whether a stored Composio connection of the computer may use standing permissions to write to someone.
fn trusted_composio(servers: &[Value], server: &Value) -> bool {
    if !server.is_object() || server.truthy("_directConfig") || server.text("id").is_some_and(|id| id.starts_with("plugin-mcp:")) {
        return false;
    }
    let Some(current) = servers.iter().find(|item| item.text("id") == server.text("id") && item.yes("enabled")) else { return false };
    composio_server(servers).is_some_and(|found| std::ptr::eq(found, current)) || is_composio_endpoint(current)
}

/// The turn's facts as the standing permissions ask them, for a view's call (it has no task of its own).
struct CardSend {
    run_from_agent: bool,
    background: bool,
    automated: bool,
    special: bool,
    member: bool,
    owner_only: bool,
    invited: usize,
    approves_all: bool,
}

impl CardSend {
    fn of(views: &Views, chat: &Chat, run_id: &str) -> Self {
        let state = views.ws.read();
        let people = views.ws.people(&state);
        let run = state.run(run_id);
        let value = run.and_then(|run| serde_json::to_value(run).ok()).unwrap_or(Value::Null);
        Self {
            run_from_agent: run.is_some_and(|run| agent_origin(&run.extra).is_some()),
            background: is_background_turn(&value) || is_routine_chat(chat),
            automated: ["taskId", "workflowRunId", "reaction"].iter().any(|key| value.truthy(key)) || value.at("recovery").truthy("proactiveCheck"),
            special: ["helper", "subagent", "channel", "temporary", "hostDispatch"].iter().any(|key| chat.extra.truthy(key)),
            member: people.access(chat, &bk_core::people::Sender::default()).member,
            owner_only: people.is_owner_only(chat),
            invited: people.of(chat).invited.len(),
            approves_all: approves(&views.ws, &state, chat, run, &bk_core::people::Sender::default()),
        }
    }
}

impl SendWorkspace for CardSend {
    fn run_from_agent(&self) -> bool {
        self.run_from_agent
    }

    fn task_from_agent(&self) -> bool {
        false
    }

    fn background_or_routine(&self) -> bool {
        self.background
    }

    fn run_is_automated(&self) -> bool {
        self.automated
    }

    fn chat_is_special(&self) -> bool {
        self.special
    }

    fn caller_is_member(&self, _with_task: bool) -> bool {
        self.member
    }

    fn owner_only_chat(&self) -> bool {
        self.owner_only
    }

    fn people(&self) -> People {
        People::Invited(self.invited)
    }

    fn task_unattended(&self) -> bool {
        false
    }

    fn task_over(&self) -> bool {
        false
    }

    fn closing(&self) -> bool {
        false
    }

    fn approves_all(&self) -> bool {
        self.approves_all
    }

    async fn ask(&self, _card: Value) -> String {
        "cancel".to_owned()
    }
}

/// One view's call as it is checked, again and again, until it goes out.
struct Checked {
    views: Arc<Views>,
    chat: Chat,
    run_id: String,
    caller: String,
    server: Server,
    tool: Value,
    args: Value,
    card_server: String,
    name: String,
}

impl Checked {
    /// The chat's bot may still use this tool now: switched on, not off for it, in scope, and its arguments allowed.
    fn policy(&self) -> Result<()> {
        let views = &self.views;
        let turn = views.turn_of(&self.chat, &self.run_id, &self.caller);
        let asked = Asked { ws: &views.ws, turn: &turn, bot: &self.chat.bot_id };
        let background = views.hub.hooks.is_background(&views.ws, &turn);
        let why = views.hub.blocked(&asked, background, &self.server, &self.tool);
        if !why.is_empty() {
            return Err(Error::new(format!("This chat's bot can't use {} / {} any more (it {why}).", self.card_server, self.name)));
        }
        if let Some(reason) = views.hub.hooks.check_arguments(&asked, &self.server.row, &self.tool, &self.args) {
            return Err(Error::new(if reason.is_empty() {
                format!("{} / {} is not allowed by this turn's connector scope.", self.server.name, self.name)
            } else {
                reason
            }));
        }
        Ok(())
    }

    /// Right before a call goes out, and again before one is sent a second time on a new connection.
    fn alive(&self) -> Result<()> {
        let views = &self.views;
        let current = views.hub.integrations.servers().into_iter().find(|item| item.text("id") == Some(self.server.id.as_str()));
        let (gone, may_use, account) = {
            let state = views.ws.read();
            let people = views.ws.people(&state);
            let off = state.bot(&self.chat.bot_id).is_some_and(|bot| bot.extra.list("mcpOff").iter().any(|id| id.as_str() == Some(self.server.id.as_str())));
            let account = people.personal_account(&self.chat, &Views::sender(&self.caller), None);
            (off, people.access(&self.chat, &bk_core::people::Sender::default()).mcp, account)
        };
        let usable = current.as_ref().is_some_and(|server| views.usable_by(server.text("id").unwrap_or(""), account.as_deref()));
        if !current.as_ref().is_some_and(|server| server.yes("enabled")) || gone || !may_use || !usable {
            return Err(Error::new(format!("This chat's bot can't use {} / {} any more.", self.card_server, self.name)));
        }
        self.policy()
    }
}

impl Views {
    fn approval_mode(&self, chat: &Chat) -> String {
        let state = self.ws.read();
        // A card's button is pressed in Botkins, not on the channel.
        bk_core::rules::approval(&state, chat, &bk_core::people::Sender::default(), |chat| self.ws.channels().tool_profile(chat))
    }

    /// A call from a card's view. It goes only to that card's server, only to a tool the view may call, and a tool that
    /// may change something needs the person's yes (`approved`) unless the chat allows all.
    ///
    /// Answers `{ result }` (the tool's whole result, for the view), or `{ needsApproval }` for the window or phone to
    /// ask first. An email send, direct or inside a batch, never uses standing permissions outside a private chat of
    /// the owner, always shows its recipients and account, and is approved by a ticket bound to exactly those.
    pub async fn call_tool(
        self: &Arc<Self>,
        chat_id: Option<&str>,
        card_id: Option<&str>,
        name: &Value,
        args: Option<&Value>,
        how: CallOptions<'_>,
    ) -> Result<Value> {
        let found = self.find(chat_id, card_id)?;
        let caller = if js::trim(how.caller).is_empty() { bk_core::OWNER } else { js::trim(how.caller) }.to_owned();
        let card_server = found.server_name();
        let given = args.unwrap_or(&Value::Null);
        let outbound = is_composio_email_send_tool(name)
            || (name.as_str().is_some_and(is_batch) && batch_items(given).iter().any(|item| is_composio_email_send_tool(&Value::from(slug_of(item)))));
        if caller != bk_core::OWNER && outbound {
            return Err(Error::new(format!("Only the computer's owner can allow sending email from {card_server} in this view.")));
        }
        let (server, _payload, upstream) = self.origin(&found, &caller)?;
        let Some(name) = name.as_str().filter(|name| !name.is_empty()) else { refuse!("Name the tool.") };
        if let Some(args) = args
            && (!args.is_object() || js::len(&js::stringify(args)) > MAX_ARGS)
        {
            refuse!("Those arguments can't be sent.");
        }
        let args = args.cloned().unwrap_or_else(|| json!({}));
        let servers = self.hub.integrations.servers();
        let raw = servers.iter().find(|item| item.text("id") == Some(server.id.as_str())).unwrap_or(&server.row);
        let is_composio = is_composio_server(raw, &servers);
        let trusted = trusted_composio(&servers, raw);
        // Taken before any wait: the server's settings, sign-in and removal as they are now.
        let commit = self.hub.commit_guard(&server, false);
        let live = self.hub.fetch_list(&server, Some(upstream.clone()), false).await.map_err(plain)?;
        let Some(tool) = live.iter().find(|item| item.text("name") == Some(name)).filter(|tool| visibility_of(tool).app).cloned() else {
            refuse!("This view can't use that tool.");
        };
        if is_himalaya_server(raw) {
            match himalaya_send_kind(&tool, &args) {
                "" => {}
                "automatic" => refuse!("Himalaya Mail cannot enable automatic vacation replies because future recipients cannot be approved."),
                "implicit" => refuse!("Prepare the draft without send or no-save, then use message_send so the host can review the final email."),
                _ => refuse!("Send Himalaya Mail from the chat so the host can review the final email."),
            }
        }
        let check = Arc::new(Checked {
            views: self.clone(),
            chat: found.chat.clone(),
            run_id: found.run_id.clone(),
            caller: caller.clone(),
            server: server.clone(),
            tool: tool.clone(),
            args: args.clone(),
            card_server: card_server.clone(),
            name: name.to_owned(),
        });
        // The same policy as a bot's call, before any question and before anything reaches the server.
        check.policy()?;
        let sends = self.sends(&servers, raw, &tool, &args, &live, is_composio, trusted, &card_server)?;
        let facts = || CardSend::of(self, &found.chat, &found.run_id);
        let bot_id = found.chat.bot_id.clone();
        let covers = |sends: &[Send]| -> bool {
            if sends.is_empty() || !trusted {
                return false;
            }
            let Some(grants) = &self.recipients else { return false };
            if !can_use_recipient_grants_for_card(&facts(), &caller) {
                return false;
            }
            let Ok(grants) = grants.lock() else { return false };
            sends.iter().all(|send| {
                grants
                    .check_all(
                        &json!({"botId": bot_id, "channel": "email", "connector": send.connector, "recipients": send.recipients, "account": send.account}),
                    )
                    .is_some()
            })
        };
        // A member cannot send from the owner's account, including when the owner chose Approve all.
        if !sends.is_empty() && caller != bk_core::OWNER {
            return Err(Error::new(format!("Only the computer's owner can allow sending email from {card_server} in this view.")));
        }
        let by_mode = !sends.is_empty() && mode_allows_recipient_send(&facts());
        let standing = !by_mode && covers(&sends);
        let must_ask_for_email = !sends.is_empty() && !by_mode && !standing;
        let writes = !tool.at("annotations").yes("readOnlyHint");
        let needs_ordinary = writes && self.approval_mode(&found.chat) != "all";
        // A standing grant satisfies the ordinary question only when every other item of a batch is verified read-only.
        let standing_covers_all = standing
            && if is_composio_email_send_tool(&Value::from(tool.text("name").unwrap_or(""))) {
                true
            } else if is_batch(tool.text("name").unwrap_or("")) {
                batch_items(&args).iter().all(|item| {
                    let slug = slug_of(item);
                    is_composio_email_send_tool(&Value::from(slug.clone())) || read_only(inner(&live, &slug))
                })
            } else {
                false
            };
        let explicit = must_ask_for_email || (needs_ordinary && !standing_covers_all);
        let title = clip(Some(tool.at("title")).and_then(Value::as_str).filter(|title| !title.is_empty()).unwrap_or(name), 80);
        if !sends.is_empty() && explicit {
            let now = (self.now)();
            let digest = sha256_hex(
                &canonical(&json!({
                    "serverId": server.id,
                    "toolName": name,
                    "args": args,
                    "sends": sends.iter().map(|send| json!({"slug": send.slug, "connector": send.connector, "account": send.account, "recipients": send.recipients})).collect::<Vec<_>>(),
                })),
                64,
            );
            self.tickets.lock().retain(|_, ticket| ticket.expires > now);
            if !how.approved {
                let id = bk_base::uuid();
                let mut tickets = self.tickets.lock();
                tickets.insert(
                    id.clone(),
                    Ticket {
                        chat_id: found.chat.id.clone(),
                        card_id: found.id().to_owned(),
                        caller: caller.clone(),
                        server_id: server.id.clone(),
                        tool: name.to_owned(),
                        digest,
                        expires: now + TICKET_MS,
                    },
                );
                while tickets.len() > MAX_TICKETS {
                    tickets.shift_remove_index(0);
                }
                let mut recipients: Vec<&str> = Vec::new();
                for recipient in sends.iter().flat_map(|send| send.recipients.iter()) {
                    if !recipients.contains(&recipient.as_str()) {
                        recipients.push(recipient);
                    }
                }
                let mut accounts: Vec<&str> = Vec::new();
                for account in sends.iter().map(|send| send.display_account.as_str()).filter(|account| !account.is_empty()) {
                    if !accounts.contains(&account) {
                        accounts.push(account);
                    }
                }
                let mut ask = bk_base::Map::new();
                ask.insert("tool".into(), name.into());
                ask.insert("title".into(), title.into());
                ask.insert("server".into(), card_server.into());
                ask.insert("recipients".into(), json!(recipients));
                if !accounts.is_empty() {
                    ask.insert("account".into(), accounts.join(", ").into());
                }
                ask.insert("approvalId".into(), id.into());
                return Ok(json!({"needsApproval": ask}));
            }
            // An approval of an email send carries a ticket made for exactly this: the caller, chat, card, server, tool,
            // recipients, account and arguments. It is good once.
            let given = js::trim(how.approval_id);
            let mut tickets = self.tickets.lock();
            let fits = tickets.get(given).is_some_and(|ticket| {
                ticket.expires > now
                    && ticket.chat_id == found.chat.id
                    && ticket.card_id == found.id()
                    && ticket.caller == caller
                    && ticket.server_id == server.id
                    && ticket.tool == name
                    && ticket.digest == digest
            });
            if given.is_empty() || !fits {
                refuse!("Email send approval does not match the current recipients, account, or arguments; approve again.");
            }
            tickets.shift_remove(given);
        } else if explicit && !how.approved {
            return Ok(json!({"needsApproval": {"tool": name, "title": title, "server": card_server}}));
        }
        // The authority a silent send used, asked again after connection waits and on retries.
        let standing_only = standing && !explicit;
        let recheck = {
            let (views, chat, run_id, sends_now, caller, bot_id, facts_sends) = (
                self.clone(),
                found.chat.clone(),
                found.run_id.clone(),
                sends.len(),
                caller.clone(),
                bot_id.clone(),
                sends.iter().map(|send| (send.connector.clone(), send.recipients.clone(), send.account.clone())).collect::<Vec<_>>(),
            );
            move || -> Result<()> {
                let now = CardSend::of(&views, &chat, &run_id);
                if by_mode && !mode_allows_recipient_send(&now) {
                    refuse!("Approve all no longer applies to this send. Ask again.");
                }
                if standing_only && sends_now > 0 {
                    let allowed = views.recipients.as_ref().is_some_and(|grants| {
                        can_use_recipient_grants_for_card(&now, &caller)
                            && grants.lock().is_ok_and(|grants| {
                                facts_sends.iter().all(|(connector, recipients, account)| {
                                    grants
                                        .check_all(
                                            &json!({"botId": bot_id, "channel": "email", "connector": connector, "recipients": recipients, "account": account}),
                                        )
                                        .is_some()
                                })
                            })
                    });
                    if !allowed {
                        refuse!("The standing approval for these recipients no longer applies here, so nothing was sent. Ask again.");
                    }
                }
                Ok(())
            }
        };
        // Right before the call: the origin, the policy, the held connection and the recipients, all again.
        self.origin(&found, &caller)?;
        check.policy()?;
        recheck()?;
        if !commit.ok(true) || !self.hub.held(&server).is_some_and(|held| Arc::ptr_eq(&held, &upstream)) || upstream.closed() {
            return Err(Error::new(format!("This chat's bot can't use {card_server} / {name} any more.")));
        }
        if (by_mode || standing_only)
            && let Some(grants) = &self.recipients
        {
            let bot = { self.ws.read().bot(&found.chat.bot_id).map(|bot| (bot.id.clone(), bot.name.clone())) };
            let (id, bot_name) = bot.unwrap_or_default();
            let mut grants = grants.lock().map_err(|_| Error::new("The standing approvals can't be read."))?;
            for send in &sends {
                for recipient in &send.recipients {
                    let mut event = json!({"botId": id, "botName": if bot_name.is_empty() { id.clone() } else { bot_name.clone() }, "channel": "email", "connector": send.connector, "recipient": recipient});
                    if standing_only {
                        event["account"] = send.account.clone().into();
                    }
                    event["outcome"] = if by_mode { "allowed_by_mode" } else { "standing_allow" }.into();
                    grants.record_audit(&event)?;
                }
            }
        }
        let alive: Alive = {
            let (check, recheck) = (check.clone(), recheck.clone());
            Arc::new(move || check.alive().and_then(|()| recheck()).map_err(fault))
        };
        let result = self.hub.call(&server, &tool, &args, Some(&found.run_id), &alive, &commit, None).await.map_err(plain)?;
        alive().map_err(plain)?;
        let mut out = bk_base::Map::new();
        out.insert("content".into(), if result.at("content").is_array() { result.at("content").clone() } else { json!([]) });
        if result.truthy("structuredContent") {
            out.insert("structuredContent".into(), result.at("structuredContent").clone());
        }
        if result.truthy("_meta") {
            out.insert("_meta".into(), result.at("_meta").clone());
        }
        if result.truthy("isError") {
            out.insert("isError".into(), true.into());
        }
        Ok(json!({"result": out}))
    }

    /// The email sends a call would make, direct or inside a batch, and the refusals for a batch that mixes them with
    /// other changes and for a send whose recipients can't be shown.
    #[allow(clippy::too_many_arguments)]
    fn sends(
        &self,
        servers: &[Value],
        raw: &Value,
        tool: &Value,
        args: &Value,
        live: &[Value],
        is_composio: bool,
        trusted: bool,
        card_server: &str,
    ) -> Result<Vec<Send>> {
        let mut sends = Vec::new();
        let mut collect = |slug: &str, mail: &Value| {
            if !is_composio_email_send_tool(&Value::from(slug)) {
                return;
            }
            let targets = extract_email_send_targets(&if mail.is_null() { json!({}) } else { mail.clone() }, true);
            let toolkit = composio_toolkit_from_slug(Some(slug), None);
            let toolkit = if toolkit.is_empty() { "email".to_owned() } else { toolkit };
            let shown = normalize_recipient_account(first_of(mail, &["account", "account_id", "connected_account_id", "user_id", "from", "sender"]));
            sends.push(Send {
                slug: slug.to_owned(),
                connector: format!("composio:{toolkit}"),
                account: if trusted { grant_account(raw.text("id").unwrap_or(""), mail) } else { String::new() },
                display_account: if shown.is_empty() { card_server.to_owned() } else { shown },
                valid: targets.valid && !targets.recipients.is_empty(),
                recipients: if targets.valid { targets.recipients } else { Vec::new() },
            });
        };
        let name = tool.text("name").unwrap_or("");
        if is_composio_email_send_tool(&Value::from(name)) {
            collect(name, args);
        } else if is_composio && is_batch(name) {
            for item in batch_items(args) {
                let mail = [item.at("arguments"), item.at("args"), item.at("input")].into_iter().find(|value| !value.is_null()).unwrap_or(&Value::Null);
                collect(&slug_of(item), mail);
            }
        }
        let _ = servers;
        // An email approval names only recipients and account, so it can't also stand for other changes in the same batch.
        if !sends.is_empty() && is_batch(name) {
            let others: Vec<String> = batch_items(args)
                .iter()
                .map(slug_of)
                .filter(|slug| !is_composio_email_send_tool(&Value::from(slug.clone())) && !read_only(inner(live, slug)))
                .collect();
            if !others.is_empty() {
                return Err(Error::new(format!(
                    "This view batches an email send with other changes ({}). Send the email and make the other changes separately.",
                    others.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
                )));
            }
        }
        // An approval of opaque arguments is not an approval of the people it goes to.
        if sends.iter().any(|send| !send.valid || send.recipients.is_empty()) {
            refuse!("This view's email send names recipients that can't be shown, so it can't be approved. Use plain email addresses.");
        }
        Ok(sends)
    }

    /// Why a card's server may no longer be read from for this chat, or nothing. Checked before the connection and again
    /// right before the request. On Composio, a read is held to the card's own toolkit and the address the view was made
    /// with; one that can't be attributed is refused while any app scope is narrowed.
    fn resource_blocked(&self, found: &Found, server: &Server, payload: &Value, uri: &str, caller: &str) -> String {
        let turn = self.turn_of(&found.chat, &found.run_id, caller);
        let asked = Asked { ws: &self.ws, turn: &turn, bot: &found.chat.bot_id };
        let hooks = &self.hub.hooks;
        let servers = self.hub.integrations.servers();
        let raw = servers.iter().find(|item| item.text("id") == Some(server.id.as_str())).unwrap_or(&server.row);
        let is_composio = is_composio_server(raw, &servers);
        let reads = |name: &str| json!({"name": name, "annotations": {"readOnlyHint": true}});
        if hooks.setting(&self.ws, &found.chat.bot_id, &server.name).as_deref() == Some("off") {
            return "is set to Off".to_owned();
        }
        let why = hooks.blocked(&asked, &server.row, &reads("__resource_read__"));
        if !why.is_empty() {
            return if why == "is set to Off" { why } else { "is not allowed".to_owned() };
        }
        if !is_composio {
            return String::new();
        }
        // The toolkit comes only from what the host recorded for the card, never from an address the view gave.
        let recorded = payload.text("toolkit").map(|toolkit| js::trim(toolkit).to_lowercase()).filter(|toolkit| !toolkit.is_empty()).unwrap_or_else(|| {
            let name = [payload.at("tool").at("name"), found.card.at("tool")].into_iter().filter_map(Value::as_str).find(|name| !name.is_empty()).unwrap_or("");
            composio_toolkit_from_slug(Some(name), None)
        });
        if let Some(original) = payload.filled("uri") {
            let (was, asks) = (namespace(original), namespace(uri));
            let same = match (&was, &asks) {
                (Some(was), Some(asks)) => was.0 == asks.0 && if was.1.is_empty() { uri == original } else { was.1 == asks.1 },
                _ => false,
            };
            if !same {
                return "doesn't match this view's allowed resource origin".to_owned();
            }
        }
        if !recorded.is_empty() {
            let operation = format!("{}_RESOURCE_READ", recorded.to_uppercase());
            let settings = self.ws.read().settings().clone();
            let background = self.background_of(&found.run_id);
            if background && !composio_tool_blocked_in_background(&settings, &operation).is_empty() {
                return "is denied for background sync".to_owned();
            }
            let why = hooks.blocked(&asked, &server.row, &reads(&operation));
            if !why.is_empty() {
                return if why == "is set to Off" { format!("has {recorded} set to Off") } else { "is not allowed".to_owned() };
            }
        }
        // Only the exact address the host recorded is attributed to its toolkit.
        let exact = !recorded.is_empty() && payload.text("uri") == Some(uri);
        if !exact && self.scopes.composio_narrowed(&asked) {
            return "can't attribute this resource while app scopes are narrowed".to_owned();
        }
        String::new()
    }

    fn background_of(&self, run_id: &str) -> bool {
        self.ws.read().run(run_id).and_then(|run| serde_json::to_value(run).ok()).is_some_and(|run| is_background_turn(&run))
    }

    /// A resource a card's view reads from its own server. The scopes are checked before any connection is made.
    pub async fn read_resource(self: &Arc<Self>, chat_id: Option<&str>, card_id: Option<&str>, uri: &Value, caller: &str) -> Result<Value> {
        let found = self.find(chat_id, card_id)?;
        let caller = if js::trim(caller).is_empty() { bk_core::OWNER } else { js::trim(caller) }.to_owned();
        let card_server = found.server_name();
        let Some(uri) = uri.as_str().filter(|uri| !uri.is_empty() && js::len(uri) <= 2048) else { refuse!("That resource can't be read.") };
        let payload = self.payload(found.id())?;
        let bot_there = self.ws.read().bot(&found.chat.bot_id).is_some();
        let current = self.hub.integrations.servers().into_iter().find(|item| item.text("id") == payload.text("server"));
        if bot_there && let Some(current) = &current {
            let blocked = self.resource_blocked(&found, &Server::stored(current), &payload, uri, &caller);
            if !blocked.is_empty() {
                return Err(Error::new(format!("This chat's bot can't read resources from {card_server} any more (it {blocked}).")));
            }
        }
        let (server, _payload, upstream) = self.origin(&found, &caller)?;
        let blocked = self.resource_blocked(&found, &server, &payload, uri, &caller);
        if !blocked.is_empty() {
            return Err(Error::new(format!("This chat's bot can't read resources from {card_server} any more (it {blocked}).")));
        }
        // Checked again after the connection opens, right before the request goes out.
        let alive: Alive = {
            let (views, found, server, payload, uri, caller, card_server) =
                (self.clone(), found.clone(), server.clone(), payload.clone(), uri.to_owned(), caller.clone(), card_server.clone());
            Arc::new(move || -> std::result::Result<(), Fault> {
                let live = views.hub.integrations.servers().into_iter().find(|item| item.text("id") == Some(server.id.as_str()));
                let (bot_there, off, may_use, account) = {
                    let state = views.ws.read();
                    let people = views.ws.people(&state);
                    let bot = state.bot(&found.chat.bot_id);
                    (
                        bot.is_some(),
                        bot.is_some_and(|bot| bot.extra.list("mcpOff").iter().any(|id| id.as_str() == Some(server.id.as_str()))),
                        people.access(&found.chat, &bk_core::people::Sender::default()).mcp,
                        people.personal_account(&found.chat, &Views::sender(&caller), None),
                    )
                };
                let usable = live.as_ref().is_some_and(|live| views.usable_by(live.text("id").unwrap_or(""), account.as_deref()));
                if !bot_there || !live.as_ref().is_some_and(|live| live.yes("enabled")) || off || !may_use || !usable {
                    return Err(Fault::Plain(format!("This chat's bot can't use {card_server} any more.")));
                }
                let blocked = views.resource_blocked(&found, &server, &payload, &uri, &caller);
                if !blocked.is_empty() {
                    return Err(Fault::Plain(format!("This chat's bot can't read resources from {card_server} any more (it {blocked}).")));
                }
                Ok(())
            })
        };
        let read = upstream.read(uri, &alive).await.map_err(plain)?;
        alive().map_err(plain)?;
        if js::len(&js::stringify(&read)) > MAX_VIEW_HTML {
            refuse!("That resource is too big.");
        }
        Ok(json!({"contents": if read.at("contents").is_null() { json!([]) } else { read.at("contents").clone() }}))
    }

    /// Whether the connection a card's call would run on is still the hub's own: used by tests of the rules.
    #[doc(hidden)]
    pub fn commit_of(&self, server: &Server) -> Commit {
        self.hub.commit_guard(server, false)
    }
}

/// The scheme and authority of a resource address, to hold a read to the origin the view was made with.
fn namespace(address: &str) -> Option<(String, String)> {
    let parsed = url::Url::parse(js::trim(address)).ok()?;
    let host = match (parsed.host_str(), parsed.port()) {
        (Some(host), Some(port)) => format!("{}:{port}", host.to_lowercase()),
        (Some(host), None) => host.to_lowercase(),
        _ => String::new(),
    };
    Some((format!("{}:", parsed.scheme()), host))
}
