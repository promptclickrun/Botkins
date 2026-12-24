//! What the workspace container is told about the team, on the two-container host. Follows
//! desktop/desktop/headless/team-cut.mjs.
//!
//! The team lives in the link container's data: who is on it, each role, who a chat and a space are shared
//! with. The workspace container runs the bots, and a bot's turn for a team member must be held to that
//! member's role there. So the link container tells the workspace a cut of the team, through the socket that
//! already joins them. The rules:
//!
//!  - One way. The link sends, the workspace takes. The workspace never sends team data back.
//!  - The cut holds the team's name, the roles and what each allows, the groups, each member's id, name and
//!    group, each person's name by id, and the people of each chat and each space by id. Nothing else about a
//!    person: no device, no key, no token, no invite, no address. A space's sharing is cut to who may open
//!    it; the key of its public link stays with the link.
//!  - The workspace keeps the cut in memory only. Bots' tools can read and write the workspace's files, so a
//!    copy on disk would be a copy a bot can change.
//!  - Closed when in doubt. The cut has a revision, which is a digest of what it says, and the link names its
//!    revision with every call and every look. A workspace that does not hold that revision drops what it
//!    holds, and so does one that has not heard from the link for a while. With no cut a team member gets the
//!    narrowest limits. A cut that cannot be read is refused whole: none of it is taken.
//!  - The whole cut each time, never a change to it.
//!  - The link stays the judge of what a member may call. The workspace uses the cut only for a turn's limits,
//!    for whom a member may mention, and for reading spaces.

use std::time::Instant;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Error, Map, Result, Value, js, refuse};
use sha2::{Digest, Sha256};

use crate::{
    dynamic::{D, object_from},
    roles::role_limits,
    space_rules::space_can,
    views::{ChatPeople, chat_people, in_chat},
};

/// How long the workspace trusts a cut without hearing its revision from the link again. The link looks every 750 ms.
pub const FRESH_MS: f64 = 15_000.0;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const REFUSED: &str = "The team as this computer's link sent it can't be read. Update both Botkins containers.";

fn text<'a>(value: D<'a>, limit: usize, what: &str) -> Result<&'a str> {
    match value.str() {
        Some(text) if js::len(text) <= limit => Ok(text),
        _ => refuse!("bad {what}"),
    }
}

fn id<'a>(value: D<'a>, what: &str) -> Result<&'a str> {
    match value.str() {
        Some(text) if !text.is_empty() && js::len(text) <= 200 => Ok(text),
        _ => refuse!("bad {what}"),
    }
}

fn list<'a>(value: D<'a>, limit: usize, what: &str) -> Result<&'a [Value]> {
    match value.arr() {
        Some(items) if items.len() <= limit => Ok(items),
        _ => refuse!("bad {what}"),
    }
}

fn record<'a>(value: D<'a>, what: &str) -> Result<&'a Map> {
    match value.obj() {
        Some(fields) => Ok(fields),
        None => refuse!("bad {what}"),
    }
}

/// An object with exactly these keys (the optional ones may be absent). Anything more is not a cut this version knows.
fn only<'a>(value: D<'a>, keys: &[&str], optional: &[&str], what: &str) -> Result<&'a Map> {
    let fields = record(value, what)?;
    for key in fields.keys() {
        if !keys.contains(&key.as_str()) && !optional.contains(&key.as_str()) {
            refuse!("unknown {what} field");
        }
    }
    for key in keys {
        if !fields.contains_key(*key) {
            refuse!("missing {what} field");
        }
    }
    Ok(fields)
}

fn by_id(entries: &mut [Value]) {
    entries.sort_by(|a, b| {
        let (a, b) = (D::of(a).g("id").str().unwrap_or_default(), D::of(b).g("id").str().unwrap_or_default());
        a.encode_utf16().cmp(b.encode_utf16())
    });
}

fn sorted(mut items: Vec<String>) -> Vec<Value> {
    items.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    items.into_iter().map(Value::from).collect()
}

