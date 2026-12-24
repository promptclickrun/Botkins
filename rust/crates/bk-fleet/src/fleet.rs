//! Settings › Computers: every computer this window reaches, and their updates, on one page. It
//! follows `desktop/desktop/fleet.mjs`.
//!
//! This computer is always first. A paired computer is asked over its link; one the window reaches
//! as a team member is listed but never updated (updates are the owner's).

use std::collections::HashMap;

use bk_base::json::{Json, Map, Value, truthy};

/// The id of this computer in the list.
pub const LOCAL_FLEET_ID: &str = "local";

/// What the list is made from.
#[derive(Clone, Debug)]
pub struct FleetInput {
    /// What this computer is called.
    pub local_name: String,
    /// Its version, when known.
    pub local_version: Option<String>,
    /// How many bots it has, when known.
    pub local_bots: Option<Value>,
    /// Whether it may pair devices.
    pub local_can_pair: bool,
    /// The paired computers, as the pool lists them.
    pub hosts: Vec<Value>,
    /// How many bots each paired computer has, by id.
    pub bots: HashMap<String, Value>,
}

impl Default for FleetInput {
    fn default() -> Self {
        Self { local_name: "This computer".into(), local_version: None, local_bots: None, local_can_pair: true, hosts: Vec::new(), bots: HashMap::new() }
    }
}

/// The computers to show: this one, then each paired host. A host with no live connection (not in the
/// unified view, or not the one in use) is "idle": it can't be asked.
pub fn fleet_hosts(input: &FleetInput) -> Vec<Value> {
    let mut local = Map::new();
    local.insert("id".into(), LOCAL_FLEET_ID.into());
    local.insert("name".into(), input.local_name.clone().into());
    local.insert("local".into(), true.into());
    local.insert("state".into(), "online".into());
    local.insert("route".into(), Value::Null);
    local.insert("version".into(), input.local_version.clone().map_or(Value::Null, Value::from));
    local.insert("canPair".into(), input.local_can_pair.into());
    if let Some(bots) = &input.local_bots {
        local.insert("bots".into(), bots.clone());
    }
    let mut rows = vec![Value::Object(local)];
    for host in &input.hosts {
        let mut row = Map::new();
        row.insert("id".into(), host.at("id").clone());
        row.insert("name".into(), host.at("name").clone());
        row.insert("local".into(), false.into());
        if truthy(host.at("member")) {
            row.insert("member".into(), true.into());
        }
        if truthy(host.at("team")) {
            row.insert("team".into(), host.at("team").clone());
        }
        row.insert("included".into(), (host.at("included") != &Value::Bool(false)).into());
        row.insert("state".into(), if host.at("state").is_null() { "idle".into() } else { host.at("state").clone() });
        row.insert("route".into(), host.at("route").clone());
        row.insert("version".into(), host.at("version").clone());
        let can_pair = !truthy(host.at("member"))
            && host.text("state") == Some("online")
            && host.list("capabilities").iter().any(|capability| capability.as_str() == Some("device-pairing-v1"));
        row.insert("canPair".into(), can_pair.into());
        if let Some(bots) = host.text("id").and_then(|id| input.bots.get(id)) {
            row.insert("bots".into(), bots.clone());
        }
        rows.push(Value::Object(row));
    }
    rows
}

/// Whether a computer can be asked about its updates now.
pub fn askable(host: &Value) -> bool {
    truthy(host.at("local")) || (!truthy(host.at("member")) && host.text("state") == Some("online"))
}

fn update_of<'a>(updates: &'a Map, host: &Value) -> &'a Value {
    host.text("id").map_or(&Value::Null, |id| updates.get(id).unwrap_or(&Value::Null))
}

/// The computers Update all installs on: online, owned, with a newer release ready and able to install
/// it. This computer goes last, because installing restarts the window that asked.
pub fn update_targets(hosts: &[Value], updates: &Map) -> Vec<Value> {
    let ready: Vec<&Value> = hosts
        .iter()
        .filter(|host| {
            let update = update_of(updates, host);
            askable(host) && update.text("status") == Some("available") && update.at("canInstall") == &Value::Bool(true)
        })
        .collect();
    let others = ready.iter().filter(|host| !truthy(host.at("local")));
    let here = ready.iter().filter(|host| truthy(host.at("local")));
    others.chain(here).map(|host| (*host).clone()).collect()
}

/// One line for the top of the page: how many are online and how many updates are ready.
pub fn fleet_summary(hosts: &[Value], updates: &Map) -> Value {
    let online = hosts.iter().filter(|host| host.text("state") == Some("online")).count();
    let ready = hosts.iter().filter(|host| update_of(updates, host).text("status") == Some("available")).count();
    let installable = update_targets(hosts, updates).len();
    let mut out = Map::new();
    out.insert("total".into(), hosts.len().into());
    out.insert("online".into(), online.into());
    out.insert("ready".into(), ready.into());
    out.insert("installable".into(), installable.into());
    Value::Object(out)
}

/// Runs `call` for each computer at once and keeps each answer or error by id; one failure never stops
/// the rest. An answer is `{ update }`, an error `{ error }`.
pub async fn each_host<F, Fut>(hosts: &[Value], call: F) -> Map
where
    F: Fn(&Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    let answers = futures_util::future::join_all(hosts.iter().map(|host| async { (host.text("id").unwrap_or_default().to_owned(), call(host).await) })).await;
    let mut out = Map::new();
    for (id, answer) in answers {
        let mut entry = Map::new();
        match answer {
            Ok(update) => entry.insert("update".into(), update),
            Err(error) => entry.insert("error".into(), error.into()),
        };
        out.insert(id, Value::Object(entry));
    }
    out
}
