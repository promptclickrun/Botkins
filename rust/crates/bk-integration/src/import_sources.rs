//! The mail and calendar tools of the memory import (`discoverConnectorTools` of `desktop/desktop/memory-import.mjs`), served from
//! the tools the host has installed: the Mac's Mail, and the read-only tools of the MCP servers.
//!
//! A scan is the owner's own, in a chat and a run that exist only for it (`temporary`, `upkeep`, `noViews`): the bot's and the
//! computer's tool policy and Background Sync apply as to any background run. The scan's turn is never put among the workspace's
//! active turns, so nothing publishes it, asks a person, or shows a view. It is still counted ([`Scans`]): an update that the host installs by itself
//! waits for it, as for a turn. What is offered:
//! - from the Mac, `mail_search` and nothing that sends or changes;
//! - from the servers, a tool the server itself says only reads, as its live list says it again when the call is made.
//!
//! Every call looks at the scan first and again once it has waited, and ends at once when the scan is stopped or over. Nothing here
//! holds the workspace's state across a wait, and nothing outlives a call: the hosts are held weakly and the tools of a scan hold
//! only what they were given.

use std::{
    future::Future,
    sync::{
        Arc, Weak,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Map, Result, Value, js, json, now_ms};
use bk_core::{Begin, BoxFuture, OWNER, Turn, Workspace};
use bk_mac::{
    mac::MacTools,
    mac_tools::{Act, Definition, Listing, definitions},
};
use bk_mcp::{
    feature::McpFeature,
    hooks::Asked,
    hub::{Prepare, Server, model_may},
    names::{Fault, result_text, safe_to_repeat},
    upstream::Alive,
};
use bk_memory_import::{
    connectors::ConnectorTool,
    sources::{Scan, Sources},
};
use bk_state::{Chat, Doc, Run};
use bk_tools::{
    background::{allow_background_server, is_mac_source_allowed_in_background, is_mcp_server_allowed_in_background},
    mcp_catalog::proxy_name,
    prepare::decide,
    tools::Tools,
};
use futures_util::future::{Either, select};

const INACTIVE: &str = "This turn is no longer active";
const STOPPED: &str = "Import cancelled.";
const NEVER: &str = "never";
const MAC_MAIL: &str = "Mac Mail";
const MAIL_SEARCH: &str = "mail_search";
/// How often a call that waits looks at whether the scan was stopped.
const POLL: Duration = Duration::from_millis(100);
/// The most tools of the servers a scan holds.
const MAX_REMOTE_TOOLS: usize = 256;

/// The tools of the memory import, for [`bk_memory_import::Options::sources`].
pub struct ImportSources(Arc<Inner>);

/// How many reads of mail or calendar are under way, kept in the workspace's services for whoever must not cut one short.
#[derive(Default)]
pub struct Scans(AtomicUsize);

impl Scans {
    pub fn none(&self) -> bool {
        self.0.load(Ordering::Relaxed) == 0
    }
}

/// One read that is counted until it is dropped.
struct Under(Arc<Scans>);

impl Drop for Under {
    fn drop(&mut self) {
        self.0.0.fetch_sub(1, Ordering::Relaxed);
    }
}

impl ImportSources {
    /// `tools` is the policy's own, as installed: `bk_tools::install(..).tools`. A host without Mac tools or MCP servers passes none,
    /// and offers no tools of them.
    pub fn new(ws: &Arc<Workspace>, tools: &Arc<Tools>, mac: Option<&Arc<MacTools>>, mcp: Option<&Arc<McpFeature>>) -> Arc<Self> {
        let scans = ws.services.get_or_put(Scans::default);
        let (ws, tools, mac, mcp) = (Arc::downgrade(ws), Arc::downgrade(tools), mac.map(Arc::downgrade), mcp.map(Arc::downgrade));
        Arc::new(Self(Arc::new(Inner { ws, tools, mac, mcp, scans })))
    }
}

struct Inner {
    ws: Weak<Workspace>,
    tools: Weak<Tools>,
    mac: Option<Weak<MacTools>>,
    mcp: Option<Weak<McpFeature>>,
    scans: Arc<Scans>,
}

/// A tool of a server that may be offered: the server it is of, what the server says of it, and how it is named to the importer.
struct Candidate {
    server: Arc<Server>,
    stored: Value,
    name: String,
    family: String,
}

impl Candidate {
    fn operation(&self) -> String {
        js::string(self.stored.at("name"))
    }
}

fn over(scan: &Scan) -> bool {
    scan.is_stopped() || scan.ended.load(Ordering::Relaxed)
}

fn live(scan: &Scan) -> Result<()> {
    if over(scan) { Err(Error::new(STOPPED)) } else { Ok(()) }
}

fn fault(error: Fault) -> Error {
    Error::new(error.to_string())
}

/// What `work` comes to, unless the scan is stopped or over first: then the work is dropped.
async fn unless_stopped<T>(scan: &Scan, work: impl Future<Output = T>) -> Result<T> {
    let stop = std::pin::pin!(async {
        while !over(scan) {
            tokio::time::sleep(POLL).await;
        }
    });
    match select(std::pin::pin!(work), stop).await {
        Either::Left((done, _)) => Ok(done),
        Either::Right(_) => Err(Error::new(STOPPED)),
    }
}

fn map_of(value: Value) -> Map {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// The chat and the run of a scan as the tool policy sees them: the owner's, temporary, background, with no views. Never
/// registered as active, and never in the state.
fn synthetic(ws: &Arc<Workspace>, bot: &str, scan: &Scan) -> Arc<Turn> {
    let now = now_ms();
    let chat = Chat::from_map(map_of(json!({"id": scan.chat_id, "botId": bot, "title": "Memory import", "time": now, "temporary": true})));
    let run = Run::from_map(map_of(
        json!({"id": scan.run_id, "chatId": scan.chat_id, "botId": bot, "time": now, "status": "Working", "upkeep": true, "noViews": true}),
    ));
    Turn::new(
        ws,
        Begin { chat_id: scan.chat_id.clone(), run_id: scan.run_id.clone(), bot_id: bot.to_owned(), view: Some(chat), own_run: Some(run), ..Begin::default() },
    )
}

/// `mail_search` as the policy is asked of it. What sends is never offered, so never asked.
fn mail_view() -> Value {
    json!({
        "name": MAIL_SEARCH, "family": "mac", "readOnly": true,
        "sourceMeta": {"kind": "mac", "connector": "mac_mail", "operation": MAIL_SEARCH, "readOnly": true}
    })
}

/// A tool of a server whose own list says it only reads, as the policy is asked of it.
fn remote_view(name: &str, family: &str) -> Value {
    json!({
        "name": name, "family": family, "readOnly": true, "annotations": {"readOnlyHint": true},
        "sourceMeta": {"kind": if family == "composio" { "composio" } else { "mcp" }, "serverFamily": family, "readOnly": true}
    })
}

/// The Mac's tools a scan may be offered: `mail_search` while Mail is on, and, in a background run, only when Background Sync
/// allows Mail.
fn mail_definitions(levels: &Value, mail_in_background: bool) -> Vec<Definition> {
    let listing = Listing { levels, status: None, background: true, attended: false, imessage_in_background: false, mail_in_background };
    definitions(&listing).into_iter().filter(|def| matches!(def.act, Act::MailSearch)).collect()
}

/// The tools of the servers that a scan may be offered: the server allows background reads and the importer's filter lets it
/// through, the tool is for the model, and the server says it only reads. Names are the ones the model sees, each once.
fn read_only_tools<'a>(
    servers: impl IntoIterator<Item = (&'a Server, &'a [Value])>,
    allow: &dyn Fn(&Value) -> bool,
    family_of: &dyn Fn(&Server) -> String,
    limit: usize,
) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::new();
    for (server, tools) in servers {
        if !is_mcp_server_allowed_in_background(&server.row) || !allow(&server.row) {
            continue;
        }
        let (shared, family) = (Arc::new(server.clone()), family_of(server));
        for tool in tools {
            if out.len() >= limit {
                return out;
            }
            let Some(raw) = tool.text("name").filter(|name| !name.is_empty()) else { continue };
            if !model_may(tool) || !safe_to_repeat(tool) {
                continue;
            }
            let name = proxy_name(&server.name, raw);
            if out.iter().any(|found| found.name == name) {
                continue;
            }
            out.push(Candidate { server: shared.clone(), stored: tool.clone(), name, family: family.clone() });
        }
    }
    out
}

