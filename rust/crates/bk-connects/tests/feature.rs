//! The feature on a real workspace: every call it registers, who a call is for, and the parts it puts in the host.

#![cfg(unix)]

use std::sync::Arc;

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, json};
use bk_connects::{
    composio::Composio,
    connects::Connects,
    feature::{MarketExtras, Parts, install},
    mcp_catalog::catalog,
};
use bk_core::{Args, BoxFuture, Call, Caller, Device, Headless, Opening, Registry, Workspace};
use bk_mcp::{
    credentials::Memory,
    feature::{Options, install_with},
};
use bk_plugins::{
    feature,
    plugin_sources::{Fetch, Reply},
    skills_catalog::{Answer, SkillsFetch},
};
use parking_lot::Mutex;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

struct Offline;

#[async_trait]
impl Fetch for Offline {
    async fn get(&self, _: &str, _: bool, _: Option<&str>, _: u64) -> Result<Reply> {
        Err(Error::new("offline"))
    }
}

#[async_trait]
impl SkillsFetch for Offline {
    async fn get(&self, _: &str, _: &str, _: usize, _: Instant) -> Result<Answer> {
        Err(Error::new("offline"))
    }
}

struct Rest;

impl MarketExtras for Rest {
    fn remove_bot_catalog_skill(&self, _: &str, _: &str) -> Result<()> {
        Ok(())
    }
    fn add_bot(&self, _: &Value, _: &str, _: &[String]) -> Result<String> {
        Err(Error::new("no bots here"))
    }
    fn delete_bot(&self, _: &str) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn browser_paired(&self) -> bool {
        false
    }
    fn read_profile(&self, _: &str, _: &str) -> Result<String> {
        Ok(String::new())
    }
}

struct Opened {
    ws: Arc<Workspace>,
    methods: Vec<&'static str>,
    sources: usize,
    added: Arc<Mutex<Vec<Value>>>,
    integrations: Arc<bk_mcp::integrations::Integrations>,
    _dir: tempfile::TempDir,
}

fn open() -> Opened {
    let dir = tempfile::tempdir().expect("a folder");
    let opening =
        Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    ws.services.put::<dyn Fetch>(Arc::new(Offline));
    ws.services.put::<dyn SkillsFetch>(Arc::new(Offline));
    let mut registry = Registry::default();
    let mcp = install_with(&ws, &mut registry, Options { credentials: Some(Memory::new()), ..Options::default() });
    let plugins = feature::install(&ws, &mut registry).expect("the plugins feature");
    let before = registry.tool_sources().len();
    let added = Arc::new(Mutex::new(Vec::new()));
    let told = added.clone();
    let parts = Parts {
        integrations: mcp.integrations.clone(),
        plugins,
        extras: Arc::new(Rest),
        added: Arc::new(move |done: &Value| told.lock().push(done.clone())),
        installer: None,
    };
    install(&ws, &mut registry, parts).expect("the feature");
    let (methods, sources) = (registry.methods(), registry.tool_sources().len() - before);
    ws.set_registry(registry);
    Opened { ws, methods, sources, added, integrations: mcp.integrations.clone(), _dir: dir }
}

async fn call(opened: &Opened, caller: Caller, method: &str, args: Vec<Value>) -> std::result::Result<Value, String> {
    let call = Call { ws: opened.ws.clone(), method: method.into(), args: Args(args), caller, cancel: CancellationToken::new() };
    opened.ws.call(call).await.map_err(|error| error.message().to_owned())
}

fn phone(person: &str) -> Caller {
    Caller { person: person.into(), device: Some(Device { id: "d1".into(), kind: "phone".into() }) }
}

