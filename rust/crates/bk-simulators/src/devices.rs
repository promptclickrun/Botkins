//! Which computers and which devices there are, and which one a call means. Follows `hosts`,
//! `resolveHostId`, `resolveExecutionTarget`, `resolveDevice`, `listLocal` and `list` of `simulators.mjs`.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, Result, Value, js, json, now_ms};
use futures_util::future::join_all;

use crate::{
    input::{
        DISABLED, IOS_REQUIRES_MAC, LOCAL_HOST, clean_host_id, clean_id, clean_platform, is_uuid, locale_compare, parse_adb_devices, parse_emulator_avds,
        parse_simctl_devices,
    },
    sim::{DeviceHost, Simulators},
    system::Run,
};

const HOSTS_CACHE_TTL_MS: i64 = 15_000;
const DEVICE_HOST_CACHE_TTL_MS: i64 = 60_000;

/// Where a call runs, and on which device.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub host_id: String,
    pub host_name: Option<String>,
    pub device_id: String,
    pub device_name: Option<String>,
    pub platform: Option<String>,
}

/// The device a search found.
#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    pub host_id: String,
    pub host_name: String,
    pub device_id: String,
    pub device_name: String,
    pub platform: String,
    pub state: String,
}

/// What a search is given (`resolveDevice`).
#[derive(Clone, Debug, Default)]
pub struct Search {
    pub host_id: Value,
    pub device_id: Value,
    pub device: Value,
    pub device_name: Value,
    pub platform: Value,
    pub query: Value,
    pub allow_auto_pick: bool,
}

/// Adds a device found on this computer, or replaces one of the same id that is not running by one that is.
fn put(found: &mut Vec<(String, Value)>, device: Value) {
    let Some(id) = device.filled("id").map(str::to_owned) else { return };
    let local = spread(&device, &[("hostId", json!(LOCAL_HOST)), ("hostName", json!("This computer"))]);
    match found.iter_mut().find(|(held, _)| *held == id) {
        Some((_, existing)) => {
            if existing.text("state") != Some("booted") && device.text("state") == Some("booted") {
                *existing = local;
            }
        }
        None => found.push((id, local)),
    }
}

/// `{...value, ...fields}`: fields that are there keep their place.
pub(crate) fn spread(value: &Value, fields: &[(&str, Value)]) -> Value {
    let mut out = value.as_object().cloned().unwrap_or_default();
    for (key, field) in fields {
        out.insert((*key).to_owned(), field.clone());
    }
    Value::Object(out)
}

fn lower(value: &Value) -> String {
    value.as_str().unwrap_or("").to_lowercase()
}

fn rank(device: &Value) -> u8 {
    u8::from(device.text("state") != Some("booted"))
}

pub(crate) fn sort_devices(devices: &mut [Value]) {
    devices.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then_with(|| locale_compare(a.text("platform").unwrap_or(""), b.text("platform").unwrap_or("")))
            .then_with(|| locale_compare(a.text("name").unwrap_or(""), b.text("name").unwrap_or("")))
    });
}

/// `String(error?.message || error)`.
pub(crate) fn said(error: &Error) -> String {
    error.message().to_owned()
}

impl Simulators {
    pub(crate) fn require_enabled(&self) -> Result<()> {
        if self.enabled() { Ok(()) } else { Err(Error::new(DISABLED)) }
    }

