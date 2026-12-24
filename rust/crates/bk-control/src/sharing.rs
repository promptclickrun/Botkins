//! Sharing a space (`sharing.*` of `control-sharing.mjs`): who can open a space, a person's own order
//! and pins, and their "Notify me" for a space.
//!
//! Four of the calls make a space visible to more people, so each takes the caller's word that the
//! person was shown what it opens, and to whom (`agreed: true`). A link is a secret made to be handed
//! on: only `sharing.link` answers with one, and only when it makes the link. `sharing.list` and
//! `sharing.get` say that a space has a link, and never give it.

use std::collections::HashSet;

use bk_base::{Json, Map, Result, Value, js, json};

use crate::api::{Api, Req, bad, coded, truth, view, when};

fn pick<'a>(list: &'a [Value], reference: &Value, what: &str, see: &str) -> Result<&'a Value> {
    crate::lookup::pick(list, reference, what, see, &crate::lookup::name_of, false, 200)
}

fn one_of(list: &[&str], value: &Value, what: &str) -> Result<String> {
    match value.as_str().filter(|given| list.contains(given)) {
        Some(given) => Ok(given.to_owned()),
        None => Err(bad(format!("{what} is one of {}.", list.join(", ")))),
    }
}

/// An object, or `{}`.
fn plain(value: &Value) -> Value {
    if value.is_object() { value.clone() } else { json!({}) }
}

/// What a person can do with a space as it is now: "edit", "view", or nothing.
fn can_now(found: &Value, id: &str) -> Option<String> {
    if id == "owner" {
        return Some("edit".into());
    }
    match found.text("access") {
        Some("members") => found
            .at("people")
            .as_array()
            .and_then(|people| people.iter().find(|one| one.text("id") == Some(id)))
            .and_then(|one| one.text("can"))
            .map(str::to_owned),
        Some("team") => Some(found.text("teamCan").unwrap_or("view").to_owned()),
        _ => None,
    }
}

fn needs_yes(what: &str) -> bk_base::Error {
    coded(
        "NEEDS_YES",
        format!(
            "{what} needs a yes: it makes the space visible to more people. Show the person who can open the space, and give `agreed: true` (on the command line, `--yes`)."
        ),
    )
}

/// The owner's view of the app's spaces and of the people on the team, from the window's snapshot.
async fn held(req: &Req) -> Result<(Vec<Value>, Vec<Value>)> {
    let snapshot = req.handler("snapshot", vec![]).await.unwrap_or(Value::Null);
    let Some(spaces) = snapshot.at("spaces").as_array() else {
        return Err(coded(
            "UNSUPPORTED",
            "Spaces are kept by the phone link, and it is not ready on this computer yet (it is still opening, or it is too old). Try again in a moment.",
        ));
    };
    Ok((spaces.clone(), snapshot.at("team").at("people").as_array().cloned().unwrap_or_default()))
}

async fn space(req: &Req, reference: &Value) -> Result<Value> {
    Ok(pick(&held(req).await?.0, reference, "space", "botkins sharing list")?.clone())
}

async fn person(req: &Req, reference: &Value) -> Result<Value> {
    Ok(pick(&held(req).await?.1, reference, "person", "botkins team people")?.clone())
}

fn or<'a>(value: &'a Value, otherwise: &'a Value) -> &'a Value {
    if value.is_null() { otherwise } else { value }
}

/// A space as the command line shows it. It has no link: only whether there is one.
fn space_view(s: &Value) -> Value {
    let access = s.text("access");
    let people: Vec<Value> = s
        .at("people")
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .map(|one| json!({"id": one.at("id"), "name": one.at("name"), "can": one.at("can")}))
        .collect();
    let here: Vec<Value> =
        s.at("here").as_array().map_or(&[][..], Vec::as_slice).iter().map(|one| json!({"id": one.at("id"), "name": one.at("name")})).collect();
    view([
        ("id", Some(s.at("id").clone())),
        ("name", Some(s.at("name").clone())),
        ("builtin", truth(s.at("builtin")).then(|| s.at("builtin").clone())),
        ("by", Some(json!({"id": or(s.at("by").at("id"), &json!("owner")), "name": or(s.at("by").at("name"), &json!(""))}))),
        ("mine", Some(json!(s.at("mine") == &json!(true)))),
        ("access", Some(s.at("access").clone())),
        ("standalone", truth(s.at("standalone")).then(|| json!(true))),
        ("external", truth(s.at("standalone")).then(|| json!(truth(s.at("external"))))),
        ("people", (access == Some("members")).then(|| json!(people))),
        ("teamCan", matches!(access, Some("team" | "link")).then(|| or(s.at("teamCan"), &json!("view")).clone())),
        ("linkState", truth(s.at("linkState")).then(|| s.at("linkState").clone())),
        ("pinned", Some(json!(s.at("pinned") == &json!(true)))),
        ("notify", Some(s.at("notify").clone())),
        ("here", Some(json!(here))),
        ("panels", Some(or(s.at("count"), &json!(0)).clone())),
        ("changed", Some(or(s.at("changed"), &json!(0)).clone())),
        ("updatedAt", Some(when(s.at("updatedAt")))),
    ])
}

