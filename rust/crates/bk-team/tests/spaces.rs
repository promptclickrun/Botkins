//! team-events.mjs, spaces.mjs, space-links.mjs and space-alerts.mjs against what the JavaScript answers.
//!
//! The classes are replayed on fake hosts described in JSON. The clock, the random bytes and the timers are
//! the same deterministic ones the generator used.

mod common;

use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use bk_base::{Map, Result, Value, json, time::with_now};
use bk_team::{
    relay_key::{RelayKey, room_of},
    space_alerts::{self, AlertsHost, News, SpaceAlerts},
    space_links::{self, LinkRelay, LinksHost, Request, SpaceLinks, Timing},
    spaces::{Relay, Spaces, SpacesHost},
    team_events,
};
use common::{Answer, check, load, read, same};
use ring::signature::{ED25519, UnparsedPublicKey};

const AT: i64 = 1_700_000_000_000;

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn text(args: &[Value], index: usize) -> &str {
    args.get(index).and_then(Value::as_str).unwrap_or_default()
}

fn arg(args: &[Value], index: usize) -> Option<&Value> {
    args.get(index)
}

fn strip(mut team: Value) -> Value {
    if let Some(audit) = team.get_mut("audit").and_then(Value::as_array_mut) {
        for event in audit {
            if let Some(fields) = event.as_object_mut() {
                fields.insert("id".into(), "-".into());
            }
        }
    }
    team
}

#[test]
fn event_goldens() {
    let golden = load("events.json");
    check(&golden, |name, a| match name {
        "operation" => {
            let args = a.get(1).and_then(Value::as_array).cloned().unwrap_or_default();
            some(team_events::operation(text(a, 0), &args, arg(a, 2)).map_or(Value::Null, |(what, target)| json!([what, target])))
        }
        "appendEvent" => {
            let mut team = a[0].clone();
            with_now(AT, || team_events::append_event(&mut team, text(a, 1), text(a, 2), arg(a, 3).cloned()));
            some(strip(team))
        }
        "policyState" => some(team_events::policy_state(&a[0])),
        "recordChanges" => {
            let mut team = a[0].clone();
            with_now(AT, || team_events::record_changes(&mut team, &a[1], &a[2], text(a, 3)));
            some(strip(team))
        }
        other => panic!("no function {other}"),
    });
}

fn event_of(value: &Value) -> space_alerts::SpaceEvent {
    space_alerts::clean_space_event(value).expect("the generator passes clean events")
}

