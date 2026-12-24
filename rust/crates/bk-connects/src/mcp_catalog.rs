//! The direct apps catalog ("mcp-catalog-v1"): tool servers a person can add with one tap, a sign-in or a key, without typing an
//! address or JSON. Follows `desktop/desktop/mcp-catalog.mjs`.
//!
//! The table is `catalog.json`, taken from the JavaScript table (a test compares the two). A key is typed once, sealed into the vault
//! by [`Integrations::save_server`] and never shown, logged or sent back: a client sees only whether it is set. A program the computer
//! starts is added only with `confirm` equal to the exact line shown.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, refuse};
use bk_core::{BoxFuture, OWNER};
use bk_mcp::integrations::Integrations;
use bk_secure::himalaya::{
    Allows, HIMALAYA_APP, Install, MAIL_PROVIDERS, Network, PASSWORD_ENV, account_toml, allows_of, config_path, install_himalaya, mail_settings, node_arch,
    password_command, read_account, server_args, write_account,
};
use sha2::{Digest, Sha256};
use url::Url;

/// The capability of the catalog calls.
pub const MCP_CATALOG_CAPABILITY: &str = "mcp-catalog-v1";
/// Accounts per person on each app, and Himalaya Mail (`mcpCatalog.addMail`, `mcpCatalog.removeAccount`).
pub const APP_ACCOUNTS_CAPABILITY: &str = "app-accounts-v1";

/// The categories, in the order a client shows them.
pub const CATEGORIES: [(&str, &str); 8] = [
    ("research", "Search and research"),
    ("notes", "Notes and docs"),
    ("work", "Plans and tasks"),
    ("mail", "Mail and calendar"),
    ("money", "Money"),
    ("code", "Code and deploys"),
    ("data", "Data and monitoring"),
    ("design", "Design and media"),
];

const MAX_KEY: usize = 8000;

static ENTRIES: LazyLock<Vec<Value>> = LazyLock::new(|| serde_json::from_str(include_str!("catalog.json")).expect("catalog.json is the catalog's table"));

/// The entries, in the order a client shows them.
pub fn catalog() -> &'static [Value] {
    &ENTRIES
}

/// The entry with this id.
pub fn entry_by_id(id: &str) -> Option<&'static Value> {
    catalog().iter().find(|entry| entry.text("id") == Some(id))
}

/// The name of a category.
pub fn category_name(id: &str) -> Option<&'static str> {
    CATEGORIES.iter().find(|(kept, _)| *kept == id).map(|(_, name)| *name)
}

/// What a program entry runs, word by word: `npx -y <package>@<version>`.
pub fn program_of(entry: &Value) -> (String, Vec<String>) {
    ("npx".to_owned(), vec!["-y".to_owned(), format!("{}@{}", js::string(entry.at("package")), js::string(entry.at("version")))])
}

/// The line shown before a stdio entry is added, and the line `confirm` must repeat.
pub fn command_line(entry: &Value) -> String {
    let (command, args) = program_of(entry);
    std::iter::once(command).chain(args).collect::<Vec<_>>().join(" ")
}

fn same_url(a: &Value, b: &Value) -> bool {
    let key = |value: &Value| -> Option<String> {
        let parsed = Url::parse(value.as_str()?).ok()?;
        Some(parsed.as_str().trim_end_matches('/').to_lowercase())
    };
    matches!((key(a), key(b)), (Some(a), Some(b)) if a == b)
}

/// The package an `npx` server runs, without its version ("@brave/brave-search-mcp-server").
fn package_of(server: &Value) -> Option<String> {
    if server.text("type") != Some("stdio") || server.text("command") != Some("npx") {
        return None;
    }
    let spec = server.list("args").iter().filter_map(Value::as_str).find(|arg| !arg.starts_with('-'))?;
    Some(match spec.rfind('@') {
        Some(at) if at > 0 => spec[..at].to_owned(),
        _ => spec.to_owned(),
    })
}

fn is_server_for(entry: &Value, server: &Value) -> bool {
    if entry.text("transport") == Some("stdio") {
        package_of(server).as_deref() == entry.text("package")
    } else {
        server.text("type") != Some("stdio") && same_url(server.at("url"), entry.at("url"))
    }
}

