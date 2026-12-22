//! A device in a chat's side pane. Follows `openInChat` of `simulators.mjs`, and the part of
//! `sidepane.mjs` that a device panel needs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, now_ms};
use bk_core::Turn;
use bk_state::{Chat, State};

use crate::{
    devices::Search,
    input::{LOCAL_HOST, clean_id, clean_platform},
    sim::Simulators,
    system::Panes,
};

/// The pane of a chat, made when it has none.
pub fn pane_of(chat: &mut Chat) -> &mut Map {
    if !chat.extra.get("pane").is_some_and(Value::is_object) {
        chat.extra.insert("pane".into(), json!({"panels": [], "active": null}));
    }
    let Some(pane) = chat.extra.get_mut("pane").and_then(Value::as_object_mut) else { unreachable!("made an object just above") };
    if !pane.get("panels").is_some_and(Value::is_array) {
        pane.insert("panels".into(), json!([]));
    }
    pane
}

fn panels(pane: &mut Map) -> &mut Vec<Value> {
    pane.list_mut("panels")
}

/// The device panels of a chat as a bot sees them: the ones that name a device.
pub(crate) fn device_panels(chat: &Chat) -> Vec<Value> {
    chat.extra
        .get("pane")
        .map(|pane| pane.list("panels"))
        .unwrap_or_default()
        .iter()
        .filter(|panel| panel.text("kind") == Some("device") && panel.truthy("deviceId"))
        .cloned()
        .collect()
}

/// The pane's active panel id.
pub(crate) fn active_panel(chat: &Chat) -> Option<String> {
    chat.extra.get("pane").and_then(|pane| pane.text("active")).map(str::to_owned)
}

/// The side pane as `sidepane.mjs` keeps it, for a host that has no other feature to do it.
pub struct BuiltInPanes;

impl Panes for BuiltInPanes {
    fn front(&self, state: &mut State, chat: &str, _bot: &str, _run: &str, panel: &str) -> Value {
        let Some(chat) = state.chat_mut(chat) else { return json!({"opened": false}) };
        let pane = pane_of(chat);
        let held = {
            let current = pane.text("active").and_then(|active| pane.list("panels").iter().find(|p| p.text("id") == Some(active)));
            current.is_some_and(|current| current.truthy("pinned") && current.text("id") != Some(panel))
        };
        if !held {
            pane.insert("active".into(), json!(panel));
        }
        if let Some(found) = panels(pane).iter_mut().find(|p| p.text("id") == Some(panel)) {
            found.put("unseen", true);
        }
        json!({
            "opened": false,
            "note": format!(
                "{}The side pane doesn't open by itself. The person opens it from the chat header; say in your reply that it is ready.",
                if held { "The person pinned another panel, so this one waits as a tab behind it. " } else { "" }
            )
        })
    }

    fn drop_panel(&self, state: &mut State, chat: &str, panel: &str) {
        let Some(chat) = state.chat_mut(chat) else { return };
        let pane = pane_of(chat);
        panels(pane).retain(|other| other.text("id") != Some(panel));
        if pane.text("active") == Some(panel) {
            let last = pane.list("panels").last().and_then(|p| p.text("id")).map(str::to_owned);
            pane.insert("active".into(), last.map_or(Value::Null, Value::from));
        }
    }
}

/// `typeof value === "string" && value.trim() ? value.trim() : ""`.
fn trimmed(value: &Value) -> String {
    value.as_str().map(js::trim).unwrap_or_default().to_owned()
}

impl Simulators {
    /// `simulators.open`: the call as it comes, with the chat in its options.
    pub async fn open_from_call(self: &Arc<Self>, options: &Value) -> Result<Value> {
        let chat = options.get("chatId").map_or_else(|| "undefined".to_owned(), js::string);
        self.open_in_chat(&chat, options).await
    }

    /// Opens or updates a device tab in a chat's side pane: `{ panel }`.
    pub async fn open_in_chat(self: &Arc<Self>, chat_id: &str, options: &Value) -> Result<Value> {
        let (panel, _) = self.open_for(chat_id, options, None).await?;
        Ok(json!({"panel": panel}))
    }