impl Inner {
    fn hosts(&self) -> Option<(Arc<Workspace>, Arc<Tools>)> {
        Some((self.ws.upgrade()?, self.tools.upgrade()?))
    }

    fn mac(&self) -> Option<Arc<MacTools>> {
        self.mac.as_ref()?.upgrade()
    }

    fn mcp(&self) -> Option<Arc<McpFeature>> {
        self.mcp.as_ref()?.upgrade()
    }

    /// What the bot's and the computer's policy make of a whole server. A workspace that is gone keeps every server out.
    fn setting(&self, bot: &str, server: &str) -> String {
        let Some((ws, tools)) = self.hosts() else { return "off".to_owned() };
        let state = ws.read();
        let policy = tools.mcp_server_policy(&state, bot, server);
        policy.text("setting").unwrap_or_default().to_owned()
    }

    /// "always" or "deferred" when the policy lets a background scan of this bot use the tool, else "never". Only the tools this
    /// module offers are asked about.
    fn policy(&self, bot: &str, scan: &Scan, name: &str, family: &str) -> &'static str {
        if over(scan) {
            return NEVER;
        }
        let Some((ws, tools)) = self.hosts() else { return NEVER };
        if ws.is_closing() {
            return NEVER;
        }
        let shown = if family == "mac" {
            if name != MAIL_SEARCH {
                return NEVER;
            }
            mail_view()
        } else if name.contains("__") {
            remote_view(name, family)
        } else {
            return NEVER;
        };
        let turn = synthetic(&ws, bot, scan);
        let state = ws.read();
        if state.bot(bot).is_none() {
            return NEVER;
        }
        match decide(&tools, &ws, &state, &turn, bot, name, Some(&shown), Some(family), None) {
            "always" => "always",
            "deferred" => "deferred",
            _ => NEVER,
        }
    }

    fn require_mail(&self, ws: &Workspace, mac: &MacTools, scan: &Scan, bot: &str) -> Result<()> {
        live(scan)?;
        if ws.is_closing() || !mac.available() || mail_definitions(&mac.levels(ws), true).is_empty() {
            return Err(Error::new(INACTIVE));
        }
        if !is_mac_source_allowed_in_background(ws.read().settings(), "mail") {
            return Err(Error::new("Mail background sync is denied, so it cannot be read in background runs."));
        }
        if self.policy(bot, scan, MAIL_SEARCH, "mac") == NEVER {
            return Err(Error::new(format!("Tool \"{MAIL_SEARCH}\" is not allowed in this turn.")));
        }
        Ok(())
    }

    async fn read_mail(self: &Arc<Self>, scan: &Scan, bot: &str, args: Value) -> Result<Value> {
        let (Some((ws, _)), Some(mac)) = (self.hosts(), self.mac()) else { return Err(Error::new(INACTIVE)) };
        self.require_mail(&ws, &mac, scan, bot)?;
        let args = if args.is_null() { json!({}) } else { args };
        let answer = unless_stopped(scan, mac.mail_search(&ws, &args)).await??;
        self.require_mail(&ws, &mac, scan, bot)?;
        Ok(answer)
    }

    /// Why a tool of a server may not run now, in a sentence, or nothing. Asked before anything connects and after every wait.
    fn refusal(&self, scan: &Scan, bot: &str, turn: &Arc<Turn>, item: &Candidate) -> Option<String> {
        if over(scan) {
            return Some(INACTIVE.to_owned());
        }
        let (Some((ws, _)), Some(mcp)) = (self.hosts(), self.mcp()) else { return Some(INACTIVE.to_owned()) };
        if ws.is_closing() {
            return Some(INACTIVE.to_owned());
        }
        let named = |why: &str| Some(format!("{} / {} {why}, so it wasn't run.", item.server.name, item.operation()));
        if self.policy(bot, scan, &item.name, &item.family) == NEVER {
            return named("is no longer allowed for this bot");
        }
        let rows = mcp.integrations.servers();
        let Some(current) = rows.iter().find(|row| row.text("id") == Some(item.server.id.as_str())).filter(|row| row.yes("enabled")) else {
            return named("is switched off");
        };
        if !mcp.integrations.usable_by(&item.server.id, OWNER) {
            return named("isn't an account the owner uses");
        }
        let off = ws
            .read()
            .bot(bot)
            .and_then(|found| found.extra.get("mcpOff").cloned())
            .is_some_and(|list| list.as_array().into_iter().flatten().any(|id| id.as_str() == Some(item.server.id.as_str())));
        if off {
            return named("is off for this bot");
        }
        if !allow_background_server(&rows, current, |name| self.setting(bot, name)) {
            return named("is off or denied for background sync");
        }
        let why = mcp.hub.hooks.blocked(&Asked { ws: &ws, turn, bot }, &item.server.row, &item.stored);
        if why.is_empty() { None } else { named(&why) }
    }

    fn alive(self: &Arc<Self>, scan: &Scan, bot: &str, turn: &Arc<Turn>, item: &Arc<Candidate>) -> Alive {
        let (me, scan, bot, turn, item) = (self.clone(), scan.clone(), bot.to_owned(), turn.clone(), item.clone());
        Arc::new(move || match me.refusal(&scan, &bot, &turn, &item) {
            None => Ok(()),
            Some(why) => Err(Fault::Plain(why)),
        })
    }

    /// One read of a tool of a server: the server's own live list must still call it a read, the bot's policy must still allow it,
    /// and nothing asks anyone.
    async fn read_remote(self: &Arc<Self>, scan: &Scan, bot: &str, turn: &Arc<Turn>, item: &Arc<Candidate>, args: Value) -> Result<Value> {
        live(scan)?;
        let Some(mcp) = self.mcp() else { return Err(Error::new(INACTIVE)) };
        if self.policy(bot, scan, &item.name, &item.family) == NEVER {
            return Err(Error::new(format!("Tool \"{}\" is not allowed in this turn.", item.name)));
        }
        let hub = mcp.hub.clone();
        let (server, operation) = (&item.server, item.operation());
        let alive = self.alive(scan, bot, turn, item);
        let commit = hub.commit_guard(server, false);
        let listed = unless_stopped(scan, hub.verified_list(server, &operation, &alive, &commit)).await?;
        let (_upstream, list) = match listed {
            Ok(found) => found,
            Err(error) => return Err(fault(hub.call_failed(server, &item.stored, error, &commit).await)),
        };
        alive().map_err(fault)?;
        let changed = || Error::new(format!("{} changed while this call waited, so {operation} wasn't run.", server.name));
        if !commit.ok(true) {
            return Err(changed());
        }
        let Some(found) =
            list.iter().find(|tool| tool.text("name") == Some(operation.as_str())).filter(|tool| model_may(tool) && safe_to_repeat(tool)).cloned()
        else {
            return Err(Error::new(format!("{} / {operation} is no longer a read-only tool, so it wasn't run.", server.name)));
        };
        let args = if args.is_null() { json!({}) } else { args };
        let ws = self.ws.upgrade().ok_or_else(|| Error::new(INACTIVE))?;
        let refused = hub.hooks.check_arguments(&Asked { ws: &ws, turn, bot }, &server.row, &found, &args);
        if let Some(why) = refused {
            return Err(Error::new(why));
        }
        let result = unless_stopped(scan, hub.call(server, &found, &args, Some(&turn.run_id), &alive, &commit, None)).await?.map_err(fault)?;
        alive().map_err(fault)?;
        if result.yes("isError") {
            let text = result_text(&result);
            return Err(Error::new(if text.is_empty() { "The tool failed.".to_owned() } else { text }));
        }
        live(scan)?;
        Ok(result)
    }

    async fn list_remote(self: &Arc<Self>, bot: &str, scan: &Scan, allow: Arc<dyn Fn(&Value) -> bool + Send + Sync>) -> Result<Vec<ConnectorTool>> {
        live(scan)?;
        let (Some((ws, _)), Some(mcp)) = (self.hosts(), self.mcp()) else { return Ok(Vec::new()) };
        if ws.is_closing() {
            return Err(Error::new(INACTIVE));
        }
        let hub = mcp.hub.clone();
        let filter = {
            let allow = allow.clone();
            move |server: &Server| allow(&server.row)
        };
        let mut how = Prepare::new(OWNER);
        how.route_all = true;
        how.allow = Some(&filter);
        let routed = unless_stopped(scan, hub.prepare(bot, how)).await?;
        live(scan)?;
        let found =
            read_only_tools(routed.values().map(|(server, list)| (server, list.as_slice())), &*allow, &|server| hub.identity(server).family, MAX_REMOTE_TOOLS);
        let turn = synthetic(&ws, bot, scan);
        Ok(found
            .into_iter()
            .map(|item| {
                let item = Arc::new(item);
                let parameters =
                    if item.stored.at("inputSchema").is_object() { item.stored.at("inputSchema").clone() } else { json!({"type": "object", "properties": {}}) };
                let (me, scan, bot, turn, call_item) = (self.clone(), scan.clone(), bot.to_owned(), turn.clone(), item.clone());
                ConnectorTool {
                    name: item.name.clone(),
                    server_name: item.server.name.clone(),
                    family: Some(item.family.clone()),
                    parameters,
                    call: Arc::new(move |args| {
                        let (me, scan, bot, turn, item) = (me.clone(), scan.clone(), bot.clone(), turn.clone(), call_item.clone());
                        Box::pin(async move { me.read_remote(&scan, &bot, &turn, &item, args).await })
                    }),
                }
            })
            .collect())
    }
}

