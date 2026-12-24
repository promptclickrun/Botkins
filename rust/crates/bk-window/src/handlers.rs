//! The calls that belong to a window and no other caller: the choice of another computer, the
//! computers' pairing and updates, this window's Admin mode, and what the window asks of this
//! computer's own files and clipboard. They follow the `handlers` table of
//! `desktop/desktop/main.mjs` and `runtime.handlers` (`chooseFiles`, `copyText`, `cacheInfo`).
//!
//! They are registered in the workspace's registry under names that a phone's call can never name
//! (`bk-methods` lists the ones it may), so only the window reaches them.

use std::{
    future::Future,
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, Map, Result, Value, json};
use bk_core::{Call, Registry};
use bk_fleet::{FleetInput, LOCAL_FLEET_ID, LOCAL_HOST_ID, askable, each_host, fleet_hosts, parse_scoped_id, update_targets};

use crate::{fleet::pair_input, windows::Windows};

type Handled = Result<Value>;

fn gone() -> Error {
    Error::new("The window is gone.")
}

fn text_of(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".to_owned(),
        other => other.to_string(),
    }
}

fn window<F, Fut>(registry: &mut Registry, weak: &Weak<Windows>, name: &'static str, handler: F)
where
    F: Fn(Arc<Windows>, Call) -> Fut + Send + Sync + Clone + 'static,
    Fut: Future<Output = Handled> + Send + 'static,
{
    let weak = weak.clone();
    registry.call(name, move |call| {
        let handler = handler.clone();
        let windows = weak.upgrade();
        async move { handler(windows.ok_or_else(gone)?, call).await }
    });
}

/// Registers the window's own calls.
pub(crate) fn register(registry: &mut Registry, weak: Weak<Windows>) {
    let weak = &weak;
    window(registry, weak, "snapshot", |w, _| async move { Ok(w.snapshot()) });
    window(registry, weak, "viewing", viewing);
    window(registry, weak, "remoteHosts", |w, _| async move {
        let fleet = &w.parts.fleet;
        Ok(json!({
            "using": fleet.in_use()?,
            "unified": fleet.is_unified(),
            "unifiedEnabled": fleet.unified_enabled(),
            "hosts": fleet.list(),
            "selection": fleet.selection(),
        }))
    });
    window(registry, weak, "useRemoteHost", use_remote_host);
    window(registry, weak, "setUnifiedHosts", set_unified_hosts);
    window(registry, weak, "setUnifiedHostIncluded", |w, call| async move {
        let host = text_of(call.args.at(0));
        let included = call.args.at(1).as_bool() == Some(true);
        let done = w.parts.fleet.set_host_included(&host, included)?;
        if !included && w.router.settings_host() == host {
            w.router.set_settings_host(LOCAL_HOST_ID);
        }
        Ok(Value::Bool(done))
    });
    window(registry, weak, "setSettingsHost", |w, call| async move {
        let chosen = call
            .args
            .at(0)
            .as_str()
            .filter(|id| !id.is_empty() && *id != LOCAL_HOST_ID && w.hosts.hosts().iter().any(|host| host.text("id") == Some(*id)))
            .unwrap_or(LOCAL_HOST_ID)
            .to_owned();
        w.router.set_settings_host(&chosen);
        w.push();
        Ok(Value::String(chosen))
    });
    window(registry, weak, "forgetRemoteHost", |w, call| async move {
        let id = text_of(call.args.at(0));
        if w.router.settings_host() == id {
            w.router.set_settings_host(LOCAL_HOST_ID);
        }
        w.parts.fleet.forget(&id).await?;
        Ok(Value::Null)
    });
    // The profile binds the renamed and paired computers through the hooks of `bk-profile` around these calls.
    window(registry, weak, "renameRemoteHost", |w, call| async move { w.parts.fleet.rename(&text_of(call.args.at(0)), call.args.at(1)).await });
    window(registry, weak, "pairRemoteHost", |w, call| async move {
        let name = w.parts.around.profile(false).and_then(|profile| profile.at("profile").text("name").map(str::to_owned));
        w.parts.fleet.pair(&pair_input(call.args.at(0), name)).await
    });
    window(registry, weak, "findTeamInvite", |w, call| async move { w.parts.fleet.find_team_invite(call.args.at(0).as_str().unwrap_or_default()).await });
    window(registry, weak, "startTeamJoin", |w, call| async move {
        let name = w.parts.around.profile(false).and_then(|profile| profile.at("profile").text("name").map(str::to_owned));
        w.parts.fleet.start_team_join(call.args.at(0), name.as_deref()).await
    });
    window(registry, weak, "checkTeamJoin", |w, call| async move { w.parts.fleet.check_team_join(&text_of(call.args.at(0))).await });
    window(registry, weak, "teamJoins", |w, _| async move { Ok(Value::Array(w.parts.fleet.team_joins())) });
    window(registry, weak, "cancelTeamJoin", |w, call| async move {
        w.parts.fleet.cancel_team_join(&text_of(call.args.at(0)));
        Ok(Value::Null)
    });
    window(registry, weak, "cancelPausedUpload", |w, call| async move {
        w.parts.fleet.cancel_paused_upload(&text_of(call.args.at(0)));
        Ok(Value::Null)
    });
    window(registry, weak, "remoteScreen", remote_screen);
    window(registry, weak, "renameLocalHost", |w, call| async move {
        let clean = call.args.at(0).as_str().map(str::trim).unwrap_or_default().to_owned();
        if clean.is_empty() || bk_base::js::len(&clean) > 60 || clean.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}') {
            return Err(Error::new("Give the computer a name of up to 60 characters."));
        }
        Ok(Value::String(w.parts.around.rename_host(&clean)?))
    });
    window(registry, weak, "fleetStatus", |w, _| fleet_view(w, "appUpdateStatus"));
    window(registry, weak, "fleetCheck", |w, _| fleet_view(w, "checkAppUpdate"));
    window(registry, weak, "fleetInstall", fleet_install);
    window(registry, weak, "fleetSetAuto", |w, call| async move {
        let id = text_of(call.args.at(0));
        let on = vec![Value::Bool(call.args.at(1).as_bool() == Some(true))];
        if id == LOCAL_FLEET_ID {
            return w.ask_local("setAppUpdateAuto", on).await;
        }
        Ok(w.parts.fleet.call_host(&id, "setAppUpdateAuto", on).await?.into_json())
    });
    window(registry, weak, "fleetPairStart", fleet_pair_start);
    window(registry, weak, "fleetPairCancel", |w, call| async move {
        let id = text_of(call.args.at(0));
        if id == LOCAL_FLEET_ID {
            w.parts.around.cancel_pairing();
            return Ok(json!({ "ok": true }));
        }
        Ok(w.parts.fleet.call_host(&id, "link.devices.pairCancel", Vec::new()).await?.into_json())
    });
    window(registry, weak, "fleetDevices", |w, call| async move {
        let id = text_of(call.args.at(0));
        if id == LOCAL_FLEET_ID {
            return Ok(w.parts.around.devices());
        }
        Ok(w.parts.fleet.call_host(&id, "link.devices.list", Vec::new()).await?.into_json())
    });
    window(registry, weak, "artifactMessagePage", artifact_message_page);
    window(registry, weak, "chooseFiles", |w, _| async move {
        let options = json!({ "title": "Attach files", "properties": ["openFile", "multiSelections"] });
        let Some(paths) = w.host.choose_open(options).await? else { return Ok(json!([])) };
        let paths: Vec<Value> = paths.into_iter().take(10).map(|path| Value::String(path.to_string_lossy().into_owned())).collect();
        Ok(Value::Array(bk_talk::canvas::validate_attachments(&Value::Array(paths))?))
    });
    window(registry, weak, "copyText", |w, call| async move {
        let Some(text) = call.args.at(0).as_str().filter(|text| bk_base::js::len(text) <= 200_000) else { return Err(Error::new("Nothing to copy.")) };
        w.host.write_clipboard(text)?;
        Ok(Value::Null)
    });
    window(registry, weak, "cacheInfo", |w, _| async move { Ok(json!({ "bytes": w.host.cache_size().await, "catalogs": w.parts.engine.menus_kept() })) });
}