    /// This computer, and the paired computers that show simulators.
    pub async fn hosts(&self) -> Vec<Value> {
        let caps = self.probe_environment(false).await;
        let mut out = vec![json!({
            "id": LOCAL_HOST, "name": "This computer", "local": true, "online": true, "enabled": self.enabled(),
            "platform": self.options.platform, "ios": caps.ios, "android": caps.android || caps.emulator
        })];
        if let Some(peers) = self.computers().filter(|peers| peers.available())
            && let Ok(list) = peers.hosts().await
        {
            let checked = join_all(list.iter().map(|host| async move {
                let caps = peers.call(&host.server_id, "capabilities", json!({})).await.ok()?;
                let sim = caps.at("simulators");
                let has = sim.at("enabled").truthy_value()
                    || caps.list("operations").iter().any(|op| op.as_str() == Some("simulator.list") || op.text("id") == Some("simulator.list"));
                has.then(|| {
                    json!({
                        "id": host.server_id,
                        "name": if host.name.is_empty() { &host.server_id } else { &host.name },
                        "local": false, "online": true,
                        "enabled": sim.at("enabled").truthy_value(),
                        "platform": if sim.truthy("platform") { sim.at("platform").clone() } else { json!("unknown") },
                        "ios": sim.at("ios").truthy_value(), "android": sim.at("android").truthy_value()
                    })
                })
            }))
            .await;
            out.extend(checked.into_iter().flatten());
        }
        self.inner.lock().hosts_cache = Some((now_ms(), out.clone()));
        out
    }

    /// Remembers where devices were found, so a frame or an input finds its computer without a search.
    pub(crate) fn remember_devices(&self, devices: &[Value]) {
        let now = now_ms();
        let mut inner = self.inner.lock();
        for device in devices {
            let (Some(id), Some(host)) = (device.filled("id"), device.filled("hostId")) else { continue };
            let host_name =
                device.filled("hostName").map_or_else(|| if host == LOCAL_HOST { "This computer".to_owned() } else { host.to_owned() }, str::to_owned);
            inner.device_hosts.insert(
                id.to_owned(),
                DeviceHost {
                    host_id: host.to_owned(),
                    host_name,
                    platform: device.text("platform").map(str::to_owned),
                    name: device.filled("name").unwrap_or(id).to_owned(),
                    at: now,
                },
            );
        }
    }

    /// A host id, or the name of one, as an id. Nothing when nothing was said.
    pub async fn resolve_host_id(&self, raw: &Value) -> Result<String> {
        if raw.is_null() {
            return Ok(String::new());
        }
        let written = js::string(raw);
        let host = js::trim(&written);
        if host.is_empty() {
            return Ok(String::new());
        }
        if host == LOCAL_HOST || host == "all" {
            return Ok(host.to_owned());
        }
        let wanted = host.to_lowercase();
        let find = |list: &[Value]| {
            list.iter()
                .find(|item| item.text("id") == Some(host) || item.text("name").is_some_and(|name| name.to_lowercase() == wanted))
                .and_then(|item| item.text("id").map(str::to_owned))
        };
        let cached = self.inner.lock().hosts_cache.as_ref().filter(|(at, _)| now_ms() - at < HOSTS_CACHE_TTL_MS).map(|(_, list)| list.clone());
        let mut matched = cached.as_deref().and_then(find);
        if matched.is_none() && self.peers_available() {
            matched = find(&self.hosts().await);
        }
        match matched {
            Some(id) => Ok(id),
            None => clean_host_id(&json!(host)),
        }
    }

