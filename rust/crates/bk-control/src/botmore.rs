//! More of a bot, and templates: a bot's place and flags, its memory, its Proactive agent, the sections that group the bots, the
//! agents a provider already has, a bot as an agent file, and bot templates (`control-bots.mjs`).
//!
//! A bot's memory, an agent's instructions and a template's text are words that steer a bot. They come out and go in as they are
//! (the command line shows them before a change that brings in words from elsewhere). No call here answers a secret.

use bk_base::{Json, Map, Result, Value, js, json};

use crate::{
    api::{Api, Req, bad, coded, text, truth, view, when, when_set},
    lookup::bot,
};

/// One of a list by its id, by its exact name (capitals do not matter), or by the start of a name that only one has. A name that
/// two have is refused, and the sentence says which. With `exact`, the start of a name is not enough.
fn pick(list: &[Value], reference: &Value, what: &str, see: &str, names: &dyn Fn(&Value) -> Vec<String>, exact: bool) -> Result<Value> {
    let wanted = text(reference, 300, &format!("a {what}'s name or id"))?;
    let id = |entry: &Value| if entry.at("id").is_null() { entry.at("key").clone() } else { entry.at("id").clone() };
    if let Some(found) = list.iter().find(|entry| id(entry) == json!(wanted)) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let whole: Vec<&Value> = list.iter().filter(|entry| names(entry).iter().any(|name| name.to_lowercase() == lower)).collect();
    let found = if !whole.is_empty() || exact {
        whole
    } else {
        list.iter().filter(|entry| names(entry).iter().any(|name| name.to_lowercase().starts_with(&lower))).collect()
    };
    if found.len() > 1 {
        let all: Vec<String> = found.iter().map(|entry| names(entry).into_iter().next().unwrap_or_default()).collect();
        return Err(coded("AMBIGUOUS", format!("More than one {what} matches {wanted}: {}. Use its id (see `{see}`).", all.join(", "))));
    }
    match found.first() {
        Some(entry) => Ok((*entry).clone()),
        None => Err(coded("NOT_FOUND", format!("There is no {what} called {wanted}. See `{see}`."))),
    }
}

fn name_only(entry: &Value) -> Vec<String> {
    vec![if entry.at("name").is_null() { String::new() } else { js::string(entry.at("name")) }]
}

/// A copy of an object's own fields with another object's fields over them (`{ ...base, ...more }`).
fn spread(mut base: Map, more: &Value) -> Value {
    if let Some(more) = more.as_object() {
        for (key, value) in more {
            base.insert(key.clone(), value.clone());
        }
    }
    Value::Object(base)
}

fn sections(req: &Req) -> Vec<Value> {
    req.ws.read().key("sections").as_array().cloned().unwrap_or_default()
}

fn section(req: &Req, reference: &Value, exact: bool) -> Result<Value> {
    pick(&sections(req), reference, "section", "botkins bots sections list", &name_only, exact)
}

fn section_view(req: &Req, entry: &Value) -> Value {
    let id = entry.at("id");
    let bots: Vec<Value> = crate::lookup::bots(&req.ws)
        .iter()
        .filter(|item| item.at("sectionId") == id)
        .map(|item| json!({"id": item.at("id"), "name": item.at("name")}))
        .collect();
    json!({"id": id, "name": entry.at("name"), "bots": bots})
}

/// What a bot has of its place in the list: where it stands, and its flags.
fn place_view(req: &Req, entry: &Value) -> Value {
    let own = sections(req).into_iter().find(|item| item.at("id") == entry.at("sectionId"));
    let first = crate::lookup::bots(&req.ws).first().map(|first| first.at("id").clone());
    view([
        ("id", Some(entry.at("id").clone())),
        ("name", Some(entry.at("name").clone())),
        ("role", entry.get("role").cloned()),
        ("primary", Some(json!(first.as_ref() == Some(entry.at("id"))))),
        ("pinned", Some(json!(entry.at("pinned") == &json!(true)))),
        ("hidden", Some(json!(entry.at("hidden") == &json!(true)))),
        // Bots may ask each other for help; a bot with this off is left out of that.
        ("teamwork", Some(json!(entry.at("teamwork") != &json!(false)))),
        ("section", Some(own.map_or(Value::Null, |own| json!({"id": own.at("id"), "name": own.at("name")})))),
    ])
}

fn identified(found: &Value, more: Value) -> Value {
    let mut map = Map::new();
    map.insert("id".into(), found.at("id").clone());
    map.insert("name".into(), found.at("name").clone());
    spread(map, &more)
}

/// The argument as options, or `{}` ("`options && typeof options === 'object' ? options : {}`").
fn object_or_empty(value: &Value) -> Value {
    if value.is_object() || value.is_array() { value.clone() } else { json!({}) }
}

fn entry_id(req: &Req, index: usize, what: &str) -> Result<String> {
    text(req.arg(index), 160, what)
}

// ── A bot's Proactive agent (experimental) ──────────────────────────────────────────────────────

