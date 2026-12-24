//! Password managers, read through their own command-line tools: 1Password (`op`), Bitwarden (`bw`)
//! and Proton Pass (`pass-cli`) (`mobile/link-host/managers.mjs`). Each driver has the same small shape:
//!
//! - `status()` → the manager's state
//! - `vaults()` → `[{ id, name }]`
//! - `items(vault, query)` → `[{ id, title, subtitle?, urls? }]`
//! - `item(vault, item)` → `{ id, title, urls?, fields: [{ id, label, secret }] }`
//! - `read({ vaultId, itemId, fieldId })` → the value, as text
//! - `unlock(password)` and `lock()` → Bitwarden only
//!
//! Values are only returned by `read()`. Everything else returns labels. A tool's own error text is
//! never passed on: a driver fails with a [`Failure`] whose message is a short sentence.

use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};

use bk_base::{Json, Map, Value, js, json};
use regex::Regex;

use crate::{
    proton::setup::{ProtonSetup, proton_vaults},
    secret::Secret,
    tools::{Failure, ToolKind, ToolOptions, find_shim, find_tool, inherit, parse_json, run_tool, tool_env},
    totp::generate_totp,
    util::{filled, first, is_number, list, pick, put, put_some, text},
};

const IDLE_LOCK: i64 = 8 * 60 * 60_000;
/// Unlock tries in a minute.
const UNLOCK_TRIES: usize = 5;
const MAX_ITEMS: usize = 200;

/// The clock, as milliseconds since 1970.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// A clock that tells the time now.
pub fn system_clock() -> Clock {
    Arc::new(bk_base::now_ms)
}

/// What a driver needs from its surroundings: the folders to find tools in, the clock, and a runner.
pub struct Context {
    pub now: Clock,
    /// The folders command-line tools are looked for in.
    pub dirs: Vec<PathBuf>,
    /// The system the tools are looked for on (the app's own, or the one a caller named).
    pub platform: String,
}

impl Context {
    pub fn new(dirs: Vec<PathBuf>, now: Clock, platform: Option<&str>) -> Self {
        Self { now, dirs, platform: platform.unwrap_or(crate::tools::this_platform()).to_owned() }
    }

    pub fn now(&self) -> i64 {
        (self.now)()
    }

    pub fn find(&self, name: &str) -> Option<PathBuf> {
        find_tool(name, &self.dirs, &self.platform)
    }

    pub fn shim(&self, name: &str) -> Option<PathBuf> {
        find_shim(name, &self.dirs, &self.platform)
    }

    /// Runs `name` with `args`. `env` holds the manager's own variables.
    pub async fn run(&self, label: &str, name: &str, args: &[String], env: &[(String, String)]) -> Result<String, Failure> {
        let options = ToolOptions { env: tool_env(&self.dirs, env), ..ToolOptions::default() };
        run_tool(label, find_tool(name, &self.dirs, &self.platform).as_deref(), args, &options).await
    }

    /// The variables of an older Proton Pass session the app still reads.
    pub fn proton_legacy_env(&self) -> Vec<(String, String)> {
        inherit(&["PROTON_PASS", "PASS_CLI"])
    }
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

/// Up to 10 non-empty URL strings from a manager item's URL list.
fn clean_urls(items: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in list(items) {
        let url = raw.as_str().or_else(|| raw.at("href").as_str()).or_else(|| raw.at("uri").as_str()).unwrap_or("");
        let trimmed = js::head(js::trim(url), 300);
        if trimmed.is_empty() || out.iter().any(|seen| seen.to_lowercase() == trimmed.to_lowercase()) {
            continue;
        }
        out.push(trimmed.to_owned());
        if out.len() >= 10 {
            break;
        }
    }
    out
}

/// An id from a phone, before it goes to a command. A leading "-" could be taken for an option.
fn clean_id(value: &Value, what: &str) -> Result<String, Failure> {
    let id = value.as_str().unwrap_or("");
    let valid = (1..=200).contains(&js::len(id))
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '@' | '=' | '+' | '~' | '-'))
        && !id.starts_with('-');
    if valid { Ok(id.to_owned()) } else { Err(Failure::new(format!("That {what} isn't valid."))) }
}

/// A search text: no leading spaces or hyphens (an option to the tool), at most 100 units.
fn clean_query(query: &Value) -> String {
    let text = if query.is_null() { String::new() } else { js::string(query) };
    let text = text.trim_start_matches(|c: char| js::is_space(c) || c == '-');
    js::head(js::trim(text), 100).to_owned()
}