fn named(s: &Value) -> Map {
    let mut own = Map::new();
    own.insert("id".into(), s.at("id").clone());
    own.insert("name".into(), s.at("name").clone());
    own
}

async fn fresh(req: &Req, id: &Value) -> Result<Value> {
    Ok(space_view(&space(req, id).await?))
}

/// The checks of `sharing.set`: the level, and for members who is added and who gets more, compared with the space as it is now.
struct Plan {
    access: String,
    input: Map,
    added: Vec<Value>,
    more: Vec<Value>,
}

async fn plan(req: &Req, found: &Value, o: &Value) -> Result<Plan> {
    let access = one_of(&["private", "members", "team"], o.at("access"), "A level (a link is made with `sharing link`)")?;
    let mut input = Map::new();
    input.insert("access".into(), json!(access));
    let (mut added, mut more) = (Vec::new(), Vec::new());
    if access == "members" {
        let Some(people) = o.at("people").as_array().filter(|people| !people.is_empty()) else { return Err(bad("Name the people who can open the space.")) };
        let mut grants: Vec<Value> = Vec::new();
        for one in people {
            let who = person(req, plain(one).at("person")).await?;
            let name = js::string(who.at("name"));
            if truth(found.at("by").at("id")) && who.at("id") == found.at("by").at("id") {
                return Err(bad(format!("{name} made this space, so they can open it already.")));
            }
            if grants.iter().any(|grant| grant.at("id") == who.at("id")) {
                return Err(bad(format!("{name} is named twice.")));
            }
            let can_given = plain(one);
            let can = one_of(&["view", "edit"], or(can_given.at("can"), &json!("view")), "What a person can do")?;
            grants.push(json!({"id": who.at("id"), "can": can}));
            match can_now(found, &js::string(who.at("id"))) {
                None => added.push(json!({"id": who.at("id"), "name": who.at("name"), "can": can})),
                Some(now) if now == "view" && can == "edit" => more.push(json!({"id": who.at("id"), "name": who.at("name"), "from": now, "can": can})),
                Some(_) => {}
            }
        }
        input.insert("grants".into(), Value::Array(grants));
        if o.has("can") {
            return Err(bad("For the level members, give `can` with each person, not once for all."));
        }
    } else {
        if o.has("people") {
            return Err(bad("People are named for the level members only."));
        }
        if access == "team" {
            if o.has("can") {
                input.insert("teamCan".into(), json!(one_of(&["view", "edit"], o.at("can"), "What all members can do")?));
            }
        } else if o.has("can") {
            return Err(bad("`can` is for the level team only."));
        }
    }
    Ok(Plan { access, input, added, more })
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    api.add("sharing.list", |req| async move { Ok(Value::Array(held(&req).await?.0.iter().map(space_view).collect())) });
    api.add("sharing.get", |req| async move { Ok(space_view(&space(&req, req.arg(0)).await?)) });
    // The answer is the space as it is now. A space that was shared by link and is shared at a narrower level loses its link.
    api.add("sharing.set", |req| async move {
        let found = space(&req, req.arg(0)).await?;
        let o = plain(req.arg(1));
        let Plan { access, input, added, more } = plan(&req, &found, &o).await?;
        let agreed = o.at("agreed") == &json!(true);
        if access == "team" && !agreed {
            return Err(needs_yes("Sharing a space with all members"));
        }
        if (!added.is_empty() || !more.is_empty()) && !agreed {
            return Err(needs_yes("Adding people to a space, or letting a person do more with it,"));
        }
        req.handler("link.spaces.share", vec![found.at("id").clone(), Value::Object(input)]).await?;
        fresh(&req, found.at("id")).await
    });
    // What `sharing.set` with the same arguments would add, and changes nothing.
    api.add("sharing.preview", |req| async move {
        let found = space(&req, req.arg(0)).await?;
        let Plan { added, more, .. } = plan(&req, &found, &plain(req.arg(1))).await?;
        let mut answer = named(&found);
        answer.insert("added".into(), json!(added));
        answer.insert("more".into(), json!(more));
        answer.insert("widens".into(), json!(!added.is_empty() || !more.is_empty()));
        Ok(Value::Object(answer))
    });
    api.add("sharing.link", link);
    api.add("sharing.getLinks", |req| async move {
        let snapshot = req.handler("snapshot", vec![]).await.unwrap_or(Value::Null);
        let on = snapshot.at("team").at("linkSharing").as_bool();
        Ok(json!({"on": on}))
    });
    api.add("sharing.setLinks", |req| async move {
        let Some(on) = req.arg(0).as_bool() else { return Err(bad("Give on or off.")) };
        if on && plain(req.arg(1)).at("agreed") != &json!(true) {
            return Err(needs_yes("Letting members share by link"));
        }
        let answer = req.handler("link.team.setLinkSharing", vec![json!(on)]).await?;
        Ok(json!({"on": answer == json!(true)}))
    });
    // The spaces named come first, in that order; the others follow in their order. The pins stay, and follow the new order.
    api.add("sharing.order", |req| async move {
        let Some(refs) = req.arg(0).as_array().filter(|refs| !refs.is_empty()) else { return Err(bad("Give the spaces in the order you want.")) };
        let all = held(&req).await?.0;
        let mut first: Vec<String> = Vec::new();
        for reference in refs {
            first.push(js::string(pick(&all, reference, "space", "botkins sharing list")?.at("id")));
        }
        if first.iter().collect::<HashSet<_>>().len() != first.len() {
            return Err(bad("A space is named twice."));
        }
        let rest = all.iter().map(|entry| js::string(entry.at("id"))).filter(|id| !first.contains(id));
        let order: Vec<String> = first.iter().cloned().chain(rest.collect::<Vec<_>>()).collect();
        let pinned: HashSet<String> = all.iter().filter(|entry| truth(entry.at("pinned"))).map(|entry| js::string(entry.at("id"))).collect();
        let kept: Vec<&String> = order.iter().filter(|id| pinned.contains(*id)).collect();
        req.handler("link.spaces.arrange", vec![json!({"order": order, "pinned": kept})]).await?;
        Ok(Value::Array(held(&req).await?.0.iter().map(space_view).collect()))
    });
    // Pins a space (at the end of the pinned ones) or takes its pin away.
    api.add("sharing.pin", |req| async move {
        let Some(on) = req.arg(1).as_bool() else { return Err(bad("Give pin or unpin.")) };
        let found = space(&req, req.arg(0)).await?;
        let all = held(&req).await?.0;
        let mut pinned: Vec<Value> =
            all.iter().filter(|entry| truth(entry.at("pinned")) && entry.at("id") != found.at("id")).map(|entry| entry.at("id").clone()).collect();
        if on {
            pinned.push(found.at("id").clone());
        }
        let order: Vec<Value> = all.iter().map(|entry| entry.at("id").clone()).collect();
        req.handler("link.spaces.arrange", vec![json!({"order": order, "pinned": pinned})]).await?;
        fresh(&req, found.at("id")).await
    });
    // The owner's "Notify me" for a space: "off", "daily" (once a day) or "all" (every change).
    api.add("sharing.notify", |req| async move {
        let found = space(&req, req.arg(0)).await?;
        let mode = one_of(&["off", "daily", "all"], req.arg(1), "A choice")?;
        req.handler("link.spaces.notify", vec![found.at("id").clone(), json!(mode)]).await?;
        fresh(&req, found.at("id")).await
    });
}