/// A person by "owner", a member's id, or a member's name (capitals do not matter).
fn person(req: &Req, reference: &Value) -> Result<String> {
    let wanted = text(reference, 200, "a person: owner, or a team member's name or id")?;
    if ["owner", "me"].contains(&wanted.to_lowercase().as_str()) {
        return Ok("owner".into());
    }
    let team = req.ws.team();
    let members = team.list("members");
    if let Some(found) = members.iter().find(|member| member.text("id") == Some(wanted.as_str())) {
        return Ok(found.at("id").as_str().unwrap_or("").to_owned());
    }
    let named: Vec<&Value> = members.iter().filter(|member| name_only(member)[0].to_lowercase() == wanted.to_lowercase()).collect();
    if named.len() > 1 {
        return Err(coded("AMBIGUOUS", format!("Two team members are named {wanted}. Use the member's id (see `botkins team members`).")));
    }
    named
        .first()
        .map(|member| member.at("id").as_str().unwrap_or("").to_owned())
        .ok_or_else(|| coded("NOT_FOUND", format!("No team member is named {wanted}. Say owner, or a member's name or id.")))
}

fn person_label(req: &Req, who: &str) -> String {
    if who == "owner" {
        return "owner".into();
    }
    let name = bk_core::people::person_name(&req.ws.team(), who);
    if name.is_empty() { who.to_owned() } else { name }
}

/// The bot's own switches and the computer's, as the Proactive agent keeps them.
fn proactive_config(req: &Req, bot: &str) -> Value {
    req.ws.read().settings().at("proactive").at("bots").at(bot).clone()
}

/// Whether a bot's check for one person runs now: the computer's switch is on, the bot's is, its setup steps were finished,
/// that person is on, and their role still sees the bot.
fn proactive_active(req: &Req, bot: &str, who: &str) -> bool {
    let config = proactive_config(req, bot);
    let master = req.ws.read().settings().at("proactive").yes("enabled");
    master
        && config.yes("enabled")
        && config.yes("setUp")
        && config.at("people").at(who).yes("on")
        && bk_team::proactive_rules::proactive_sees(Some(&req.ws.team()), Some(&json!(who)), Some(&json!(bot)))
}

/// A bot's Proactive agent as the command line shows it: its settings (the usual ones when it has none), who it looks out for, and
/// what the owner's own check did.
fn proactive_view(req: &Req, entry: &Value) -> Value {
    let id = entry.text("id").unwrap_or("").to_owned();
    let shown = req.ws.registry().shown().iter().find(|shown| shown.name == "proactive").map(|shown| (shown.make)(&req.ws, &req.ws.read()));
    let held = shown.as_ref().map_or_else(|| proactive_config(req, &id), |shown| shown.at("bots").at(&id).clone());
    let mut settings = Map::new();
    for (key, value) in [
        ("enabled", json!(false)),
        ("setUp", json!(false)),
        ("every", json!(30)),
        ("sweepHours", json!(3)),
        ("maxPerDay", json!(6)),
        ("activeHours", json!({"enabled": false, "from": "07:00", "to": "22:00"})),
        ("deliver", json!("chat")),
        ("watch", json!(["runs", "tasks", "requests", "context"])),
        ("instructions", json!("")),
        ("people", json!({})),
    ] {
        settings.insert(key.into(), value);
    }
    let merged = spread(settings, &held);
    let Value::Object(mut merged) = merged else { return Value::Null };
    merged.shift_remove("activity");
    let people = merged.shift_remove("people").unwrap_or_else(|| json!({}));
    let master = req.ws.read().settings().at("proactive").yes("enabled");
    let mut out = Map::new();
    out.insert("id".into(), entry.at("id").clone());
    out.insert("name".into(), entry.at("name").clone());
    out.insert("computerOn".into(), json!(master));
    out.insert("running".into(), json!(proactive_active(req, &id, "owner")));
    out.extend(merged);
    let listed: Vec<Value> = people
        .as_object()
        .into_iter()
        .flatten()
        .map(|(who, own)| json!({"id": who, "name": person_label(req, who), "on": own.at("on"), "notify": own.at("notify"), "running": proactive_active(req, &id, who)}))
        .collect();
    out.insert("people".into(), Value::Array(listed));
    // What the owner was told lately and may still act on (`bots alert`).
    let alerts: Vec<Value> = req.ws.read().key("proactive").at("bots").at(&id).at("people").at("owner").list("alerts").iter().map(alert_view).collect();
    out.insert("alerts".into(), Value::Array(alerts));
    Value::Object(out)
}