impl Sources for ImportSources {
    fn begin(&self, _scan: &Scan) -> Box<dyn Send> {
        self.0.scans.0.fetch_add(1, Ordering::Relaxed);
        Box::new(Under(self.0.scans.clone()))
    }

    fn mac_tools(&self, bot_id: &str, scan: &Scan) -> Vec<ConnectorTool> {
        let inner = &self.0;
        if over(scan) {
            return Vec::new();
        }
        let (Some((ws, _)), Some(mac)) = (inner.hosts(), inner.mac()) else { return Vec::new() };
        if ws.is_closing() || !mac.available() {
            return Vec::new();
        }
        let levels = mac.levels(&ws);
        let mail_in_background = is_mac_source_allowed_in_background(ws.read().settings(), "mail");
        mail_definitions(&levels, mail_in_background)
            .into_iter()
            .map(|def| {
                let (me, scan, bot) = (inner.clone(), scan.clone(), bot_id.to_owned());
                ConnectorTool {
                    name: def.name.to_owned(),
                    server_name: MAC_MAIL.to_owned(),
                    family: Some("mac".to_owned()),
                    parameters: def.parameters,
                    call: Arc::new(move |args| {
                        let (me, scan, bot) = (me.clone(), scan.clone(), bot.clone());
                        Box::pin(async move { me.read_mail(&scan, &bot, args).await })
                    }),
                }
            })
            .collect()
    }