fn matches(query: &str, texts: &[&Value]) -> bool {
    let q = query.to_lowercase();
    q.is_empty() || texts.iter().any(|text| (if text.is_null() { String::new() } else { js::string(text) }).to_lowercase().contains(&q))
}

fn str_value(text: &Option<String>) -> Value {
    text.as_ref().map_or(Value::Null, |text| Value::from(text.as_str()))
}

/// The status of a manager whose tool isn't there. A Windows .cmd script is said so: it can't be run safely from here.
fn missing(ctx: &Context, base: &Map, tool: &str, url: &str, command: Option<&str>) -> Value {
    let script = if ctx.shim(tool).is_some() {
        " The copy found here is a .cmd script, which can't be run safely from this app. Install its standalone program (.exe) instead."
    } else {
        ""
    };
    let mut out = base.clone();
    put(&mut out, "state", "missing");
    put(&mut out, "message", format!("Install the {} command-line tool ({tool}) on your computer.{script}", base.text("name").unwrap_or("")));
    let mut install = Map::new();
    put(&mut install, "url", url);
    put_some(&mut install, "command", command);
    put(&mut out, "install", Value::Object(install));
    Value::Object(out)
}

/// A tool that didn't answer in time or is too busy to start isn't "signed out".
fn stalled(error: &Failure) -> bool {
    matches!(error.kind(), Some(ToolKind::Timeout | ToolKind::Busy))
}

fn base(id: &str, name: &str) -> Map {
    let mut base = Map::new();
    put(&mut base, "id", id);
    put(&mut base, "name", name);
    base
}

/// `{ ...base, ...fields }`.
fn status_of(base: &Map, fields: Vec<(&str, Value)>) -> Value {
    let mut out = base.clone();
    for (key, value) in fields {
        if !value.is_null() {
            put(&mut out, key, value);
        }
    }
    Value::Object(out)
}

fn field(id: &str, label: &str, secret: bool) -> Value {
    json!({ "id": id, "label": label, "secret": secret })
}

fn otp_code() -> &'static Regex {
    static CODE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    CODE.get_or_init(|| Regex::new(r"^[0-9]{6,10}$").expect("a fixed pattern"))
}

// ── 1Password ─────────────────────────────────────────────────────────────────────────────────

const OP: &str = "1Password";

/// 1Password, through `op`.
pub struct OnePassword {
    ctx: Arc<Context>,
}

impl OnePassword {
    async fn op(&self, args: &[&str]) -> Result<String, Failure> {
        self.ctx.run(OP, "op", &strings(args), &inherit(&["OP_"])).await
    }

    async fn op_owned(&self, args: Vec<String>) -> Result<String, Failure> {
        self.ctx.run(OP, "op", &args, &inherit(&["OP_"])).await
    }

    async fn status(&self) -> Value {
        let base = base("onepassword", OP);
        if self.ctx.find("op").is_none() {
            let command = (self.ctx.platform == "darwin").then_some("brew install --cask 1password-cli");
            return missing(&self.ctx, &base, "op", "https://developer.1password.com/docs/cli/get-started/", command);
        }
        let version = match self.op(&["--version"]).await {
            Ok(out) => text(&Value::from(js::trim(&out)), 40),
            Err(error) => return status_of(&base, vec![("state", "error".into()), ("message", error.message().into())]),
        };
        let version_value = str_value(&version);
        let who = match self.op(&["whoami", "--format", "json"]).await {
            Ok(out) => parse_json(OP, &out),
            Err(error) => Err(error),
        };
        match who {
            Ok(who) => {
                let account = text(first([who.at("email"), who.at("url")]), 200).filter(|account| !account.is_empty());
                let mut fields = vec![("state", Value::from("ready")), ("version", version_value)];
                fields.push(("account", str_value(&account)));
                status_of(&base, fields)
            }
            Err(error) if stalled(&error) => status_of(&base, vec![("state", "error".into()), ("version", version_value), ("message", error.message().into())]),
            Err(_) => status_of(
                &base,
                vec![
                    ("state", "signed-out".into()),
                    ("version", version_value),
                    ("message", "Open 1Password and turn on its CLI integration, or sign in with `op signin`.".into()),
                ],
            ),
        }
    }

    async fn vaults(&self) -> Result<Vec<Value>, Failure> {
        let vaults = parse_json(OP, &self.op(&["vault", "list", "--format", "json"]).await?)?;
        Ok(list(&vaults)
            .iter()
            .filter(|v| filled(v.at("id"), 200).is_some() && filled(v.at("name"), 200).is_some())
            .map(|v| json!({ "id": v.at("id"), "name": text(v.at("name"), 200) }))
            .collect())
    }