fn alert_view(alert: &Value) -> Value {
    let mut out = Map::new();
    out.insert("runId".into(), alert.at("runId").clone());
    for (key, name) in [("offer", "offer"), ("alternative", "alternative")] {
        if truth(alert.at(key)) {
            out.insert(name.into(), alert.at(key).at("label").clone());
        }
    }
    if alert.number("deliveryDeadlineAt").is_some_and(|at| at > 0.0 && at <= 8.64e15) {
        out.insert("deadlineAt".into(), alert.at("deliveryDeadlineAt").clone());
    }
    out.insert("at".into(), alert.at("at").clone());
    for key in ["chosen", "selected"] {
        if truth(alert.at(key)) {
            out.insert(key.into(), alert.at(key).clone());
        }
    }
    Value::Object(out)
}

// ── Agents a provider has ───────────────────────────────────────────────────────────────────────

fn agent_view(entry: &Value) -> Value {
    view([
        ("key", Some(entry.at("key").clone())),
        ("name", Some(entry.at("name").clone())),
        ("agent", Some(entry.at("agent").clone())),
        ("role", Some(entry.at("role").clone())),
        ("provider", Some(entry.at("provider").clone())),
        ("providerName", Some(entry.at("providerName").clone())),
        ("summary", when_set(entry.at("summary"))),
        ("model", when_set(entry.at("modelName"))),
        ("missingModel", when_set(entry.at("missingModel"))),
        ("file", when_set(entry.at("file"))),
        ("ownTools", Some(json!(entry.at("ownTools") == &json!(true)))),
        ("added", Some(json!(entry.at("added") == &json!(true)))),
        ("problem", when_set(entry.at("problem"))),
        ("instructions", Some(entry.at("instructions").clone())),
    ])
}

async fn agents(req: &Req) -> Result<Vec<Value>> {
    Ok(req.handler("importableAgents", vec![]).await?.as_array().into_iter().flatten().map(agent_view).collect())
}

async fn agents_named(req: &Req, references: &Value) -> Result<Vec<Value>> {
    let Some(references) = references.as_array().filter(|list| !list.is_empty() && list.len() <= 100) else {
        return Err(bad("Name at least one agent."));
    };
    let offered = agents(req).await?;
    if offered.is_empty() {
        return Err(coded("NOT_FOUND", "No provider has an agent to bring in. See `botkins bots import`."));
    }
    let mut chosen: Vec<Value> = Vec::new();
    let names = |entry: &Value| vec![js::string(entry.at("name")), js::string(entry.at("agent")), js::string(entry.at("key"))];
    for reference in references {
        let found = pick(&offered, reference, "agent", "botkins bots import", &names, false)?;
        if !chosen.contains(&found) {
            chosen.push(found);
        }
    }
    Ok(chosen)
}

// ── Templates ───────────────────────────────────────────────────────────────────────────────────

fn templates(req: &Req) -> Vec<Value> {
    bk_prefs::templates::all(&req.ws.read()).to_vec()
}

fn template(req: &Req, reference: &Value, exact: bool) -> Result<Value> {
    pick(&templates(req), reference, "template", "botkins templates list", &name_only, exact)
}

/// A template without its text: what a list shows.
fn template_view(entry: &Value) -> Value {
    view([
        ("id", Some(entry.at("id").clone())),
        ("name", Some(entry.at("name").clone())),
        ("role", entry.get("role").cloned()),
        ("summary", when_set(entry.at("summary"))),
        ("source", entry.get("source").cloned()),
        ("from", when_set(entry.at("from"))),
        ("characters", Some(json!(js::len(entry.at("instructions").as_str().unwrap_or(""))))),
        ("createdAt", Some(when(entry.at("createdAt")))),
    ])
}

/// A template whole: its instructions too.
fn template_whole(entry: &Value) -> Value {
    let mut map = template_view(entry).as_object().cloned().unwrap_or_default();
    map.insert("instructions".into(), entry.at("instructions").clone());
    if truth(entry.at("bundle")) {
        map.insert("bundle".into(), entry.at("bundle").clone());
    }
    if truth(entry.at("look")) {
        map.insert("look".into(), json!(true));
    }
    Value::Object(map)
}

/// A file as the command line sends it: `{ name?, text }`. Its text is read as the app reads a template file.
fn import_file(file: &Value) -> Result<(Option<String>, Map)> {
    let Some(text) = file.as_object().and_then(|_| file.text("text")) else { return Err(bad("Give the file's text.")) };
    let name = file.text("name").map(js::trim).filter(|name| !name.is_empty()).map(|name| {
        let last = name.rsplit(['\\', '/']).next().unwrap_or("");
        js::head(last, 120).to_owned()
    });
    Ok((name, bk_prefs::templates::parse_template_file(text, &bk_prefs::templates::ALL_VERSIONS)?))
}

/// An agent file's text, as the command line sends it: `{ name?, text }`.
fn agent_text(file: &Value) -> Result<String> {
    match file.as_object().and_then(|_| file.text("text")) {
        Some(text) => Ok(text.to_owned()),
        None => Err(bad("Give the file's text.")),
    }
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    place(api);
    proactive(api);
    memory(api);
    profile_and_learning(api);
    section_calls(api);
    agent_calls(api);
    template_calls(api);
}

