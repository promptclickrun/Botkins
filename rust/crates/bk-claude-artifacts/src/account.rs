//! Whether this computer can publish Claude artifacts: Claude Code is there and signed in with a claude.ai plan
//! (`checkAvailability`, `_probeAvailability`, `isAvailableSync`, `primeAvailability` of `claude-artifacts.mjs`).
//!
//! Nothing here reads a credential. Claude Code is asked, as the Claude provider asks it (`claude auth status --json`), and the answer
//! is kept for ten minutes. The host can give its own [`Account`] (the Claude provider of `bk-plans`); [`CliAccount`] is the one that
//! needs nothing else.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_claude::{
    command::Env,
    finder::{Finder, RunOptions, run},
    launch::{WINDOWS, version_of},
};
use bk_core::BoxFuture;

use crate::text::is_subscription_status;

/// What is known of Claude Code and its sign-in.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Availability {
    /// Whether artifacts can be used: installed, signed in, and a plan rather than an API key.
    pub available: bool,
    pub installed: bool,
    pub signed_in: bool,
    pub subscription: bool,
    pub version: Option<String>,
    pub account: Option<String>,
    pub plan: Option<String>,
    /// The program that was found.
    pub binary: Option<String>,
    /// Why not, in words for the person.
    pub reason: Option<String>,
}

impl Availability {
    /// An answer of "no", with its reason.
    pub fn no(installed: bool, reason: impl Into<String>) -> Self {
        Self { installed, reason: Some(reason.into()), ..Self::default() }
    }
}

/// The sign-in of Claude Code, as the Claude provider of the host knows it.
pub trait Account: Send + Sync {
    /// Whether the host has the Claude provider at all.
    fn present(&self) -> bool {
        true
    }

    /// A stand-in program that needs no locating (tests of the host).
    fn fake_cli(&self) -> bool {
        false
    }

    /// The program, when Claude Code is installed.
    fn locate(&self) -> BoxFuture<Result<Option<String>>>;

    /// The status of the sign-in: `{ installed, connected, plan?, account?, version? }`.
    fn status(&self) -> BoxFuture<Result<Value>>;

    /// Whether the sign-in is billed by use (an API key or a cloud provider) rather than a claude.ai plan.
    fn metered(&self) -> bool;

    /// The environment the program runs in.
    fn environment(&self) -> BoxFuture<Env>;

    /// A status the host already has at hand, without asking (the provider's cache).
    fn known_status(&self) -> Option<Value> {
        None
    }
}

/// What a probe of the account found, from its parts (`_probeAvailability`).
pub async fn probe(account: &dyn Account) -> Availability {
    if !account.present() {
        return Availability::no(false, "Claude Code provider isn't available.");
    }
    let outcome: Result<Availability> = async {
        let binary = if account.fake_cli() { Some("claude".to_owned()) } else { account.locate().await? };
        let Some(binary) = binary else { return Ok(Availability::no(false, "Claude Code isn't installed.")) };
        let status = account.status().await?;
        let subscription = is_subscription_status(&status, account.metered());
        let installed = status.truthy("installed");
        let connected = status.truthy("connected");
        let reason = if !installed {
            Some("Claude Code isn't installed.")
        } else if !connected {
            Some("Sign in to Claude Code with your claude.ai account.")
        } else if !subscription {
            Some("Claude artifacts require a claude.ai Pro/Max/Ultra/Team/Enterprise subscription login (not an API key).")
        } else {
            None
        };
        let text = |key: &str| status.at(key).as_str().filter(|text| !text.is_empty()).map(str::to_owned);
        Ok(Availability {
            available: subscription,
            installed,
            signed_in: connected,
            subscription,
            version: text("version"),
            account: text("account"),
            plan: text("plan"),
            binary: Some(binary),
            reason: reason.map(str::to_owned),
        })
    }
    .await;
    outcome.unwrap_or_else(|error| Availability::no(true, error.message().to_owned()))
}

/// How long Claude Code may take to say whether it is signed in.
const ASK_LIMIT: Duration = Duration::from_secs(20);

/// The account as Claude Code itself says it, found by the finder of `bk-claude`.
pub struct CliAccount {
    inner: Arc<Inner>,
}

struct Inner {
    finder: Finder,
    metered: AtomicBool,
}

