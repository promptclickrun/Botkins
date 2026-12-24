//! The state of the unified view, brought up to date piece by piece (`bk_fleet::pieces`).

use std::collections::HashMap;

use bk_base::{Map, Value};
use bk_fleet::pieces::{GROUPS, List, Pooled, Rows};

use crate::held::{Held, Items};

/// What the unified view was last made from.
#[derive(Default)]
pub(crate) struct Unify {
    /// By the first field of a group: what all of it was made from, and the fields that came of it.
    made: HashMap<&'static str, (u64, Vec<&'static str>)>,
    chats: (Option<u64>, Rows),
    runs: (Option<u64>, Rows),
}

impl Unify {
    /// Makes `held` the merged state of this computer's `local` one and the others. `mine` are the fields that this computer's
    /// window says of itself, whatever `local` has by those names.
    pub(crate) fn update(&mut self, held: &mut Held, local: &Held, name: &str, own: &Value, remotes: &[Pooled<'_>], mine: Vec<(&'static str, Value)>) {
        let own_version = local.field("settings").map_or(0, |entry| entry.version);
        let mut names: Vec<&str> = Vec::new();
        for group in &GROUPS {
            let versions: Vec<u64> = group.fields.iter().map(|field| local.field(field).map_or(0, |entry| entry.version)).collect();
            let from = group.made_from(&versions, name, own_version, remotes);
            let last = self.made.get(group.fields[0]).filter(|(held, _)| *held == from);
            let fields = match last {
                Some((_, fields)) => fields.clone(),
                None => {
                    let share: Map = group.fields.iter().filter_map(|field| Some(((*field).to_owned(), (*local.field(field)?.value).clone()))).collect();
                    let made = group.make(share, name, own, remotes);
                    let fields: Vec<&'static str> = made.iter().map(|(field, _)| *field).collect();
                    for (field, value) in made {
                        held.put(field, value);
                    }
                    self.made.insert(group.fields[0], (from, fields.clone()));
                    fields
                }
            };
            names.extend(fields);
        }
        // What only this computer has is as it is.
        for (field, entry) in local.fields() {
            if !GROUPS.iter().any(|group| group.fields.contains(&field.as_str())) && !mine.iter().any(|(mine, _)| *mine == field) {
                held.share(field, &entry.value);
                names.push(field);
            }
        }
        for (field, value) in mine {
            held.put(field, value);
            names.push(field);
        }
        let gone: Vec<String> = held.names().filter(|name| !names.contains(&name.as_str())).cloned().collect();
        for name in gone {
            held.drop_field(&name);
        }
        for (list, (last, rows)) in [(List::Chats, &mut self.chats), (List::Runs, &mut self.runs)] {
            let own = local.list(list.name());
            let from = list.made_from(own.map_or(0, Items::version), name, remotes);
            if last.replace(from) == Some(from) {
                continue;
            }
            let merged = rows.merge(list, own.into_iter().flat_map(|items| items.each()).map(|(id, entry)| (id, entry.version, &*entry.value)), name, remotes);
            for row in &merged {
                held.share_item(list.name(), &row.id, &row.value);
            }
            held.set_order(list.name(), merged.into_iter().map(|row| row.id).collect());
        }
    }
}

#[cfg(test)]
mod tests {
    use bk_base::{Json, json};
    use bk_fleet::{RemoteEntry, compose_unified_desktop_state, snapshot_of};

    use super::*;

    /// Numbers that are the same each time.
    struct Dice(u64);

    impl Dice {
        fn roll(&mut self, most: u64) -> u64 {
            self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            (self.0 >> 33) % most
        }

        fn some(&mut self, most: u64, mut one: impl FnMut(&mut Self, u64) -> Value) -> Value {
            let count = self.roll(most);
            Value::Array((0..count).map(|at| one(self, at)).collect())
        }

        fn id(&mut self, kind: &str) -> Value {
            json!(format!("{kind}{}", self.roll(6)))
        }

        fn chat(&mut self, at: u64) -> Value {
            let mut chat = json!({"id": format!("c{at}"), "botId": self.id("b"), "title": format!("Chat {}", self.roll(4)), "updated": self.roll(5) * 1000, "schedules": [{"deliver": {"chatId": "c1"}}], "last": {"role": "assistant", "text": "ok"}});
            if self.roll(3) == 0 {
                chat["updated"] = Value::Null;
                chat["created"] = json!(self.roll(5) * 1000);
            }
            if self.roll(3) == 0 {
                chat["projectId"] = self.id("p");
                chat["botIds"] = json!(["b1", "b2"]);
            }
            chat
        }