    async fn items(&self, vault_id: &Value, query: &Value) -> Result<Vec<Value>, Failure> {
        let vault = clean_id(vault_id, "vault")?;
        let q = clean_query(query);
        let items = parse_json(OP, &self.op_owned(vec!["item".into(), "list".into(), "--vault".into(), vault, "--format".into(), "json".into()]).await?)?;
        let mut out = Vec::new();
        for i in list(&items) {
            let urls = clean_urls(i.at("urls"));
            let url_values: Vec<Value> = urls.iter().map(|url| Value::from(url.as_str())).collect();
            let mut texts: Vec<&Value> = vec![i.at("title"), i.at("additional_information")];
            texts.extend(url_values.iter());
            if !(filled(i.at("id"), 200).is_some() && matches(&q, &texts)) {
                continue;
            }
            if out.len() >= MAX_ITEMS {
                break;
            }
            let mut item = Map::new();
            put(&mut item, "id", i.at("id").clone());
            put(&mut item, "title", filled(i.at("title"), 200).unwrap_or_else(|| "Untitled".into()));
            put_some(&mut item, "subtitle", filled(i.at("additional_information"), 200));
            if !urls.is_empty() {
                put(&mut item, "urls", urls);
            }
            out.push(Value::Object(item));
        }
        Ok(out)
    }

    async fn item(&self, vault_id: &Value, item_id: &Value) -> Result<Value, Failure> {
        let vault = clean_id(vault_id, "vault")?;
        let item = clean_id(item_id, "item")?;
        let found =
            parse_json(OP, &self.op_owned(vec!["item".into(), "get".into(), item.clone(), "--vault".into(), vault, "--format".into(), "json".into()]).await?)?;
        // The answer holds the values. Only each field's id, label and whether it is hidden are kept.
        let mut fields = Vec::new();
        for f in list(found.at("fields")) {
            let otp = f.text("type") == Some("OTP");
            let has_value =
                if otp { !f.at("value").is_null() || !f.at("totp").is_null() } else { !f.at("value").is_null() && f.at("value") != &Value::from("") };
            if filled(f.at("id"), 200).is_none() || (filled(f.at("label"), 200).is_none() && filled(f.at("id"), 200).is_none()) || !has_value {
                continue;
            }
            let mut out = Map::new();
            put(&mut out, "id", f.at("id").clone());
            let label = filled(f.at("label"), 200).unwrap_or_else(|| if otp { "One-time password".into() } else { js::string(f.at("id")) });
            put(&mut out, "label", label);
            put(&mut out, "secret", f.text("type") == Some("CONCEALED") || otp);
            if otp {
                put(&mut out, "totp", true);
            }
            fields.push(Value::Object(out));
        }
        let urls = clean_urls(found.at("urls"));
        let mut out = Map::new();
        put(&mut out, "id", item);
        put(&mut out, "title", filled(found.at("title"), 200).unwrap_or_else(|| "Untitled".into()));
        if !urls.is_empty() {
            put(&mut out, "urls", urls);
        }
        put(&mut out, "fields", fields);
        Ok(Value::Object(out))
    }

    async fn read(&self, request: &Value) -> Result<Secret, Failure> {
        let vault = clean_id(request.at("vaultId"), "vault")?;
        let item = clean_id(request.at("itemId"), "item")?;
        let field = clean_id(request.at("fieldId"), "field")?;
        if request.yes("totp") {
            let direct = self.op_owned(vec!["item".into(), "get".into(), item.clone(), "--vault".into(), vault.clone(), "--otp".into()]).await;
            if let Ok(code) = direct {
                let code = js::trim(&code).to_owned();
                if otp_code().is_match(&code) {
                    return Ok(Secret::new(code));
                }
            }
            // Fall back to reading the OTP field directly (an otpauth:// URI, or `op read ?attribute=otp`).
            let raw = self.op_owned(vec!["read".into(), "--no-newline".into(), format!("op://{vault}/{item}/{field}?attribute=otp")]).await?;
            let totp = generate_totp(js::trim(&raw), self.ctx.now(), true).map_err(|error| Failure::plain(error.message()))?;
            return Ok(Secret::new(totp.code));
        }
        let uri = format!("op://{vault}/{item}/{field}");
        Ok(Secret::new(self.op_owned(vec!["read".into(), "--no-newline".into(), uri]).await?))
    }
}

// ── Bitwarden ─────────────────────────────────────────────────────────────────────────────────

const BW: &str = "Bitwarden";