fn place(api: &mut Api) {
    // Makes a copy of a bot. The answer is the copy.
    api.add("bots.duplicate", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let id = req.handler("duplicateBot", vec![found.at("id").clone()]).await?;
        let mut made = place_view(&req, &bot(&req.ws, &id)?);
        if let Some(map) = made.as_object_mut() {
            map.insert("from".into(), json!({"id": found.at("id"), "name": found.at("name")}));
        }
        Ok(made)
    });
    // Puts the named bots first, in the order given. The first bot is the primary bot. The answer is every bot, in the new order.
    api.add("bots.order", |req| async move {
        let Some(references) = req.arg(0).as_array().filter(|list| !list.is_empty()) else { return Err(bad("Name at least one bot.")) };
        let named: Vec<Value> = references.iter().map(|reference| bot(&req.ws, reference)).collect::<Result<_>>()?;
        for (index, entry) in named.iter().enumerate() {
            if named.iter().position(|other| other.at("id") == entry.at("id")) != Some(index) {
                return Err(bad(format!("{} is named twice.", js::string(entry.at("name")))));
            }
        }
        let mut ids: Vec<Value> = named.iter().map(|entry| entry.at("id").clone()).collect();
        ids.extend(crate::lookup::bots(&req.ws).iter().filter(|entry| !ids.contains(entry.at("id"))).map(|entry| entry.at("id").clone()).collect::<Vec<_>>());
        req.handler("reorderBots", vec![Value::Array(ids)]).await?;
        Ok(Value::Array(crate::lookup::bots(&req.ws).iter().map(|entry| place_view(&req, entry)).collect()))
    });
    // Reconnects a bot's tools: each of its chats starts its harness afresh at its next turn.
    api.add("bots.reloadTools", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        req.handler("reloadBotTools", vec![found.at("id").clone()]).await?;
        Ok(place_view(&req, &found))
    });
    // Makes a bot the primary bot: the first one, which is never hidden.
    api.add("bots.primary", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        req.handler("makePrimary", vec![found.at("id").clone()]).await?;
        Ok(place_view(&req, &bot(&req.ws, found.at("id"))?))
    });
    api.now("bots.flags", |req| Ok(place_view(req, &bot(&req.ws, req.arg(0))?)));
    // Changes a bot's flags and section. Only what is given changes.
    api.add("bots.flags.set", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let patch = req.arg(1);
        if !patch.is_object() {
            return Err(bad("Give what to change."));
        }
        let mut next = Map::new();
        for key in ["pinned", "hidden", "teamwork"] {
            let Some(value) = patch.get(key) else { continue };
            if !value.is_boolean() {
                return Err(bad(format!("{key} is true or false.")));
            }
            next.insert(key.into(), value.clone());
        }
        if let Some(wanted) = patch.get("section") {
            let id = if wanted.is_null() { Value::Null } else { section(&req, wanted, false)?.at("id").clone() };
            next.insert("sectionId".into(), id);
        }
        if next.is_empty() {
            return Err(bad("Give what to change."));
        }
        req.handler("setBotFlags", vec![found.at("id").clone(), Value::Object(next)]).await?;
        Ok(place_view(&req, &bot(&req.ws, found.at("id"))?))
    });
}

fn proactive(api: &mut Api) {
    // A bot's Proactive agent: its settings, and whether it runs now.
    api.now("bots.proactive", |req| Ok(proactive_view(req, &bot(&req.ws, req.arg(0))?)));
    // Turning it on, or marking its setup as finished, needs `{ agreed: true }` as the third argument.
    api.add("bots.proactive.set", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let patch = req.arg(1).clone();
        if !patch.is_null() && !patch.is_object() {
            return Err(bad("Give what to change, or null to forget the settings."));
        }
        let held = proactive_config(&req, found.text("id").unwrap_or(""));
        let turns_on = (patch.at("enabled") == &json!(true) && held.at("enabled") != &json!(true)) || (patch.at("setUp") == &json!(true) && held.at("setUp") != &json!(true));
        if turns_on && !req.agreed(2) {
            return Err(coded(
                "NEEDS_YES",
                "Turning on a bot's Proactive agent lets it wake on its own, read what its tools reach (such as your inbox and calendar) and message you, with nobody watching. Each wake uses the model. Show that to the person, and give `{ \"agreed\": true }` after the settings (on the command line, `--yes`).",
            ));
        }
        let mut next = patch.clone();
        if let Some(people) = patch.get("people") {
            let Some(people) = people.as_object() else { return Err(bad("Give the people as { person: { on, notify } }, or null to take a person out.")) };
            let mut mapped = Map::new();
            for (who, own) in people {
                mapped.insert(person(&req, &json!(who))?, own.clone());
            }
            if let Some(map) = next.as_object_mut() {
                map.insert("people".into(), Value::Object(mapped));
            }
        }
        req.handler("setBotProactive", vec![found.at("id").clone(), next]).await?;
        Ok(proactive_view(&req, &bot(&req.ws, found.at("id"))?))
    });
    // What the owner does with an alert a bot sent them: "take", "alternative" or "later".
    api.add("bots.proactive.act", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let alert = text(req.arg(1), 200, "the alert's id (see `botkins bots alert <bot>`)")?;
        let answer = req.handler("proactiveAct", vec![found.at("id").clone(), json!(alert), req.arg(2).clone()]).await?;
        let mut map = Map::new();
        map.insert("id".into(), found.at("id").clone());
        map.insert("name".into(), found.at("name").clone());
        map.insert("alert".into(), req.arg(1).clone());
        map.insert("action".into(), req.arg(2).clone());
        Ok(spread(map, &answer))
    });
}

