//! Calls about a space that merges the same built-in space of several computers (the unified view). It
//! follows `handleUnifiedMergedSpaceCall` in `desktop/desktop/main.mjs`: a read asks every computer and
//! combines the answers, a change goes to the computer that owns what it names.

use bk_base::{Error, Json, Result, Value, json};
use bk_fleet::{
    LOCAL_HOST_ID, combine_merged_desktop_space_content, host_call::Answer, host_of_id, parse_merged_builtin_space_id, rescope::SpaceRead, rescope_result,
    unscope_id,
};
use indexmap::IndexMap;

use crate::call::{Router, arg, is_true};

/// One computer's share of a merged space.
struct Source {
    host_id: String,
    host_name: String,
    raw_space_id: String,
}

struct Space {
    id: String,
    rev: Value,
    builtin: Option<String>,
    sources: Vec<Source>,
    offline: usize,
}

impl Space {
    fn of(space: &Value) -> Option<Self> {
        let merged = space.at("merged");
        if !is_true(merged) {
            return None;
        }
        let text = |value: &Value, key: &str| value.text(key).unwrap_or_default().to_owned();
        Some(Self {
            id: text(space, "id"),
            rev: space.at("rev").clone(),
            builtin: space.text("builtin").filter(|builtin| !builtin.is_empty()).map(str::to_owned),
            sources: merged
                .list("sources")
                .iter()
                .map(|source| Source { host_id: text(source, "hostId"), host_name: text(source, "hostName"), raw_space_id: text(source, "rawSpaceId") })
                .collect(),
            offline: merged.whole("offlineCount").and_then(|count| usize::try_from(count).ok()).unwrap_or(0),
        })
    }
}

impl Router {
    /// The merged space with this id in what the window shows now.
    fn find_merged(&self, id: &Value) -> Option<Space> {
        let id = id.as_str().filter(|id| parse_merged_builtin_space_id(id).is_some())?;
        self.local.spaces().as_array()?.iter().find(|space| space.text("id") == Some(id)).and_then(Space::of)
    }

    /// One call on one computer of a merged space, the way the JS makes it: here as the person, elsewhere over the link.
    async fn on_source(&self, host: &str, name: &str, args: Vec<Value>) -> Result<Value> {
        if host == LOCAL_HOST_ID {
            return self.local_value(name, args).await;
        }
        Ok(self.fleet.call_host(host, name, args).await?.into_json())
    }