    fn servers(&self) -> Option<Vec<Value>> {
        Some(self.0.mcp()?.integrations.servers())
    }

    fn server_setting(&self, bot_id: &str, server: &str) -> String {
        self.0.setting(bot_id, server)
    }

    fn mcp_tools(&self, bot_id: &str, scan: &Scan, allow_server: Arc<dyn Fn(&Value) -> bool + Send + Sync>) -> BoxFuture<Result<Vec<ConnectorTool>>> {
        let (inner, bot, scan) = (self.0.clone(), bot_id.to_owned(), scan.clone());
        Box::pin(async move { inner.list_remote(&bot, &scan, allow_server).await })
    }

    fn policy(&self, bot_id: &str, scan: &Scan, tool: &ConnectorTool) -> String {
        self.0.policy(bot_id, scan, &tool.name, tool.family.as_deref().unwrap_or_default()).to_owned()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize};

    use bk_core::{Headless, Opening, Registry};
    use bk_mac::{
        launch::{Launcher, Run as Launched},
        mac::Options,
    };
    use bk_state::Bot;
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct World {
        ws: Arc<Workspace>,
        tools: Arc<Tools>,
        _dir: tempfile::TempDir,
    }

    fn world() -> World {
        let dir = tempfile::tempdir().expect("a folder");
        let opening =
            Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        let ws = Workspace::open(opening).expect("a workspace");
        ws.write().bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        let mut registry = Registry::default();
        let installed = bk_tools::install(&ws, &mut registry);
        installed.tools.set_catalog_extras(|_| bk_mac::mac_tools::catalog_tools(None).iter().map(|tool| tool.to_value(None)).collect());
        ws.set_registry(registry);
        for feature in ws.every_feature() {
            feature.migrate(&mut ws.write());
            feature.start(&ws);
        }
        World { ws, tools: installed.tools.clone(), _dir: dir }
    }