    pub(crate) async fn open_for(self: &Arc<Self>, chat_id: &str, options: &Value, turn: Option<&Arc<Turn>>) -> Result<(Value, Value)> {
        if !self.enabled() {
            return Err(Error::new("Device simulators are turned off. Enable them in Settings › Simulators."));
        }
        let ws = self.workspace()?;
        let bot_id = match ws.read().chat(chat_id) {
            Some(chat) => chat.bot_id.clone(),
            None => return Err(Error::new("Unknown chat")),
        };
        let given = |key: &str| options.at(key).clone();
        let host = given("hostId");
        let explicit = if !host.is_null() && !js::trim(&js::string(&host)).is_empty() { self.resolve_host_id(&host).await? } else { String::new() };
        let mut target = if explicit.is_empty() { LOCAL_HOST.to_owned() } else { explicit.clone() };
        let device = given("deviceId");
        let mut id = if device.as_str().is_some_and(|text| !js::trim(text).is_empty()) { clean_id(&device, "deviceId")? } else { String::new() };
        let mut plat = clean_platform(&given("platform"))?;
        let mut device_name = trimmed(&given("deviceName"));
        let mut host_name = trimmed(&given("hostName"));
        let query = given("query");
        let peers = self.peers_available();

        if id.is_empty() {
            if truthy(&query) || plat.is_some() || peers {
                let search = Search {
                    host_id: if explicit.is_empty() { Value::Null } else { json!(explicit) },
                    platform: plat.as_deref().map_or(Value::Null, |plat| json!(plat)),
                    query: query.clone(),
                    allow_auto_pick: true,
                    ..Search::default()
                };
                match self.resolve_device(&search).await {
                    Ok(Some(picked)) if picked.state == "booted" || truthy(&query) || plat.is_some() => {
                        target = picked.host_id;
                        id = picked.device_id;
                        plat = Some(picked.platform);
                        if device_name.is_empty() {
                            device_name = picked.device_name;
                        }
                        if host_name.is_empty() {
                            host_name = picked.host_name;
                        }
                    }
                    Ok(_) => {
                        if explicit.is_empty() && peers {
                            target = "all".into();
                        }
                    }
                    Err(_) => {
                        if explicit.is_empty() && peers {
                            target = "all".into();
                        }
                    }
                }
            }
        } else if explicit.is_empty() || explicit == "all" || (explicit == LOCAL_HOST && peers) {
            let wanted_host = if explicit.is_empty() { Value::Null } else { json!(explicit) };
            if let Ok(found) = self.resolve_execution_target(&wanted_host, &json!(id), &plat.as_deref().map_or(Value::Null, |plat| json!(plat))).await {
                target = found.host_id;
                id = found.device_id;
                plat = found.platform.or(plat);
                if device_name.is_empty() {
                    device_name = found.device_name.unwrap_or_default();
                }
                if host_name.is_empty() {
                    host_name = found.host_name.unwrap_or_default();
                }
            }
        }

        if plat.is_none() && !id.is_empty() && target == LOCAL_HOST {
            plat = Some(self.infer_local_platform(&id).await);
        }
        if truthy(options.at("boot")) && !id.is_empty() {
            let mut boot = json!({"hostId": target, "deviceId": id});
            if let Some(plat) = &plat {
                boot.put("platform", plat.as_str());
            }
            self.boot(&boot).await?;
        }
        let label = js::head(
            if !device_name.is_empty() {
                &device_name
            } else if !id.is_empty() {
                &id
            } else {
                "Simulator"
            },
            60,
        )
        .to_owned();
        if host_name.is_empty() {
            host_name = if target == LOCAL_HOST {
                "This computer".into()
            } else if target == "all" {
                "All hosts".into()
            } else {
                let cached = self.inner.lock().hosts_cache.as_ref().and_then(|(_, list)| {
                    list.iter().find(|host| host.text("id") == Some(target.as_str())).and_then(|host| host.filled("name").map(str::to_owned))
                });
                cached.unwrap_or_else(|| target.clone())
            };
        }
        let host_name = js::head(&host_name, 60).to_owned();

        let mut state = ws.write();
        // Resolving a paired computer may outlive the turn or the person's grant.
        if let Some(turn) = turn {
            crate::agent::active_in(&ws, turn, &state)?;
        } else if !state.settings().yes("deviceSimulators") {
            return Err(Error::new("Device simulators are turned off. Enable them in Settings › Simulators."));
        }
        let Some(chat) = state.chat_mut(chat_id) else { return Err(Error::new("Unknown chat")) };
        let pane = pane_of(chat);
        let same_host = |panel: &Value| {
            panel.text("kind") == Some("device")
                && panel.text("deviceId") == Some(id.as_str())
                && (if panel.truthy("hostId") { panel.text("hostId").unwrap_or_default() } else { LOCAL_HOST }) == target
        };
        let at = if id.is_empty() {
            panels(pane).iter().position(|panel| panel.text("kind") == Some("device"))
        } else {
            let list = panels(pane);
            list.iter()
                .position(same_host)
                .or_else(|| list.iter().position(|panel| panel.text("kind") == Some("device") && panel.text("deviceId") == Some(id.as_str())))
        };
        let now = now_ms();
        let panel = match at {
            Some(at) => {
                let panel = &mut panels(pane)[at];
                if !id.is_empty() {
                    panel.put("deviceId", id.as_str());
                    panel.put("deviceName", label.as_str());
                    panel.put("title", label.as_str());
                    panel.put("hostId", target.as_str());
                    panel.put("hostName", host_name.as_str());
                    if let Some(plat) = &plat {
                        panel.put("platform", plat.as_str());
                    }
                }
                panel.put("updatedAt", now);
                panel.drop_field("unseen");
                panel.clone()
            }
            None => {
                let mut panel = Map::new();
                panel.insert("id".into(), json!(bk_base::uuid()));
                panel.insert("kind".into(), json!("device"));
                panel.insert("title".into(), json!(label));
                panel.insert("botId".into(), json!(bot_id));
                panel.insert("hostId".into(), json!(target));
                panel.insert("hostName".into(), json!(host_name));
                panel.insert("deviceId".into(), json!(id));
                panel.insert("deviceName".into(), json!(label));
                if let Some(plat) = &plat {
                    panel.insert("platform".into(), json!(plat));
                }
                panel.insert("createdAt".into(), json!(now));
                panel.insert("updatedAt".into(), json!(now));
                let panel = Value::Object(panel);
                panels(pane).push(panel.clone());
                panel
            }
        };
        // The person's action selects a tab directly. A tool must let front()
        // inspect the previous selection so a pinned panel stays in front.
        if turn.is_none() {
            pane.insert("active".into(), panel.at("id").clone());
            pane.shift_remove("closed");
        }
        let front = turn
            .map_or(Value::Null, |turn| self.options.panes.front(&mut state, chat_id, &turn.speaking(), &turn.run_id, panel.text("id").unwrap_or_default()));
        Ok((panel, front))
    }
}
