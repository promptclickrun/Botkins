//! What the link keeps of the app's spaces: how each is shared, each person's own list, and who is looking now.
//!
//! Follows mobile/link-host/spaces.mjs ("spaces-v1"). A space's content is the app's. The rules are in
//! [`crate::space_rules`]. Every call takes the person first: "owner", or a member's id.
//!
//! The JavaScript keeps its callbacks in the object. Here a [`SpacesHost`] is passed to each call, so one
//! host can serve this, [`crate::space_links`] and [`crate::space_alerts`]. Times come from
//! [`bk_base::now_ms`]. The timer that forgets who stopped looking is the wirer's: see [`Spaces::sweep`].

use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Map, Result, Value, js, now_ms, random_bytes, refuse};
use regex::Regex;
use sha2::{Digest, Sha256};
use url::Url;

use crate::{
    dynamic::{D, INHERITED_NAMES, number_or_zero, object_from, spread, string_of, unique},
    roles::{has_action, role_of_member},
    space_links::retired_copy,
    space_rules::{SPACE_ACCESS, SPACE_LIMITS, SpaceContext, maker_of, share_entry, space_can, space_news, space_share, space_view, spaces_view_of},
    views::OWNER,
};

const GONE: &str = "This space no longer exists.";
/// A person who looked this long ago is no longer looking.
pub const HERE_MS: i64 = 75_000;
const NOTIFY: [&str; 3] = ["off", "daily", "all"];
/// At most this many single items a person opened are remembered; the oldest go first.
const SEEN_ITEMS: usize = 400;
const COPIES: usize = 500;

static PIN_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_:~-]{1,220}$").expect("the pattern is valid"));

/// A link's id: it belongs to the host's relay key and a salt, so nobody else can ever put a copy under it.
pub fn share_id_of(relay_public_key: Option<&str>, salt: &str) -> String {
    let text = format!("botkins-space-id-v1:{}:{salt}", relay_public_key.unwrap_or("undefined"));
    URL_SAFE_NO_PAD.encode(&Sha256::digest(text.as_bytes())[..16])
}

/// The relay in use, for links.
#[derive(Clone, Debug, Default)]
pub struct Relay {
    /// Whether the relay applies now.
    pub on: bool,
    /// Its address.
    pub base: String,
    /// The host's relay public key, when it has one.
    pub public_key: Option<String>,
}

/// What this module needs from the host it runs in.
pub trait SpacesHost {
    /// The app's spaces (each `SpaceRecord & { items }`), or nothing when the app has none.
    fn records(&self) -> Option<Vec<Value>>;
    /// The team as stored.
    fn team(&self) -> Value;
    /// Saves the team and tells every device.
    fn set_team(&mut self, team: Value);
    /// Person id → name.
    fn names(&self) -> HashMap<String, String>;
    /// The relay in use.
    fn relay(&self) -> Relay;
    /// Parts changed without the team changing (who is here).
    fn changed(&mut self);
    /// This computer's id, for a pin that names it.
    fn server_id(&self) -> Option<String> {
        None
    }
    /// A link's copy that is being taken back: the spaces whose sheet says "Taking the link back…".
    fn leaving(&self) -> HashSet<String> {
        HashSet::new()
    }
    /// A space's sharing changed: the publisher should look again ([`crate::space_links::SpaceLinks::sync`]).
    fn on_share(&mut self, _space_id: &str) {}
    /// The app makes a person's four built-in spaces. Fails when it can't.
    fn ensure(&mut self, person: &str) -> impl Future<Output = Result<()>> + Send;
    /// A member was removed: the app drops `createdBy` from what they made and pauses their routines. Fire and forget.
    fn release(&mut self, _member_id: &str) {}
    /// Whether the app has an `ensure` at all.
    fn has_ensure(&self) -> bool {
        true
    }
}

/// Where a person is looking.
#[derive(Clone, Debug, PartialEq)]
struct Looking {
    person: String,
    space_id: String,
    panel_id: Option<String>,
    at: i64,
}

/// The state this module keeps in memory.
#[derive(Debug)]
pub struct Spaces {
    looking: Vec<Looking>,
    ensured: HashSet<String>,
    sweep: Option<i64>,
    /// Links are made without a relay (the demo computer): nothing is published.
    pub demo_links: bool,
    random: fn(usize) -> Vec<u8>,
}