        fn run(&mut self, at: u64) -> Value {
            json!({"id": format!("r{at}"), "chatId": self.id("c"), "botId": self.id("b"), "status": (["Working", "Completed", "Failed"][self.roll(3) as usize]), "time": self.roll(4) * 500, "steps": self.roll(9)})
        }

        /// One field of a computer's state, by the name of the part another computer sends it as.
        fn part(&mut self, name: &str) -> Value {
            match name {
                "bots" => self.some(5, |dice, at| json!({"id": format!("b{at}"), "name": dice.roll(3), "primary": at == 0, "access": {"projects": ["p1"]}, "sectionId": "s1"})),
                "settings" => json!({"model": {"provider": "x", "model": self.roll(3)}, "access": {"allBots": self.roll(2) == 0}, "appearance": {"theme": "dark"}, "notifications": {"replies": true}}),
                "sections" | "chatSections" | "templates" => self.some(3, |dice, at| json!({"id": format!("s{at}"), "name": dice.roll(3), "filters": {"botIds": ["b1"]}})),
                "chats" => self.some(9, Self::chat),
                "runs" => self.some(9, Self::run),
                "live" => json!({"streams": {"c1": "x".repeat(self.roll(5) as usize)}, "intents": {"c2": "Looking"}, "typing": {}, "queued": {"c1": [{"text": "later", "botId": "b1", "from": {"kind": "bot", "botId": "b2"}}]}, "requests": self.some(3, |dice, at| json!({"id": format!("q{at}"), "chatId": "c1", "botId": "b1", "time": dice.roll(9)}))}),
                "childWork" => self.some(3, |_, at| json!({"id": format!("w{at}"), "chatId": "c1", "runId": "r1", "botId": "b1", "workerBotId": "b2"})),
                "tasks" => self.some(5, |dice, at| json!({"id": format!("t{at}"), "botId": "b1", "dependsOn": ["t1"], "pipelineId": (["builtin:x", "wf1"][dice.roll(2) as usize]), "title": dice.roll(5)})),
                "workflows" => self.some(3, |_, at| json!({"id": format!("wf{at}"), "nodes": [{"config": {"botId": "b1"}}]})),
                "workflowRuns" => self.some(4, |dice, at| json!({"id": format!("wr{at}"), "workflowId": "wf1", "startedAt": dice.roll(5)})),
                "channels" => self.some(2, |_, at| json!({"id": format!("ch{at}"), "botId": "b1", "pendingPairings": [{"connectionId": "ch1"}]})),
                "projects" => self.some(3, |dice, at| json!({"id": format!("p{at}"), "coordinator": {"botId": "b1"}, "defaultPipelineId": "wf1", "todos": [{"id": "d1", "done": dice.roll(2) == 0}]})),
                "panels" | "board" => self.some(4, |dice, at| json!({"id": format!("n{at}"), "botId": "b1", "title": dice.roll(4), "linkedRoutineIds": ["c1"]})),
                "proactive" => json!({"enabled": self.roll(2) == 0, "chatMode": "main", "bots": {"b1": {"chatId": "c1", "on": self.roll(2) == 0}}}),
                "spaces" => self.some(4, |dice, at| json!({"id": format!("sp{at}"), "builtin": (at < 2).then_some(["today", "feed"][at as usize % 2]), "mine": true, "rev": dice.roll(5), "count": dice.roll(5), "pinned": dice.roll(2) == 0, "pinRank": dice.roll(3), "apps": [{"id": "n1"}], "here": [{"id": "owner"}]})),
                "team" => json!({"team": {"name": "Home"}, "me": {"memberId": (["m1", ""][self.roll(2) as usize]), "role": {"perms": {"agents": ["view"], "chats": ["read"], "today": [], "other": 1}}}}),
                "revs" | "artifacts" => json!({"artifacts": self.roll(9), "wiki": 1, "providers": 2, "revision": self.roll(9)}),
                "meta" => json!({"name": (["Cloud", "Loft"][self.roll(2) as usize]), "version": "1", "capabilities": ["a"], "you": {"kind": "owner", "admin": true}}),
                _ => json!({"field": name, "value": self.roll(5)}),
            }
        }
    }