fn sorted_keys(fields: &Map) -> Vec<&String> {
    let mut keys: Vec<&String> = fields.keys().collect();
    keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    keys
}

fn names(value: D, limit: usize, what: &str, item: &str) -> Result<Vec<String>> {
    list(value, limit, what)?.iter().map(|entry| id(D::of(entry), item).map(str::to_owned)).collect()
}

/// A cut in its one written form: only the fields above, each checked, in a fixed order, so that the same team
/// always gives the same text and the same revision. Refuses when `value` is not a cut: an unknown field is
/// refused too, because a newer link may mean something by it.
pub fn normal_cut(value: Option<&Value>) -> Result<Value> {
    let value = D(value);
    let fields = only(value, &["v", "name", "roles", "groups", "members", "people", "chats", "spaces"], &[], "team")?;
    if fields["v"].as_f64() != Some(1.0) {
        refuse!("unknown version");
    }
    let mut roles = Vec::new();
    for role in list(value.g("roles"), 500, "roles")? {
        let role = D::of(role);
        only(role, &["id", "name", "perms", "bots"], &["projects", "pages", "workflows", "isolated"], "role")?;
        let perms = record(role.g("perms"), "perms")?;
        let mut limits = Map::new();
        if let Some(isolated) = role.g("isolated").0 {
            if !isolated.is_boolean() {
                refuse!("bad isolation");
            }
            limits.insert("isolated".into(), isolated.clone());
        }
        for field in ["pages", "workflows"] {
            if let Some(held) = role.g(field).0 {
                let kept = if held.as_str() == Some("all") { held.clone() } else { Value::Array(sorted(names_of(D(Some(held)), 500, field, text)?)) };
                limits.insert(field.into(), kept);
            }
        }
        let mut out = limits;
        out.insert("id".into(), id(role.g("id"), "role id")?.into());
        out.insert("name".into(), text(role.g("name"), 200, "role name")?.into());
        let mut scopes = Vec::new();
        for scope in sorted_keys(perms) {
            let scope_id = id(D(Some(&Value::from(scope.as_str()))), "scope")?.to_owned();
            scopes.push((scope_id, Value::Array(sorted(names(D(perms.get(scope)), 50, "actions", "action")?))));
        }
        out.insert("perms".into(), Value::Object(object_from(scopes)));
        if let Some(projects) = role.g("projects").0 {
            out.insert("projects".into(), Value::Array(sorted(names(D(Some(projects)), 200, "projects", "project id")?)));
        }
        let bots = if role.g("bots").is_str("all") { "all".into() } else { Value::Array(sorted(names(role.g("bots"), 5000, "bots", "bot id")?)) };
        out.insert("bots".into(), bots);
        roles.push(Value::Object(out));
    }
    by_id(&mut roles);

    let mut groups = Vec::new();
    for group in list(value.g("groups"), 500, "groups")? {
        let group = D::of(group);
        only(group, &["id", "name", "roleId"], &[], "group")?;
        groups.push(bk_base::json!({ "id": id(group.g("id"), "group id")?, "name": text(group.g("name"), 200, "group name")?, "roleId": id(group.g("roleId"), "role id")? }));
    }
    by_id(&mut groups);

    let mut members = Vec::new();
    for member in list(value.g("members"), 5000, "members")? {
        let member = D::of(member);
        only(member, &["id", "name", "groupId"], &[], "member")?;
        // No member is called "owner": the rules that read a person's id would take them for the owner.
        if member.g("id").is_str("owner") {
            refuse!("bad member id");
        }
        members.push(bk_base::json!({ "id": id(member.g("id"), "member id")?, "name": text(member.g("name"), 200, "member name")?, "groupId": id(member.g("groupId"), "group id")? }));
    }
    by_id(&mut members);

    let mut people = Vec::new();
    for person in list(value.g("people"), 5001, "people")? {
        let person = D::of(person);
        only(person, &["id", "name"], &[], "person")?;
        people.push(bk_base::json!({ "id": id(person.g("id"), "person id")?, "name": text(person.g("name"), 200, "person name")? }));
    }
    by_id(&mut people);

    let chats_in = record(value.g("chats"), "chats")?;
    let mut chats = Vec::new();
    for chat_id in sorted_keys(chats_in) {
        let key = id(D(Some(&Value::from(chat_id.as_str()))), "chat id")?.to_owned();
        chats.push((key, Value::Array(names(D(chats_in.get(chat_id)), 100, "chat people", "person id")?.into_iter().map(Value::from).collect())));
    }

    let spaces_in = record(value.g("spaces"), "spaces")?;
    let mut spaces = Vec::new();
    for space_id in sorted_keys(spaces_in) {
        let share = D(spaces_in.get(space_id));
        only(share, &["access", "grants", "teamCan"], &[], "space")?;
        let access = share.g("access").str().filter(|access| ["private", "members", "team", "link"].contains(access));
        let team_can = share.g("teamCan").str().filter(|can| ["view", "edit"].contains(can));
        let (Some(access), Some(team_can)) = (access, team_can) else {
            refuse!("bad space");
        };
        let mut grants = Vec::new();
        for grant in list(share.g("grants"), 5001, "grants")? {
            let grant = D::of(grant);
            only(grant, &["id", "can"], &[], "grant")?;
            let Some(can) = grant.g("can").str().filter(|can| ["view", "edit"].contains(can)) else {
                refuse!("bad grant");
            };
            grants.push(bk_base::json!({ "id": id(grant.g("id"), "person id")?, "can": can }));
        }
        spaces.push((
            id(D(Some(&Value::from(space_id.as_str()))), "space id")?.to_owned(),
            bk_base::json!({ "access": access, "grants": grants, "teamCan": team_can }),
        ));
    }
    Ok(bk_base::json!({
        "v": 1,
        "name": text(value.g("name"), 200, "team name")?,
        "roles": roles,
        "groups": groups,
        "members": members,
        "people": people,
        "chats": Value::Object(object_from(chats)),
        "spaces": Value::Object(object_from(spaces)),
    }))
}