    fn scan() -> Scan {
        Scan { run_id: "import-scan-test".into(), chat_id: "import-scan-test".into(), stopped: Arc::default(), ended: Arc::default() }
    }

    fn stop(scan: &Scan) {
        scan.stopped.store(true, Ordering::Relaxed);
    }

    fn set_mail(world: &World, level: &str) {
        world.ws.write().settings_mut()["macTools"] = json!({"imessage": "off", "mail": level});
    }

    fn set_policy(world: &World, tool: &str, setting: &str) {
        world.tools.set_bot_tool_policy(&world.ws, "pip", &json!(tool), &json!(setting), &json!({})).expect("the bot's own choice");
    }

    fn allowed(policy: &str) -> bool {
        matches!(policy, "always" | "deferred")
    }

    fn named(name: &str, family: &str) -> ConnectorTool {
        ConnectorTool {
            name: name.into(),
            server_name: "Synthetic".into(),
            family: Some(family.into()),
            parameters: json!({}),
            call: Arc::new(|_| Box::pin(async { Ok(Value::Null) })),
        }
    }

    /// A Mac that answers every Mail script with no messages, and counts the asks.
    #[derive(Default)]
    struct Counting(AtomicUsize);

    impl Launcher for Counting {
        fn launch(&self, _file: &str, _args: &[String], _timeout: Duration) -> BoxFuture<Launched> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Launched::ok(r#"{"messages":[],"total":0}"#) })
        }
    }