/// A call that finds a bot, makes one of the app's calls with its id and the rest of the arguments, and answers `{ id, name, ...what it answered }`.
fn with_bot(api: &mut Api, name: &'static str, handler: &'static str, rest: fn(&Req) -> Result<Vec<Value>>) {
    api.add(name, move |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let mut given = vec![found.at("id").clone()];
        given.extend(rest(&req)?);
        let answer = req.handler(handler, given).await?;
        Ok(identified(&found, answer))
    });
}

fn memory(api: &mut Api) {
    // What a bot remembers: the text of its memory file.
    api.add("bots.memory", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let memory = req.handler("botMemory", vec![found.at("id").clone()]).await?;
        Ok(identified(&found, json!({"characters": js::len(memory.as_str().unwrap_or("")), "text": memory})))
    });
    // Replaces a bot's memory with the text given. An empty text clears it.
    api.add("bots.memory.set", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let Some(memory) = req.arg(1).as_str() else { return Err(bad("Give the memory as text.")) };
        req.handler("setBotMemory", vec![found.at("id").clone(), json!(memory)]).await?;
        let held = req.handler("botMemory", vec![found.at("id").clone()]).await?;
        Ok(identified(&found, json!({"characters": js::len(held.as_str().unwrap_or(""))})))
    });
    with_bot(api, "bots.memory.history", "botMemoryHistory", |req| Ok(vec![object_or_empty(req.arg(1))]));
    with_bot(api, "bots.memory.search", "botMemorySearch", |req| Ok(vec![object_or_empty(req.arg(1))]));
    with_bot(api, "bots.memory.explain", "botMemoryExplain", |req| Ok(vec![object_or_empty(req.arg(1))]));
    // Marks a bank memory entry as forgotten (30-day undo tombstone) and removes it from MEMORY.md.
    with_bot(api, "bots.memory.forget", "botMemoryForget", |req| Ok(vec![json!(entry_id(req, 1, "the memory entry id")?)]));
    // Restores a forgotten bank memory entry within its 30-day undo window.
    api.add("bots.memory.undoForget", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let clean = entry_id(&req, 1, "the memory entry id")?;
        let answer = req.handler("botMemoryUndoForget", vec![found.at("id").clone(), json!(clean)]).await?;
        let mut map = Map::new();
        map.insert("entryId".into(), json!(clean));
        Ok(identified(&found, spread(map, &answer)))
    });
    // Sets a bot's continuity memory sharing override ("on", "off", or null for the host's default).
    api.add("bots.memory.share", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let share = req.arg(1);
        let normalized = if share.is_null() || share == &json!("") || share == &json!("default") { Value::Null } else { share.clone() };
        if !normalized.is_null() && normalized != json!("on") && normalized != json!("off") {
            return Err(bad("Choose on, off, or default."));
        }
        let answer = req.handler("setBotContinuityShare", vec![found.at("id").clone(), normalized.clone()]).await?;
        let shared = if answer.at("continuityShare").is_null() { normalized } else { answer.at("continuityShare").clone() };
        Ok(identified(&found, json!({"continuityShare": shared})))
    });
    with_bot(api, "bots.memory.import.connectors", "botMemoryImportConnectors", |_| Ok(vec![]));
    // Read-only preview of a pasted summary or local export ZIP. The scan of mail and calendar needs the owner at the app.
    api.add("bots.memory.import.parse", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let input = req.arg(1);
        if !input.is_object() {
            return Err(bad("Give an import source to parse."));
        }
        let mode = if input.at("mode").is_null() { String::new() } else { js::trim(&js::string(input.at("mode"))).to_lowercase() };
        if mode == "connectors" {
            return Err(coded("OWNER_APP_REQUIRED", "The 30-day mail and calendar scan requires direct owner consent in the Botkins desktop or phone app."));
        }
        if mode != "summary" && mode != "zip" {
            return Err(bad("Choose summary or zip preview mode."));
        }
        let answer = req.handler("botMemoryImportParse", vec![found.at("id").clone(), input.clone()]).await?;
        Ok(identified(&found, answer))
    });
    // Polls status/result of an operation-bound memory import preview.
    with_bot(api, "bots.memory.import.status", "botMemoryImportStatus", |req| Ok(vec![json!(entry_id(req, 1, "the operation id")?)]));
    // Cancels an active memory import preview or staged upload and cleans up artifacts.
    api.add("bots.memory.import.cancel", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let clean = entry_id(&req, 1, "the import or upload id")?;
        let answer = req.handler("botMemoryImportCancel", vec![found.at("id").clone(), json!(clean)]).await?;
        let mut map = Map::new();
        map.insert("targetId".into(), json!(clean));
        Ok(identified(&found, spread(map, &answer)))
    });
}