fn names_of(value: D, limit: usize, what: &str, check: for<'a> fn(D<'a>, usize, &str) -> Result<&'a str>) -> Result<Vec<String>> {
    list(value, limit, what)?.iter().map(|entry| check(D::of(entry), 512, what).map(str::to_owned)).collect()
}

/// A cut's revision: a digest of its one written form. Two cuts that say the same have the same revision.
pub fn cut_revision(cut: &Value) -> String {
    let digest = Sha256::digest(js::stringify(cut).as_bytes());
    URL_SAFE_NO_PAD.encode(digest)[..32].to_owned()
}

/// A cut with its revision.
#[derive(Clone, Debug, PartialEq)]
pub struct Cut {
    /// The cut document.
    pub cut: Value,
    /// Revision of the cut.
    pub rev: String,
}

/// The `String(value ?? "")` that a name goes through, cut to 200 units.
fn name_of(value: D) -> String {
    if value.nullish() { String::new() } else { js::head(&js::string(value.0.unwrap_or(&Value::Null)), 200).to_owned() }
}

fn or_null(value: D) -> Value {
    value.0.cloned().unwrap_or(Value::Null)
}

/// The link's side: the cut of a team as the link stores it (`LinkHost`'s `store.data.team`), with its
/// revision. `people` are each person's id and name, the owner's among them.
pub fn team_cut(team: Option<&Value>, people: Option<&Value>) -> Result<Cut> {
    let team = D(team);
    let share = |entry: D| {
        let access = entry.g("access").str().filter(|access| ["members", "team", "link"].contains(access)).unwrap_or("private");
        let grants: Vec<Value> = entry
            .g("grants")
            .list()
            .iter()
            .filter(|grant| D::of(grant).g("id").str().is_some_and(|id| !id.is_empty()))
            .map(|grant| bk_base::json!({ "id": or_null(D::of(grant).g("id")), "can": if D::of(grant).g("can").is_str("edit") { "edit" } else { "view" } }))
            .collect();
        bk_base::json!({ "access": access, "grants": grants, "teamCan": if entry.g("teamCan").is_str("edit") { "edit" } else { "view" } })
    };
    let roles: Vec<Value> = team
        .g("roles")
        .list()
        .iter()
        .map(|role| {
            let role = D::of(role);
            let mut out = Map::new();
            out.insert("id".into(), or_null(role.g("id")));
            out.extend(role_limits(Some(role.0.unwrap_or(&Value::Null))));
            if role.g("projects").len().is_some_and(|length| length > 0) {
                out.insert("projects".into(), or_null(role.g("projects")));
            }
            out.insert("name".into(), name_of(role.g("name")).into());
            let perms: Vec<(String, Value)> = role
                .g("perms")
                .entries()
                .into_iter()
                .filter(|(_, actions)| actions.is_array())
                .map(|(scope, actions)| (scope.clone(), actions.clone()))
                .collect();
            out.insert("perms".into(), Value::Object(object_from(perms)));
            out.insert(
                "bots".into(),
                if role.g("bots").is_str("all") {
                    "all".into()
                } else {
                    role.g("bots").arr().map_or_else(|| Value::Array(Vec::new()), |bots| Value::Array(bots.to_vec()))
                },
            );
            Value::Object(out)
        })
        .collect();
    let groups: Vec<Value> = team.g("groups").list().iter().map(|group| bk_base::json!({ "id": or_null(D::of(group).g("id")), "name": name_of(D::of(group).g("name")), "roleId": or_null(D::of(group).g("roleId")) })).collect();
    let members: Vec<Value> = team.g("members").list().iter().map(|member| bk_base::json!({ "id": or_null(D::of(member).g("id")), "name": name_of(D::of(member).g("name")), "groupId": or_null(D::of(member).g("groupId")) })).collect();
    let people: Vec<Value> =
        D(people).list().iter().map(|person| bk_base::json!({ "id": or_null(D::of(person).g("id")), "name": name_of(D::of(person).g("name")) })).collect();
    let chats: Vec<(String, Value)> = team
        .g("chats")
        .entries()
        .into_iter()
        .filter(|(_, invited)| invited.is_array())
        .map(|(chat_id, invited)| {
            (
                chat_id.clone(),
                Value::Array(invited.as_array().map_or_else(Vec::new, |invited| {
                    invited.iter().filter(|person| person.as_str().is_some_and(|person| !person.is_empty())).cloned().collect()
                })),
            )
        })
        .collect();
    let spaces: Vec<(String, Value)> = team.g("spaces").entries().into_iter().map(|(space_id, entry)| (space_id.clone(), share(D::of(entry)))).collect();
    let name = if let Some(name) = team.g("name").str() { Value::from(js::head(name, 200)) } else { "".into() };
    let cut = normal_cut(Some(&bk_base::json!({
        "v": 1,
        "name": name,
        "roles": roles,
        "groups": groups,
        "members": members,
        "people": people,
        "chats": Value::Object(object_from(chats)),
        "spaces": Value::Object(object_from(spaces)),
    })))?;
    let rev = cut_revision(&cut);
    Ok(Cut { cut, rev })
}

