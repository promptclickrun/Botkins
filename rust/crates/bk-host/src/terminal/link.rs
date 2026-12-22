//! What the command line asks about phones, gadgets, paired computers, the hosted profile and
//! this computer's updates: the phone link and what it offers ([`crate::link::Linked`]).

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, Result, Value, json, json::truthy};
use bk_control::{PhoneLink, Profile, RemoteHosts, Updates};
use bk_core::BoxFuture;
use bk_linkextras::DeviceCall;
use tokio_util::sync::CancellationToken;

use crate::assemble::Assembly;

/// How long a gadget that was set up over its cable has to come online.
#[cfg(unix)]
const GADGET_WAIT: Duration = Duration::from_secs(45);
/// The answer of an install is on its way before the program goes down.
const ANSWERED: Duration = Duration::from_millis(500);

pub(super) struct Phones(pub Arc<Assembly>);

impl PhoneLink for Phones {
    fn status(&self) -> Value {
        self.0.linked.host.status()
    }

    fn devices(&self) -> Vec<Value> {
        self.0.linked.host.devices(None).as_array().cloned().unwrap_or_default()
    }

    fn hosts(&self) -> Vec<String> {
        self.0.linked.host.hosts()
    }

    fn transport_stats(&self) -> Value {
        self.0.linked.gate.traffic.view()
    }

    fn start_pairing(&self, ms: Option<i64>) -> BoxFuture<Option<Value>> {
        let host = self.0.linked.host.clone();
        Box::pin(async move { host.start_pairing(ms.map(|ms| ms / 60_000)).await.ok() })
    }

    fn cancel_pairing(&self) {
        self.0.linked.host.cancel_pairing();
    }

    fn call_device_tool(&self, tool: &str, args: Value, cancel: CancellationToken) -> BoxFuture<Result<Value>> {
        let (devices, tool) = (self.0.linked.extras.device.clone(), tool.to_owned());
        Box::pin(async move { devices.call(&tool, &args, DeviceCall { cancel: Some(cancel), ..DeviceCall::default() }).await })
    }

    fn rename_phone(&self, id: &str, name: &str) -> Result<()> {
        self.0.linked.host.rename_device(&json!(id), &json!(name), None).map(drop)
    }

    fn remove_phone(&self, id: &str) -> Result<()> {
        self.0.linked.host.remove_device(id).map(drop)
    }

    fn set_device_person(&self, id: &str, person: &str) -> Option<Result<()>> {
        Some(self.0.linked.host.set_device_person(&json!(id), &json!(person), None).map(drop))
    }

    fn reset_phone_relay(&self) {
        self.0.linked.host.reset_relay();
    }

    fn rename_host(&self, name: &str) -> Result<()> {
        self.0.linked.host.rename_host(&json!(name)).map(drop)
    }

    fn configure_gadget(&self, id: &str, settings: &Value) -> Option<Result<()>> {
        Some(self.0.linked.extras.gadgets.configure(&json!(id), settings))
    }

    fn gadget_wifi(&self, id: &str, change: &Value) -> Result<()> {
        self.0.linked.extras.gadgets.queue_wifi(&json!(id), change).map(drop)
    }

    fn restart_gadget(&self, id: &str) {
        if let Err(error) = self.0.linked.extras.gadgets.restart(&json!(id)) {
            tracing::warn!("gadget restart: {}", error.message());
        }
    }

    #[cfg(unix)]
    fn add_gadget(&self, port: &str, name: Option<&str>, bot: Option<&str>, wifi: Option<&Value>) -> Option<BoxFuture<Result<Value>>> {
        let gadgets = self.0.linked.extras.gadgets.clone();
        let (port, name, bot, wifi) = (port.to_owned(), name.map(str::to_owned), bot.map(str::to_owned), wifi.cloned());
        Some(Box::pin(async move {
            let added = async {
                let io = Arc::new(bk_linkextras::SerialLines::open(std::path::Path::new(&port))?);
                let add = |input: Value| async move { gadgets.add(&input) };
                let setup = bk_linkextras::Introduction {
                    io,
                    add,
                    wifi: wifi.as_ref(),
                    name: name.as_deref(),
                    bot_id: bot.as_deref(),
                    on_status: &|_| {},
                    wait: GADGET_WAIT,
                };
                bk_linkextras::introduce(setup).await
            };
            // The introducer's sentences are for a person; anything else is this computer's own trouble.
            added.await.map_err(|error: Error| {
                let words = if error.is_system() { "That didn't work on this computer." } else { error.message() };
                Error::coded("GADGET_SETUP", words.to_owned())
            })
        }))
    }

    #[cfg(not(unix))]
    fn add_gadget(&self, _port: &str, _name: Option<&str>, _bot: Option<&str>, _wifi: Option<&Value>) -> Option<BoxFuture<Result<Value>>> {
        Some(Box::pin(async { Err(Error::coded("GADGET_SETUP", bk_linkextras::serial_lines_unavailable().message().to_owned())) }))
    }
}

/// The paired computers (`service.remote`).
pub(super) struct Computers(pub Arc<bk_fleet::RemoteHosts>);