    const LOCAL: [&str; 22] = [
        "bots",
        "settings",
        "sections",
        "chatSections",
        "chats",
        "runs",
        "requests",
        "streams",
        "childWork",
        "tasks",
        "workflows",
        "workflowRuns",
        "channels",
        "projects",
        "panels",
        "board",
        "templates",
        "proactive",
        "spaces",
        "artifacts",
        "improvement",
        "skills",
    ];
    const PARTS: [&str; 21] = [
        "bots",
        "settings",
        "sections",
        "chatSections",
        "chats",
        "runs",
        "live",
        "childWork",
        "tasks",
        "workflows",
        "workflowRuns",
        "channels",
        "projects",
        "panels",
        "board",
        "templates",
        "proactive",
        "spaces",
        "team",
        "revs",
        "meta",
    ];

    struct Computer {
        id: String,
        name: String,
        state: &'static str,
        serial: u64,
        parts: Map,
        stamps: HashMap<String, u64>,
    }

    impl Computer {
        fn pooled(&self) -> Pooled<'_> {
            Pooled {
                id: &self.id,
                name: self.name.clone(),
                team: String::new(),
                member: self.id == "loft",
                state: self.state,
                route: None,
                transport: None,
                serial: self.serial,
                parts: &self.parts,
                stamps: &self.stamps,
            }
        }
    }

    fn same(here: &Value, whole: &Value, path: &str) {
        match (here, whole) {
            (Value::Object(a), Value::Object(b)) => {
                for key in a.keys().chain(b.keys()) {
                    assert_eq!((key, a.contains_key(key)), (key, b.contains_key(key)), "{path}");
                    same(a.at(key), b.at(key), &format!("{path}.{key}"));
                }
            }
            (Value::Array(a), Value::Array(b)) if a.len() == b.len() => {
                a.iter().zip(b).enumerate().for_each(|(at, (a, b))| same(a, b, &format!("{path}[{at}]")))
            }
            _ => assert_eq!(here, whole, "{path}"),
        }
    }

    #[test]
    fn the_pieces_say_what_the_whole_says_after_every_change() {
        let mut dice = Dice(20);
        let (mut local, mut held, mut unify) = (Held::default(), Held::default(), Unify::default());
        let mut computers: Vec<Computer> = Vec::new();
        let (mut stamp, mut made_again) = (0_u64, 0);
        for step in 0..1500 {
            match dice.roll(12) {
                0..=4 => {
                    let name = LOCAL[dice.roll(LOCAL.len() as u64) as usize];
                    let value = match name {
                        "requests" => dice.part("live").at("requests").clone(),
                        "streams" => dice.part("live").at("streams").clone(),
                        _ => dice.part(name),
                    };
                    let mut state = local.to_value();
                    state[name] = value;
                    if dice.roll(9) == 0 {
                        state.as_object_mut().expect("an object").shift_remove(name);
                    }
                    local.take(&state);
                }
                5 if computers.len() < 2 => {
                    let id = if computers.iter().any(|one| one.id == "cloud") { "loft" } else { "cloud" };
                    stamp += 1;
                    computers.push(Computer {
                        id: id.into(),
                        name: format!("The {id}"),
                        state: "connecting",
                        serial: stamp,
                        parts: Map::new(),
                        stamps: HashMap::new(),
                    });
                }
                6 if !computers.is_empty() && dice.roll(6) == 0 => {
                    computers.remove(dice.roll(computers.len() as u64) as usize);
                }
                7 if !computers.is_empty() => {
                    let at = dice.roll(computers.len() as u64) as usize;
                    computers[at].state = ["online", "offline"][dice.roll(2) as usize];
                    if dice.roll(4) == 0 {
                        computers[at].name = format!("The {}{}", computers[at].id, dice.roll(3));
                    }
                }
                _ if !computers.is_empty() => {
                    let at = dice.roll(computers.len() as u64) as usize;
                    let (name, value) = match dice.roll(6) {
                        0 => (
                            format!("chat:c{}", dice.roll(6)),
                            json!({"messages": [{"text": "hi", "botId": "b1", "runId": "r1"}], "from": 0, "total": 1, "runs": dice.some(3, Dice::run)}),
                        ),
                        1 => (format!("run:c{}", dice.roll(6)), dice.run(2)),
                        2 => (format!("context:c{}", dice.roll(6)), json!({"used": dice.roll(9)})),
                        _ => {
                            let name = PARTS[dice.roll(PARTS.len() as u64) as usize];
                            (name.to_owned(), dice.part(name))
                        }
                    };
                    stamp += 1;
                    if dice.roll(8) == 0 {
                        computers[at].parts.shift_remove(&name);
                        computers[at].stamps.remove(&name);
                    } else {
                        computers[at].parts.insert(name.clone(), value);
                        computers[at].stamps.insert(name, stamp);
                    }
                }
                _ => {}
            }
            let own = local.value("settings").clone();
            let mine = vec![("remote", json!({"step": step}))];
            let before = held.clock();
            let pooled: Vec<Pooled<'_>> = computers.iter().map(Computer::pooled).collect();
            unify.update(&mut held, &local, "Here", &own, &pooled, mine.clone());
            made_again += usize::from(held.clock() > before + 60);

            let entries: Vec<RemoteEntry> =
                computers.iter().map(|one| RemoteEntry { host: one.pooled().row(), snapshot: snapshot_of(&Value::Object(one.parts.clone()), &own) }).collect();
            let mut whole = compose_unified_desktop_state(&local.to_value(), "Here", &entries);
            whole["remote"] = mine[0].1.clone();
            same(&held.to_value(), &whole, &format!("step {step}: "));
        }
        assert!(made_again < 40, "{made_again} of the steps made most of it again");
    }

    /// What a new word of a bot on another computer costs, with thousands of chats that stay as they are. Run it with
    /// `cargo test --release -p bk-window --lib word_from -- --ignored --nocapture`.
    #[test]
    #[ignore = "measures, and proves nothing"]
    fn a_word_from_another_computer() {
        let mut dice = Dice(4);
        let words = "A longer summary of what was said and done here. ".repeat(6);
        let rows = |dice: &mut Dice, count: u64, one: fn(&mut Dice, u64) -> Value| -> Value {
            Value::Array(
                (0..count)
                    .map(|at| {
                        let mut row = one(dice, at);
                        row["summary"] = json!(words);
                        row
                    })
                    .collect(),
            )
        };
        let mut local = Held::default();
        local.take(&json!({"bots": dice.part("bots"), "settings": dice.part("settings"), "chats": rows(&mut dice, 600, Dice::chat), "runs": rows(&mut dice, 900, Dice::run), "tasks": rows(&mut dice, 500, Dice::run)}));
        let mut parts = Map::new();
        for (name, value) in
            [("chats", rows(&mut dice, 1900, Dice::chat)), ("runs", rows(&mut dice, 1500, Dice::run)), ("tasks", rows(&mut dice, 900, Dice::run))]
        {
            parts.insert(name.into(), value);
        }
        let stamps = parts.keys().map(|name| (name.clone(), 1)).collect();
        let mut cloud = Computer { id: "cloud".into(), name: "Cloud".into(), state: "online", serial: 1, parts, stamps };
        let own = local.value("settings").clone();
        let (mut held, mut unify) = (Held::default(), Unify::default());
        unify.update(&mut held, &local, "Here", &own, &[cloud.pooled()], Vec::new());
        let mut time = |name: &str, turns: u32, change: &mut dyn FnMut(&mut Computer, u32)| {
            let mut took = std::time::Duration::ZERO;
            for turn in 0..turns {
                change(&mut cloud, turn);
                cloud.stamps.insert(name.into(), 2 + u64::from(turn));
                let began = std::time::Instant::now();
                unify.update(&mut held, &local, "Here", &own, &[cloud.pooled()], Vec::new());
                took += began.elapsed();
            }
            println!("{name}: {:?}", took / turns);
        };
        time("live", 200, &mut |cloud, turn| _ = cloud.parts.insert("live".into(), json!({"streams": {"c1": format!("word {turn}")}, "requests": []})));
        time("chats", 50, &mut |cloud, turn| cloud.parts["chats"][3]["updated"] = json!(9000 + turn));
        time("runs", 50, &mut |cloud, turn| cloud.parts["runs"][3]["steps"] = json!(turn));
        let began = std::time::Instant::now();
        for _ in 0..10 {
            let entries = vec![RemoteEntry { host: cloud.pooled().row(), snapshot: snapshot_of(&Value::Object(cloud.parts.clone()), &own) }];
            let mut whole = Held::default();
            whole.take(&compose_unified_desktop_state(&local.to_value(), "Here", &entries));
        }
        println!("all of it from nothing: {:?}", began.elapsed() / 10);
    }
}