impl CliAccount {
    /// Uses the program this finder finds.
    pub fn new(finder: Finder) -> Self {
        Self { inner: Arc::new(Inner { finder, metered: AtomicBool::new(false) }) }
    }
}

impl Inner {
    async fn ask(&self, file: &str, args: &[&str]) -> Result<String> {
        let env = self.finder.claude_environment().await;
        let options = RunOptions { timeout: ASK_LIMIT, env: &env, cwd: None, windows: WINDOWS };
        match run(file, args, &options).await {
            Ok(output) => Ok(output.stdout),
            Err(error) => Err(Error::new(format!("{error:?}"))),
        }
    }
}

/// A Claude plan's name from what Claude Code says about the sign-in (`subscriptionType`, and where there is one `planTier`).
fn plan_name(subscription: &Value, tier: &Value) -> String {
    let nullish = |value: &Value| if value.is_null() { String::new() } else { js::string(value) };
    let subscription = js::trim(&nullish(subscription).to_lowercase()).to_owned();
    let base = match subscription.as_str() {
        "pro" => "Claude Pro".to_owned(),
        "max" => "Claude Max".to_owned(),
        "team" => "Claude Team".to_owned(),
        "enterprise" => "Claude Enterprise".to_owned(),
        "free" => "Claude Free".to_owned(),
        "" => "Claude plan".to_owned(),
        other => {
            let mut letters = other.chars();
            let first: String = letters.next().map(|first| first.to_uppercase().collect()).unwrap_or_default();
            format!("Claude {first}{}", letters.as_str())
        }
    };
    let tier = nullish(tier).to_lowercase();
    let times = tier.rsplit_once('_').map_or(tier.as_str(), |(_, last)| last);
    match times.strip_suffix('x').filter(|number| (1..=3).contains(&number.len()) && number.chars().all(|c| c.is_ascii_digit())) {
        Some(number) => format!("{base} {number}x"),
        None => base,
    }
}

impl Account for CliAccount {
    fn locate(&self) -> BoxFuture<Result<Option<String>>> {
        let me = self.inner.clone();
        Box::pin(async move { me.finder.locate().await.map_err(Error::new) })
    }

    fn status(&self) -> BoxFuture<Result<Value>> {
        let me = self.inner.clone();
        Box::pin(async move {
            let Some(file) = me.finder.locate().await.map_err(Error::new)? else {
                return Ok(json!({ "installed": false, "connected": false }));
            };
            let (status, version) = tokio::join!(me.ask(&file, &["auth", "status", "--json"]), me.ask(&file, &["--version"]));
            let stdout = status?;
            let version = version.unwrap_or_default();
            let Some(info) = stdout.find('{').and_then(|at| serde_json::from_str::<Value>(&stdout[at..]).ok()) else {
                // Not an answer about signing in: a problem, never "signed out".
                return Err(Error::new("Claude Code didn't say whether it is signed in. Update Claude Code and try again."));
            };
            let mut out = Map::new();
            out.insert("installed".into(), true.into());
            out.insert("version".into(), version_of(&version).into());
            if !info.truthy("loggedIn") {
                out.insert("connected".into(), false.into());
                return Ok(Value::Object(out));
            }
            // Only a claude.ai sign-in is a plan; an API key or a cloud provider is billed by use.
            let method = info.at("authMethod").as_str();
            me.metered.store(method != Some("claude.ai"), Ordering::SeqCst);
            out.insert("connected".into(), true.into());
            if let Some(email) = info.at("email").as_str().filter(|email| !email.is_empty()) {
                out.insert("account".into(), email.into());
            }
            let plan = match info.at("apiProvider").as_str().filter(|api| !api.is_empty()) {
                Some(api) if api != "firstParty" => format!("Claude on {api}"),
                _ if method == Some("claude.ai") => plan_name(info.at("subscriptionType"), info.at("planTier")),
                _ => "Anthropic API".to_owned(),
            };
            out.insert("plan".into(), plan.into());
            Ok(Value::Object(out))
        })
    }

    fn metered(&self) -> bool {
        self.inner.metered.load(Ordering::SeqCst)
    }

    fn environment(&self) -> BoxFuture<Env> {
        let me = self.inner.clone();
        Box::pin(async move { me.finder.claude_environment().await })
    }
}