fn news_of(value: &Value) -> Vec<News> {
    value
        .as_array()
        .map(|list| {
            list.iter()
                .map(|one| {
                    let titles: Vec<String> = one["titles"]
                        .as_array()
                        .map(|titles| titles.iter().filter_map(|title| title.as_str().map(str::to_owned)).collect())
                        .unwrap_or_default();
                    News {
                        space: one["space"].clone(),
                        total: one.get("total").and_then(Value::as_u64).map_or(titles.len(), |total| total as usize),
                        titles,
                        cards: one.get("cards").and_then(Value::as_bool).unwrap_or(false),
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn alert_word_goldens() {
    let golden = load("alert-words.json");
    check(&golden, |name, a| match name {
        "cleanSpaceEvent" => some(space_alerts::clean_space_event(a.first().unwrap_or(&Value::Null)).map_or(Value::Null, |event| event.to_value())),
        "spaceName" => some(space_alerts::space_name(&a[0]).into()),
        "eventAlert" => {
            let title = arg(a, 3).and_then(Value::as_str);
            some(space_alerts::event_alert(&event_of(&a[0]), &a[1], text(a, 2), title, arg(a, 4).and_then(Value::as_bool).unwrap_or(true)))
        }
        "digestAlert" => some(space_alerts::digest_alert(&news_of(&a[0]), arg(a, 1).and_then(Value::as_bool).unwrap_or(true)).unwrap_or(Value::Null)),
        other => panic!("no function {other}"),
    });
}

fn key_of(value: &Value) -> Option<RelayKey> {
    RelayKey::from_value(value)
}

#[test]
fn link_word_goldens() {
    let golden = load("link-words.json");
    check(&golden, |name, a| match name {
        "retiredCopy" => some(space_links::retired_copy(arg(a, 0).and_then(Value::as_str), &a[1], text(a, 2))),
        "validRelayKey" => some(a.first().and_then(key_of).is_some_and(|key| key.is_valid()).into()),
        "roomOf" => some(room_of(text(a, 0)).into()),
        "sign" => key_of(&a[0]).and_then(|key| key.sign(text(a, 1))).map(|signature| Some(signature.into())).ok_or_else(|| "no key".to_owned()),
        other => panic!("no function {other}"),
    });
}

#[test]
fn copies_open_and_seal() {
    let scenarios = read("scenarios.json");
    let mut opened = 0;
    for one in scenarios["open"].as_array().expect("copies") {
        let share = &one["share"];
        let body = STANDARD.decode(one["body"].as_str().expect("a body")).expect("base64");
        let snapshot = space_links::open_space_copy(&body, share).expect("a copy the JavaScript sealed opens");
        assert!(same(&snapshot, &one["snapshot"]), "{snapshot} != {}", one["snapshot"]);
        let bad = STANDARD.decode(one["bad"].as_str().expect("a body")).expect("base64");
        assert!(space_links::open_space_copy(&bad, share).is_err(), "a changed copy must not open");
        let mine = space_links::seal_space_copy(&one["snapshot"], share).expect("seals");
        assert!(same(&space_links::open_space_copy(&mine, share).expect("opens"), &one["snapshot"]));
        let again = space_links::seal_space_copy(&one["snapshot"], share).expect("seals");
        assert_ne!(mine, again, "every seal has a fresh nonce");
        let elsewhere = json!({ "id": "other", "key": share["key"] });
        assert!(space_links::open_space_copy(&mine, &elsewhere).is_err(), "a copy opens only under its own link id");
        opened += 1;
    }
    assert!(opened >= 10);
    assert!(space_links::seal_space_copy(&json!({}), &json!({ "id": "x", "key": "short" })).is_err());
    assert!(space_links::open_space_copy(&[0; 10], &json!({ "id": "x", "key": "AAAA" })).is_err());
}

// ── Spaces ──

thread_local! {
    static COUNTER: Cell<usize> = const { Cell::new(0) };
}

fn counted(length: usize) -> Vec<u8> {
    let k = COUNTER.replace(COUNTER.get() + 1);
    (0..length).map(|i| ((k * 37 + i * 11 + 5) & 255) as u8).collect()
}

/// The fake host of a scenario: the world in JSON, and what was done to it.
#[derive(Default)]
struct Fake {
    team: Value,
    records: Option<Vec<Value>>,
    names: HashMap<String, String>,
    relay: Relay,
    leaving: HashSet<String>,
    server: Option<String>,
    fails: Vec<String>,
    log: Vec<String>,
    // Alerts.
    devices: Vec<Value>,
    shown: Map,
    titles: Map,
    bots: Option<Map>,
    off: Vec<String>,
    hush: Map,
    no_preview: Vec<String>,
    refuse: Vec<String>,
    sent: Vec<Value>,
}

fn strings(value: Option<&Value>) -> Vec<String> {
    value.and_then(Value::as_array).map(|list| list.iter().filter_map(|one| one.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}

impl Fake {
    fn from(world: &Value) -> Self {
        let relay = world.get("relay").map_or_else(
            || Relay { on: false, base: "wss://relay.example".into(), public_key: None },
            |relay| Relay {
                on: relay["on"].as_bool().unwrap_or(false),
                base: relay["base"].as_str().unwrap_or_default().to_owned(),
                public_key: relay["publicKey"].as_str().map(str::to_owned),
            },
        );
        Fake {
            team: world["team"].clone(),
            records: match world.get("records") {
                Some(Value::Null) => None,
                Some(list) => list.as_array().cloned(),
                None => Some(Vec::new()),
            },
            names: world
                .get("names")
                .and_then(Value::as_object)
                .map(|names| names.iter().map(|(id, name)| (id.clone(), name.as_str().unwrap_or_default().to_owned())).collect())
                .unwrap_or_default(),
            relay,
            leaving: strings(world.get("leaving")).into_iter().collect(),
            server: world.get("serverId").and_then(Value::as_str).map(str::to_owned),
            fails: strings(world.get("ensureFails")),
            devices: world.get("devices").and_then(Value::as_array).cloned().unwrap_or_default(),
            shown: world.get("shown").and_then(Value::as_object).cloned().unwrap_or_default(),
            titles: world.get("titles").and_then(Value::as_object).cloned().unwrap_or_default(),
            bots: world.get("bots").and_then(Value::as_object).cloned(),
            off: strings(world.get("off")),
            hush: world.get("hush").and_then(Value::as_object).cloned().unwrap_or_default(),
            no_preview: strings(world.get("noPreview")),
            refuse: strings(world.get("refuse")),
            ..Fake::default()
        }
    }
}

impl SpacesHost for Fake {
    fn records(&self) -> Option<Vec<Value>> {
        self.records.clone()
    }
    fn team(&self) -> Value {
        self.team.clone()
    }
    fn set_team(&mut self, team: Value) {
        self.team = team;
        self.log.push("set".into());
    }
    fn names(&self) -> HashMap<String, String> {
        self.names.clone()
    }
    fn relay(&self) -> Relay {
        self.relay.clone()
    }
    fn changed(&mut self) {
        self.log.push("changed".into());
    }
    fn server_id(&self) -> Option<String> {
        self.server.clone()
    }
    fn leaving(&self) -> HashSet<String> {
        self.leaving.clone()
    }
    fn on_share(&mut self, space_id: &str) {
        self.log.push(format!("share:{space_id}"));
    }
    async fn ensure(&mut self, person: &str) -> Result<()> {
        self.log.push(format!("ensure:{person}"));
        if self.fails.iter().any(|one| one == person) { Err(bk_base::Error::new("no")) } else { Ok(()) }
    }
    fn release(&mut self, member_id: &str) {
        self.log.push(format!("release:{member_id}"));
    }
}

impl AlertsHost for Fake {
    fn devices(&self) -> Vec<Value> {
        self.devices.clone()
    }
    fn shown(&self, _: &Spaces, device: &Value) -> Vec<Value> {
        self.shown.get(device["id"].as_str().unwrap_or_default()).and_then(Value::as_array).cloned().unwrap_or_default()
    }
    fn title(&self, item_id: &str) -> Option<String> {
        self.titles.get(item_id).and_then(Value::as_str).map(str::to_owned)
    }
    fn item_bot(&self, item_id: &str) -> Option<String> {
        self.bots.as_ref()?.get(item_id).and_then(Value::as_str).map(str::to_owned)
    }
    fn knows_item_bots(&self) -> bool {
        self.bots.is_some()
    }
    fn wants(&self, device: &Value, bot_id: Option<&str>) -> bool {
        let id = device["id"].as_str().unwrap_or_default();
        let hushed = bot_id.is_some_and(|bot| strings(self.hush.get(id)).iter().any(|one| one == bot));
        !self.off.iter().any(|one| one == id) && !hushed
    }
    fn previews(&self, device: &Value) -> bool {
        !self.no_preview.iter().any(|one| one == device["id"].as_str().unwrap_or_default())
    }
    fn send(&mut self, device: &Value, content: Value) -> bool {
        let id = device["id"].as_str().unwrap_or_default().to_owned();
        self.sent.push(json!([id, content]));
        !self.refuse.contains(&id)
    }
    // The generator ran in a zone five hours behind UTC.
    fn local_day(&self, time: i64) -> (String, u32) {
        let local = bk_base::time::iso(time - 5 * 3_600_000);
        (local[..10].to_owned(), local[11..13].parse().expect("an hour"))
    }
}

fn answer_of<T>(result: Result<T>, value: impl FnOnce(T) -> Option<Value>) -> Map {
    let mut out = Map::new();
    match result {
        Ok(done) => {
            if let Some(done) = value(done) {
                out.insert("v".into(), done);
            }
        }
        Err(error) => {
            out.insert("e".into(), error.to_string().into());
        }
    }
    out
}

fn text_of(args: &[Value], index: usize) -> &str {
    args.get(index).and_then(Value::as_str).unwrap_or_default()
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread().build().expect("a runtime")
}

fn spaces_step(spaces: &mut Spaces, host: &mut Fake, name: &str, a: &[Value], clock: &mut i64) -> Map {
    let none = Value::Null;
    let id = |index: usize| a.get(index).and_then(Value::as_str);
    let person = text_of(a, 0);
    let mut out = Map::new();
    let unit = |result: Result<()>| answer_of(result, |()| Some(Value::Null));
    match name {
        "tick" => *clock += a[0].as_i64().expect("ms"),
        "records" => host.records = a[0].as_array().cloned(),
        "withoutMember" => {
            let next = spaces.without_member(host, &a[0], text_of(a, 1));
            out.insert("v".into(), next);
        }
        "ensure" => runtime().block_on(spaces.ensure(host, person)),
        "on" => {
            out.insert("v".into(), spaces.on(host).into());
        }
        "for" => {
            let part_only = a.get(1).and_then(|options| options.get("partOnly")).and_then(Value::as_bool).unwrap_or(false);
            out.insert("v".into(), Value::Array(spaces.for_person(host, person, part_only)));
        }
        "can" => {
            out.insert("v".into(), spaces.can(host, person, text_of(a, 1)).map_or(Value::Null, Value::from));
        }
        "share" => out = answer_of(spaces.share(host, person, text_of(a, 1), a.get(2).unwrap_or(&none)), Some),
        "newLink" => out = answer_of(spaces.new_link(host, person, text_of(a, 1)), Some),
        "removed" => spaces.removed(host, person),
        "setLinkSharing" => {
            out.insert("v".into(), spaces.set_link_sharing(host, a.first().unwrap_or(&none)).into());
        }
        "arrange" => {
            spaces.arrange(host, person, a.get(1).unwrap_or(&none));
            out.insert("v".into(), Value::Null);
        }
        "seen" => out = unit(spaces.seen(host, person, text_of(a, 1), a.get(2))),
        "notify" => out = unit(spaces.notify(host, person, text_of(a, 1), a.get(2).unwrap_or(&none))),
        "lookingAt" => out = unit(spaces.looking_at(host, person, id(1), a.get(2))),
        "forget" => spaces.forget(host),
        "here" => {
            let mut here: Vec<(String, Vec<Value>)> = spaces.here().into_iter().collect();
            here.sort_by(|a, b| a.0.cmp(&b.0));
            out.insert("v".into(), Value::Object(here.into_iter().map(|(space, people)| (space, Value::Array(people))).collect()));
        }
        "dispose" => {}
        "moveOnce" => spaces.move_once(host),
        "inherit" => spaces.inherit(host, person, text_of(a, 1)),
        "linkOf" => {
            out.insert("v".into(), spaces.link_of(host, &a[0]).map_or(Value::Null, Value::from));
        }
        other => panic!("no step {other}"),
    }
    out
}

fn run_spaces(one: &Value) -> Vec<Value> {
    let mut host = Fake::from(&one["world"]);
    let mut spaces = Spaces::new(one["world"]["demo"].as_bool().unwrap_or(false)).with_random(counted);
    COUNTER.set(0);
    let mut clock = one["clock"].as_i64().expect("a clock");
    let mut seen = host.team.to_string();
    let mut out = Vec::new();
    for step in one["steps"].as_array().expect("steps") {
        let step = step.as_array().expect("a step");
        let name = step[0].as_str().expect("a name");
        host.log.clear();
        let mut answer = with_now(clock, || spaces_step(&mut spaces, &mut host, name, &step[1..], &mut clock));
        let timer = with_now(clock, || spaces.sweep());
        if !host.log.is_empty() {
            answer.insert("fx".into(), json!(host.log.clone()));
        }
        if let Some(timer) = timer {
            answer.insert("timer".into(), timer.into());
        }
        let now = host.team.to_string();
        if now != seen {
            answer.insert("team".into(), host.team.clone());
            seen = now;
        }
        out.push(Value::Object(answer));
    }
    out
}

fn compare(kind: &str, scenarios: &Value, run: impl Fn(&Value) -> Vec<Value>) -> usize {
    let mut steps = 0;
    let mut wrong = Vec::new();
    for one in scenarios.as_array().expect("scenarios") {
        let got = run(one);
        let want = one["answers"].as_array().expect("answers");
        steps += want.len();
        let label = one["label"].as_str().unwrap_or_default();
        if got.len() != want.len() {
            wrong.push(format!("{kind} {label}: {} steps, the JavaScript has {}", got.len(), want.len()));
            continue;
        }
        for (index, (have, want)) in got.iter().zip(want).enumerate() {
            if !same(have, want) {
                let step = &one["steps"][index];
                wrong.push(format!("{kind} {label} step {index} {step}\n  JS:   {}\n  Rust: {}", clip(want), clip(have)));
            }
        }
    }
    assert!(wrong.is_empty(), "{} steps differ:\n{}", wrong.len(), wrong.iter().take(12).cloned().collect::<Vec<_>>().join("\n"));
    steps
}

fn clip(value: &Value) -> String {
    let text = value.to_string();
    if text.len() > 900 { format!("{}…", text.chars().take(900).collect::<String>()) } else { text }
}

#[test]
fn space_scenarios() {
    let scenarios = read("scenarios.json");
    let steps = compare("spaces", &scenarios["spaces"], run_spaces);
    assert!(steps > 150, "{steps}");
}

// ── SpaceLinks ──

struct Relays {
    team: Value,
    records: Option<Vec<Value>>,
    relay: LinkRelay,
    answers: Vec<Value>,
    shares: HashMap<String, Value>,
    requests: Vec<Value>,
    logs: Vec<String>,
    fresh: usize,
    clock: Arc<AtomicI64>,
    no_snapshot: Vec<String>,
    no_object: Vec<String>,
}

impl Relays {
    fn learn(&mut self) {
        let spaces: Vec<Value> = self.team["spaces"].as_object().map(|spaces| spaces.values().cloned().collect()).unwrap_or_default();
        for entry in spaces {
            if let Some(id) = entry["share"]["id"].as_str() {
                self.shares.insert(id.to_owned(), entry["share"].clone());
            }
        }
    }
}

fn relay_of(value: &Value) -> LinkRelay {
    LinkRelay {
        on: value["on"].as_bool().unwrap_or(false),
        base: value["base"].as_str().unwrap_or_default().to_owned(),
        key: value.get("key").and_then(key_of),
    }
}

impl LinksHost for Relays {
    fn team(&self) -> Value {
        self.team.clone()
    }
    fn set_team(&mut self, team: Value) {
        self.team = team;
        self.learn();
    }
    fn records(&self) -> Option<Vec<Value>> {
        self.records.clone()
    }
    fn relay(&self) -> LinkRelay {
        self.relay.clone()
    }
    async fn snapshot(&mut self, id: &str) -> Result<Option<Value>> {
        if self.no_snapshot.iter().any(|one| one == id) {
            return Err(bk_base::Error::new("gone"));
        }
        Ok(if self.no_object.iter().any(|one| one == id) { None } else { Some(json!({ "id": id, "name": format!("Copy of {id}") })) })
    }
    fn new_share(&mut self) -> Value {
        self.fresh += 1;
        let n = self.fresh;
        json!({ "id": format!("NEW{n}"), "salt": format!("salt{n}"), "key": URL_SAFE_NO_PAD.encode([(n + 40) as u8; 32]), "createdAt": self.clock.load(Ordering::SeqCst) })
    }
    async fn fetch(&mut self, request: Request) -> Option<u16> {
        let status = if self.answers.is_empty() { json!(204) } else { self.answers.remove(0) };
        let header = |name: &str| request.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone()).unwrap_or_default();
        let id = request.url.rsplit('/').next().unwrap_or_default().to_owned();
        let room = room_of(&header("x-botkins-key"));
        let signed = match &request.body {
            Some(body) => {
                use sha2::Digest;
                let hash = URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(body));
                format!("botkins-relay-space-v1:{room}:{id}:{}:{hash}:{}", header("x-botkins-expires"), header("x-botkins-time"))
            }
            None => format!("botkins-relay-space-del-v1:{room}:{id}:{}", header("x-botkins-time")),
        };
        let public = URL_SAFE_NO_PAD.decode(header("x-botkins-key")).unwrap_or_default();
        let signature = URL_SAFE_NO_PAD.decode(header("x-botkins-sig")).unwrap_or_default();
        let verified = UnparsedPublicKey::new(&ED25519, public).verify(signed.as_bytes(), &signature).is_ok();
        let copy = match (&request.body, self.shares.get(&id)) {
            (Some(body), Some(share)) => space_links::open_space_copy(body, share).unwrap_or_else(|error| json!(error.to_string())),
            (Some(_), None) => "unknown".into(),
            (None, _) => Value::Null,
        };
        let headers: Map = request.headers.iter().filter(|(key, _)| key != "x-botkins-sig").map(|(key, value)| (key.clone(), value.as_str().into())).collect();
        self.requests.push(json!({ "method": request.method, "url": request.url, "headers": Value::Object(headers), "copy": copy, "sig": verified }));
        if status == "throw" { None } else { status.as_u64().map(|status| status as u16) }
    }
    fn log(&mut self, line: &str) {
        self.logs.push(line.to_owned());
    }
}

fn timing_of(world: &Value) -> Timing {
    let mut timing = Timing::default();
    if let Some(max) = world.get("timing").and_then(|timing| timing.get("max")).and_then(Value::as_u64) {
        timing.max = max as usize;
    }
    timing
}

fn run_links(one: &Value) -> Vec<Value> {
    let world = &one["world"];
    let clock = Arc::new(AtomicI64::new(one["clock"].as_i64().expect("a clock")));
    let mut host = Relays {
        team: world["team"].clone(),
        records: world["records"].as_array().cloned(),
        relay: relay_of(&world["relay"]),
        answers: world.get("statuses").and_then(Value::as_array).cloned().unwrap_or_default(),
        shares: HashMap::new(),
        requests: Vec::new(),
        logs: Vec::new(),
        fresh: 0,
        clock: clock.clone(),
        no_snapshot: strings(world.get("noSnapshot")),
        no_object: strings(world.get("noObject")),
    };
    host.learn();
    let shared = clock.clone();
    let mut links = SpaceLinks::new(timing_of(world), Box::new(move || shared.load(Ordering::SeqCst)));
    let mut seen = host.team.to_string();
    let mut out = Vec::new();
    let rt = runtime();
    for step in one["steps"].as_array().expect("steps") {
        let step = step.as_array().expect("a step");
        let name = step[0].as_str().expect("a name");
        host.requests.clear();
        host.logs.clear();
        let mut answer = Map::new();
        let timer = match name {
            "tick" => {
                clock.fetch_add(step[1].as_i64().expect("ms"), Ordering::SeqCst);
                None
            }
            "records" => {
                host.records = step[1].as_array().cloned();
                None
            }
            "relay" => {
                host.relay = relay_of(&step[1]);
                None
            }
            "statuses" => {
                host.answers.extend(step[1].as_array().cloned().unwrap_or_default());
                None
            }
            "sync" => links.sync(&mut host),
            "run" => rt.block_on(links.run(&mut host)),
            "rekey" => links.rekey(&mut host, &step[1]),
            "stop" => {
                links.stop();
                None
            }
            "leaving" => {
                let mut left: Vec<String> = SpaceLinks::leaving(&host.team).into_iter().collect();
                left.sort();
                answer.insert("v".into(), json!(left));
                None
            }
            other => panic!("no step {other}"),
        };
        if !host.requests.is_empty() {
            answer.insert("sent".into(), Value::Array(host.requests.clone()));
        }
        if !host.logs.is_empty() {
            answer.insert("log".into(), json!(host.logs.clone()));
        }
        if let Some(timer) = timer {
            answer.insert("timer".into(), timer.into());
        }
        let now = host.team.to_string();
        if now != seen {
            answer.insert("team".into(), host.team.clone());
            seen = now;
        }
        out.push(Value::Object(answer));
    }
    out
}

#[test]
fn link_scenarios() {
    let scenarios = read("scenarios.json");
    let steps = compare("links", &scenarios["links"], run_links);
    assert!(steps > 80, "{steps}");
}

// ── SpaceAlerts ──

fn run_alerts(one: &Value) -> Vec<Value> {
    let mut host = Fake::from(&one["world"]);
    COUNTER.set(0);
    let mut spaces = Spaces::new(false).with_random(counted);
    let mut alerts = SpaceAlerts::default();
    let mut clock = one["clock"].as_i64().expect("a clock");
    let mut seen = host.team.to_string();
    let mut out = Vec::new();
    for step in one["steps"].as_array().expect("steps") {
        let step = step.as_array().expect("a step");
        let name = step[0].as_str().expect("a name");
        host.sent.clear();
        host.log.clear();
        let mut answer = Map::new();
        with_now(clock, || match name {
            "tick" => clock += step[1].as_i64().expect("ms"),
            "at" => clock = step[1].as_i64().expect("a time"),
            "event" => {
                answer.insert("v".into(), alerts.event(&spaces, &mut host, &step[1]).into());
            }
            "daily" => {
                answer.insert("v".into(), alerts.daily(&spaces, &mut host).into());
            }
            "looking" => {
                let result = spaces.looking_at(&mut host, text_of(step, 1), step.get(2).and_then(Value::as_str), step.get(3));
                answer = answer_of(result, |()| None);
            }
            "records" => host.records = step[1].as_array().cloned(),
            other => panic!("no step {other}"),
        });
        if !host.sent.is_empty() {
            answer.insert("sent".into(), Value::Array(host.sent.clone()));
        }
        let now = host.team.to_string();
        if now != seen {
            answer.insert("team".into(), host.team.clone());
            seen = now;
        }
        out.push(Value::Object(answer));
    }
    out
}

#[test]
fn alert_scenarios() {
    let scenarios = read("scenarios.json");
    let steps = compare("alerts", &scenarios["alerts"], run_alerts);
    assert!(steps > 40, "{steps}");
}
