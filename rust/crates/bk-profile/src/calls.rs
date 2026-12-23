//! The calls of the window about the profile (`main.mjs`: `profileStatus` … `profileMarkMigrationPrompted`), the
//! calls of the command line (`terminal/control-profile.mjs`), and what the host does around other calls: making this
//! computer a host of the profile after a bot is added, and leaving it before the node is disconnected (`main.mjs` and
//! `terminal/serve.mjs`, where the handlers of the runtime are wrapped).
//!
//! The registry can't wrap a call another feature answers, so the host tells [`Hooks`] when one of those calls ended
//! ([`Hooks::after_call`]) and before it starts ([`Hooks::before_call`]).

use std::{future::Future, sync::Arc};

use bk_base::{Error, Json, Result, Value, js, refuse};
use bk_core::{BoxFuture, Registry, Workspace};
use bk_linkhost::{LinkEvent, LinkHost};

use crate::{manager::ProfileManager, text::text};

/// What the host gives when it puts the profile calls in.
pub struct Wiring {
    pub profile: Arc<ProfileManager>,
    pub link: Arc<LinkHost>,
    /// Whether this computer is set up as a node host.
    pub node_enabled: Arc<dyn Fn() -> bool + Send + Sync>,
    /// How many computers this one is paired to.
    pub paired: Arc<dyn Fn() -> usize + Send + Sync>,
}

/// Whether this computer is in use already: it has bots or chats, or is a node host.
pub fn in_use(ws: &Workspace, node_enabled: &dyn Fn() -> bool) -> bool {
    let state = ws.read();
    !state.bots().is_empty() || !state.chats().is_empty() || node_enabled()
}

fn spawn(work: impl Future<Output = ()> + Send + 'static) {
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(work);
    }
}

/// Registers the window's calls. On a desktop it also listens to the Link, so that a change of this computer's routes or name
/// reaches the directory. Answers the hooks for the calls that belong to other features.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, wiring: Wiring) -> Arc<Hooks> {
    let Wiring { profile, link, node_enabled, paired } = wiring;
    let existing = {
        let (ws, node_enabled, paired) = (Arc::downgrade(ws), node_enabled.clone(), paired.clone());
        Arc::new(move || ws.upgrade().is_some_and(|ws| in_use(&ws, &*node_enabled)) || paired() > 0)
    };
    let p = profile.clone();
    let seen = existing.clone();
    registry.answer("profileStatus", move |_| Ok(p.status(seen())));
    let p = profile.clone();
    registry.call("profileStart", move |call| {
        let p = p.clone();
        async move { p.start(call.args.at(0).as_str()).await }
    });
    let p = profile.clone();
    registry.call("profileOpen", move |call| {
        let p = p.clone();
        async move {
            let Some(url) = p.pending_url().filter(|url| url.starts_with("https://profile.botkins.app/#")) else { refuse!("Start profile setup first.") };
            call.ws.host.open_external(&url).await?;
            Ok(Value::Null)
        }
    });
    let p = profile.clone();
    registry.call("profileFinish", move |_| {
        let p = p.clone();
        async move { Ok(p.finish().await?.unwrap_or(Value::Null)) }
    });
    let p = profile.clone();
    registry.call("profileRefresh", move |_| {
        let p = p.clone();
        async move { p.refresh(true).await }
    });
    let p = profile.clone();
    registry.call("profileHome", move |_| {
        let p = p.clone();
        async move { Ok(p.home().await?.unwrap_or(Value::Null)) }
    });
    let p = profile.clone();
    registry.call("profileUpdate", move |call| {
        let p = p.clone();
        async move { p.update(call.args.at(0), call.args.at(1)).await }
    });
    let p = profile.clone();
    registry.call("profileDisconnect", move |_| {
        let p = p.clone();
        async move { Ok(p.disconnect_local().await?.unwrap_or(Value::Null)) }
    });
    let p = profile.clone();
    registry.call("profileReconnect", move |_| {
        let p = p.clone();
        async move { Ok(p.reconnect_local().await?.map_or(Value::Null, |host| host.to_value())) }
    });
    let p = profile.clone();
    registry.call("profileDeleteAccount", move |call| {
        let p = p.clone();
        async move { p.delete_account(call.args.at(0)).await }
    });
    let p = profile.clone();
    registry.call("profileOptOut", move |_| {
        let p = p.clone();
        async move { p.opt_out().await }
    });
    let p = profile.clone();
    registry.call("profileSignOut", move |_| {
        let p = p.clone();
        async move { p.sign_out().await }
    });
    let p = profile.clone();
    registry.call("profileApprove", move |call| {
        let p = p.clone();
        async move { p.approve(call.args.at(0), call.args.at(1)).await }
    });
    let p = profile.clone();
    registry.call("profileRevoke", move |call| {
        let p = p.clone();
        async move { p.revoke(call.args.at(0)).await }
    });
    let p = profile.clone();
    registry.call("profileConnect", move |call| {
        let p = p.clone();
        async move { p.connect(&call.args.string(0)).await }
    });
    let p = profile.clone();
    registry.answer("profileMarkMigrationPrompted", move |_| p.mark_migration_prompted());

    // A change of this computer's routes, name or switches reaches the directory (`link.on("status")` in `main.mjs`; a new
    // name is a status too). A terminal host doesn't listen: it binds as it starts, when its settings are saved and when it is
    // renamed (`terminal/serve.mjs`). Being bound by another computer is a status as well, so two hosts that both listened and
    // both bound again would go on answering each other.
    if !ws.host.headless() {
        let p = profile.clone();
        link.on_event(Arc::new(move |event| {
            if matches!(event, LinkEvent::Status) && p.token().is_some() {
                let p = p.clone();
                spawn(async move {
                    if let Err(error) = p.bind_after_event().await {
                        p.log(&format!("Profile bind: {error}"));
                    }
                });
            }
        }));
    }
    Arc::new(Hooks { profile, existing })
}