fn profile_and_learning(api: &mut Api) {
    // A bot's profile files: each one's name, what it is for and its text.
    with_bot(api, "bots.profile", "botProfile", |_| Ok(vec![]));
    // Saves one profile file over the text it had when it was read, so an edit made meanwhile is never lost.
    api.add("bots.profile.set", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let (Some(file), Some(previous), Some(text)) = (req.arg(1).as_str(), req.arg(2).as_str(), req.arg(3).as_str()) else {
            return Err(bad("Give the file's name, the text it had and its new text."));
        };
        let saved = req.handler("setBotProfile", vec![found.at("id").clone(), json!(file), json!(previous), json!(text)]).await?;
        Ok(identified(&found, json!({"file": saved.at("file"), "characters": js::len(saved.at("text").as_str().unwrap_or(""))})))
    });
    // A bot's proactive run traces.
    api.add("bots.traces", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let query = if req.arg(1).is_null() { json!({}) } else { req.arg(1).clone() };
        let traces = req.handler("proactiveTraces", vec![found.at("id").clone(), query]).await?;
        Ok(identified(&found, json!({"traces": traces})))
    });
    api.add("bots.trace", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let run = req.arg(1).as_str().map(js::trim).filter(|run| !run.is_empty()).ok_or_else(|| bad("Give the proactive run id."))?;
        req.handler("proactiveTrace", vec![found.at("id").clone(), json!(run)]).await
    });
    // A bot's compiled voice context digest, and rebuilding it right away.
    with_bot(api, "bots.voiceContext", "botVoiceContext", |_| Ok(vec![]));
    with_bot(api, "bots.voiceContext.rebuild", "rebuildBotVoiceContext", |_| Ok(vec![]));
    // What a bot learned: its switch, the patterns waiting, its changes being watched with their verdicts, and the latest decided.
    api.add("bots.learning", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        req.handler("botLearning", vec![found.at("id").clone()]).await
    });
    api.add("bots.learning.set", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        if !req.arg(1).is_object() {
            return Err(bad("Give what to change: on, report or reset."));
        }
        req.handler("setBotLearning", vec![found.at("id").clone(), req.arg(1).clone()]).await
    });
    // The computer's learning policy.
    api.add("learning.status", |req| async move { req.handler("learningPolicy", vec![]).await });
    api.add("learning.set", |req| async move {
        if !req.arg(0).is_object() {
            return Err(bad("Give what to change: learn, showUpdates or agent."));
        }
        req.handler("setLearningPolicy", vec![req.arg(0).clone()]).await
    });
    // Background upkeep status and recent runs for a bot (or all bots on this host when none is named).
    api.add("bots.upkeep", |req| async move {
        let id = if truth(req.arg(0)) { bot(&req.ws, req.arg(0))?.at("id").clone() } else { Value::Null };
        req.handler("upkeepRuns", vec![id, req.arg(1).clone()]).await
    });
    api.add("bots.upkeep.undo", |req| async move {
        let promote = req.arg(0).as_str().map(js::trim).filter(|promote| !promote.is_empty()).ok_or_else(|| bad("Give the promoteId of the run to undo."))?;
        req.handler("upkeepUndo", vec![json!(promote)]).await
    });
    api.add("bots.upkeep.stop", |req| async move {
        let found = if truth(req.arg(0)) { Some(bot(&req.ws, req.arg(0))?) } else { None };
        let result = req.handler("upkeepStop", vec![found.as_ref().map_or(Value::Null, |found| found.at("id").clone())]).await?;
        Ok(match found {
            Some(found) => {
                let mut map = result.as_object().cloned().unwrap_or_default();
                map.insert("id".into(), found.at("id").clone());
                map.insert("name".into(), found.at("name").clone());
                Value::Object(map)
            }
            None => result,
        })
    });
}