/// Called when the held team's access decisions change, with the team before (none the first time) and after.
pub type AccessWatcher = Box<dyn FnMut(Option<&Value>, &Value) + Send>;

/// The workspace's side: the cut it was last told, in memory only. `take` is the link sending one. `heard` is
/// the link naming the revision it has now, with a call or a look. `current` is the cut to use now, or nothing:
/// closed when in doubt.
pub struct HeldCut {
    now: Box<dyn Fn() -> f64 + Send + Sync>,
    fresh_for: f64,
    cut: Option<Value>,
    rev: Option<String>,
    heard_at: f64,
    last_accepted: Option<Value>,
    /// Told when a cut is taken: the last one taken before it, and the new one.
    pub on_access_change: Option<AccessWatcher>,
}

impl Default for HeldCut {
    fn default() -> Self {
        let start = Instant::now();
        Self::with_clock(Box::new(move || start.elapsed().as_secs_f64() * 1000.0), FRESH_MS)
    }
}

impl HeldCut {
    /// A held cut that reads time from `now` (milliseconds, only going forward: setting the computer's clock
    /// back must not keep a cut in use) and trusts a cut for `fresh_for` milliseconds.
    pub fn with_clock(now: Box<dyn Fn() -> f64 + Send + Sync>, fresh_for: f64) -> Self {
        Self { now, fresh_for, cut: None, rev: None, heard_at: 0.0, last_accepted: None, on_access_change: None }
    }