/// The server a person already has for this entry, added here or by hand: the same address, or the same package.
pub fn server_for<'a>(entry: &Value, servers: &'a [Value]) -> Option<&'a Value> {
    servers.iter().find(|server| is_server_for(entry, server))
}

/// An entry as a client sees it: no header or environment mapping, no value, ever.
pub fn public_entry(entry: &Value) -> Value {
    let mut out = Map::new();
    for key in ["id", "name", "category"] {
        out.insert(key.into(), entry.at(key).clone());
    }
    out.insert("categoryName".into(), entry.text("category").and_then(category_name).map_or(Value::Null, Value::from));
    for key in ["description", "transport", "auth"] {
        out.insert(key.into(), entry.at(key).clone());
    }
    match entry.text("transport") {
        Some("http") => {
            out.insert("url".into(), entry.at("url").clone());
        }
        Some("program") => {
            out.insert("version".into(), entry.at("version").clone());
            out.insert("license".into(), entry.at("license").clone());
            let providers: Vec<Value> = MAIL_PROVIDERS
                .iter()
                .map(|provider| {
                    let mut one = json!({ "id": provider.id, "name": provider.name });
                    if let Some(hint) = provider.hint {
                        one.put("hint", hint);
                    }
                    one.put("custom", provider.imap.is_none());
                    one
                })
                .collect();
            out.insert("providers".into(), Value::Array(providers));
        }
        _ => {
            for key in ["package", "version", "license"] {
                out.insert(key.into(), entry.at(key).clone());
            }
            out.insert("command".into(), Value::from(command_line(entry)));
            out.insert("env".into(), Value::Array(entry.list("keys").iter().map(|key| key.at("env").clone()).collect()));
        }
    }
    let keys: Vec<Value> = entry
        .list("keys")
        .iter()
        .map(|key| {
            let mut one = json!({ "id": key.at("id"), "label": key.at("label") });
            if truthy(key.at("hint")) {
                one.put("hint", key.at("hint").clone());
            }
            one
        })
        .collect();
    out.insert("keys".into(), Value::Array(keys));
    out.insert("docs".into(), entry.at("docs").clone());
    out.insert("icon".into(), json!({ "letter": entry.text("name").and_then(|name| name.chars().next()).map(|letter| letter.to_uppercase().collect::<String>()).unwrap_or_default() }));
    if truthy(entry.at("local")) {
        out.insert("local".into(), entry.at("local").clone());
    }
    Value::Object(out)
}

/// A stdio server that holds this entry's keys but runs another command than the catalog's: the vault will not carry a key to a changed command.
fn moves(entry: &Value, server: Option<&Value>) -> bool {
    let Some(server) = server else { return false };
    if entry.text("transport") != Some("stdio") || entry.list("keys").is_empty() {
        return false;
    }
    let (command, args) = program_of(entry);
    server.text("command") != Some(command.as_str()) || js::stringify(&json!(args)) != js::stringify(&Value::Array(server.list("args").to_vec()))
}

/// The place a key goes: the environment value or the header.
fn where_of(key: &Value) -> &Value {
    if key.at("env").is_null() { key.at("header") } else { key.at("env") }
}