fn section_calls(api: &mut Api) {
    api.now("bots.sections", |req| Ok(Value::Array(sections(req).iter().map(|entry| section_view(req, entry)).collect())));
    // One section. With `{ exact: true }` a name is taken only in full.
    api.now("bots.sections.get", |req| Ok(section_view(req, &section(req, req.arg(0), req.arg(1).at("exact") == &json!(true))?)));
    api.add("bots.sections.add", |req| async move {
        let id = req.handler("addSection", vec![req.arg(0).clone()]).await?;
        Ok(section_view(&req, &section(&req, &id, false)?))
    });
    api.add("bots.sections.rename", |req| async move {
        let found = section(&req, req.arg(0), false)?;
        req.handler("renameSection", vec![found.at("id").clone(), req.arg(1).clone()]).await?;
        Ok(section_view(&req, &section(&req, found.at("id"), false)?))
    });
    // Moves one section to a place (1 is the top); the others keep their order around it.
    api.add("bots.sections.move", |req| async move {
        let found = section(&req, req.arg(0), false)?;
        let at = js::to_number(req.arg(1));
        let mut list: Vec<Value> = sections(&req).into_iter().filter(|item| item.at("id") != found.at("id")).collect();
        if at.fract() != 0.0 || !at.is_finite() || at < 1.0 || at > (list.len() + 1) as f64 {
            return Err(bad(format!("Give a place from 1 to {}.", list.len() + 1)));
        }
        list.insert(at as usize - 1, found);
        let ids: Vec<Value> = list.iter().map(|item| item.at("id").clone()).collect();
        req.handler("orderSections", vec![Value::Array(ids)]).await?;
        Ok(Value::Array(sections(&req).iter().map(|entry| section_view(&req, entry)).collect()))
    });
    // Removes a section. Its bots stay and are in no section.
    api.add("bots.sections.remove", |req| async move {
        let found = section(&req, req.arg(0), true)?;
        let shown = section_view(&req, &found);
        req.handler("deleteSection", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "name": found.at("name"), "bots": shown.at("bots")}))
    });
}

fn agent_calls(api: &mut Api) {
    // The agents of the providers that are on, with their instructions, and whether each is a bot already.
    api.add("bots.importable", |req| async move { Ok(Value::Array(agents(&req).await?)) });
    // What bringing in the named agents would add: each agent as it is, before anything is made.
    api.add("bots.import.preview", |req| async move {
        let chosen = agents_named(&req, req.arg(0)).await?;
        Ok(Value::Array(
            chosen
                .into_iter()
                .map(|entry| {
                    let will = entry.at("added") != &json!(true) && !truth(entry.at("problem"));
                    let mut map = entry.as_object().cloned().unwrap_or_default();
                    map.insert("willAdd".into(), json!(will));
                    Value::Object(map)
                })
                .collect(),
        ))
    });
    // Makes a bot of each named agent. An agent that is a bot already is left out.
    api.add("bots.import", |req| async move {
        let chosen = agents_named(&req, req.arg(0)).await?;
        let keys: Vec<Value> = chosen.iter().map(|entry| entry.at("key").clone()).collect();
        let ids = req.handler("importAgents", vec![Value::Array(keys)]).await?;
        let mut added = Vec::new();
        for id in ids.as_array().into_iter().flatten() {
            added.push(json!({"id": id, "name": bot(&req.ws, id)?.at("name")}));
        }
        let skipped: Vec<Value> = chosen.iter().filter(|entry| entry.at("added") == &json!(true)).map(|entry| entry.at("name").clone()).collect();
        Ok(json!({"added": added, "skipped": skipped}))
    });
    // A bot as the text of an agent file: { name, file, text, warnings }. Nothing from the vault, no connection id and no path of this computer is in it.
    api.add("bots.export", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let options = req.options(1);
        if !options.is_object() {
            return Err(bad("Give the export's options as an object."));
        }
        let mut asked = Map::new();
        asked.insert("memory".into(), json!(options.at("memory") == &json!(true)));
        asked.insert("routines".into(), json!(options.at("routines") == &json!(true)));
        asked.insert("scripts".into(), json!(options.at("scripts") == &json!(true)));
        asked.insert("userProfile".into(), json!(options.at("userProfile") != &json!(false)));
        if let Some(format) = options.get("format") {
            asked.insert("format".into(), format.clone());
        }
        req.terminal.agent_files().export(&req.ws, found.text("id").unwrap_or(""), &Value::Object(asked)).map_err(|error| bad(error.to_string()))
    });
    // What an agent file would make, before anything is made.
    api.add("bots.importFile.preview", |req| async move {
        let text = agent_text(req.arg(0))?;
        let name = (!req.arg(1).is_null()).then(|| req.arg(1).clone());
        req.terminal.agent_files().preview(&req.ws, &text, name.as_ref()).map_err(|error| bad(error.to_string()))
    });
    // Makes a new bot from an agent file. A file with routine scripts needs `{ agreed: true }` as the third argument.
    api.add("bots.importFile", |req| async move {
        let text = agent_text(req.arg(0))?;
        let name = (!req.arg(1).is_null()).then(|| req.arg(1).clone());
        let made = req.terminal.agent_files().import(&req.ws, &text, name.as_ref(), req.agreed(2)).await.map_err(|error| {
            let message = error.to_string();
            coded(if message.contains("scripts") { "NEEDS_YES" } else { "BAD_ARGUMENT" }, message)
        })?;
        let mut shown = place_view(&req, &bot(&req.ws, made.at("id"))?);
        if let Some(map) = shown.as_object_mut() {
            map.insert("renamed".into(), made.at("renamed").clone());
            map.insert("report".into(), made.at("report").clone());
        }
        Ok(shown)
    });
}