/// What the host does around calls that other features answer.
pub struct Hooks {
    profile: Arc<ProfileManager>,
    existing: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl Hooks {
    fn ensure_host(&self, existing: bool) {
        let profile = self.profile.clone();
        spawn(async move {
            if let Err(error) = profile.ensure_local_host(Some(existing)).await {
                profile.log(&format!("Profile local host: {error}"));
            }
        });
    }

    fn bind_remote(&self, id: &str) {
        let (profile, id) = (self.profile.clone(), id.to_owned());
        spawn(async move {
            if let Err(error) = profile.bind_remote(&id, None).await {
                profile.log(&format!("Profile bind: {error}"));
            }
        });
    }

    fn bind_all(&self) {
        let profile = self.profile.clone();
        spawn(async move {
            if let Err(error) = profile.bind_all().await {
                profile.log(&format!("Profile bind: {error}"));
            }
        });
    }

    /// The host calls this after a call that worked: `answer` is what it answered. The calls that matter are
    /// `addBot`, `nodeSetup`, `nodeConvertRun` (when its job completed), `nodeConvertUndo`, `setPhoneLink`,
    /// `pairRemoteHost`, `checkTeamJoin` and `renameRemoteHost`; for any other it does nothing.
    pub fn after_call(&self, method: &str, args: &[Value], answer: &Value) -> Result<()> {
        let signed_in = self.profile.token().is_some();
        match method {
            "addBot" | "nodeSetup" | "nodeConvertUndo" if signed_in => self.ensure_host(true),
            "nodeConvertRun" if signed_in && answer.at("job").text("status") == Some("completed") => self.ensure_host(true),
            "setPhoneLink" => {
                let enabled = args.first() == Some(&Value::Bool(true));
                self.profile.note_local_link_setting(enabled)?;
                if enabled && signed_in {
                    self.ensure_host(true);
                }
            }
            "pairRemoteHost" if signed_in => self.bind_remote(&js::string(answer.at("id"))),
            "checkTeamJoin" if answer.text("status") == Some("approved") => self.bind_remote(&js::string(answer.at("id"))),
            "renameRemoteHost" if signed_in => self.bind_all(),
            _ => {}
        }
        Ok(())
    }

    /// The host calls this before a call starts and waits for it. Before `nodeDisconnect` this computer leaves the profile.
    pub fn before_call(&self, method: &str) -> BoxFuture<()> {
        let profile = self.profile.clone();
        let leaving = method == "nodeDisconnect" && profile.token().is_some();
        Box::pin(async move {
            if leaving && let Err(error) = profile.disconnect_local().await {
                profile.log(&format!("Profile disconnect: {error}"));
            }
        })
    }

    /// The host started. A desktop reads the directory too (`read_directory`); a terminal host only makes itself a
    /// host and binds what is to bind.
    pub fn started(&self, read_directory: bool) {
        if read_directory {
            let profile = self.profile.clone();
            spawn(async move {
                if let Err(error) = profile.refresh(true).await {
                    profile.log(&format!("Profile refresh: {error}"));
                }
            });
        } else if self.profile.token().is_some() {
            self.ensure_host((self.existing)());
            self.bind_all();
        }
    }

    /// The terminal host's configuration was saved: `before` and `now` say whether phone access was on in the old
    /// and the new one.
    pub fn config_saved(&self, before: bool, now: bool) -> Result<()> {
        if before != now {
            self.profile.note_local_link_setting(now)?;
        }
        if self.profile.token().is_some() {
            if now {
                self.ensure_host((self.existing)());
            }
            self.bind_all();
        }
        Ok(())
    }

    /// The name this computer shows, for the person's directory and the computers they pair: the profile's name when signed in.
    pub fn profile_name(&self) -> Option<String> {
        self.profile.profile().and_then(|profile| profile.text("name").map(str::to_owned))
    }
}

// ── the command line ────────────────────────────────────────────────────────────────────────────

fn bad(message: &str) -> Error {
    Error::coded("BAD_ARGUMENT", message)
}

fn given(value: &Value, what: &str) -> Result<String> {
    let id = text(value, 200);
    if id.is_empty() {
        return Err(bad(&format!("Give {what}.")));
    }
    Ok(id)
}

/// The profile calls of the command line, by name (`terminal/control-profile.mjs`).
pub const CONTROL_CALLS: [&str; 15] = [
    "profile.status",
    "profile.start",
    "profile.finish",
    "profile.refresh",
    "profile.home",
    "profile.update",
    "profile.disconnect",
    "profile.reconnect",
    "profile.deleteAccount",
    "profile.optOut",
    "profile.signOut",
    "profile.approve",
    "profile.revoke",
    "profile.connect",
    "profile.markMigrationPrompted",
];

/// Answers a profile call of the command line, or nothing for another name. Only the public identity and directory are
/// in an answer; the token and the verifier stay in the manager's protected file.
pub fn control_call(profile: &Arc<ProfileManager>, name: &str, args: Vec<Value>) -> Option<BoxFuture<Result<Value>>> {
    let profile = profile.clone();
    let arg = move |at: usize| args.get(at).cloned().unwrap_or(Value::Null);
    let name = name.to_owned();
    if !CONTROL_CALLS.contains(&name.as_str()) {
        return None;
    }
    Some(Box::pin(async move {
        match name.as_str() {
            "profile.status" => Ok(profile.status(arg(0).yes("existing"))),
            "profile.start" => {
                let label = text(&arg(0), 120);
                profile.start(Some(if label.is_empty() { "This device" } else { &label })).await
            }
            "profile.finish" => Ok(profile.finish().await?.unwrap_or(Value::Null)),
            "profile.refresh" => profile.refresh(true).await,
            "profile.home" => Ok(profile.home().await?.unwrap_or(Value::Null)),
            "profile.update" => {
                let next = text(&arg(0), 120);
                if next.is_empty() {
                    return Err(bad("Give your profile name."));
                }
                profile.update(&Value::from(next), &Value::from(text(&arg(1), 32))).await
            }
            "profile.disconnect" => Ok(profile.disconnect_local().await?.unwrap_or(Value::Null)),
            "profile.reconnect" => Ok(profile.reconnect_local().await?.map_or(Value::Null, |host| host.to_value())),
            "profile.deleteAccount" => {
                let typed = text(&arg(0), 254);
                if typed.is_empty() {
                    return Err(bad("Give the signed-in profile email through standard input."));
                }
                profile.delete_account(&Value::from(typed)).await
            }
            "profile.optOut" => profile.opt_out().await,
            "profile.signOut" => profile.sign_out().await,
            "profile.approve" => {
                if text(&arg(1), 64).is_empty() {
                    return Err(bad("Give the short code from the device's profile page through standard input."));
                }
                let id = given(&arg(0), "the device id")?;
                profile.approve(&Value::from(id), &arg(1)).await
            }
            "profile.revoke" => profile.revoke(&Value::from(given(&arg(0), "the device id")?)).await,
            "profile.connect" => profile.connect(&given(&arg(0), "the computer id")?).await,
            _ => profile.mark_migration_prompted(),
        }
    }))
}