/// The page says which chat is open in the window (or none), so a phone isn't pinged for a reply the person is already looking at.
async fn viewing(w: Arc<Windows>, call: Call) -> Handled {
    w.router.set_viewing(call.args.at(0).as_str().filter(|chat| !chat.is_empty()).map(str::to_owned));
    w.ws.store().look_again();
    // While another computer is in use (or all of them in one view) it sends the messages of the chat on screen.
    w.watch_viewing();
    w.tell_watching();
    w.push();
    Ok(Value::Null)
}

async fn use_remote_host(w: Arc<Windows>, call: Call) -> Handled {
    let using = w.parts.fleet.use_host(call.args.at(0).as_str().filter(|id| !id.is_empty()))?;
    w.router.set_settings_host(LOCAL_HOST_ID);
    if using.is_some() {
        w.router.set_viewing(None);
        w.ws.store().look_again();
    }
    w.push();
    Ok(using.unwrap_or(Value::Null))
}

async fn set_unified_hosts(w: Arc<Windows>, call: Call) -> Handled {
    let on = w.parts.fleet.set_unified(call.args.at(0).as_bool() == Some(true));
    if !on {
        w.router.set_settings_host(LOCAL_HOST_ID);
    }
    w.watch_viewing();
    w.tell_watching();
    w.push();
    Ok(Value::Bool(on))
}