#[tokio::test(flavor = "multi_thread")]
async fn every_call_of_the_javascript_handlers_is_answered() {
    let opened = open();
    for method in [
        "composio.catalog",
        "composio.connected",
        "composio.accounts",
        "composio.connect",
        "composio.removeAccount",
        "composio.cardOpen",
        "composio.cardCheck",
        "composio.cardDismiss",
        "mcpCatalog.list",
        "mcpCatalog.add",
        "mcpCatalog.addMail",
        "mcpCatalog.removeAccount",
        "market.catalog",
        "market.skillImage",
        "market.skillPreview",
        "market.skillInstall",
        "market.packPreview",
        "market.packInstall",
        "market.templatePreview",
        "market.templateInstall",
        "market.personalityList",
        "market.hookPreview",
        "market.hookInstall",
        "market.personalityPreview",
    ] {
        assert!(opened.methods.contains(&method), "{method} is not answered");
    }
    assert_eq!(opened.sources, 1, "the Connect tool is the one tool source");
    assert!(opened.ws.get::<Composio>().is_some());
    assert!(opened.ws.get::<Connects>().is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn composio_calls_check_their_arguments_before_anything_is_sent() {
    let opened = open();
    let local = Caller::local;
    assert_eq!(call(&opened, local(), "composio.accounts", vec![json!("gmail")]).await, Err("Those apps can't be found.".to_owned()));
    assert_eq!(call(&opened, local(), "composio.connect", vec![json!("Not A Slug")]).await, Err("That app can't be found.".to_owned()));
    assert_eq!(call(&opened, local(), "composio.removeAccount", vec![json!("gmail"), json!("")]).await, Err("That account can't be found.".to_owned()));
    assert_eq!(call(&opened, local(), "composio.connected", vec![]).await, Err("Sign in with Composio first.".to_owned()));
    for method in ["composio.cardOpen", "composio.cardCheck", "composio.cardDismiss"] {
        assert_eq!(call(&opened, local(), method, vec![json!("c1"), json!("card")]).await, Err("That card can't be found.".to_owned()));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_account_belongs_to_the_caller_and_never_to_whom_a_remote_arguments_name() {
    let opened = open();
    assert_eq!(call(&opened, Caller::local(), "mcpCatalog.list", vec![]).await.map(|list| list.list("entries").len()), Ok(catalog().len()));

    // A paired phone of a member names the owner: the account is still the member's.
    let own = call(&opened, phone("m1"), "mcpCatalog.add", vec![json!("deepwiki"), json!({ "bots": "all" }), json!("owner")]).await.expect("added");
    let server = opened.integrations.server(own.text("serverId").unwrap_or_default()).expect("a server");
    assert_eq!(server.text("person"), Some("m1"));

    // The computer's own window may name a person, as the link does for a member's call.
    let named =
        call(&opened, Caller::local(), "mcpCatalog.add", vec![json!("deepwiki"), json!({ "bots": "all", "shared": false }), json!("m2")]).await.expect("added");
    assert_eq!(opened.integrations.server(named.text("serverId").unwrap_or_default()).expect("a server").text("person"), Some("m2"));
    assert_eq!(opened.added.lock().len(), 2, "each add tells the part that reads the tools of servers");

    // No second argument is `{}`; a null one is no options.
    assert_eq!(
        call(&opened, Caller::local(), "mcpCatalog.add", vec![json!("deepwiki")]).await.err().map(|said| said.starts_with("Choose at least one bot")),
        Some(true)
    );
    assert_eq!(call(&opened, Caller::local(), "mcpCatalog.add", vec![json!("deepwiki"), Value::Null]).await, Err("Invalid options.".to_owned()));

    let id = own.text("serverId").unwrap_or_default().to_owned();
    let refused = call(&opened, phone("m2"), "mcpCatalog.removeAccount", vec![json!(id)]).await.expect_err("refused");
    assert!(refused.starts_with("Only its owner can remove "), "{refused}");
    assert_eq!(opened.integrations.servers().len(), 2);
    call(&opened, phone("m1"), "mcpCatalog.removeAccount", vec![json!(id)]).await.expect("a member removes their own");
    assert_eq!(opened.integrations.servers().len(), 1);
}