#[derive(Default)]
struct BitwardenState {
    /// The session lives in memory only. It is forgotten after 8 idle hours, and by lock().
    session: Option<Secret>,
    used: i64,
    /// When each unlock was tried, in the last minute.
    tries: Vec<i64>,
}

/// Bitwarden, through `bw`.
pub struct Bitwarden {
    ctx: Arc<Context>,
    state: Mutex<BitwardenState>,
}

impl Bitwarden {
    fn state(&self) -> std::sync::MutexGuard<'_, BitwardenState> {
        self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn token(&self) -> Option<Secret> {
        let mut state = self.state();
        if state.session.is_some() && self.ctx.now() - state.used > IDLE_LOCK {
            state.session = None;
        }
        state.session.clone()
    }

    /// Every call is non-interactive, and carries the session in its environment (a command line can be read by other users).
    async fn bw(&self, args: &[&str], env: &[(&str, &str)]) -> Result<String, Failure> {
        let mut argv = strings(args);
        argv.push("--nointeraction".into());
        let mut vars = inherit(&["BITWARDENCLI_"]);
        let mut set = |name: &str, value: &str| match vars.iter_mut().find(|(have, _)| have == name) {
            Some(slot) => slot.1 = value.to_owned(),
            None => vars.push((name.to_owned(), value.to_owned())),
        };
        if let Some(token) = self.token() {
            set("BW_SESSION", token.expose());
        }
        for (name, value) in env {
            set(name, value);
        }
        self.ctx.run(BW, "bw", &argv, &vars).await
    }