    /// The call of a merged space. `settings_host` is where a new panel goes when nothing else says.
    pub(crate) async fn merged_space_call(&self, name: &str, args: Vec<Value>, settings_host: &str) -> Result<Answer> {
        let done = |value: Value| Ok(Answer::Value(value));
        match name {
            "spaces.read" => {
                let Some(space) = self.find_merged(&arg(&args, 0)) else { return Err(Error::new("This space no longer exists.")) };
                let work = space.sources.iter().map(|source| async move {
                    let read = |content: Option<Value>| SpaceRead {
                        host_id: source.host_id.clone(),
                        host_name: source.host_name.clone(),
                        failed: content.is_none(),
                        content,
                    };
                    match self.on_source(&source.host_id, "spaces.read", vec![source.raw_space_id.clone().into()]).await {
                        Ok(raw) if source.host_id == LOCAL_HOST_ID => read(Some(raw)),
                        Ok(raw) => read(Some(rescope_result("spaces.read", &source.host_id, &raw))),
                        Err(_) => read(None),
                    }
                });
                let responses = futures_util::future::join_all(work).await;
                if !responses.iter().any(|read| !read.failed && read.content.as_ref().is_some_and(is_true)) && !space.sources.is_empty() {
                    return Err(Error::new("Couldn't reach any computer for this space."));
                }
                done(combine_merged_desktop_space_content(&space.id, &space.rev, &responses, space.offline))
            }
            "link.spaces.seen" => {
                let Some(space) = self.find_merged(&arg(&args, 0)) else { return done(Value::Null) };
                if let Some(item) = arg(&args, 1).as_str().filter(|item| !item.is_empty()) {
                    let host = host_of_id(item);
                    let Some(source) = space.sources.iter().find(|source| source.host_id == host) else { return done(Value::Null) };
                    let call = vec![source.raw_space_id.clone().into(), unscope_id(item).into()];
                    if host == LOCAL_HOST_ID {
                        return self.run_local(name, call).await;
                    }
                    return done(self.on_source(&host, name, call).await.unwrap_or(Value::Null));
                }
                futures_util::future::join_all(
                    space.sources.iter().map(|source| self.on_source(&source.host_id, name, vec![source.raw_space_id.clone().into()])),
                )
                .await;
                done(Value::Null)
            }
            "link.spaces.here" => {
                let id = arg(&args, 0);
                if id.is_null() {
                    let everywhere = self.fleet.included_hosts().into_iter().chain([LOCAL_HOST_ID.to_owned()]);
                    futures_util::future::join_all(everywhere.map(|host| async move { self.on_source(&host, name, vec![Value::Null]).await.ok() })).await;
                    return done(Value::Null);
                }
                let Some(space) = self.find_merged(&id) else { return done(Value::Null) };
                let panel = arg(&args, 1).as_str().map(str::to_owned);
                let panel_host = panel.as_deref().map(host_of_id);
                let work = space.sources.iter().map(|source| {
                    let raw_panel = match (&panel, &panel_host) {
                        (Some(panel), Some(host)) if *host == source.host_id => Value::String(unscope_id(panel)),
                        _ => Value::Null,
                    };
                    async move { self.on_source(&source.host_id, name, vec![source.raw_space_id.clone().into(), raw_panel]).await.ok() }
                });
                futures_util::future::join_all(work).await;
                done(Value::Null)
            }
            "link.spaces.notify" => {
                let Some(space) = self.find_merged(&arg(&args, 0)) else { return done(Value::Null) };
                let work = space.sources.iter().map(|source| self.on_source(&source.host_id, name, vec![source.raw_space_id.clone().into(), arg(&args, 1)]));
                futures_util::future::join_all(work).await;
                done(Value::Null)
            }
            "link.spaces.arrange" if arg(&args, 0).is_object() => self.arrange(&arg(&args, 0)).await,
            "spaces.newPanel" | "spaces.ask" if arg(&args, 0).is_object() => {
                let input = arg(&args, 0);
                let Some(space) = self.find_merged(input.at("spaceId")) else { return done(Value::Null) };
                let named = |key: &str| input.text(key).filter(|text| !text.is_empty()).map(str::to_owned);
                let desired = named("hostId")
                    .or_else(|| named("panelId").map(|panel| host_of_id(&panel)))
                    .or_else(|| named("botId").map(|bot| host_of_id(&bot)))
                    .unwrap_or_else(|| if settings_host.is_empty() { LOCAL_HOST_ID.to_owned() } else { settings_host.to_owned() });
                let Some(source) = space.sources.iter().find(|source| source.host_id == desired).or(space.sources.first()) else {
                    return Err(Error::new("No online computer available for this space."));
                };
                let mut payload = input.as_object().cloned().unwrap_or_default();
                payload.shift_remove("hostId");
                payload.insert("spaceId".into(), source.raw_space_id.clone().into());
                for key in ["botId", "panelId", "projectId"] {
                    if let Some(id) = payload.get(key).and_then(Value::as_str).map(unscope_id) {
                        payload.insert(key.into(), id.into());
                    }
                }
                let call = vec![Value::Object(payload)];
                if source.host_id == LOCAL_HOST_ID {
                    return self.run_local(name, call).await;
                }
                let answer = self.fleet.call_host(&source.host_id, name, call).await?.into_json();
                done(rescope_result(name, &source.host_id, &answer))
            }
            "spaces.movePanel" if arg(&args, 0).is_string() && arg(&args, 1).is_object() => {
                let (panel, to) = (arg(&args, 0), arg(&args, 1));
                let Some(space) = self.find_merged(to.at("spaceId")) else { return done(Value::Null) };
                let panel = panel.as_str().unwrap_or_default();
                let host = host_of_id(panel);
                let Some(source) = space.sources.iter().find(|source| source.host_id == host) else {
                    return Err(Error::new("A panel can only move to a space on the same computer."));
                };
                let mut next = json!({ "spaceId": source.raw_space_id });
                if is_true(to.at("standalone")) {
                    next["standalone"] = Value::Bool(true);
                }
                next["before"] = match to.text("before") {
                    Some(before) if host_of_id(before) == source.host_id => unscope_id(before).into(),
                    _ => Value::Null,
                };
                let call = vec![unscope_id(panel).into(), next];
                if source.host_id == LOCAL_HOST_ID {
                    return self.run_local(name, call).await;
                }
                let answer = self.fleet.call_host(&source.host_id, name, call).await?.into_json();
                done(rescope_result(name, &source.host_id, &answer))
            }
            _ => done(Value::Null),
        }
    }