/// A link that anyone can open, for a space. The answer is `{ id, name, link, made, new }`: the only
/// call that gives a link, and it gives one only when it makes one.
async fn link(req: Req) -> Result<Value> {
    let found = space(&req, req.arg(0)).await?;
    let o = plain(req.arg(1));
    let make = found.text("access") != Some("link") && !truth(found.at("external"));
    let mut app_access = Map::new();
    app_access.insert("access".into(), found.at("access").clone());
    if let Some(people) = found.at("people").as_array() {
        app_access.insert("grants".into(), json!(people.iter().map(|one| json!({"id": one.at("id"), "can": one.at("can")})).collect::<Vec<_>>()));
    }
    if found.has("teamCan") {
        app_access.insert("teamCan".into(), found.at("teamCan").clone());
    }
    if truth(o.at("off")) && truth(found.at("standalone")) {
        if o.at("agreed") != &json!(true) {
            return Err(needs_yes("Revoking a link"));
        }
        let mut change = app_access.clone();
        change.insert("external".into(), json!(false));
        req.handler("link.spaces.share", vec![found.at("id").clone(), Value::Object(change)]).await?;
        let mut answer = named(&found);
        answer.insert("revoked".into(), json!(true));
        return Ok(Value::Object(answer));
    }
    let another = !make && o.at("new") == &json!(true);
    if !make && !another {
        let mut answer = named(&found);
        answer.insert("link".into(), Value::Null);
        answer.insert("made".into(), json!(false));
        answer.insert("new".into(), json!(false));
        return Ok(Value::Object(answer));
    }
    if o.at("agreed") != &json!(true) {
        return Err(needs_yes(if make { "A link" } else { "A new link" }));
    }
    let made = if make {
        let change = if truth(found.at("standalone")) {
            app_access.insert("external".into(), json!(true));
            Value::Object(app_access)
        } else {
            json!({"access": "link"})
        };
        req.handler("link.spaces.share", vec![found.at("id").clone(), change]).await?
    } else {
        req.handler("link.spaces.newLink", vec![found.at("id").clone()]).await?
    };
    let Some(address) = made.text("link").filter(|address| !address.is_empty()) else {
        return Err(coded("LINK_OFF", "This space has no link now: links are off while the relay is off. Turn it on with `botkins relay on`."));
    };
    let mut answer = named(&found);
    answer.insert("link".into(), json!(address));
    answer.insert("made".into(), json!(make));
    answer.insert("new".into(), json!(another));
    Ok(Value::Object(answer))
}