/// Where a server added from an entry stands: added, on, signed in, and which keys are set.
fn state_of(entry: &Value, server: Option<&Value>) -> Map {
    let mut out = Map::new();
    let Some(server) = server else {
        out.insert("added".into(), Value::Bool(false));
        return out;
    };
    let auth = server.at("auth");
    let needs: Vec<&str> = server.texts("needs");
    let named: Vec<&str> = server.texts("headers").into_iter().chain(server.texts("env")).collect();
    let keys = entry.at("keys");
    out.insert("added".into(), Value::Bool(true));
    out.insert("serverId".into(), server.at("id").clone());
    out.insert("serverName".into(), server.at("name").clone());
    if server.has("enabled") {
        out.insert("enabled".into(), server.at("enabled").clone());
    }
    if entry.text("auth") == Some("oauth") {
        let oauth = auth.text("type") == Some("oauth");
        let signed_in = if !oauth {
            Some(Value::Bool(false))
        } else if truthy(auth.at("signedIn")) {
            Some(Value::Bool(!truthy(auth.at("needsSignIn"))))
        } else {
            auth.has("signedIn").then(|| auth.at("signedIn").clone())
        };
        if let Some(signed_in) = signed_in {
            out.insert("signedIn".into(), signed_in);
        }
        let signing_in = if oauth { auth.has("signingIn").then(|| auth.at("signingIn").clone()) } else { Some(Value::Bool(false)) };
        if let Some(signing_in) = signing_in {
            out.insert("signingIn".into(), signing_in);
        }
    }
    if truthy(keys) {
        let set = keys.as_array().map(Vec::as_slice).unwrap_or_default().iter().all(|key| match where_of(key).as_str() {
            Some(name) => named.contains(&name) && !needs.contains(&name),
            None => false,
        });
        out.insert("keysSet".into(), Value::Bool(set));
    }
    if moves(entry, Some(server)) {
        out.insert("commandChanged".into(), Value::Bool(true));
    }
    out
}

/// The keys a person typed, checked: each a non-empty line no longer than 8000 units. Errors never repeat a value.
fn key_values(entry: &Value, given: &Value, required: bool) -> Result<Map> {
    if !given.is_null() && !given.is_object() {
        refuse!("Invalid keys.");
    }
    let keys = entry.list("keys");
    if let Some(map) = given.as_object() {
        for name in map.keys() {
            if !keys.iter().any(|key| key.text("id") == Some(name)) {
                refuse!("{} doesn't take that field.", js::string(entry.at("name")));
            }
        }
    }
    let mut out = Map::new();
    for key in keys {
        let id = key.text("id").unwrap_or_default();
        let value = given.at(id);
        if value.is_null() || value.as_str() == Some("") {
            if required {
                refuse!("Enter the {} for {}.", js::string(key.at("label")), js::string(entry.at("name")));
            }
            continue;
        }
        let Some(text) = value.as_str().filter(|text| js::len(text) <= MAX_KEY && !text.contains(['\0', '\r', '\n']) && !js::trim(text).is_empty()) else {
            refuse!("That {} can't be used. Paste it again.", js::string(key.at("label")));
        };
        out.insert(id.to_owned(), Value::from(js::trim(text)));
    }
    Ok(out)
}

/// A server name for a new account that no other server has. A person's own account carries a short mark of theirs
/// ("cloudflare-a1b2"), since names are the computer's and a bot sees its servers by name.
fn free_name(entry: &Value, servers: &[Value], person: Option<&str>) -> Result<String> {
    let taken: Vec<String> = servers.iter().map(|server| js::string(server.at("name")).to_lowercase()).collect();
    let id = js::string(entry.at("id"));
    let base = match person {
        Some(person) => {
            let digest = Sha256::digest(person.as_bytes());
            format!("{id}-{}", digest.iter().take(2).map(|byte| format!("{byte:02x}")).collect::<String>())
        }
        None => id,
    };
    for n in 1..100 {
        let name = if n == 1 { base.clone() } else { format!("{base}-{n}") };
        if !taken.contains(&name) {
            return Ok(name);
        }
    }
    refuse!("Rename one of your tools named {base} first.")
}

/// One account of an app as a client sees it: whose it is, and its state. Never a secret.
fn account_of(entry: &Value, server: &Value, viewer: &str, data_dir: &Path) -> Value {
    let person = server.text("person").filter(|person| !person.is_empty());
    let mine = match person {
        Some(person) => person == viewer,
        None => viewer == OWNER,
    };
    let is_mail = entry.text("id") == Some(HIMALAYA_APP);
    let mail = if is_mail && (mine || viewer == OWNER) {
        read_account(&config_path(data_dir, person.unwrap_or("shared"), server.text("id").unwrap_or_default()))
    } else {
        None
    };
    let mut out = Map::new();
    out.insert("serverId".into(), server.at("id").clone());
    out.insert("serverName".into(), server.at("name").clone());
    let label = if server.at("label").is_null() { if person.is_some() { Value::Null } else { Value::from("Shared") } } else { server.at("label").clone() };
    out.insert("label".into(), label);
    if let Some(person) = person {
        out.insert("person".into(), Value::from(person));
    }
    out.insert("shared".into(), Value::Bool(person.is_none()));
    out.insert("mine".into(), Value::Bool(mine));
    if server.has("enabled") {
        out.insert("enabled".into(), server.at("enabled").clone());
    }
    for (key, value) in state_of(entry, Some(server)) {
        out.insert(key, value);
    }
    if is_mail {
        let args: Vec<String> = server.texts("args").into_iter().map(str::to_owned).collect();
        let Allows { read, organize, send } = allows_of(&args);
        out.insert("allows".into(), json!({ "read": read, "organize": organize, "send": send }));
        if mine || viewer == OWNER {
            out.insert("email".into(), mail.as_ref().and_then(|mail| mail.email.clone()).map_or(Value::Null, Value::from));
        }
        if mine {
            out.insert("mail".into(), mail.as_ref().map_or(Value::Null, bk_secure::himalaya::Account::to_value));
        }
    }
    Value::Object(out)
}