    /// The order and the pins of the spaces, cut into one plan for each computer, with the one order of the pins that
    /// the phone and the desktop share.
    async fn arrange(&self, input: &Value) -> Result<Answer> {
        let shown = self.local.spaces();
        let merged: IndexMap<String, Space> =
            shown.as_array().map(Vec::as_slice).unwrap_or_default().iter().filter_map(Space::of).map(|space| (space.id.clone(), space)).collect();
        let server = self.local.server_id();
        let mut plans: IndexMap<String, (Vec<String>, Vec<String>)> = IndexMap::new();
        let mut collect = |ids: &Value, order: bool| {
            for id in ids.as_array().into_iter().flatten() {
                let Some(id) = id.as_str() else { continue };
                if let Some(space) = merged.get(id) {
                    for source in &space.sources {
                        let plan = plans.entry(source.host_id.clone()).or_default();
                        let list = if order { &mut plan.0 } else { &mut plan.1 };
                        if !list.contains(&source.raw_space_id) {
                            list.push(source.raw_space_id.clone());
                        }
                    }
                } else if !id.is_empty() {
                    let plan = plans.entry(host_of_id(id)).or_default();
                    let list = if order { &mut plan.0 } else { &mut plan.1 };
                    let raw = unscope_id(id);
                    if !list.contains(&raw) {
                        list.push(raw);
                    }
                }
            }
        };
        collect(input.at("order"), true);
        collect(input.at("pinned"), false);
        let mut pin_order: Vec<String> = Vec::new();
        for id in input.list("pinned") {
            let Some(id) = id.as_str() else { continue };
            let key = match merged.get(id).and_then(|space| space.builtin.as_deref()) {
                Some(builtin) => Some(format!("builtin:{builtin}")),
                None if !id.is_empty() => {
                    let host = host_of_id(id);
                    let raw = unscope_id(id);
                    let owner = if host == LOCAL_HOST_ID { server.clone() } else { Some(host) };
                    Some(owner.map_or(raw.clone(), |owner| format!("host:{owner}:{raw}")))
                }
                None => None,
            };
            if let Some(key) = key.filter(|key| !pin_order.contains(key)) {
                pin_order.push(key);
            }
        }
        let work = plans.into_iter().map(|(host, (order, pinned))| {
            let plan = json!({ "order": order, "pinned": pinned, "pinOrder": pin_order });
            async move { self.on_source(&host, "link.spaces.arrange", vec![plan]).await.ok() }
        });
        futures_util::future::join_all(work).await;
        Ok(Answer::Value(Value::Null))
    }
}

#[cfg(test)]
mod tests {
    //! The scenarios of `tests/golden/merged.json`: what `handleUnifiedMergedSpaceCall` of `main.mjs` answers and which
    //! calls it makes on which computer, replayed with fakes.

    use std::sync::Arc;

    use async_trait::async_trait;
    use bk_base::{Json, Result, Value, json};
    use bk_fleet::{host_call::Answer, remote_live::LiveBound};
    use parking_lot::Mutex;

    use crate::{
        call::Router,
        seams::{Fleet, Local},
    };

    struct World {
        spaces: Value,
        content: Value,
        failing: Vec<String>,
        included: Vec<String>,
        server_id: Option<String>,
        log: Mutex<Vec<Value>>,
    }

    impl World {
        fn answer(&self, host: &str, name: &str) -> Result<Answer> {
            if self.failing.iter().any(|failing| failing == host) {
                return Err(bk_base::Error::new("offline"));
            }
            Ok(Answer::Value(if name == "spaces.read" { self.content.at(host).clone() } else { json!({ "id": format!("~~{name}"), "fromHost": host }) }))
        }
    }

    struct Fake(Arc<World>);