    /// Takes a whole cut, or refuses it whole. What was held before goes either way: the link has moved on from it.
    pub fn take(&mut self, value: Option<&Value>, rev: Option<&Value>) -> Result<String> {
        let before = self.last_accepted.clone();
        self.cut = None;
        self.rev = None;
        let taken = (|| {
            let rev = rev.and_then(Value::as_str).filter(|rev| !rev.is_empty())?;
            if js::len(&js::stringify(value.unwrap_or(&Value::Null))) > MAX_BYTES {
                return None;
            }
            let cut = normal_cut(value).ok()?;
            (cut_revision(&cut) == rev).then(|| (cut, rev.to_owned()))
        })();
        let Some((cut, rev)) = taken else {
            return Err(Error::new(REFUSED));
        };
        self.heard_at = (self.now)();
        self.cut = Some(cut.clone());
        self.rev = Some(rev.clone());
        self.last_accepted = Some(cut.clone());
        if let Some(told) = self.on_access_change.as_mut() {
            told(before.as_ref(), &cut);
        }
        Ok(rev)
    }

    /// The link's revision now. Another one than is held means what is held is old: it is dropped. Answers
    /// the revision held, if any.
    pub fn heard(&mut self, rev: Option<&Value>) -> Option<&str> {
        match (&self.rev, rev.and_then(Value::as_str)) {
            (Some(held), Some(heard)) if held == heard => self.heard_at = (self.now)(),
            _ => {
                self.cut = None;
                self.rev = None;
            }
        }
        self.rev.as_deref()
    }

    /// The cut, while the link has confirmed it lately. Otherwise nothing, and a member gets the narrowest limits.
    pub fn current(&self) -> Option<&Value> {
        self.cut.as_ref().filter(|_| (self.now)() - self.heard_at <= self.fresh_for)
    }
}

/// What the workspace asks about the team, answered from the cut it holds (`chat_of` is the workspace's own
/// chat). These are the link's own rules, on the link's own shape. With no cut a chat has its creator only,
/// and only the owner opens a space: a member gets nothing more.
pub struct CutTeam<'a> {
    /// The cut that is held.
    pub held: &'a HeldCut,
    /// Finds a chat by id.
    pub chat_of: &'a dyn Fn(&str) -> Option<Value>,
}

impl CutTeam<'_> {
    /// The team as the cut says it.
    pub fn team(&self) -> Option<&Value> {
        self.held.current()
    }

    /// A chat's people, or nothing without a cut.
    pub fn people(&self, chat_id: &str) -> Option<ChatPeople> {
        let cut = self.held.current()?;
        let chat = (self.chat_of)(chat_id).unwrap_or_else(|| bk_base::json!({ "id": chat_id }));
        Some(chat_people(cut, &chat))
    }

    /// Whether the owner is in a chat, or nothing without a cut or a chat.
    pub fn notifies_owner(&self, chat_id: &str) -> Option<bool> {
        let cut = self.held.current()?;
        let chat = (self.chat_of)(chat_id)?;
        Some(in_chat(cut, &chat, "owner"))
    }

    /// What a person may do with a space: "own", "edit", "view", or nothing.
    pub fn space_can(&self, space: Option<&Value>, person: &str) -> Option<&'static str> {
        let Some(cut) = self.held.current() else {
            return (person == "owner").then_some("own");
        };
        // A member who is no longer on the team opens nothing, also what they made.
        if person != "owner" && !D::of(cut).g("members").list().iter().any(|member| D::of(member).g("id").is_str(person)) {
            return None;
        }
        space_can(cut, space, person, false)
    }
}