/// Whether a server is an account of this entry: tagged with it, or (shared, from before accounts) the same address or package.
fn is_account_of(entry: &Value, server: &Value) -> bool {
    let app = server.at("app");
    if app.as_str().is_some() && app.as_str() == entry.text("id") {
        return true;
    }
    !truthy(app) && !truthy(server.at("person")) && is_server_for(entry, server)
}

/// The catalog app a server is an account of, by the same rule as the list, or nothing.
pub fn app_of(server: &Value) -> Option<String> {
    if !server.at("app").is_null() {
        return Some(js::string(server.at("app")));
    }
    catalog().iter().find(|entry| is_account_of(entry, server)).and_then(|entry| entry.text("id")).map(str::to_owned)
}

/// What puts the pinned Himalaya on this computer: given the data folder, the program's path.
pub type Installer = Arc<dyn Fn(PathBuf) -> BoxFuture<Result<PathBuf>> + Send + Sync>;

/// Downloads the pinned Himalaya when it isn't there yet.
pub fn download_himalaya() -> Installer {
    Arc::new(|dir| {
        Box::pin(async move {
            let (platform, arch) = (bk_core::platform(), node_arch());
            install_himalaya(&dir, &Install { download: &Network, platform, arch, extract: None }).await
        })
    })
}

/// Who has an account of the entry after a change, told to the part that keeps the tools of servers.
pub type Added = Arc<dyn Fn(&Value) + Send + Sync>;

/// The calls. `person` is who calls ("owner" or a member id, put in by the link, never by the client).
///
/// App accounts ("app-accounts-v1"): an app is listed once and holds accounts. A shared account (no `person`) is the owner's, for
/// everyone; a member's own account is theirs alone and replaces the shared one in their turns. The owner adds shared accounts with
/// `shared: true`, or their own; a member's `add` always makes their own.
pub struct McpCatalog {
    integrations: Arc<Integrations>,
    data_dir: PathBuf,
    install: Installer,
}

impl McpCatalog {
    pub fn new(integrations: Arc<Integrations>, data_dir: &Path, install: Installer) -> Self {
        Self { integrations, data_dir: data_dir.to_path_buf(), install }
    }