impl Default for Spaces {
    fn default() -> Self {
        Self::new(false)
    }
}

fn system_random(length: usize) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(length);
    while bytes.len() < length {
        bytes.extend(random_bytes::<32>());
    }
    bytes.truncate(length);
    bytes
}

impl Spaces {
    /// A fresh state. `demo_links` makes links without a relay.
    pub fn new(demo_links: bool) -> Self {
        Self { looking: Vec::new(), ensured: HashSet::new(), sweep: None, demo_links, random: system_random }
    }

    /// For tests: where random bytes come from.
    pub fn with_random(mut self, random: fn(usize) -> Vec<u8>) -> Self {
        self.random = random;
        self
    }

    /// Whether the app has spaces at all. Without them nothing here applies.
    pub fn on<H: SpacesHost>(&self, host: &H) -> bool {
        host.records().is_some()
    }

    fn record<H: SpacesHost>(&self, host: &H, id: &str) -> Option<Value> {
        host.records()?.into_iter().find(|space| D::of(space).g("id").is_str(id))
    }

    fn role<H: SpacesHost>(&self, host: &H, person: &str) -> Option<Value> {
        if person == OWNER { None } else { role_of_member(&host.team(), person).cloned() }
    }

    /// A link's address, or nothing while links are off (the relay is off).
    pub fn link_of<H: SpacesHost>(&self, host: &H, share: &Value) -> Option<String> {
        link_for(&host.relay(), self.demo_links, share)
    }

    fn with_context<H: SpacesHost, R>(&self, host: &H, person: &str, part_only: bool, work: impl FnOnce(&SpaceContext, &[Value], &Value) -> R) -> R {
        let role = self.role(host, person);
        let names = host.names();
        let here = self.here();
        let leaving = host.leaving();
        let server = host.server_id();
        let relay = host.relay();
        let demo = self.demo_links;
        let link = move |share: &Value| link_for(&relay, demo, share);
        let context = SpaceContext {
            role: role.as_ref(),
            names: Some(&names),
            here: Some(&here),
            link_of: Some(&link),
            leaving: Some(&leaving),
            part_only,
            server_id: server.as_deref(),
        };
        let team = host.team();
        let records = host.records().unwrap_or_default();
        work(&context, &records, &team)
    }

    /// The `spaces` part for one person: `SpaceSummary[]`. `part_only` leaves out what an owner with Admin mode off is not part of.
    pub fn for_person<H: SpacesHost>(&self, host: &H, person: &str, part_only: bool) -> Vec<Value> {
        if !self.on(host) {
            return Vec::new();
        }
        self.with_context(host, person, part_only, |context, records, team| space_view(team, records, person, context))
    }

    /// For the once-a-day alert: what changed in each space a person can open, since `since`.
    pub fn news<H: SpacesHost>(&self, host: &H, person: &str, since: f64) -> Vec<(Value, Vec<Value>)> {
        self.with_context(host, person, false, |context, records, team| space_news(team, records, person, context, since))
    }