async fn remote_screen(w: Arc<Windows>, call: Call) -> Handled {
    let (host, viewer, operation) = (text_of(call.args.at(0)), text_of(call.args.at(1)), text_of(call.args.at(2)));
    let rest: Vec<Value> = call.args.0.iter().skip(3).cloned().collect();
    let first = rest.first().cloned().unwrap_or(Value::Null);
    if operation == "tab" && host == LOCAL_HOST_ID {
        if w.parts.fleet.in_use()?.is_some() && first.as_str() != Some("stop") {
            return Err(Error::new("Choose this computer first."));
        }
        return w.parts.around.screen_tab(&first, rest.get(1).unwrap_or(&Value::Null)).await;
    }
    if operation == "start" && w.parts.around.server_id().as_deref() == Some(host.as_str()) {
        return Err(Error::new("This is the computer you are using. Choose This computer to manage screen sharing."));
    }
    w.parts.fleet.screen_request(&host, &viewer, &operation, rest).await
}

/// Settings › Computers: every computer, and its update (or why it couldn't be asked).
async fn fleet_view(w: Arc<Windows>, call: &'static str) -> Handled {
    let view = w.fleet_view(call).await;
    Ok(view)
}

async fn fleet_install(w: Arc<Windows>, call: Call) -> Handled {
    let mut view = w.fleet_view("appUpdateStatus").await;
    let wanted: Option<Vec<String>> = call.args.at(0).as_array().map(|ids| ids.iter().map(text_of).collect());
    let hosts = view.list("hosts").to_vec();
    let mut updates = view.at("updates").as_object().cloned().unwrap_or_default();
    let mut errors = view.at("errors").as_object().cloned().unwrap_or_default();
    // One at a time, this computer last: its install restarts the window that asked.
    for host in
        update_targets(&hosts, &updates).into_iter().filter(|host| wanted.as_ref().is_none_or(|wanted| wanted.iter().any(|id| host.text("id") == Some(id))))
    {
        let id = host.text("id").unwrap_or_default().to_owned();
        let answer = if host.yes("local") {
            w.ask_local("installAppUpdate", Vec::new()).await
        } else {
            w.parts.fleet.call_host(&id, "installAppUpdate", Vec::new()).await.map(Answer::into_json)
        };
        match answer {
            Ok(update) => {
                updates.insert(id.clone(), update);
                errors.shift_remove(&id);
            }
            Err(error) => {
                errors.insert(id, Value::String(error.to_string()));
            }
        }
    }
    view["updates"] = Value::Object(updates);
    view["errors"] = Value::Object(errors);
    Ok(view)
}