    /// The shared account of an entry, or the caller's own (the one `add` configures again).
    fn target<'a>(entry: &Value, servers: &'a [Value], person: &str, shared: bool) -> Option<&'a Value> {
        servers.iter().find(|server| is_account_of(entry, server) && if shared { !truthy(server.at("person")) } else { server.text("person") == Some(person) })
    }

    /// Every entry with its accounts that the caller may see, and the categories in order.
    pub fn list(&self, person: &str) -> Value {
        let servers = self.integrations.public_servers(Some(person));
        let entries: Vec<Value> = catalog()
            .iter()
            .map(|entry| {
                let accounts: Vec<Value> =
                    servers.iter().filter(|server| is_account_of(entry, server)).map(|server| account_of(entry, server, person, &self.data_dir)).collect();
                // The top-level state stays the account this caller's turns use, so an older client keeps working.
                let used = accounts
                    .iter()
                    .find(|account| account.yes("mine") && account.no("shared"))
                    .or_else(|| accounts.iter().find(|account| account.yes("shared")));
                let server = used.and_then(|used| servers.iter().find(|server| server.at("id") == used.at("serverId")));
                let mut out = match public_entry(entry) {
                    Value::Object(map) => map,
                    _ => Map::new(),
                };
                for (key, value) in state_of(entry, server) {
                    out.insert(key, value);
                }
                out.insert("accounts".into(), Value::Array(accounts));
                Value::Object(out)
            })
            .collect();
        let categories: Vec<Value> = CATEGORIES
            .iter()
            .map(|(id, name)| json!({ "id": id, "name": name, "count": catalog().iter().filter(|entry| entry.text("category") == Some(id)).count() }))
            .collect();
        json!({ "entries": entries, "categories": categories })
    }

    /// Adds an entry as a tool server, or sets its keys again ("Configure"). `keys` maps each key's id to the value typed; on an entry
    /// already added, a key left out keeps the stored one. A stdio entry needs `confirm` to be its exact command line, the one shown to
    /// the person. `shared` (owner only) adds the account everyone uses; otherwise it is the caller's own. `label` names the account
    /// ("Work"): a blank one clears it, and one left out keeps it on an edit. Gives `{ serverId, next }`: "sign-in" when the server
    /// still needs the browser sign-in, else "done".
    pub fn add(&self, id: &Value, options: &Value, person: &str) -> Result<Value> {
        let Some(id) = id.as_str() else { refuse!("Choose an app from the catalog.") };
        let Some(entry) = entry_by_id(id) else { refuse!("That app isn't in the catalog.") };
        if !options.is_object() {
            refuse!("Invalid options.");
        }
        let name_of = js::string(entry.at("name"));
        if entry.text("transport") == Some("program") {
            refuse!("Add a {name_of} account with its own form.");
        }
        let shared = if person == OWNER { !options.no("shared") } else { false };
        let servers = self.integrations.public_servers(Some(person));
        let existing = Self::target(entry, &servers, person, shared);
        let stdio = entry.text("transport") == Some("stdio");
        if stdio && options.text("confirm") != Some(command_line(entry).as_str()) {
            refuse!("Botkins starts {} on this computer. Confirm it to add {name_of}.", command_line(entry));
        }
        // An older version that holds a key is moved to the catalog's command; the vault refuses to carry the key there, so it is asked for again before anything changes.
        let moved = moves(entry, existing);
        if moved && let Err(error) = key_values(entry, options.at("keys"), true) {
            if error.message().starts_with("Enter the ") {
                let said = error.message().strip_suffix('.').unwrap_or(error.message());
                refuse!("{said} again. Botkins is moving it to a newer version, and a saved key only goes to the command it was saved for.");
            }
            return Err(error);
        }
        let keys = key_values(entry, options.at("keys"), existing.is_none())?;
        let value_of = |key: &Value| -> Value {
            match keys.get(key.text("id").unwrap_or_default()) {
                Some(value) => Value::from(format!("{}{}", key.text("prefix").unwrap_or_default(), js::string(value))),
                None => Value::Null,
            }
        };
        let pairs_for = |kind: &str, kept: &[Value]| -> Value {
            let mut out = Map::new();
            for name in kept {
                out.insert(js::string(name), Value::Null);
            }
            for key in entry.list("keys") {
                if truthy(key.at(kind)) {
                    out.insert(js::string(where_of(key)), value_of(key));
                }
            }
            Value::Object(out)
        };
        // Names are unique on the computer, so a member's account is named after the app and a short mark of theirs.
        let name = match existing.and_then(|existing| existing.at("name").as_str()) {
            Some(name) => name.to_owned(),
            None => free_name(entry, &self.integrations.servers(), if shared { None } else { Some(person) })?,
        };
        let mut data = Map::new();
        if let Some(existing) = existing {
            data.insert("id".into(), existing.at("id").clone());
        }
        data.insert("name".into(), Value::from(name));
        if stdio {
            // A server added by hand with another version is moved to the catalog's version, which the person just confirmed.
            let (command, args) = program_of(entry);
            data.insert("type".into(), Value::from("stdio"));
            data.insert("enabled".into(), Value::Bool(true));
            data.insert("command".into(), Value::from(command));
            data.insert("args".into(), json!(args));
            let kept: &[Value] = if moved { &[] } else { existing.map_or(&[], |existing| existing.list("env")) };
            data.insert("env".into(), pairs_for("env", kept));
            if let Some(cwd) = existing.map(|existing| existing.at("cwd")).filter(|cwd| truthy(cwd)) {
                data.insert("cwd".into(), cwd.clone());
            }
        } else {
            data.insert(
                "type".into(),
                existing.map(|existing| existing.at("type")).filter(|kind| !kind.is_null()).cloned().unwrap_or_else(|| Value::from("http")),
            );
            data.insert("enabled".into(), Value::Bool(true));
            data.insert(
                "url".into(),
                existing.map(|existing| existing.at("url")).filter(|url| !url.is_null()).cloned().unwrap_or_else(|| entry.at("url").clone()),
            );
            data.insert("headers".into(), pairs_for("header", existing.map_or(&[], |existing| existing.list("headers"))));
            // Sign-in is turned on for an OAuth entry; a server that already has it keeps its own settings.
            if entry.text("auth") == Some("oauth") && existing.is_none_or(|existing| existing.at("auth").text("type") != Some("oauth")) {
                data.insert("oauth".into(), json!({}));
            }
        }
        data.insert("app".into(), entry.at("id").clone());
        if !shared {
            data.insert("person".into(), Value::from(person));
        }
        if let Some(label) = options.text("label") {
            data.insert("label".into(), Value::from(label));
        }
        if existing.is_none() || options.has("bots") {
            data.insert("bots".into(), self.integrations.install_bots(options.at("bots"))?);
        }
        let server_id = self.integrations.save_server(&Value::Object(data), person, None)?;
        let after = self.integrations.public_servers(Some(person)).into_iter().find(|server| server.text("id") == Some(server_id.as_str()));
        let auth = after.as_ref().map_or(&Value::Null, |after| after.at("auth"));
        let signed_in = auth.text("type") == Some("oauth") && truthy(auth.at("signedIn")) && !truthy(auth.at("needsSignIn"));
        let next = if entry.text("auth") == Some("oauth") && !signed_in { "sign-in" } else { "done" };
        Ok(json!({ "serverId": server_id, "next": next }))
    }

    /// Adds or changes a Himalaya Mail account. `mail` is `{ provider, email, username?, imap?, smtp?, starttls?, label?, organize?,
    /// send?, serverId? }`; `password` is typed once and goes to the vault (required for a new account, kept when left out on an edit).
    /// `shared` (owner only) makes it everyone's. Downloads the pinned program on first use. Gives `{ serverId, next: "done" }`.
    pub async fn add_mail(&self, mail: &Value, password: &Value, person: &str, shared: bool) -> Result<Value> {
        let entry = entry_by_id(HIMALAYA_APP).ok_or_else(|| Error::new("That app isn't in the catalog."))?;
        if !mail.is_object() {
            refuse!("Enter the mail account's settings.");
        }
        let settings = mail_settings(mail)?;
        let existing = if truthy(mail.at("serverId")) { Some(self.integrations.server(&js::string(mail.at("serverId")))?) } else { None };
        // An edit keeps the account's owner: the owner may change the shared one or their own, a member only theirs.
        if let Some(existing) = &existing {
            let who = existing.text("person").filter(|person| !person.is_empty());
            let foreign = if person == OWNER { who.is_some_and(|who| who != OWNER) } else { who != Some(person) };
            if existing.text("app") != Some(HIMALAYA_APP) || foreign {
                refuse!("That isn't your {} account.", js::string(entry.at("name")));
            }
        }
        let own = match &existing {
            Some(existing) => truthy(existing.at("person")),
            None => person != OWNER || !shared,
        };
        if !password.is_null() && password.as_str().is_none_or(|text| text.is_empty() || js::len(text) > 4000 || text.contains(['\0', '\r', '\n'])) {
            refuse!("That password can't be used. Paste it again.");
        }
        if existing.is_none() && !truthy(password) {
            refuse!("Enter the password for {}.", settings.email);
        }
        let program = (self.install)(self.data_dir.clone()).await?;
        let id = match &existing {
            Some(existing) => js::string(existing.at("id")),
            None => bk_base::uuid(),
        };
        let path = config_path(&self.data_dir, if own { person } else { "shared" }, &id);
        let before = if existing.is_some() { read_account(&path) } else { None };
        // A kept password goes only where it was typed for: the same program, config, servers and username. Organize and Send change
        // only Himalaya's own flags, so they keep it. Anything else asks for it again.
        if let Some(existing) = &existing
            && password.is_null()
        {
            let was = before.as_ref().map(|before| {
                [
                    before.username.clone().unwrap_or_default(),
                    before.imap.clone().unwrap_or_default(),
                    before.smtp.clone().unwrap_or_default(),
                    before.starttls.to_string(),
                ]
                .join(" ")
            });
            let now = [
                settings.username.clone(),
                format!("{}:{}", settings.imap.host, settings.imap.port),
                format!("{}:{}", settings.smtp.host, settings.smtp.port),
                (settings.starttls && !settings.plain).to_string(),
            ]
            .join(" ");
            let program_text = program.to_string_lossy();
            if was.as_deref() != Some(now.as_str())
                || existing.text("command") != Some(program_text.as_ref())
                || existing.list("args").get(1).and_then(Value::as_str) != Some(path.to_string_lossy().as_ref())
                || !truthy(existing.at("env").at(PASSWORD_ENV))
            {
                refuse!("Enter the password for {} again. A saved password only goes to the server it was saved for.", settings.email);
            }
        }
        write_account(&path, &account_toml(&settings, &password_command(bk_core::platform())))?;
        // The label defaults to the address. A blank one resets it, one left out keeps the account's own, and one that is still the old
        // address (sent back or kept) follows a new address.
        let given = match mail.at("label").as_str() {
            Some(label) => js::trim(label).to_owned(),
            None => existing.as_ref().and_then(|existing| existing.text("label")).unwrap_or_default().to_owned(),
        };
        let label = if !given.is_empty() && before.as_ref().and_then(|before| before.email.as_deref()) != Some(given.as_str()) {
            given
        } else {
            settings.email.clone()
        };
        let name = match existing.as_ref().and_then(|existing| existing.text("name")) {
            Some(name) => name.to_owned(),
            None => free_name(entry, &self.integrations.servers(), if own { Some(person) } else { None })?,
        };
        let args = server_args(&path, Allows { read: true, organize: mail.yes("organize"), send: mail.yes("send") });
        let kept = existing.is_some() && password.is_null();
        let mut data = Map::new();
        if let Some(existing) = &existing {
            data.insert("id".into(), existing.at("id").clone());
        }
        data.insert("name".into(), Value::from(name));
        data.insert("type".into(), Value::from("stdio"));
        data.insert("enabled".into(), Value::Bool(true));
        data.insert("command".into(), Value::from(program.to_string_lossy().into_owned()));
        data.insert(
            "args".into(),
            match &existing {
                Some(existing) if kept => existing.at("args").clone(),
                _ => json!(args),
            },
        );
        data.insert("env".into(), json!({ PASSWORD_ENV: password.clone() }));
        data.insert("app".into(), Value::from(HIMALAYA_APP));
        data.insert("label".into(), Value::from(label));
        if own {
            data.insert("person".into(), Value::from(person));
        }
        if existing.is_none() {
            data.insert("bots".into(), self.integrations.install_bots(mail.at("bots"))?);
        }
        let server_id = self.integrations.save_server(&Value::Object(data), person, Some(&id))?;
        // Then the flags, which the stored password doesn't depend on.
        if kept {
            self.integrations.set_server_args(&server_id, &json!(args))?;
        }
        Ok(json!({ "serverId": server_id, "next": "done" }))
    }

    /// Removes one account the caller may remove: their own, or (owner) any.
    pub fn remove_account(&self, server_id: &str, person: &str) -> Result<Value> {
        let server = self.integrations.server(server_id)?;
        if person != OWNER && server.text("person") != Some(person) {
            refuse!("Only its owner can remove {}.", js::string(server.at("name")));
        }
        self.integrations.remove_server(server_id)?;
        Ok(Value::Bool(true))
    }
}