    /// A command that needs the unlocked vault.
    async fn authed(&self, args: Vec<String>) -> Result<String, Failure> {
        if self.token().is_none() {
            return Err(Failure::new("Bitwarden is locked. Unlock it first."));
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = self.bw(&refs, &[]).await?;
        self.state().used = self.ctx.now();
        Ok(out)
    }

    fn fields_of(item: &Value) -> Vec<Value> {
        let mut fields = Vec::new();
        let login = item.at("login");
        if filled(login.at("username"), 200).is_some() {
            fields.push(field("username", "Username", false));
        }
        if filled(login.at("password"), 200).is_some() {
            fields.push(field("password", "Password", true));
        }
        if filled(login.at("totp"), 200).is_some() {
            fields.push(field("totp", "One-time password", true));
        }
        for f in list(item.at("fields")) {
            if filled(f.at("name"), 200).is_none() || is_number(f.at("type"), 3.0) || f.at("value").is_null() || f.at("value") == &Value::from("") {
                continue;
            }
            let short = js::head(f.text("name").unwrap_or(""), 100);
            fields.push(field(&format!("field:{short}"), short, is_number(f.at("type"), 1.0)));
        }
        fields
    }

    async fn get_item(&self, item_id: &Value) -> Result<Value, Failure> {
        let id = clean_id(item_id, "item")?;
        parse_json(BW, &self.authed(vec!["get".into(), "item".into(), id]).await?)
    }

    async fn status(&self) -> Value {
        let mut base = base("bitwarden", BW);
        put(&mut base, "canUnlock", false);
        if self.ctx.find("bw").is_none() {
            let command = (self.ctx.platform == "darwin").then_some("brew install bitwarden-cli");
            return missing(&self.ctx, &base, "bw", "https://bitwarden.com/help/cli/", command);
        }
        let version = match self.bw(&["--version"], &[]).await {
            Ok(out) => text(&Value::from(js::trim(&out)), 40),
            Err(error) => return status_of(&base, vec![("state", "error".into()), ("message", error.message().into())]),
        };
        let version_value = str_value(&version);
        let now = match self.bw(&["status"], &[]).await.and_then(|out| parse_json(BW, &out)) {
            Ok(now) => now,
            Err(error) => return status_of(&base, vec![("state", "error".into()), ("version", version_value), ("message", error.message().into())]),
        };
        let account = text(now.at("userEmail"), 200).filter(|account| !account.is_empty());
        let more = |mut fields: Vec<(&'static str, Value)>| {
            fields.push(("version", version_value.clone()));
            fields.push(("account", str_value(&account)));
            fields
        };
        if now.text("status") == Some("unauthenticated") {
            let mut fields = vec![("state", Value::from("signed-out"))];
            fields = more(fields);
            fields.push(("message", "Log in with `bw login` on your computer first.".into()));
            return status_of(&base, fields);
        }
        if now.text("status") == Some("unlocked") && self.token().is_some() {
            return status_of(&base, more(vec![("state", "ready".into())]));
        }
        self.state().session = None;
        let mut fields = vec![("state", Value::from("locked")), ("canUnlock", Value::from(true))];
        fields = more(fields);
        fields.push(("message", "Enter your master password to unlock Bitwarden.".into()));
        status_of(&base, fields)
    }

    /// The master password goes to the tool in its environment only, never on its command line.
    async fn unlock(&self, password: &str) -> Result<(), Failure> {
        let t = self.ctx.now();
        {
            let mut state = self.state();
            while state.tries.first().is_some_and(|first| t - first >= 60_000) {
                state.tries.remove(0);
            }
            if state.tries.len() >= UNLOCK_TRIES {
                return Err(Failure::new("Too many tries. Wait a minute."));
            }
            state.tries.push(t);
        }
        let result = self.bw(&["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], &[("BW_PASSWORD", password)]).await;
        match result {
            Ok(out) if !js::trim(&out).is_empty() => {
                let mut state = self.state();
                state.session = Some(Secret::new(js::trim(&out)));
                state.used = self.ctx.now();
                Ok(())
            }
            Err(error) if error.kind() == Some(ToolKind::Missing) => Err(error),
            _ => Err(Failure::new("Bitwarden didn't unlock. Check the master password.")),
        }
    }

    async fn lock(&self) {
        self.state().session = None;
        let _ = self.bw(&["lock"], &[]).await;
    }

    async fn vaults(&self) -> Result<Vec<Value>, Failure> {
        let folders = parse_json(BW, &self.authed(vec!["list".into(), "folders".into()]).await?)?;
        let mut found: Vec<Value> = list(&folders)
            .iter()
            .filter(|f| filled(f.at("id"), 200).is_some() && filled(f.at("name"), 200).is_some())
            .map(|f| json!({ "id": f.at("id"), "name": text(f.at("name"), 200) }))
            .collect();
        found.push(json!({ "id": "none", "name": "No folder" }));
        Ok(found)
    }

    async fn items(&self, vault_id: &Value, query: &Value) -> Result<Vec<Value>, Failure> {
        let folder = if vault_id.as_str() == Some("none") { "null".to_owned() } else { clean_id(vault_id, "folder")? };
        let q = clean_query(query);
        let mut args = vec!["list".to_owned(), "items".into(), "--folderid".into(), folder];
        if !q.is_empty() {
            args.push("--search".into());
            args.push(q);
        }
        let items = parse_json(BW, &self.authed(args).await?)?;
        let mut out = Vec::new();
        for i in list(&items).iter().filter(|i| filled(i.at("id"), 200).is_some()).take(MAX_ITEMS) {
            let urls = clean_urls(i.at("login").at("uris"));
            let mut item = Map::new();
            put(&mut item, "id", i.at("id").clone());
            put(&mut item, "title", filled(i.at("name"), 200).unwrap_or_else(|| "Untitled".into()));
            put_some(&mut item, "subtitle", filled(i.at("login").at("username"), 200));
            if !urls.is_empty() {
                put(&mut item, "urls", urls);
            }
            out.push(Value::Object(item));
        }
        Ok(out)
    }

    async fn item(&self, item_id: &Value) -> Result<Value, Failure> {
        let item = self.get_item(item_id).await?;
        let urls = clean_urls(item.at("login").at("uris"));
        let mut out = Map::new();
        put(&mut out, "id", item_id.clone());
        put(&mut out, "title", filled(item.at("name"), 200).unwrap_or_else(|| "Untitled".into()));
        if !urls.is_empty() {
            put(&mut out, "urls", urls);
        }
        put(&mut out, "fields", Self::fields_of(&item));
        Ok(Value::Object(out))
    }

    async fn read(&self, request: &Value) -> Result<Secret, Failure> {
        let field_id = request.at("fieldId");
        // A one-time password is read as the code that is valid now, not as its seed.
        if request.yes("totp") || field_id.as_str() == Some("totp") {
            let id = clean_id(request.at("itemId"), "item")?;
            let out = self.authed(vec!["get".into(), "totp".into(), id]).await?;
            return Ok(Secret::new(js::trim(&out)));
        }
        let item = self.get_item(request.at("itemId")).await?;
        let value = match field_id.as_str() {
            Some("username") => item.at("login").at("username"),
            Some("password") => item.at("login").at("password"),
            _ => list(item.at("fields"))
                .iter()
                .find(|f| f.text("name").is_some_and(|name| Some(format!("field:{}", js::head(name, 100))).as_deref() == field_id.as_str()))
                .map_or(&Value::Null, |f| f.at("value")),
        };
        match value.as_str() {
            Some(value) if !value.is_empty() => Ok(Secret::new(value)),
            _ => Err(Failure::new("That field is empty or gone.")),
        }
    }
}

// ── Proton Pass ───────────────────────────────────────────────────────────────────────────────
// The parser accepts the documented shapes and the spellings previously accepted by Botkins.

const PROTON: &str = "Proton Pass";

/// Proton Pass, through `pass-cli`, or through the app's own connection when it has one.
pub struct ProtonPass {
    ctx: Arc<Context>,
    setup: Option<Arc<ProtonSetup>>,
}

impl ProtonPass {
    async fn legacy(&self, args: &[String]) -> Result<String, Failure> {
        self.ctx.run(PROTON, "pass-cli", args, &self.ctx.proton_legacy_env()).await
    }

    /// Runs the tool's command for a vault: through the connection, or the older session.
    async fn pass(&self, make_args: &(dyn Fn(Option<&str>) -> Vec<String> + Send + Sync), vault: Option<&str>) -> Result<String, Failure> {
        match &self.setup {
            Some(setup) => setup.run(make_args, vault).await,
            None => self.legacy(&make_args(vault)).await,
        }
    }

    fn login_of(item: &Value) -> &Value {
        first([item.at("content").at("content").at("Login"), item.at("content").at("login"), item.at("login"), item.at("content"), item])
    }

    fn fields_of(item: &Value) -> Vec<Value> {
        let login = Self::login_of(item);
        let mut fields = Vec::new();
        if filled(login.at("username"), 200).is_some() {
            fields.push(field("username", "Username", false));
        }
        if filled(login.at("email"), 200).is_some() {
            fields.push(field("email", "Email", false));
        }
        if filled(login.at("password"), 200).is_some() {
            fields.push(field("password", "Password", true));
        }
        if filled(first([login.at("totp_uri"), login.at("totp")]), 200).is_some() {
            fields.push(field("totp", "One-time password", true));
        }
        for f in list(first([item.at("content").at("extra_fields"), item.at("extra_fields")])) {
            if let Some(label) = filled(first([f.at("title"), f.at("name"), f.at("label")]), 100) {
                let kind = first([f.at("kind"), f.at("type"), f.at("field_type")]);
                let kind = if kind.is_null() { String::new() } else { js::string(kind) }.to_lowercase();
                let secret = ["hidden", "secret", "password", "totp"].iter().any(|word| kind.contains(word));
                fields.push(field(&format!("extra:{label}"), &label, secret));
            }
        }
        fields
    }

    async fn status(&self) -> Value {
        if let Some(setup) = &self.setup {
            return setup.status(false).await;
        }
        let base = base("protonpass", PROTON);
        if self.ctx.find("pass-cli").is_none() {
            return missing(&self.ctx, &base, "pass-cli", "https://proton.me/pass", None);
        }
        let version = match self.legacy(&strings(&["--version"])).await {
            Ok(out) => version_in(&out),
            Err(error) => return status_of(&base, vec![("state", "error".into()), ("message", error.message().into())]),
        };
        let version_value = version.as_deref().map_or(Value::Null, Value::from);
        let who = match self.legacy(&strings(&["info", "--output", "json"])).await {
            Ok(out) => parse_json(PROTON, &out),
            Err(error) => Err(error),
        };
        match who {
            Ok(who) => {
                let found = first([pick(&who, &["email", "user_email", "username"]), pick(who.at("user"), &["email", "username"])]);
                let account = text(found, 200).filter(|account| !account.is_empty());
                status_of(&base, vec![("state", "ready".into()), ("version", version_value), ("account", str_value(&account))])
            }
            Err(error) if stalled(&error) => status_of(&base, vec![("state", "error".into()), ("version", version_value), ("message", error.message().into())]),
            Err(_) => status_of(
                &base,
                vec![("state", "signed-out".into()), ("version", version_value), ("message", "Sign in with `pass-cli login` on your computer.".into())],
            ),
        }
    }

    async fn vaults(&self) -> Result<Vec<Value>, Failure> {
        let out = self.pass(&|_| strings(&["vault", "list", "--output", "json"]), None).await?;
        proton_vaults(&parse_json(PROTON, &out)?, false)
    }

    async fn items(&self, vault_id: &Value, query: &Value) -> Result<Vec<Value>, Failure> {
        let share = clean_id(vault_id, "vault")?;
        let q = clean_query(query);
        // No --show-secrets: the list holds titles, not values.
        let out = self
            .pass(
                &|share: Option<&str>| vec!["item".into(), "list".into(), format!("--share-id={}", share.unwrap_or("")), "--output".into(), "json".into()],
                Some(&share),
            )
            .await?;
        let parsed = parse_json(PROTON, &out)?;
        let items = if parsed.is_array() { parsed.as_array().cloned().unwrap_or_default() } else { list(parsed.at("items")).to_vec() };
        let mut out = Vec::new();
        for i in &items {
            let login = Self::login_of(i);
            let urls = clean_urls(first([login.at("urls"), i.at("content").at("urls"), i.at("urls")]));
            let id = pick(i, &["id", "item_id", "itemId"]);
            let title = text(first([pick(i, &["title", "name"]), i.at("content").at("title"), i.at("content").at("name")]), 200);
            let subtitle = filled(login.at("username"), 200).or_else(|| text(login.at("email"), 200));
            if filled(id, 200).is_none() {
                continue;
            }
            let url_values: Vec<Value> = urls.iter().map(|url| Value::from(url.as_str())).collect();
            let title_value = str_value(&title);
            let subtitle_value = str_value(&subtitle);
            let mut texts: Vec<&Value> = vec![&title_value, &subtitle_value];
            texts.extend(url_values.iter());
            if !matches(&q, &texts) {
                continue;
            }
            if out.len() >= MAX_ITEMS {
                break;
            }
            let mut item = Map::new();
            put(&mut item, "id", id.clone());
            put(&mut item, "title", title.filter(|title| !title.is_empty()).unwrap_or_else(|| "Untitled".into()));
            put_some(&mut item, "subtitle", subtitle.filter(|subtitle| !subtitle.is_empty()));
            if !urls.is_empty() {
                put(&mut item, "urls", urls);
            }
            out.push(Value::Object(item));
        }
        Ok(out)
    }

    async fn item(&self, vault_id: &Value, item_id: &Value) -> Result<Value, Failure> {
        let share = clean_id(vault_id, "vault")?;
        let item = clean_id(item_id, "item")?;
        let item_arg = item.clone();
        let out = self
            .pass(
                &move |share: Option<&str>| {
                    vec![
                        "item".into(),
                        "view".into(),
                        format!("--share-id={}", share.unwrap_or("")),
                        format!("--item-id={item_arg}"),
                        "--output".into(),
                        "json".into(),
                    ]
                },
                Some(&share),
            )
            .await?;
        let found = parse_json(PROTON, &out)?;
        let body = first([found.at("item"), &found]);
        let login = Self::login_of(body);
        let urls = clean_urls(first([login.at("urls"), body.at("content").at("urls"), body.at("urls")]));
        let title = filled(first([pick(body, &["title", "name"]), body.at("content").at("title"), body.at("content").at("name")]), 200);
        let mut out = Map::new();
        put(&mut out, "id", item);
        put(&mut out, "title", title.unwrap_or_else(|| "Untitled".into()));
        if !urls.is_empty() {
            put(&mut out, "urls", urls);
        }
        put(&mut out, "fields", Self::fields_of(body));
        Ok(Value::Object(out))
    }

    async fn read(&self, request: &Value) -> Result<Secret, Failure> {
        let share = clean_id(request.at("vaultId"), "vault")?;
        let item = clean_id(request.at("itemId"), "item")?;
        let field_id = request.at("fieldId");
        let field_text = if field_id.is_null() { String::new() } else { js::string(field_id) };
        let field = field_text.strip_prefix("extra:").unwrap_or(&field_text).to_owned();
        if field.is_empty() || field.starts_with(|c: char| js::is_space(c) || c == '-') || js::len(&field) > 120 || field.chars().any(|c| c <= '\u{1f}') {
            return Err(Failure::new("That field isn't valid."));
        }
        let wants_totp = request.yes("totp") || field_id.as_str() == Some("totp");
        if wants_totp && self.setup.as_ref().is_some_and(|setup| setup.has_agent()) {
            let item_arg = item.clone();
            let out = self
                .pass(
                    &move |share: Option<&str>| vec!["item".into(), "view".into(), format!("pass://{}/{item_arg}/totp?totp=code", share.unwrap_or(""))],
                    Some(&share),
                )
                .await?;
            let code = js::trim(&out).to_owned();
            if !otp_code().is_match(&code) {
                return Err(Failure::new("Proton Pass didn't return a one-time code."));
            }
            return Ok(Secret::new(code));
        }
        let (item_arg, field_arg) = (item.clone(), field.clone());
        let out = self
            .pass(
                &move |share: Option<&str>| {
                    vec![
                        "item".into(),
                        "view".into(),
                        format!("--share-id={}", share.unwrap_or("")),
                        format!("--item-id={item_arg}"),
                        format!("--field={field_arg}"),
                    ]
                },
                Some(&share),
            )
            .await?;
        let raw = out.strip_suffix('\n').map(|rest| rest.strip_suffix('\r').unwrap_or(rest)).unwrap_or(&out).to_owned();
        if wants_totp {
            return Ok(match generate_totp(&raw, self.ctx.now(), true) {
                Ok(totp) => Secret::new(totp.code),
                Err(_) => Secret::new(raw),
            });
        }
        Ok(Secret::new(raw))
    }
}

/// The first `1.2.3`-shaped number in a text.
pub(crate) fn version_in(text: &str) -> Option<String> {
    static VERSION: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    VERSION.get_or_init(|| Regex::new(r"[0-9]+\.[0-9]+\.[0-9]+").expect("a fixed pattern")).find(text).map(|found| found.as_str().to_owned())
}

// ── All three ─────────────────────────────────────────────────────────────────────────────────

/// A password manager driver.
pub enum Driver {
    OnePassword(OnePassword),
    Bitwarden(Bitwarden),
    ProtonPass(ProtonPass),
}

/// What a driver reads: `{ vaultId, itemId, fieldId, totp? }`.
pub type ReadRequest = Value;

impl Driver {
    pub fn id(&self) -> &'static str {
        match self {
            Self::OnePassword(_) => "onepassword",
            Self::Bitwarden(_) => "bitwarden",
            Self::ProtonPass(_) => "protonpass",
        }
    }

    pub fn name(&self) -> &'static str {
        match self {
            Self::OnePassword(_) => OP,
            Self::Bitwarden(_) => BW,
            Self::ProtonPass(_) => PROTON,
        }
    }

    /// Whether the driver can be unlocked and locked from here (Bitwarden only).
    pub fn can_unlock(&self) -> bool {
        matches!(self, Self::Bitwarden(_))
    }

    pub async fn status(&self) -> Value {
        match self {
            Self::OnePassword(driver) => driver.status().await,
            Self::Bitwarden(driver) => driver.status().await,
            Self::ProtonPass(driver) => driver.status().await,
        }
    }

    pub async fn vaults(&self) -> Result<Vec<Value>, Failure> {
        match self {
            Self::OnePassword(driver) => driver.vaults().await,
            Self::Bitwarden(driver) => driver.vaults().await,
            Self::ProtonPass(driver) => driver.vaults().await,
        }
    }

    pub async fn items(&self, vault_id: &Value, query: &Value) -> Result<Vec<Value>, Failure> {
        match self {
            Self::OnePassword(driver) => driver.items(vault_id, query).await,
            Self::Bitwarden(driver) => driver.items(vault_id, query).await,
            Self::ProtonPass(driver) => driver.items(vault_id, query).await,
        }
    }

    pub async fn item(&self, vault_id: &Value, item_id: &Value) -> Result<Value, Failure> {
        match self {
            Self::OnePassword(driver) => driver.item(vault_id, item_id).await,
            Self::Bitwarden(driver) => driver.item(item_id).await,
            Self::ProtonPass(driver) => driver.item(vault_id, item_id).await,
        }
    }

    pub async fn read(&self, request: &ReadRequest) -> Result<Secret, Failure> {
        match self {
            Self::OnePassword(driver) => driver.read(request).await,
            Self::Bitwarden(driver) => driver.read(request).await,
            Self::ProtonPass(driver) => driver.read(request).await,
        }
    }

    /// Bitwarden: the master password goes to the tool in its environment.
    pub async fn unlock(&self, password: &str) -> Option<Result<(), Failure>> {
        match self {
            Self::Bitwarden(driver) => Some(driver.unlock(password).await),
            _ => None,
        }
    }

    pub async fn lock(&self) -> Option<()> {
        match self {
            Self::Bitwarden(driver) => {
                driver.lock().await;
                Some(())
            }
            _ => None,
        }
    }
}

/// All three drivers, in the order the phone lists them. `setup` is the Proton Pass connection of
/// this app, when it has one.
pub fn drivers(ctx: &Arc<Context>, setup: Option<Arc<ProtonSetup>>) -> Vec<Driver> {
    vec![
        Driver::OnePassword(OnePassword { ctx: ctx.clone() }),
        Driver::Bitwarden(Bitwarden { ctx: ctx.clone(), state: Mutex::default() }),
        Driver::ProtonPass(ProtonPass { ctx: ctx.clone(), setup }),
    ]
}