/// How many bots a person sees of a computer, and how many questions wait there.
fn counted(bots: &Value, requests: &Value) -> Value {
    let bots = bots.as_array().map_or(0, |bots| bots.iter().filter(|bot| !truthy(bot.at("hidden"))).count());
    json!({"bots": bots, "requests": requests.as_array().map_or(0, Vec::len)})
}

impl RemoteHosts for Computers {
    fn list(&self) -> Vec<Value> {
        self.0.list()
    }

    fn fleet(&self) -> Option<bk_fleet::RemoteHosts> {
        Some(self.0.as_ref().clone())
    }

    fn is_unified(&self) -> bool {
        self.0.is_unified()
    }

    fn unified_enabled(&self) -> bool {
        self.0.unified_enabled()
    }

    fn in_use(&self) -> Option<Value> {
        self.0.in_use().ok().flatten()
    }

    fn set_unified(&self, on: bool) {
        self.0.set_unified(on);
    }

    fn set_host_included(&self, id: &str, included: bool) {
        if let Err(error) = self.0.set_host_included(id, included) {
            tracing::warn!("hosts: {}", error.message());
        }
    }

    fn use_host(&self, id: Option<&str>) {
        if let Err(error) = self.0.use_host(id) {
            tracing::warn!("hosts: {}", error.message());
        }
    }

    fn rename(&self, id: &str, name: &str) -> BoxFuture<Result<bool>> {
        let (hosts, id, name) = (self.0.clone(), id.to_owned(), json!(name));
        Box::pin(async move { Ok(hosts.rename(&id, &name).await?.at("synced") != &Value::Bool(false)) })
    }

    fn live_stats(&self, id: &str) -> Option<Value> {
        if self.0.is_unified() {
            let row = self.0.unified_hosts_status().into_iter().find(|row| row.text("id") == Some(id))?;
            let counted = row.at("bots").as_u64().unwrap_or(0);
            return (row.text("state") == Some("online") || counted > 0).then(|| json!({"bots": row.at("bots"), "requests": row.at("requests")}));
        }
        let used = self.in_use().filter(|used| used.text("id") == Some(id))?;
        let seen = self.0.snapshot(&json!({}));
        let known = seen.at("bots").as_array().is_some_and(|bots| !bots.is_empty());
        (used.text("state") == Some("online") || known).then(|| counted(seen.at("bots"), seen.at("requests")))
    }
}

/// The account this computer is bound to (`service.profile`).
pub(super) struct Account(pub Arc<bk_profile::ProfileManager>);

impl Profile for Account {
    fn call(&self, name: &str, args: &[Value]) -> BoxFuture<Result<Value>> {
        let (manager, name) = (self.0.clone(), name.to_owned());
        let first = args.first().cloned().unwrap_or(Value::Null);
        let second = args.get(1).cloned().unwrap_or(Value::Null);
        Box::pin(async move {
            match name.as_str() {
                "status" => Ok(manager.status(truthy(first.at("existing")))),
                "start" => manager.start(first.as_str()).await,
                "finish" => Ok(manager.finish().await?.unwrap_or(Value::Null)),
                "refresh" => manager.refresh(truthy(first.at("retry"))).await,
                "home" => Ok(manager.home().await?.unwrap_or(Value::Null)),
                "update" => manager.update(&first, &second).await,
                "disconnectLocal" => Ok(manager.disconnect_local().await?.unwrap_or(Value::Null)),
                "reconnectLocal" => Ok(manager.reconnect_local().await?.map_or(Value::Null, |host| host.to_value())),
                "deleteAccount" => manager.delete_account(&first).await,
                "optOut" => manager.opt_out().await,
                "signOut" => manager.sign_out().await,
                "approve" => manager.approve(&first, &second).await,
                "revoke" => manager.revoke(&first).await,
                "connect" => manager.connect(first.as_str().unwrap_or_default()).await,
                "markMigrationPrompted" => manager.mark_migration_prompted(),
                "bindAll" => Ok(json!(manager.bind_all().await?)),
                _ => Err(Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet.")),
            }
        })
    }

    fn token_set(&self) -> bool {
        self.0.token().is_some()
    }
}

/// This computer's updates (`runtime.updates`).
pub(super) struct AppUpdate(pub Arc<bk_care::updates::AppUpdates>);

impl Updates for AppUpdate {
    fn status(&self) -> Value {
        self.0.status()
    }

    fn check(&self) -> BoxFuture<Result<()>> {
        let updates = self.0.clone();
        Box::pin(async move { updates.check().await.map(drop) })
    }

    fn install(&self) -> BoxFuture<Result<()>> {
        let updates = self.0.clone();
        Box::pin(async move { updates.install(Some(Box::pin(tokio::time::sleep(ANSWERED))), false).await.map(drop) })
    }

    fn go_back(&self) -> BoxFuture<Result<()>> {
        let updates = self.0.clone();
        Box::pin(async move { updates.go_back(Some(Box::pin(tokio::time::sleep(ANSWERED)))).await.map(drop) })
    }
}