    fn mac_with(launcher: &Arc<Counting>) -> Arc<MacTools> {
        MacTools::new(Options { launcher: launcher.clone(), ..Options::new("darwin") })
    }

    #[test]
    fn only_a_mail_search_is_offered_from_the_mac() {
        let on = json!({"imessage": "interact", "mail": "interact"});
        let names = |levels: &Value, background_ok: bool| mail_definitions(levels, background_ok).iter().map(|def| def.name).collect::<Vec<_>>();
        assert_eq!(names(&on, true), [MAIL_SEARCH], "no send, no iMessage, no read of one message");
        assert_eq!(names(&json!({"imessage": "interact", "mail": "off"}), true), Vec::<&str>::new(), "Mail is off");
        assert_eq!(names(&on, false), Vec::<&str>::new(), "Background Sync denies Mail");
    }

    #[test]
    fn only_tools_the_server_says_only_read_are_offered_from_allowed_servers() {
        let open = Server::stored(&json!({"id": "s1", "name": "Mail Box", "enabled": true}));
        let denied = Server::stored(&json!({"id": "s2", "name": "Denied", "enabled": true, "backgroundSync": "deny"}));
        let tools = vec![
            json!({"name": "search", "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": true}}),
            json!({"name": "send", "annotations": {}}),
            json!({"name": "unmarked"}),
            json!({"name": "wipe", "annotations": {"readOnlyHint": true, "destructiveHint": true}}),
            json!({"name": "hidden", "annotations": {"readOnlyHint": true}, "_meta": {"ui": {"visibility": ["app"]}}}),
            json!({"name": "search", "annotations": {"readOnlyHint": true}}),
        ];
        let family = |server: &Server| server.name.to_lowercase();
        let list = |allow: &dyn Fn(&Value) -> bool, limit: usize| {
            read_only_tools([(&open, tools.as_slice()), (&denied, tools.as_slice())], allow, &family, limit)
                .into_iter()
                .map(|item| (item.name, item.family))
                .collect::<Vec<_>>()
        };
        assert_eq!(list(&|_| true, 8), [("Mail_Box__search".to_owned(), "mail box".to_owned())]);
        assert!(list(&|row| row.text("name") != Some("Mail Box"), 8).is_empty(), "the importer's filter keeps a server out");
        assert!(list(&|_| true, 0).is_empty(), "the most it holds");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_refused_policy_keeps_a_tool_out() {
        let world = world();
        let mac = mac_with(&Arc::default());
        let sources = ImportSources::new(&world.ws, &world.tools, Some(&mac), None);
        let scan = scan();
        let search = named(MAIL_SEARCH, "mac");

        set_policy(&world, MAIL_SEARCH, "always");
        assert_eq!(sources.policy("pip", &scan, &search), "never", "a bot policy cannot opt into background reads");
        world.ws.write().settings_mut()["backgroundSync"] = json!({"mac": {"mail": "allow"}});
        assert!(allowed(&sources.policy("pip", &scan, &search)), "the bot allows it");
        set_policy(&world, MAIL_SEARCH, "off");
        assert_eq!(sources.policy("pip", &scan, &search), "never", "the bot turned it off");

        set_policy(&world, MAIL_SEARCH, "always");
        world.ws.write().settings_mut()["backgroundSync"] = json!({"mac": {"mail": "deny"}});
        assert_eq!(sources.policy("pip", &scan, &search), "never", "Background Sync denies Mail");
        world.ws.write().settings_mut()["backgroundSync"] = json!({"mac": {"mail": "allow"}});

        assert_eq!(sources.policy("pip", &scan, &named("mail_send", "mac")), "never", "a send is never offered");
        assert_eq!(sources.policy("pip", &scan, &named("imessage_chats", "mac")), "never", "only Mail is");
        assert_eq!(sources.policy("pip", &scan, &named("anything", "other")), "never", "nor what this does not serve");
        stop(&scan);
        assert_eq!(sources.policy("pip", &scan, &search), "never", "a scan that was stopped");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn mail_is_discovered_read_as_the_owner_and_stops_with_the_scan() {
        let world = world();
        let launcher = Arc::new(Counting::default());
        let mac = mac_with(&launcher);
        let sources = ImportSources::new(&world.ws, &world.tools, Some(&mac), None);
        set_mail(&world, "read");
        set_policy(&world, MAIL_SEARCH, "always");

        let scan = scan();
        assert!(sources.mac_tools("pip", &scan).is_empty(), "no implicit background access");
        world.ws.write().settings_mut()["backgroundSync"] = json!({"mac": {"mail": "allow"}});
        let found = sources.mac_tools("pip", &scan);
        assert_eq!(
            found.iter().map(|tool| (tool.name.as_str(), tool.server_name.as_str(), tool.family.as_deref())).collect::<Vec<_>>(),
            [(MAIL_SEARCH, MAC_MAIL, Some("mac"))]
        );
        assert!(found[0].parameters.at("properties").is_object(), "the tool's own schema");
        assert!(allowed(&sources.policy("pip", &scan, &found[0])));

        (found[0].call)(json!({})).await.expect("a read of Mail");
        assert_eq!(launcher.0.load(Ordering::SeqCst), 1);

        stop(&scan);
        let refused = (found[0].call)(json!({})).await.expect_err("a stopped scan reads nothing");
        assert_eq!(refused.message(), STOPPED);
        assert_eq!(launcher.0.load(Ordering::SeqCst), 1, "Mail was not asked again");
        assert!(sources.mac_tools("pip", &scan).is_empty(), "nothing is offered to a stopped scan");

        let ended = Scan { stopped: Arc::default(), ended: Arc::new(AtomicBool::new(true)), ..scan.clone() };
        assert!(sources.mac_tools("pip", &ended).is_empty(), "nor to one that is over");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_read_that_policy_or_background_sync_refuses_never_reaches_mail() {
        let world = world();
        let launcher = Arc::new(Counting::default());
        let mac = mac_with(&launcher);
        let sources = ImportSources::new(&world.ws, &world.tools, Some(&mac), None);
        set_mail(&world, "read");
        set_policy(&world, MAIL_SEARCH, "always");
        let scan = scan();
        assert!(sources.mac_tools("pip", &scan).is_empty(), "no implicit background access");
        world.ws.write().settings_mut()["backgroundSync"] = json!({"mac": {"mail": "allow"}});
        let found = sources.mac_tools("pip", &scan);
        assert_eq!(found.len(), 1);

        set_policy(&world, MAIL_SEARCH, "off");
        assert!((found[0].call)(json!({})).await.is_err(), "the policy changed after discovery");
        set_policy(&world, MAIL_SEARCH, "always");
        world.ws.write().settings_mut()["backgroundSync"] = json!({"mac": {"mail": "deny"}});
        let denied = (found[0].call)(json!({})).await.expect_err("denied");
        assert!(denied.message().contains("background sync is denied"), "{}", denied.message());
        assert!(sources.mac_tools("pip", &scan).is_empty());
        assert_eq!(launcher.0.load(Ordering::SeqCst), 0, "Mail was never asked");

        set_mail(&world, "off");
        world.ws.write().settings_mut()["backgroundSync"] = json!({"mac": {"mail": "allow"}});
        assert!(sources.mac_tools("pip", &scan).is_empty(), "Mail is off");
        assert!((found[0].call)(json!({})).await.is_err());
        set_mail(&world, "read");
        world.ws.write().bots_mut().clear();
        assert!((found[0].call)(json!({})).await.is_err());
        assert_eq!(launcher.0.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_host_without_servers_offers_none_and_a_stopped_scan_lists_none() {
        let world = world();
        let sources = ImportSources::new(&world.ws, &world.tools, None, None);
        let scan = scan();
        assert!(sources.servers().is_none());
        assert!(sources.mac_tools("pip", &scan).is_empty());
        let listed = sources.mcp_tools("pip", &scan, Arc::new(|_| true)).await;
        assert!(listed.is_ok_and(|tools| tools.is_empty()));

        stop(&scan);
        let refused = sources.mcp_tools("pip", &scan, Arc::new(|_| true)).await;
        assert!(refused.is_err(), "a stopped scan lists nothing");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn work_that_waits_ends_when_the_scan_is_stopped() {
        let scan = scan();
        assert_eq!(unless_stopped(&scan, async { 7 }).await.ok(), Some(7));

        let flag = scan.stopped.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            flag.store(true, Ordering::Relaxed);
        });
        let waited = unless_stopped(&scan, std::future::pending::<()>()).await;
        assert_eq!(waited.err().map(|error| error.message().to_owned()), Some(STOPPED.to_owned()));

        let over = Scan { stopped: Arc::default(), ended: Arc::new(AtomicBool::new(true)), ..scan };
        assert!(unless_stopped(&over, std::future::pending::<()>()).await.is_err());
    }
}
