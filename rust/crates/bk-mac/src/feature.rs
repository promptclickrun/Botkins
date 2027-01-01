//! Puts iMessage, Mail and the phone in the host: the calls of Settings, what the app shows and the
//! tools of the bots (`runtime.mjs`: `macToolsStatus`, `setMacTool`, `grantMacTool`; `workspace.mjs`:
//! `mac`, `phone`). Settings › Phone and the asks of devices are the Link host's.

use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

use bk_base::{Json, Value, json, refuse};
use bk_core::{Call, Caller, Registry, Workspace};

use crate::{
    device::DeviceLink,
    mac::{self, MacTools},
    mac_tools::{self, MacSource},
    phone::{self, PhoneSource, PhoneTools},
    seams::{Around, Nothing},
};

/// What the host gives. Everything has a default that does nothing.
pub struct Options {
    /// How Mac tools reach the computer (the platform is "headless" on a host without a window).
    pub mac: mac::Options,
    /// The Link's device tools, once the Link is up.
    pub link: Arc<dyn Fn() -> Option<Arc<dyn DeviceLink>> + Send + Sync>,
    /// What the tool scope and the send decision give; asked at every turn so it may be put in later.
    pub around: Arc<dyn Fn() -> Arc<dyn Around> + Send + Sync>,
    /// A tool's level changed: open sessions reopen with the new set of tools
    /// (`workspace.releaseServerSessions`).
    pub released: Arc<dyn Fn() + Send + Sync>,
}

impl Options {
    /// Nothing wired: no Link, nothing around the tools.
    pub fn new(ws: &Workspace) -> Self {
        let platform = if ws.host.headless() { "headless".to_owned() } else { bk_core::platform().to_owned() };
        Self { mac: mac::Options::new(platform), link: Arc::new(|| None), around: Arc::new(|| Arc::new(Nothing)), released: Arc::new(|| {}) }
    }
}

/// iMessage, Mail and the phone of a host.
pub struct Mac {
    pub mac: Arc<MacTools>,
    pub phone: Arc<PhoneTools>,
    revision: AtomicU64,
}

impl Mac {
    /// Goes up whenever something about the phones changed.
    pub fn phones_revision(&self) -> u64 {
        self.revision.load(Ordering::Relaxed)
    }

    /// A phone paired, went away or connected: Settings › Phone asks again (`phoneRevision++`).
    pub fn bump_phones(&self, ws: &Workspace) {
        self.revision.fetch_add(1, Ordering::Relaxed);
        ws.mark("phones");
    }

    /// The tools these add to the catalog of every tool: iMessage and Mail with everything switched
    /// on (on any computer, as the catalog lists what a Mac would give), the bridge tools only where
    /// the person's own level lets imsg be asked, then what the phone's table lists
    /// (`workspace.mjs`, the catalog).
    pub fn catalog(&self, ws: &Workspace) -> Vec<Value> {
        let status = self.mac.imsg_capabilities(ws);
        let types = |source: &str| {
            let state = ws.read();
            let found = state.settings().at("sourceRecordTypes").at("mac").at(source).clone();
            (!found.is_null()).then_some(found)
        };
        let mut out: Vec<Value> = mac_tools::catalog_tools(status.as_ref()).iter().map(|tool| tool.to_value(types(tool.source).as_ref())).collect();
        out.extend(phone::catalog_tools());
        out
    }
}

// The desktop and local CLI own these settings. Keep the same boundary even
// when a caller reaches the registry without passing through the Link allowlist.
fn require_local_control(call: &Call) -> bk_base::Result<()> {
    if !call.caller.is_local() || !call.caller.is_owner() {
        refuse!("Manage permissions in Botkins on this computer.");
    }
    Ok(())
}

/// Puts everything in the host: the calls of the Mac tools, the two fields of the state and the tools.
pub fn install(_ws: &Arc<Workspace>, registry: &mut Registry, options: Options) -> Arc<Mac> {
    let mac = MacTools::new(options.mac);
    let source = options.link.clone();
    let phone = PhoneTools::new(Arc::new(move || source()), options.around.clone());
    let me = Arc::new(Mac { mac: mac.clone(), phone: phone.clone(), revision: AtomicU64::new(0) });

    registry.show("macTools", &["settings"], {
        let mac = mac.clone();
        move |_, _| mac.summary()
    });
    registry.show("phones", &["phones"], {
        let me = me.clone();
        move |_, _| json!({"revision": me.revision.load(Ordering::Relaxed)})
    });

    registry.call("macToolsStatus", {
        let mac = mac.clone();
        move |call| {
            let mac = mac.clone();
            async move {
                require_local_control(&call)?;
                mac.status(&call.ws).await
            }
        }
    });
    registry.call("setMacTool", {
        let (mac, released) = (mac.clone(), options.released);
        move |call| {
            let (mac, released) = (mac.clone(), released.clone());
            async move {
                require_local_control(&call)?;
                mac.set(&call.ws, call.args.at(0), call.args.at(1), move || released()).await
            }
        }
    });
    // What this computer's own system lets the app do, for the shell (desktop/desktop/shell/own-calls.mjs), which adds what
    // only it knows and answers the page's `computerAccess`. Looking asks the system for nothing.
    registry.call("computerAccess", {
        let mac = mac.clone();
        move |call| {
            let mac = mac.clone();
            async move {
                require_local_control(&call)?;
                let own = |method: &str, args: Vec<Value>| {
                    let call = Call { ws: call.ws.clone(), method: method.into(), args: args.into(), caller: Caller::local(), cancel: call.cancel.clone() };
                    async move { call.ws.clone().call(call).await }
                };
                match (call.args.options(0).text("op"), call.args.options(0).text("id")) {
                    (Some("status"), _) => {
                        let computer_use = own("computerUseStatus", Vec::new()).await.map_or(Value::Null, |status| status.at("permissions").clone());
                        // Enrollment checks only screen permissions. Leave the separate
                        // Full Disk Access check to this Mac's own settings.
                        if call.args.options(0).text("id") == Some("screen") {
                            return Ok(json!({"permissions":computer_use}));
                        }
                        let available = mac.available();
                        Ok(json!({"permissions": computer_use, "mac": available, "fullDisk": available && mac.full_disk()}))
                    }
                    (Some("request"), Some(id @ ("accessibility" | "screenRecording"))) => own("requestComputerUsePermission", vec![json!(id)]).await,
                    (Some("request"), Some("fullDisk")) => mac.grant(&call.ws, &json!("fullDisk")).await,
                    (Some("request"), Some("notifications")) => own("testNotification", Vec::new()).await,
                    _ => refuse!("This computer doesn't use that permission."),
                }
            }
        }
    });
    registry.call("grantMacTool", {
        let mac = mac.clone();
        move |call| {
            let mac = mac.clone();
            async move {
                require_local_control(&call)?;
                mac.grant(&call.ws, call.args.at(0)).await
            }
        }
    });

    registry.tools(Arc::new(MacSource { mac, around: (options.around)() }));
    registry.tools(Arc::new(PhoneSource(phone)));
    me
}