    /// The computer a device is on: a paired computer when this one cannot run it or does not have it.
    pub async fn resolve_execution_target(self: &Arc<Self>, host_id: &Value, device_id: &Value, platform: &Value) -> Result<Target> {
        let id = clean_id(device_id, "deviceId")?;
        let plat = clean_platform(platform)?;
        let raw_host = self.resolve_host_id(host_id).await?;
        let cached = self.inner.lock().device_hosts.get(&id).cloned();

        if !raw_host.is_empty() && raw_host != LOCAL_HOST && raw_host != "all" {
            let same = cached.as_ref().filter(|cached| cached.host_id == raw_host);
            return Ok(Target {
                host_id: raw_host.clone(),
                host_name: same.map(|cached| cached.host_name.clone()),
                device_id: id,
                device_name: same.map(|cached| cached.name.clone()),
                platform: plat.or_else(|| same.and_then(|cached| cached.platform.clone())),
            });
        }

        let now = now_ms();
        let fresh = cached.filter(|cached| now - cached.at < DEVICE_HOST_CACHE_TTL_MS);
        let needs_mac = !self.is_mac() && (plat.as_deref() == Some("ios") || (plat.is_none() && is_uuid(&id)));

        if let Some(fresh) = fresh.as_ref().filter(|fresh| fresh.host_id != LOCAL_HOST) {
            return Ok(Target {
                host_id: fresh.host_id.clone(),
                host_name: Some(fresh.host_name.clone()),
                device_id: id,
                device_name: Some(fresh.name.clone()),
                platform: plat.or_else(|| fresh.platform.clone()),
            });
        }

        if self.peers_available() && (needs_mac || raw_host.is_empty() || raw_host == "all" || (raw_host == LOCAL_HOST && fresh.is_none())) {
            let mut found_locally = false;
            if !needs_mac && raw_host == LOCAL_HOST {
                found_locally = match self.list_local().await {
                    Ok(devices) => {
                        self.remember_devices(&devices);
                        devices.iter().any(|device| device.text("id") == Some(id.as_str()))
                    }
                    Err(_) => false,
                };
            }
            if !found_locally && let Ok(listed) = self.list(&json!({"hostId": "all"})).await {
                let devices = listed.list("devices");
                let exact = if needs_mac { devices.iter().find(|d| d.text("id") == Some(id.as_str()) && d.text("hostId") != Some(LOCAL_HOST)) } else { None }
                    .or_else(|| devices.iter().find(|d| d.text("id") == Some(id.as_str())));
                if let Some(exact) = exact {
                    return Ok(Target {
                        host_id: exact.text("hostId").unwrap_or_default().to_owned(),
                        host_name: exact.text("hostName").map(str::to_owned),
                        device_id: exact.text("id").unwrap_or_default().to_owned(),
                        device_name: exact.text("name").map(str::to_owned),
                        platform: plat.or_else(|| exact.text("platform").map(str::to_owned)),
                    });
                }
            }
        }

        if needs_mac {
            return Err(Error::new(IOS_REQUIRES_MAC));
        }
        Ok(Target {
            host_id: LOCAL_HOST.into(),
            host_name: Some("This computer".into()),
            device_id: id,
            device_name: fresh.as_ref().map(|fresh| fresh.name.clone()),
            platform: plat.or_else(|| fresh.and_then(|fresh| fresh.platform)),
        })
    }

    /// The best device for a name, an id, a platform or a computer, over every computer.
    pub async fn resolve_device(self: &Arc<Self>, search: &Search) -> Result<Option<Found>> {
        let plat = clean_platform(&search.platform)?;
        let requested = self.resolve_host_id(&search.host_id).await?;
        let wanted = [&search.device_id, &search.device, &search.query, &search.device_name]
            .into_iter()
            .find_map(|value| value.as_str().filter(|text| !js::trim(text).is_empty()))
            .map_or("", js::trim)
            .to_owned();
        let list_target = if !requested.is_empty() && requested != LOCAL_HOST && requested != "all" { requested.clone() } else { "all".into() };
        let listed = self.list(&json!({"hostId": list_target})).await?;
        let mut candidates: Vec<Value> =
            listed.list("devices").iter().filter(|d| plat.as_deref().is_none_or(|plat| d.text("platform") == Some(plat))).cloned().collect();
        if !requested.is_empty() && requested != "all" {
            let on_host: Vec<Value> = candidates.iter().filter(|d| d.text("hostId") == Some(requested.as_str())).cloned().collect();
            if !on_host.is_empty() || requested != LOCAL_HOST {
                candidates = on_host;
            }
        }
        let mut matched = candidates.clone();
        if !wanted.is_empty() {
            let low = wanted.to_lowercase();
            let id_of = |d: &Value| d.text("id").unwrap_or("").to_owned();
            let by_id: Vec<Value> = candidates.iter().filter(|d| id_of(d) == wanted || id_of(d).to_lowercase() == low).cloned().collect();
            let by_name: Vec<Value> = candidates.iter().filter(|d| lower(d.at("name")) == low).cloned().collect();
            let partial: Vec<Value> =
                candidates.iter().filter(|d| lower(d.at("name")).contains(&low) || id_of(d).to_lowercase().contains(&low)).cloned().collect();
            matched = if !by_id.is_empty() {
                by_id
            } else if !by_name.is_empty() {
                by_name
            } else {
                partial
            };
        } else if !search.allow_auto_pick {
            return Ok(None);
        }
        if matched.is_empty() {
            return Ok(None);
        }
        let score = |d: &Value| {
            let mut score = 0i32;
            let name = lower(d.at("name"));
            if d.text("state") == Some("booted") {
                score += 1000;
            }
            if !requested.is_empty() && requested != "all" && d.text("hostId") == Some(requested.as_str()) {
                score += 200;
            }
            if d.truthy("local") {
                score += 20;
            }
            if name.contains("iphone") || name.contains("pixel") {
                score += 10;
            }
            if name.contains("watch") || name.contains("tv") || name.contains("vision") {
                score -= 50;
            }
            score
        };
        matched.sort_by(|a, b| score(b).cmp(&score(a)).then_with(|| locale_compare(a.text("name").unwrap_or(""), b.text("name").unwrap_or(""))));
        let best = &matched[0];
        let host_id = best.text("hostId").unwrap_or_default().to_owned();
        Ok(Some(Found {
            host_name: best.filled("hostName").map_or_else(|| if host_id == LOCAL_HOST { "This computer".to_owned() } else { host_id.clone() }, str::to_owned),
            host_id,
            device_id: best.text("id").unwrap_or_default().to_owned(),
            device_name: best.text("name").unwrap_or_default().to_owned(),
            platform: best.text("platform").unwrap_or_default().to_owned(),
            state: best.text("state").unwrap_or_default().to_owned(),
        }))
    }