    /// What a person may do with a space, by its id.
    pub fn can<H: SpacesHost>(&self, host: &H, space_id: &str, person: &str) -> Option<&'static str> {
        let record = self.record(host, space_id);
        space_can(&host.team(), record.as_ref(), person, false)
    }

    /// The space, for someone who owns it; else it fails as the link's own check does.
    fn owned<H: SpacesHost>(&self, host: &H, person: &str, id: &str) -> Result<Value> {
        let space = self.record(host, id);
        match space_can(&host.team(), space.as_ref(), person, false) {
            None => refuse!("{GONE}"),
            Some("own") => Ok(space.unwrap_or(Value::Null)),
            Some(_) => refuse!("Only the person who made this space can do that."),
        }
    }

    fn save_entry<H: SpacesHost>(&self, host: &mut H, id: &str, entry: Option<Value>, more: Map) {
        let mut team = host.team();
        let mut spaces = spread(D::of(&team).g("spaces"));
        match entry {
            Some(entry) => {
                spaces.insert(id.to_owned(), entry);
            }
            None => {
                spaces.shift_remove(id);
            }
        }
        let spaces = object_from(spaces);
        if let Some(fields) = team.as_object_mut() {
            fields.insert("spaces".into(), Value::Object(spaces));
            for (key, value) in more {
                fields.insert(key, value);
            }
        }
        host.set_team(team);
    }

    fn new_share<H: SpacesHost>(&self, host: &H) -> Value {
        let salt = URL_SAFE_NO_PAD.encode((self.random)(16));
        let relay = host.relay();
        let mut out = Map::new();
        out.insert("id".into(), share_id_of(relay.public_key.as_deref(), &salt).into());
        out.insert("salt".into(), salt.into());
        out.insert("key".into(), URL_SAFE_NO_PAD.encode((self.random)(32)).into());
        out.insert("createdAt".into(), now_ms().into());
        Value::Object(out)
    }

    /// A link's copy that has to leave the relay: kept until the relay says it is gone.
    fn retired<H: SpacesHost>(&self, host: &H, team: &Value, share: Option<&Value>, space_id: Option<&str>) -> Value {
        let copies = D::of(team).g("spaceCopies").list();
        match share {
            Some(share) => {
                let mut all = copies.to_vec();
                all.push(retired_copy(space_id, share, &host.relay().base));
                let from = all.len().saturating_sub(COPIES);
                Value::Array(all.split_off(from))
            }
            None => Value::Array(copies.to_vec()),
        }
    }

    /// Copies team permissions once, never the source page's public URL or its publication keys.
    pub fn inherit<H: SpacesHost>(&self, host: &mut H, source: &str, id: &str) {
        if id.is_empty() || source == id {
            return;
        }
        let before = space_share(&host.team(), source);
        if before.access == "private" {
            return;
        }
        let access = if before.access == "link" { "team" } else { before.access };
        let mut entry = Map::new();
        entry.insert("access".into(), access.into());
        entry.insert("teamCan".into(), before.team_can.into());
        entry.insert("grants".into(), share_entry(&before).get("grants").cloned().unwrap_or_default());
        self.save_entry(host, id, Some(Value::Object(entry)), Map::new());
    }

    /// Changes who a space is shared with. Answers `{ link }` when it is shared by link, else `{}`.
    pub fn share<H: SpacesHost>(&self, host: &mut H, person: &str, id: &str, input: &Value) -> Result<Value> {
        let space = self.owned(host, person, id)?;
        let (space, input) = (D::of(&space), D::of(input));
        let team = host.team();
        let maker = maker_of(space.0.unwrap_or(&Value::Null));
        let standalone = space.g("standalone").truthy();
        if input.g("external").defined() && (!standalone || !matches!(input.g("external").0, Some(Value::Bool(_)))) {
            refuse!("Open the app in Spaces to share it separately.");
        }
        let before = space_share(&team, id);
        // A link toggle must not replay a stale list of Team grants from a different device.
        let link_only = standalone && (input.g("external").defined() || input.g("access").is_str("link"));
        let access = if link_only { Value::from(before.access) } else { input.g("access").0.cloned().unwrap_or(Value::Null) };
        let Some(access) = SPACE_ACCESS.iter().copied().find(|one| access.as_str() == Some(one)) else {
            refuse!("Choose who can open this space.");
        };
        let mut grants: Vec<Value> =
            if link_only { share_entry(&before).get("grants").and_then(Value::as_array).cloned().unwrap_or_default() } else { Vec::new() };
        if !link_only && access == "members" {
            let people = host.names();
            let mut seen: HashSet<String> = HashSet::new();
            let wanted = input.g("grants");
            for grant in if wanted.arr().is_some() { wanted.list() } else { &[] } {
                let grant = D::of(grant);
                let Some(grant_id) = grant.g("id").str() else { continue };
                if seen.contains(grant_id) || maker.as_str() == Some(grant_id) {
                    continue;
                }
                if !people.contains_key(grant_id) {
                    refuse!("That person is no longer on the team.");
                }
                // A grant never widens a role: a member whose role can't see spaces can't be picked.
                if grant_id != OWNER {
                    let role = self.role(host, grant_id);
                    let perms = role.as_ref().and_then(|role| role.get("perms")).unwrap_or(&Value::Null);
                    if !has_action(perms, "today", "view") {
                        refuse!("That person's role can't open spaces. Change their role in Team settings first.");
                    }
                }
                seen.insert(grant_id.to_owned());
                grants.push(bk_base::json!({ "id": grant_id, "can": if grant.g("can").is_str("edit") { "edit" } else { "view" } }));
            }
            if grants.len() > SPACE_LIMITS.1 {
                refuse!("A space can be shared with up to {} people. Share it with all members instead.", SPACE_LIMITS.1);
            }
        }
        // A link shows a copy that nobody can change; members who open the space itself keep what they could do.
        let team_can = if link_only {
            before.team_can
        } else if access == "team" || access == "link" {
            if input.g("teamCan").is_str("edit") {
                "edit"
            } else if input.g("teamCan").is_str("view") {
                "view"
            } else {
                before.team_can
            }
        } else {
            "view"
        };
        let by_link = if standalone {
            let external = input.g("external");
            if external.nullish() { input.g("access").is_str("link") || before.share.is_some() } else { external.truthy() }
        } else {
            access == "link"
        };
        let mut share = None;
        if by_link {
            let relay = host.relay();
            if before.share.is_none() && !relay.on && !self.demo_links {
                refuse!("Turn on the relay on your computer to share by link.");
            }
            share = Some(before.share.clone().unwrap_or_else(|| self.new_share(host)));
        }
        let entry = if access == "private" && share.is_none() {
            None
        } else {
            let mut entry = Map::new();
            entry.insert("access".into(), access.into());
            entry.insert("grants".into(), Value::Array(grants));
            entry.insert("teamCan".into(), team_can.into());
            if let Some(share) = &share {
                entry.insert("share".into(), share.clone());
                if standalone {
                    entry.insert("external".into(), true.into());
                }
            }
            Some(Value::Object(entry))
        };
        // Going back to a narrower level takes the link's copy off the relay.
        let copies = if share.is_some() {
            Value::Array(D::of(&team).g("spaceCopies").list().to_vec())
        } else {
            self.retired(host, &team, before.share.as_ref(), Some(id))
        };
        let mut more = Map::new();
        more.insert("spaceCopies".into(), copies);
        self.save_entry(host, id, entry, more);
        host.on_share(id);
        let mut out = Map::new();
        if let Some(share) = &share {
            out.insert("link".into(), self.link_of(host, share).map_or(Value::Null, Value::from));
        }
        Ok(Value::Object(out))
    }

    /// A fresh link for a space that is shared by link. The old copy leaves the relay.
    pub fn new_link<H: SpacesHost>(&self, host: &mut H, person: &str, id: &str) -> Result<Value> {
        let space = self.owned(host, person, id)?;
        let team = host.team();
        let before = space_share(&team, id);
        let Some(old) = before.share.clone() else {
            refuse!("This space isn't shared by link.");
        };
        if !host.relay().on && !self.demo_links {
            refuse!("Turn on the relay on your computer to share by link.");
        }
        let share = self.new_share(host);
        let mut entry = share_entry(&before).as_object().cloned().unwrap_or_default();
        entry.insert("share".into(), share.clone());
        if D::of(&space).g("standalone").truthy() {
            entry.insert("external".into(), true.into());
        }
        let mut more = Map::new();
        more.insert("spaceCopies".into(), self.retired(host, &team, Some(&old), Some(id)));
        self.save_entry(host, id, Some(Value::Object(entry)), more);
        host.on_share(id);
        Ok(bk_base::json!({ "link": self.link_of(host, &share) }))
    }

    /// A space was deleted: its sharing goes, and its link's copy leaves the relay.
    pub fn removed<H: SpacesHost>(&self, host: &mut H, id: &str) {
        let team = host.team();
        if !D::of(&team).g("spaces").has_own_key(id) {
            return;
        }
        // The space is gone, so the copy is of none: nothing shows "Taking the link back…" for it.
        let mut more = Map::new();
        more.insert("spaceCopies".into(), self.retired(host, &team, space_share(&team, id).share.as_ref(), None));
        self.save_entry(host, id, None, more);
        host.on_share(id);
    }

    /// Owner only: whether members may share by link. Answers what was set.
    pub fn set_link_sharing<H: SpacesHost>(&self, host: &mut H, on: &Value) -> bool {
        let on = on == &Value::Bool(true);
        let mut team = host.team();
        if let Some(fields) = team.as_object_mut() {
            fields.insert("linkSharing".into(), on.into());
        }
        host.set_team(team);
        on
    }

    // ── Each person's own view of the list ──

    fn save_view<H: SpacesHost>(&self, host: &mut H, person: &str, patch: Map) {
        let mut team = host.team();
        let held = D::of(&team).g("views").by(D::of(&Value::from(person))).0.cloned();
        let mut mine = spread(D(held.as_ref()));
        let mut spaces = spaces_view_of(&team, person).to_value().as_object().cloned().unwrap_or_default();
        for (key, value) in patch {
            spaces.insert(key, value);
        }
        // A person who never pinned anything keeps the starting row until they do.
        for key in ["pinned", "pinOrder"] {
            if spaces.get(key) == Some(&Value::Null) {
                spaces.shift_remove(key);
            }
        }
        mine.insert("spaces".into(), Value::Object(spaces));
        let mut views = spread(D::of(&team).g("views"));
        views.insert(person.to_owned(), Value::Object(mine));
        if let Some(fields) = team.as_object_mut() {
            fields.insert("views".into(), Value::Object(object_from(views)));
        }
        host.set_team(team);
    }

    /// The caller's own order and pins (and the canonical cross-host `pinOrder` for unified setups). Ids they cannot open are dropped.
    pub fn arrange<H: SpacesHost>(&self, host: &mut H, person: &str, input: &Value) {
        let input = D::of(input);
        let opens = |list: D| -> Vec<Value> {
            let strings: Vec<Value> = list.list().iter().filter(|id| id.is_string()).cloned().collect();
            unique(&strings).into_iter().filter(|id| id.as_str().is_some_and(|id| self.can(host, id, person).is_some())).take(2 * SPACE_LIMITS.0).collect()
        };
        let mut patch = Map::new();
        patch.insert("order".into(), Value::Array(opens(input.g("order"))));
        patch.insert("pinned".into(), Value::Array(opens(input.g("pinned"))));
        if input.g("pinOrder").arr().is_some() {
            let keys: Vec<Value> = input.g("pinOrder").list().iter().filter(|key| key.as_str().is_some_and(|key| PIN_KEY.is_match(key))).cloned().collect();
            patch.insert("pinOrder".into(), Value::Array(unique(&keys).into_iter().take(4 * SPACE_LIMITS.0).collect()));
        } else if input.g("pinOrder").0 == Some(&Value::Null) {
            patch.insert("pinOrder".into(), Value::Null);
        }
        self.save_view(host, person, patch);
    }

    /// The caller has seen this space now, or with `item_id` only that panel or card of it. Seeing the
    /// whole space forgets its items' own marks, which it covers.
    pub fn seen<H: SpacesHost>(&self, host: &mut H, person: &str, id: &str, item_id: Option<&Value>) -> Result<()> {
        if self.can(host, id, person).is_none() {
            refuse!("{GONE}");
        }
        let view = spaces_view_of(&host.team(), person);
        let now = now_ms();
        let items: Vec<Value> = D(self.record(host, id).as_ref())
            .g("items")
            .list()
            .iter()
            .filter_map(|item| D::of(item).g("id").0.filter(|one| one.is_string()).cloned())
            .collect();
        if let Some(item_id) = item_id.filter(|item| !item.is_null()) {
            let Some(item) = item_id.as_str().filter(|_| items.contains(item_id)) else { return Ok(()) };
            // The newest marks are kept: a person's marks never grow past what a few spaces hold.
            let mut held = view.seen_items;
            held.insert(item.to_owned(), now.into());
            let mut entries: Vec<(String, Value)> = object_from(held).into_iter().collect();
            entries.sort_by(|a, b| number_or_zero(D::of(&b.1)).total_cmp(&number_or_zero(D::of(&a.1))));
            entries.truncate(SEEN_ITEMS);
            let mut patch = Map::new();
            patch.insert("seenItems".into(), Value::Object(object_from(entries)));
            self.save_view(host, person, patch);
            return Ok(());
        }
        let kept = view.seen_items.into_iter().filter(|(one, _)| !items.iter().any(|item| item.as_str() == Some(one)));
        let mut seen = view.seen;
        seen.insert(id.to_owned(), now.into());
        let mut patch = Map::new();
        patch.insert("seen".into(), Value::Object(object_from(seen)));
        patch.insert("seenItems".into(), Value::Object(kept.collect()));
        self.save_view(host, person, patch);
        Ok(())
    }

    /// Sets "Notify me" for one space: "off", "daily" or "all".
    pub fn notify<H: SpacesHost>(&self, host: &mut H, person: &str, id: &str, mode: &Value) -> Result<()> {
        if self.can(host, id, person).is_none() {
            refuse!("{GONE}");
        }
        if !NOTIFY.iter().any(|one| mode.as_str() == Some(one)) {
            refuse!("Choose Off, Once a day or Every change.");
        }
        let mut notify = spaces_view_of(&host.team(), person).notify;
        notify.insert(id.to_owned(), mode.clone());
        let mut patch = Map::new();
        patch.insert("notify".into(), Value::Object(object_from(notify)));
        self.save_view(host, person, patch);
        Ok(())
    }

    // ── Who is looking now (kept in memory only) ──

    /// The caller is looking at this space (and this panel) now, or at none (`id` is nothing).
    /// Forgotten after 75 seconds of silence: arm the timer [`Spaces::sweep`] asks for.
    pub fn looking_at<H: SpacesHost>(&mut self, host: &mut H, person: &str, id: Option<&str>, panel_id: Option<&Value>) -> Result<()> {
        let Some(id) = id else {
            if let Some(place) = self.looking.iter().position(|entry| entry.person == person) {
                self.looking.remove(place);
                host.changed();
            }
            return Ok(());
        };
        let before = self.looking.iter().find(|entry| entry.person == person).cloned();
        if self.can(host, id, person).is_none() {
            refuse!("{GONE}");
        }
        let panel = panel_id.and_then(Value::as_str).filter(|panel| js::len(panel) <= 200).map(str::to_owned);
        let entry = Looking { person: person.to_owned(), space_id: id.to_owned(), panel_id: panel.clone(), at: now_ms() };
        match self.looking.iter_mut().find(|one| one.person == person) {
            Some(held) => *held = entry,
            None => self.looking.push(entry),
        }
        if before.as_ref().map(|entry| (&entry.space_id, &entry.panel_id)) != Some((&id.to_owned(), &panel)) {
            host.changed();
        }
        self.sweep = Some(HERE_MS + 1000);
        Ok(())
    }

    /// Forgets those who stopped looking. Call it when the timer of [`Spaces::sweep`] fires.
    pub fn forget<H: SpacesHost>(&mut self, host: &mut H) {
        let now = now_ms();
        let before = self.looking.len();
        self.looking.retain(|entry| now - entry.at <= HERE_MS);
        if self.looking.len() != before {
            host.changed();
        }
        if !self.looking.is_empty() {
            self.sweep = Some(HERE_MS / 2);
        }
    }

    /// When to call [`Spaces::forget`]: in this many milliseconds, replacing any timer set before. Answers once for each request.
    pub fn sweep(&mut self) -> Option<i64> {
        self.sweep.take()
    }

    /// Space id → the people looking at it now, each `{ id, panelId? }`.
    pub fn here(&self) -> HashMap<String, Vec<Value>> {
        let now = now_ms();
        let mut by_space: HashMap<String, Vec<Value>> = HashMap::new();
        for entry in &self.looking {
            if now - entry.at > HERE_MS {
                continue;
            }
            let mut one = Map::new();
            one.insert("id".into(), entry.person.as_str().into());
            if let Some(panel) = entry.panel_id.as_ref().filter(|panel| !panel.is_empty()) {
                one.insert("panelId".into(), panel.as_str().into());
            }
            by_space.entry(entry.space_id.clone()).or_default().push(Value::Object(one));
        }
        by_space
    }

    // ── The app's half, host-side ──

    /// A person's four built-in spaces, asked of the app the first time their device is sent parts. Safe to repeat.
    pub async fn ensure<H: SpacesHost>(&mut self, host: &mut H, person: &str) {
        if self.ensured.contains(person) || !host.has_ensure() || !self.on(host) {
            return;
        }
        if person != OWNER {
            let role = self.role(host, person);
            let perms = role.as_ref().and_then(|role| role.get("perms")).unwrap_or(&Value::Null);
            if !has_action(perms, "today", "view") {
                return;
            }
        }
        self.ensured.insert(person.to_owned());
        if host.ensure(person).await.is_err() {
            self.ensured.remove(person);
        }
    }

    /// The first time an app with spaces is seen: the owner's four built-in spaces are shared with all
    /// members when the team has one, so no member loses what their role shows them now.
    pub fn move_once<H: SpacesHost>(&self, host: &mut H) {
        let mut team = host.team();
        if D::of(&team).g("spacesMoved").truthy() {
            return;
        }
        let Some(records) = host.records() else { return };
        let mut spaces = spread(D::of(&team).g("spaces"));
        if D::of(&team).g("members").has_len() {
            for space in &records {
                let space = D::of(space);
                let held = space.g("id").0.map(js::string).unwrap_or_else(|| "undefined".to_owned());
                // `spaces[id]` also finds the names every object has.
                let taken = match spaces.get(&held) {
                    Some(entry) => D::of(entry).truthy(),
                    None => INHERITED_NAMES.contains(&held.as_str()),
                };
                if space.g("builtin").truthy() && maker_of(space.0.unwrap_or(&Value::Null)).as_str() == Some(OWNER) && !taken {
                    spaces.insert(held, bk_base::json!({ "access": "team", "grants": [], "teamCan": "edit" }));
                }
            }
        }
        if let Some(fields) = team.as_object_mut() {
            fields.insert("spaces".into(), Value::Object(object_from(spaces)));
            fields.insert("spacesMoved".into(), true.into());
        }
        host.set_team(team);
    }

    /// A member was removed: the team without their grants and without the sharing of the spaces they
    /// made (those pass to the owner and become private), their link copies queued to leave the relay.
    pub fn without_member<H: SpacesHost>(&mut self, host: &mut H, team: &Value, member_id: &str) -> Value {
        let mine: HashSet<String> = host
            .records()
            .unwrap_or_default()
            .iter()
            .filter(|space| D::of(space).g("createdBy").is_str(member_id))
            .filter_map(|space| D::of(space).g("id").str().map(str::to_owned))
            .collect();
        let mut copies: Vec<Value> = D::of(team).g("spaceCopies").list().to_vec();
        let mut spaces = Map::new();
        let base = host.relay().base;
        for (id, entry) in D::of(team).g("spaces").entries() {
            if mine.contains(id) {
                if D::of(entry).g("share").truthy() {
                    copies.push(retired_copy(Some(id), D::of(entry).g("share").0.unwrap_or(&Value::Null), &base));
                }
                continue;
            }
            let kept = if D::of(entry).g("grants").arr().is_some() {
                let mut kept = spread(D::of(entry));
                let grants: Vec<Value> = D::of(entry).g("grants").list().iter().filter(|grant| !D::of(grant).g("id").is_str(member_id)).cloned().collect();
                kept.insert("grants".into(), Value::Array(grants));
                Value::Object(kept)
            } else {
                entry.clone()
            };
            spaces.insert(id.clone(), kept);
        }
        self.looking.retain(|entry| entry.person != member_id);
        self.ensured.remove(member_id);
        host.release(member_id);
        let mut out = team.as_object().cloned().unwrap_or_default();
        out.insert("spaces".into(), Value::Object(object_from(spaces)));
        out.insert("spaceCopies".into(), Value::Array(copies));
        Value::Object(out)
    }
}

/// A link's address, or nothing while links are off.
fn link_for(relay: &Relay, demo: bool, share: &Value) -> Option<String> {
    if !relay.on && !demo {
        return None;
    }
    let origin = Url::parse(&relay.base).map_or_else(|_| "https://relay.botkins.app".to_owned(), |url| url.origin().ascii_serialization());
    let origin = match origin.strip_prefix("ws") {
        Some(rest) => format!("http{rest}"),
        None => origin,
    };
    let share = D::of(share);
    Some(format!("{origin}/s/{}#k={}", string_of(share.g("id")), string_of(share.g("key"))))
}