async fn fleet_pair_start(w: Arc<Windows>, call: Call) -> Handled {
    let id = text_of(call.args.at(0));
    if id == LOCAL_FLEET_ID {
        let phone = w.ask_local("phoneLink", Vec::new()).await?;
        if phone.yes("managed") {
            return Err(Error::new("Pair new devices from this computer's own host."));
        }
        if phone.yes("locked") {
            return Err(Error::new("Phone access was set up by the installed Botkins app. Pair devices there."));
        }
        if !phone.yes("enabled") {
            w.ask_local("setPhoneLink", vec![Value::Bool(true)]).await?;
        }
        return w.parts.around.start_pairing().await;
    }
    let mut started = w.parts.fleet.call_host(&id, "link.devices.pairStart", Vec::new()).await?.into_json();
    if let Some(url) = started.text("url").map(str::to_owned)
        && let Value::Object(fields) = &mut started
    {
        fields.insert("qr".into(), w.parts.around.qr(&url));
    }
    Ok(started)
}

async fn artifact_message_page(w: Arc<Windows>, call: Call) -> Handled {
    let chat = call.args.at(0).as_str().map(str::to_owned);
    let index = call.args.at(1).as_i64().filter(|index| *index >= 0);
    let (Some(chat), Some(index)) = (chat, index) else { return Err(Error::new("Choose a message on the paired computer.")) };
    if w.parts.fleet.in_use()?.is_some() {
        return Ok(w.parts.fleet.call("link.messages", vec![chat.into(), (index + 11).into(), 32.into()]).await?.into_json());
    }
    if w.parts.fleet.is_unified()
        && let Some(scoped) = parse_scoped_id(&chat)
    {
        let answer = w.parts.fleet.call_host(&scoped.host_id, "link.messages", vec![scoped.raw_id.into(), (index + 11).into(), 32.into()]).await?.into_json();
        return Ok(crate::windows::rescoped("link.messages", &scoped.host_id, &answer));
    }
    w.local_page(&chat, index as usize, call.args.at(2))
}

impl Windows {
    /// A call on this computer, as the person at the window.
    pub(crate) async fn ask_local(&self, name: &str, args: Vec<Value>) -> Handled {
        Ok(self.router.run_local(name, args).await?.into_json())
    }

    /// Every computer with its update: `{ hosts, updates, errors }`.
    pub(crate) async fn fleet_view(&self, call: &str) -> Value {
        let rows = self.hosts.unified_status();
        let bots: std::collections::HashMap<String, Value> = rows.iter().filter_map(|row| Some((row.text("id")?.to_owned(), row.at("bots").clone()))).collect();
        let phone = self.ask_local("phoneLink", Vec::new()).await.ok();
        let local_bots = self.ws.read().bots().iter().filter(|bot| bot.hidden != Some(true)).count();
        let input = FleetInput {
            local_name: self.parts.around.local_name(),
            local_version: Some(self.ws.version().to_owned()),
            local_bots: Some(json!(local_bots)),
            local_can_pair: phone.as_ref().is_some_and(|phone| !phone.yes("locked") && !phone.yes("managed")),
            hosts: self.hosts.hosts(),
            bots,
        };
        let hosts = fleet_hosts(&input);
        let asked: Vec<Value> = hosts.iter().filter(|host| askable(host)).cloned().collect();
        let this = self;
        let answers = each_host(&asked, |host| {
            let id = host.text("id").unwrap_or_default().to_owned();
            let local = host.yes("local");
            async move {
                let answer =
                    if local { this.ask_local(call, Vec::new()).await } else { this.parts.fleet.call_host(&id, call, Vec::new()).await.map(Answer::into_json) };
                answer.map_err(|error| error.to_string())
            }
        })
        .await;
        let mut updates = Map::new();
        let mut errors = Map::new();
        for (id, answer) in answers {
            if answer.has("update") {
                updates.insert(id, answer.at("update").clone());
            } else {
                errors.insert(id, answer.at("error").clone());
            }
        }
        json!({ "hosts": hosts, "updates": updates, "errors": errors })
    }
}

use bk_fleet::host_call::Answer;