    /// Every simulator and emulator of this computer: the hub's, `simctl`'s, `adb`'s and the AVDs.
    pub async fn list_local(self: &Arc<Self>) -> Result<Vec<Value>> {
        let mut found: Vec<(String, Value)> = Vec::new();
        if let Ok(Some(reply)) = self.hub_fetch("/api/devices", "GET", None, Duration::from_secs(5)).await
            && reply.ok()
            && let Ok(data) = serde_json::from_slice::<Value>(&reply.body)
        {
            let items = match (&data, data.get("devices")) {
                (Value::Array(items), _) => items.clone(),
                (_, Some(Value::Array(items))) => items.clone(),
                _ => Vec::new(),
            };
            for item in &items {
                // A null entry is a failure of the whole step, as it is in the JavaScript.
                if item.is_null() {
                    break;
                }
                let first = |keys: &[&str]| keys.iter().map(|key| item.at(key)).find(|value| json::truthy(value)).map_or_else(String::new, js::string);
                let id = js::trim(&first(&["udid", "id", "serial"])).to_owned();
                if id.is_empty() {
                    continue;
                }
                let platform = if first(&["platform", "os"]).to_lowercase().contains("ios") { "ios" } else { "android" };
                let state = first(&["state", "status"]).to_lowercase();
                let name = first(&["name", "model"]);
                let os = first(&["osVersion", "runtime"]);
                let model = first(&["model", "name"]);
                let booted = ["booted", "online", "running", "device"].contains(&state.as_str());
                let default_os = if platform == "ios" { "iOS" } else { "Android" };
                put(
                    &mut found,
                    json!({
                        "id": id, "udid": id, "name": if name.is_empty() { id.clone() } else { name },
                        "platform": platform,
                        "state": if booted { "booted" } else { "shutdown" },
                        "osVersion": if os.is_empty() { default_os.to_owned() } else { os },
                        "model": if model.is_empty() { id.clone() } else { model },
                        "canStream": true
                    }),
                );
            }
        }

        if self.is_mac() {
            let result = self.exec("xcrun", &["simctl", "list", "devices", "available", "-j"], Run::within(8000)).await;
            if result.code == 0 {
                for device in parse_simctl_devices(&Value::String(result.text())) {
                    put(&mut found, device);
                }
            }
        }

        let (adb, emulator) = (self.android_binary("adb"), self.android_binary("emulator"));
        let (adb, avds) = tokio::join!(self.exec(&adb, &["devices", "-l"], Run::within(6000)), self.exec(&emulator, &["-list-avds"], Run::within(6000)));
        if adb.code == 0 {
            for device in parse_adb_devices(&adb.text()) {
                put(&mut found, device);
            }
        }
        if avds.code == 0 {
            for avd in parse_emulator_avds(&avds.text()) {
                if !found.iter().any(|(id, _)| Some(id.as_str()) == avd.text("id")) {
                    put(&mut found, avd);
                }
            }
        }
        let mut devices: Vec<Value> = found.into_iter().map(|(_, device)| device).collect();
        sort_devices(&mut devices);
        Ok(devices)
    }