fn template_calls(api: &mut Api) {
    api.now("templates.list", |req| Ok(Value::Array(templates(req).iter().map(template_view).collect())));
    api.now("templates.get", |req| Ok(template_whole(&template(req, req.arg(0), req.arg(1).at("exact") == &json!(true))?)));
    // Saves a bot's setup as a template, under its own name or the one given.
    api.add("templates.save", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let name = req.arg(1);
        if !name.is_null() {
            text(name, 48, "the template a name")?;
        }
        let mut given = vec![found.at("id").clone()];
        if !name.is_null() {
            given.push(name.clone());
        }
        let id = req.handler("saveTemplate", given).await?;
        Ok(template_whole(&template(&req, &id, false)?))
    });
    api.add("templates.rename", |req| async move {
        let found = template(&req, req.arg(0), false)?;
        req.handler("renameTemplate", vec![found.at("id").clone(), req.arg(1).clone()]).await?;
        Ok(template_view(&template(&req, found.at("id"), false)?))
    });
    api.add("templates.remove", |req| async move {
        let found = template(&req, req.arg(0), true)?;
        req.handler("deleteTemplate", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "name": found.at("name")}))
    });
    // The text of a template's file, from a template (`{ template }`) or from a bot (`{ bot }`), with the name to save it under.
    api.add("templates.export", |req| async move {
        let target = req.arg(0);
        if !target.is_object() || target.has("template") == target.has("bot") {
            return Err(bad("Give a template or a bot, one of them."));
        }
        let wanted = if target.has("template") {
            json!({"templateId": template(&req, target.at("template"), false)?.at("id")})
        } else {
            json!({"botId": bot(&req.ws, target.at("bot"))?.at("id")})
        };
        let file = req.handler("exportTemplateText", vec![wanted]).await?;
        Ok(json!({"name": file.at("name"), "text": file.at("text")}))
    });
    // What a template file holds, before anything is saved: the fields as the app would keep them.
    api.now("templates.import.preview", |req| {
        let (name, mut fields) = import_file(req.arg(0))?;
        let look = fields.shift_remove("look");
        let exists = {
            let wanted = js::string(fields.get("name").unwrap_or(&Value::Null)).to_lowercase();
            templates(req).iter().any(|entry| js::string(entry.at("name")).to_lowercase() == wanted)
        };
        if let Some(name) = name.filter(|name| !name.is_empty()) {
            fields.insert("from".into(), json!(name));
        }
        fields.insert("look".into(), json!(look.is_some()));
        fields.insert("exists".into(), json!(exists));
        Ok(Value::Object(fields))
    });
    // The templates the marketplaces offer, one marketplace template with its instructions, and creating a bot from one.
    api.add("templates.browse", |req| async move { req.handler("agents.browse", vec![req.options(0).clone()]).await });
    api.add("templates.market", |req| async move { req.handler("agents.template", vec![req.arg(0).clone(), req.arg(1).clone()]).await });
    api.add("templates.use", |req| async move {
        let review = req.arg(2);
        let found = if review.at("saved") == &json!(true) {
            let state = req.ws.read();
            bk_prefs::templates::get(&state, &js::string(req.arg(0)))?.clone()
        } else {
            req.handler("agents.template", vec![req.arg(0).clone(), review.at("version").clone()]).await?
        };
        bk_prefs::template_bundle::template_for_reader(&found, review.at("version"))?;
        if review.at("version") == &json!(2) {
            let whole = if review.at("saved") == &json!(true) { template_whole(&found) } else { found.clone() };
            if review.at("template") != &whole {
                return Err(bad("This template changed. Review it again before creating the bot."));
            }
        }
        let name = req.arg(1);
        if !name.is_null() {
            text(name, 48, "the bot a name")?;
        }
        let mut data = Map::new();
        data.insert("name".into(), if name.is_null() { found.at("name").clone() } else { name.clone() });
        data.insert("role".into(), found.at("role").clone());
        data.insert("instructions".into(), found.at("instructions").clone());
        for key in ["summary", "look", "bundle"] {
            if truth(found.at(key)) {
                data.insert(key.into(), found.at(key).clone());
            }
        }
        let id = req.handler("addBot", vec![Value::Object(data)]).await?;
        let made = bot(&req.ws, &id)?;
        Ok(json!({"id": made.at("id"), "name": made.at("name"), "role": made.at("role"), "template": found.at("id")}))
    });
    // Saves the template of a file that someone shared: `{ name?, text }`. It makes no bot.
    api.add("templates.import", |req| async move {
        import_file(req.arg(0))?;
        let file = req.arg(0);
        let mut given = Map::new();
        if truth(file.at("name")) {
            given.insert("name".into(), file.at("name").clone());
        }
        given.insert("text".into(), file.at("text").clone());
        let id = req.handler("importTemplateText", vec![Value::Object(given)]).await?;
        Ok(template_whole(&template(&req, &id, false)?))
    });
}