    #[async_trait]
    impl Fleet for Fake {
        fn in_use(&self) -> Option<Value> {
            None
        }
        fn is_unified(&self) -> bool {
            true
        }
        fn selection(&self) -> u64 {
            0
        }
        fn included_hosts(&self) -> Vec<String> {
            self.0.included.clone()
        }
        fn online_hosts(&self) -> Vec<String> {
            Vec::new()
        }
        fn hosts(&self) -> Vec<Value> {
            Vec::new()
        }
        fn host_settings(&self, _id: &str) -> Option<Value> {
            None
        }
        fn using_settings(&self, own: &Value) -> Value {
            own.clone()
        }
        async fn call(&self, _name: &str, _args: Vec<Value>) -> Result<Answer> {
            Err(bk_base::Error::new("No computer in use."))
        }
        async fn call_host(&self, host: &str, name: &str, args: Vec<Value>) -> Result<Answer> {
            self.0.log.lock().push(json!(["host", host, name, args]));
            self.0.answer(host, name)
        }
        fn bind(&self) -> Result<Arc<dyn LiveBound>> {
            Err(bk_base::Error::new("No computer in use."))
        }
        fn bind_host(&self, _host: &str) -> Result<Arc<dyn LiveBound>> {
            Err(bk_base::Error::new("No computer in use."))
        }
        fn snapshot(&self, own: &Value) -> Value {
            own.clone()
        }
        fn unified_entries(&self, _own: &Value) -> Vec<(Value, Value)> {
            Vec::new()
        }
        fn unified_status(&self) -> Vec<Value> {
            Vec::new()
        }
        fn unified_enabled(&self) -> bool {
            true
        }
    }

    #[async_trait]
    impl Local for Fake {
        async fn call(&self, name: &str, args: Vec<Value>) -> Result<Answer> {
            self.0.log.lock().push(json!(["local", name, args]));
            self.0.answer("local", name)
        }
        fn spaces(&self) -> Value {
            self.0.spaces.clone()
        }
        fn settings(&self) -> Value {
            json!({})
        }
        fn server_id(&self) -> Option<String> {
            self.0.server_id.clone()
        }
        fn peer_to_peer(&self, _on: bool) {}
        fn tell(&self, _channel: &str, _value: Value) {}
    }

    struct Quiet;

    impl bk_core::Host for Quiet {
        fn documents(&self) -> std::path::PathBuf {
            "/docs".into()
        }
    }

    fn names(value: &Value, key: &str) -> Vec<String> {
        value.list(key).iter().filter_map(|name| name.as_str().map(str::to_owned)).collect()
    }

    #[tokio::test]
    async fn the_merged_spaces_call_the_computers_the_javascript_calls() {
        let golden: Vec<Value> = serde_json::from_str(include_str!("../tests/golden/merged.json")).expect("the golden file");
        let mut steps = 0;
        for case in &golden {
            let name = case.text("name").unwrap_or_default();
            let world = Arc::new(World {
                spaces: case.at("spaces").clone(),
                content: json!({ "local": { "id": "builtin:today", "panels": [{ "id": "p1", "title": "Mine" }], "cards": [{ "id": "c1", "title": "One" }] },
                    "h1": { "id": "builtin:today", "panels": [{ "id": "p2", "title": "Theirs" }], "cards": [{ "id": "c2", "title": "Two" }] } }),
                failing: names(case, "failing"),
                included: names(case, "included"),
                server_id: case.text("serverId").map(str::to_owned),
                log: Mutex::default(),
            });
            let fake = Arc::new(Fake(world.clone()));
            let router = Router::new(fake.clone(), fake, Arc::new(Quiet)).expect("a router");
            let settings_host = case.text("settingsHost").unwrap_or("local").to_owned();
            for (step, expected) in case.list("steps").iter().zip(case.list("results")) {
                steps += 1;
                let (called, args) = (step[0].as_str().unwrap_or_default(), step.as_array().map(|step| step[1..].to_vec()).unwrap_or_default());
                world.log.lock().clear();
                let got = router.merged_space_call(called, args, &settings_host).await;
                let at = format!("{name}: {called} {step}");
                match (&got, expected.get("error")) {
                    (Err(error), Some(want)) => assert_eq!(error.to_string(), want.as_str().unwrap_or_default(), "{at}"),
                    (Ok(Answer::Value(value)), None) => assert_eq!(value, expected.at("value"), "{at}"),
                    (got, want) => panic!("{at}: got {got:?}, the JavaScript gave {want:?}"),
                }
                // The calls of one step may finish in any order, as they do in the JavaScript.
                let sorted = |log: &Value| {
                    let mut entries: Vec<String> = log.as_array().into_iter().flatten().map(Value::to_string).collect();
                    entries.sort();
                    entries
                };
                assert_eq!(sorted(&Value::Array(world.log.lock().clone())), sorted(expected.at("log")), "{at}: the calls that were made");
            }
        }
        assert!(steps > 30, "{steps} steps");
    }
}