    /// Asks a paired computer's simulators (`simulator.rpc`). The action is the call's own, whatever the payload holds.
    pub async fn forward_to_node(&self, host_id: &str, action: &str, payload: Value) -> Result<Value> {
        let Some(peers) = self.computers() else { return Err(Error::new("Node host forwarding is not available on this computer.")) };
        peers.call(host_id, "simulator.rpc", spread(&payload, &[("action", json!(action))])).await
    }

    /// `simulators.list`: `{ devices, errors }` from this computer, one paired computer, or all of them.
    pub async fn list(self: &Arc<Self>, options: &Value) -> Result<Value> {
        self.require_enabled()?;
        let wanted = options.get("hostId").cloned().unwrap_or_else(|| json!("all"));
        let resolved = self.resolve_host_id(&wanted).await?;
        let target = if resolved.is_empty() { "all".to_owned() } else { resolved };
        if target == LOCAL_HOST {
            let devices: Vec<Value> = self.list_local().await?.iter().map(|d| spread(d, &[("local", json!(true))])).collect();
            self.remember_devices(&devices);
            return Ok(json!({"devices": devices, "errors": []}));
        }
        if target != "all" {
            let res = self.forward_to_node(&target, "list", json!({})).await?;
            let name = if res.truthy("hostName") { res.at("hostName").clone() } else { Value::Null };
            let devices: Vec<Value> = res
                .list("devices")
                .iter()
                .map(|d| {
                    let host_name = if !name.is_null() {
                        name.clone()
                    } else if d.truthy("hostName") {
                        d.at("hostName").clone()
                    } else {
                        json!(target)
                    };
                    spread(d, &[("hostId", json!(target)), ("hostName", host_name), ("local", json!(false))])
                })
                .collect();
            self.remember_devices(&devices);
            return Ok(json!({"devices": devices, "errors": []}));
        }
        let hosts = self.hosts().await;
        let results = join_all(hosts.iter().map(|host| async move {
            let id = host.text("id").unwrap_or_default().to_owned();
            let outcome: Result<Vec<Value>> = async {
                if host.truthy("local") {
                    return Ok(self.list_local().await?.iter().map(|d| spread(d, &[("local", json!(true))])).collect());
                }
                let res = self.forward_to_node(&id, "list", json!({})).await?;
                Ok(res
                    .list("devices")
                    .iter()
                    .map(|d| spread(d, &[("hostId", json!(id)), ("hostName", host.at("name").clone()), ("local", json!(false))]))
                    .collect())
            }
            .await;
            match outcome {
                Ok(devices) => (devices, None),
                Err(error) => (Vec::new(), Some(json!({"hostId": id, "hostName": host.at("name"), "error": said(&error)}))),
            }
        }))
        .await;
        let mut devices: Vec<Value> = results.iter().flat_map(|(devices, _)| devices.clone()).collect();
        let errors: Vec<Value> = results.into_iter().filter_map(|(_, error)| error).collect();
        sort_devices(&mut devices);
        self.remember_devices(&devices);
        Ok(json!({"devices": devices, "errors": errors}))
    }
}

/// `Boolean(value)` as a method.
trait Truth {
    fn truthy_value(&self) -> bool;
}

impl Truth for Value {
    fn truthy_value(&self) -> bool {
        json::truthy(self)
    }
}
