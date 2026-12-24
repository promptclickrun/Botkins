//! A space shared by link: a sealed copy of it on the relay, kept fresh, and taken back.
//!
//! Follows mobile/link-host/space-links.mjs ("spaces-v1"). The relay cannot read a copy: it is sealed with
//! the key in the link's fragment, which only people with the link have.
//!
//! Everything is worked out again from what is saved (`team.spaces`, `team.spaceCopies`), so [`SpaceLinks::sync`]
//! is safe to call whenever anything may have changed, and after a restart. The JavaScript arms a timer
//! itself. Here [`SpaceLinks::sync`] and [`SpaceLinks::run`] answer when to call [`SpaceLinks::run`] next, in
//! milliseconds, and the wirer waits that long. Network and the app's copy of a space come from a [`LinksHost`].

use std::{collections::HashMap, io::Write};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Error, Map, Result, Value, js, json::number, now_ms, random_bytes, refuse};
use flate2::{Compression, write::GzEncoder};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use sha2::{Digest, Sha256};

use crate::{
    dynamic::{D, number_or_zero, spread, strict_equals, string_of},
    relay_key::{RelayKey, room_of},
};

/// How long things take.
#[derive(Clone, Debug)]
pub struct Timing {
    /// A copy ends by itself this long after it was last put, so a host that is gone leaves nothing behind.
    pub life: i64,
    /// A copy is put again this long after the last time, changed or not.
    pub again: i64,
    /// A changed space is put again this long after its last copy at the earliest.
    pub gap: i64,
    /// The largest sealed copy the relay takes.
    pub max: usize,
    /// A request to the relay is given up after this long.
    pub timeout: i64,
    /// How long to wait before the next try of something the relay did not take. The last gap repeats.
    pub retry: Vec<i64>,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            life: 7 * 24 * 60 * 60 * 1000,
            again: 24 * 60 * 60 * 1000,
            gap: 20_000,
            max: 4 * 1024 * 1024,
            timeout: 30_000,
            retry: vec![5_000, 15_000, 60_000, 5 * 60_000, 30 * 60_000],
        }
    }
}

/// The nonce and the tag a seal adds: the gzip of a copy may be this much smaller than the largest copy.
pub const SEAL_BYTES: usize = 12 + 16;
/// The most copies waiting to be taken back.
const COPIES: usize = 500;

fn gzip(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(bytes).map_err(|error| Error::new(error.to_string()))?;
    encoder.finish().map_err(|error| Error::new(error.to_string()))
}

fn cipher(share: &Value) -> Result<(LessSafeKey, Vec<u8>)> {
    let share = D::of(share);
    let key = URL_SAFE_NO_PAD.decode(string_of(share.g("key"))).map_err(|_| Error::new("Invalid key"))?;
    let key = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| Error::new("Invalid key length"))?;
    Ok((LessSafeKey::new(key), format!("botkins-space-v1:{}", string_of(share.g("id"))).into_bytes()))
}

/// A space's copy as the relay keeps it: `nonce(12) || ciphertext || tag(16)`, AES-256-GCM over the gzip of the JSON.
pub fn seal_space_copy(snapshot: &Value, share: &Value) -> Result<Vec<u8>> {
    seal_with(random_bytes::<NONCE_LEN>(), snapshot, share)
}

/// [`seal_space_copy`] with a nonce of the caller's choosing (for tests).
pub fn seal_with(nonce: [u8; NONCE_LEN], snapshot: &Value, share: &Value) -> Result<Vec<u8>> {
    let (key, aad) = cipher(share)?;
    let mut body = gzip(js::stringify(snapshot).as_bytes())?;
    key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(aad), &mut body).map_err(|_| Error::new("Could not seal"))?;
    let mut out = nonce.to_vec();
    out.extend(body);
    Ok(out)
}

/// What a person with the link does with a copy: the space it holds, or a refusal.
pub fn open_space_copy(copy: &[u8], share: &Value) -> Result<Value> {
    if copy.len() < SEAL_BYTES {
        refuse!("Too short");
    }
    let (key, aad) = cipher(share)?;
    let nonce: [u8; NONCE_LEN] = copy[..NONCE_LEN].try_into().map_err(|_| Error::new("Too short"))?;
    let mut body = copy[NONCE_LEN..].to_vec();
    let plain = key
        .open_in_place(Nonce::assume_unique_for_key(nonce), Aad::from(aad), &mut body)
        .map_err(|_| Error::new("Unsupported state or unable to authenticate data"))?;
    let mut text = String::new();
    std::io::Read::read_to_string(&mut flate2::read::GzDecoder::new(&*plain), &mut text).map_err(|error| Error::new(error.to_string()))?;
    serde_json::from_str(&text).map_err(|error| Error::new(error.to_string()))
}

/// What is kept of a copy until the relay says it is gone. `space` is the space it was of, while that still exists.
pub fn retired_copy(space_id: Option<&str>, share: &Value, base: &str) -> Value {
    let share = D::of(share);
    let mut out = Map::new();
    out.insert("id".into(), share.g("id").0.cloned().unwrap_or(Value::Null));
    if let Some(salt) = share.g("salt").0 {
        out.insert("salt".into(), salt.clone());
    }
    let relay = share.g("relay");
    out.insert("relay".into(), if relay.nullish() { base.into() } else { relay.0.cloned().unwrap_or_default() });
    if let Some(space) = space_id {
        out.insert("space".into(), space.into());
    }
    for (from, to) in [("putAt", "after"), ("until", "until")] {
        if share.g(from).truthy() {
            out.insert(to.into(), share.g(from).0.cloned().unwrap_or_default());
        }
    }
    Value::Object(out)
}

/// The relay in use: whether it applies now, its address, and the host's relay key (none when it has none).
#[derive(Clone, Debug, Default)]
pub struct LinkRelay {
    /// Whether the relay applies now.
    pub on: bool,
    /// Its address.
    pub base: String,
    /// The host's relay key.
    pub key: Option<RelayKey>,
}

/// One request to the relay.
#[derive(Clone, Debug, PartialEq)]
pub struct Request {
    /// "PUT" or "DELETE".
    pub method: &'static str,
    /// The whole address.
    pub url: String,
    /// The headers, in the order they are made.
    pub headers: Vec<(String, String)>,
    /// A copy to put, sealed.
    pub body: Option<Vec<u8>>,
    /// Give up after this long, in milliseconds.
    pub timeout_ms: i64,
}

/// What this module needs from the host it runs in.
pub trait LinksHost {
    /// The team as stored.
    fn team(&self) -> Value;
    /// Saves the team and tells every device.
    fn set_team(&mut self, team: Value);
    /// The app's spaces, or nothing when it has none (yet).
    fn records(&self) -> Option<Vec<Value>>;
    /// The relay in use.
    fn relay(&self) -> LinkRelay;
    /// The space's copy (`SpaceSnapshot`), from the app. Nothing, or a refusal, when there is none.
    fn snapshot(&mut self, id: &str) -> impl Future<Output = Result<Option<Value>>> + Send;
    /// A fresh link (id, salt, key) under the relay key in use.
    fn new_share(&mut self) -> Value;
    /// Sends a request. Answers its status, or nothing when it failed or ran out of time.
    fn fetch(&mut self, request: Request) -> impl Future<Output = Option<u16>> + Send;
    /// A line for the log.
    fn log(&mut self, _line: &str) {}
}

enum Due {
    Put(String),
    Take(Value),
}

/// The work that is due, and when.
struct Item {
    what: Due,
    at: f64,
}

/// The publisher's memory: what it signed, and what failed.
pub struct SpaceLinks {
    /// Timings (overridable in tests).
    pub timing: Timing,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
    /// share id → the last time (seconds) signed for it, so every request for one id is later than the one before.
    signed: HashMap<String, i64>,
    /// "put:<space id>" or "del:<share id>" → tries that failed, and when the last one was.
    failed: HashMap<String, (usize, i64)>,
    stopped: bool,
}

impl Default for SpaceLinks {
    fn default() -> Self {
        Self::new(Timing::default(), Box::new(now_ms))
    }
}

fn origin(base: &str) -> String {
    let http = match base.strip_prefix("ws") {
        Some(rest) => format!("http{rest}"),
        None => base.to_owned(),
    };
    http.trim_end_matches('/').to_owned()
}

fn entry_share(entry: D) -> D {
    if entry.g("access").is_str("link") || entry.g("external").is_true() { entry.g("share") } else { D::undefined() }
}

fn with_spaces(team: &Value, spaces: Map, copies: Option<Vec<Value>>) -> Value {
    let mut out = team.as_object().cloned().unwrap_or_default();
    out.insert("spaces".into(), Value::Object(spaces));
    if let Some(copies) = copies {
        out.insert("spaceCopies".into(), Value::Array(copies));
    }
    Value::Object(out)
}

fn last(mut copies: Vec<Value>) -> Vec<Value> {
    let from = copies.len().saturating_sub(COPIES);
    copies.split_off(from)
}

impl SpaceLinks {
    /// A publisher. `now` is the clock, in milliseconds.
    pub fn new(timing: Timing, now: Box<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self { timing, now, signed: HashMap::new(), failed: HashMap::new(), stopped: false }
    }

    /// The spaces a copy is still being taken back for: their sheet says "Taking the link back…".
    pub fn leaving(team: &Value) -> std::collections::HashSet<String> {
        D::of(team)
            .g("spaceCopies")
            .list()
            .iter()
            .filter_map(|copy| D::of(copy).g("space").str().filter(|space| !space.is_empty()).map(str::to_owned))
            .collect()
    }

    /// Looks at what is saved and settles what should be taken back. Answers when to call [`SpaceLinks::run`].
    pub fn sync<H: LinksHost>(&mut self, host: &mut H) -> Option<i64> {
        if self.stopped {
            return None;
        }
        self.settle(host);
        self.arm(host)
    }

    /// Stops for good: nothing is put or taken back after this.
    pub fn stop(&mut self) {
        self.stopped = true;
    }

    /// The host's relay key was replaced: every link is a new one, since a link's id belongs to the key.
    /// The copies under the old key are taken back with that key, which is kept beside each until the relay
    /// says it is gone or the copy has ended by itself.
    pub fn rekey<H: LinksHost>(&mut self, host: &mut H, old_key: &Value) -> Option<i64> {
        let team = host.team();
        let base = host.relay().base;
        let mut copies: Vec<Value> = D::of(&team)
            .g("spaceCopies")
            .list()
            .iter()
            .map(|copy| if D::of(copy).g("key").truthy() { copy.clone() } else { with_key(copy, old_key) })
            .collect();
        let mut spaces = Map::new();
        for (id, entry) in D::of(&team).g("spaces").entries() {
            let share = D::of(entry).g("share");
            if !share.truthy() {
                spaces.insert(id.clone(), entry.clone());
                continue;
            }
            if share.g("putAt").truthy() || share.g("tried").truthy() {
                copies.push(with_key(&retired_copy(Some(id), share.0.unwrap_or(&Value::Null), &base), old_key));
            }
            let mut replaced = spread(D::of(entry));
            replaced.insert("share".into(), host.new_share());
            spaces.insert(id.clone(), Value::Object(replaced));
        }
        host.set_team(with_spaces(&team, spaces, Some(last(copies))));
        self.sync(host)
    }

    /// A copy that is out where it no longer should be joins the ones to take back; one that is wanted again leaves them.
    pub fn settle<H: LinksHost>(&mut self, host: &mut H) {
        let team = host.team();
        let relay = host.relay();
        let mut copies: Vec<Value> = D::of(&team).g("spaceCopies").list().to_vec();
        let mut spaces = spread(D::of(&team).g("spaces"));
        let mut changed = false;
        let mut wanted: Vec<Value> = Vec::new();
        for (id, entry) in D::of(&team).g("spaces").entries() {
            let entry = D::of(entry);
            let share = entry.g("share");
            if !share.truthy() {
                continue;
            }
            let stays = relay.on
                && (entry.g("access").is_str("link") || entry.g("external").is_true())
                && (!share.g("relay").truthy() || share.g("relay").is_str(&relay.base));
            if stays {
                wanted.push(share.g("id").0.cloned().unwrap_or(Value::Null));
            } else if share.g("putAt").truthy() || share.g("tried").truthy() {
                // `tried`: a put was sent and its answer never came. The copy may be out, so it is taken back too.
                copies.push(retired_copy(Some(id), share.0.unwrap_or(&Value::Null), &relay.base));
                let mut kept = spread(share);
                for name in ["putAt", "rev", "until", "relay", "tried"] {
                    kept.shift_remove(name);
                }
                let mut one = spread(entry);
                one.insert("share".into(), Value::Object(kept));
                spaces.insert(id.clone(), Value::Object(one));
                changed = true;
            }
        }
        // The same link is out again (the relay came back on): an old take-back must not remove the new copy.
        if copies.iter().any(|copy| wanted.iter().any(|id| strict_equals(D::of(copy).g("id"), D::of(id)))) {
            copies.retain(|copy| !wanted.iter().any(|id| strict_equals(D::of(copy).g("id"), D::of(id))));
            changed = true;
        }
        if changed {
            host.set_team(with_spaces(&team, spaces, Some(last(copies))));
        }
    }

    fn retry_at(&self, key: &str) -> f64 {
        match self.failed.get(key) {
            None => 0.0,
            Some(&(count, at)) => (at + self.timing.retry[count.min(self.timing.retry.len()) - 1]) as f64,
        }
    }

    fn fail(&mut self, key: &str) {
        let count = self.failed.get(key).map_or(0, |held| held.0) + 1;
        self.failed.insert(key.to_owned(), (count, (self.now)()));
    }

    /// Everything there is to do, each with when it is due.
    fn due<H: LinksHost>(&self, host: &H) -> Vec<Item> {
        let team = host.team();
        let relay = host.relay();
        let now = (self.now)() as f64;
        let mut list = Vec::new();
        if let (true, Some(true), Some(records)) = (relay.on, relay.key.as_ref().map(RelayKey::is_valid), host.records()) {
            let mut revs: HashMap<&str, f64> = HashMap::new();
            for space in &records {
                if let Some(id) = D::of(space).g("id").str() {
                    revs.insert(id, number_or_zero(D::of(space).g("rev")));
                }
            }
            for (id, entry) in D::of(&team).g("spaces").entries() {
                let share = entry_share(D::of(entry));
                let Some(rev) = revs.get(id.as_str()) else { continue };
                if !share.truthy() {
                    continue;
                }
                let put_at = number_or_zero(share.g("putAt"));
                let at = if !share.g("putAt").truthy() {
                    now
                } else if !strict_equals(share.g("rev"), D::of(&number(*rev))) {
                    put_at + self.timing.gap as f64
                } else {
                    put_at + self.timing.again as f64
                };
                list.push(Item { what: Due::Put(id.clone()), at: at.max(self.retry_at(&format!("put:{id}"))) });
            }
        }
        for copy in D::of(&team).g("spaceCopies").list() {
            let key = format!("del:{}", string_of(D::of(copy).g("id")));
            list.push(Item { what: Due::Take(copy.clone()), at: self.retry_at(&key) });
        }
        list
    }

    fn arm<H: LinksHost>(&self, host: &H) -> Option<i64> {
        if self.stopped {
            return None;
        }
        let soonest = self.due(host).iter().map(|item| item.at).fold(f64::INFINITY, f64::min);
        if soonest.is_infinite() {
            return None;
        }
        let wait = (soonest - (self.now)() as f64).max(0.0);
        Some(wait.min(2_147_000_000.0) as i64)
    }

    /// Does what is due now. Answers when to call it again, or nothing when there is nothing more to wait for.
    pub async fn run<H: LinksHost>(&mut self, host: &mut H) -> Option<i64> {
        if self.stopped {
            return None;
        }
        let now = (self.now)() as f64;
        for item in self.due(host).into_iter().filter(|item| item.at <= now) {
            if self.stopped {
                return None;
            }
            match item.what {
                Due::Put(id) => self.put(host, &id).await,
                Due::Take(copy) => self.take(host, &copy).await,
            }
        }
        self.settle(host);
        self.arm(host)
    }

    /// The next time to sign for a share id: now, and later than anything signed for it before.
    fn next_time(&mut self, share_id: &str, after_ms: f64) -> i64 {
        let now = (self.now)().div_euclid(1000);
        let before = self.signed.get(share_id).copied().unwrap_or_else(|| (after_ms / 1000.0).floor() as i64);
        let time = now.max(before + 1);
        self.signed.insert(share_id.to_owned(), time);
        time
    }

    /// Puts one space's copy out.
    async fn put<H: LinksHost>(&mut self, host: &mut H, id: &str) {
        let relay = host.relay();
        let team = host.team();
        let entry = D::of(&team).g("spaces").g(id);
        let share = entry_share(entry);
        let Some(key) = relay.key.clone().filter(|key| key.is_valid()) else { return };
        if !share.truthy() || !relay.on {
            return;
        }
        let share_value = share.0.cloned().unwrap_or(Value::Null);
        let rev =
            host.records().unwrap_or_default().iter().find(|space| D::of(space).g("id").is_str(id)).map_or(0.0, |space| number_or_zero(D::of(space).g("rev")));
        // Noted before the first put leaves: if its answer is lost, or the host stops meanwhile, the copy
        // may be out with nothing else to say so, and a later switch-off or new key must still take it back.
        if !share.g("putAt").truthy() && !share.g("tried").truthy() {
            let mut noted = spread(share);
            noted.insert("tried".into(), true.into());
            noted.insert("relay".into(), relay.base.as_str().into());
            host.set_team(self.with_share(&team, id, entry, noted));
        }
        let done = self.send_copy(host, id, &relay, &key, share).await;
        let Some((at, expires_at)) = done else {
            self.fail(&format!("put:{id}"));
            return;
        };
        self.failed.remove(&format!("put:{id}"));
        // The link may have been taken back or replaced while the copy was on its way: then nothing is noted,
        // and its take-back is signed later than it.
        let team = host.team();
        let current = D::of(&team).g("spaces").g(id);
        if !strict_equals(current.g("share").g("id"), D::of(&share_value).g("id")) {
            return;
        }
        let mut noted = spread(current.g("share"));
        noted.shift_remove("tried");
        noted.insert("putAt".into(), at.into());
        noted.insert("rev".into(), number(rev));
        noted.insert("until".into(), expires_at.into());
        noted.insert("relay".into(), relay.base.as_str().into());
        host.set_team(self.with_share(&team, id, current, noted));
    }

    fn with_share(&self, team: &Value, id: &str, entry: D, share: Map) -> Value {
        let mut spaces = spread(D::of(team).g("spaces"));
        let mut one = spread(entry);
        one.insert("share".into(), Value::Object(share));
        spaces.insert(id.to_owned(), Value::Object(one));
        with_spaces(team, spaces, None)
    }

    /// Seals and sends one copy. Answers when it was put and when it ends, or nothing when the relay did not take it.
    async fn send_copy<H: LinksHost>(&mut self, host: &mut H, id: &str, relay: &LinkRelay, key: &RelayKey, share: D<'_>) -> Option<(i64, i64)> {
        let snapshot = host.snapshot(id).await.ok().flatten().filter(|snapshot| snapshot.is_object() || snapshot.is_array())?;
        let share_value = share.0.cloned().unwrap_or(Value::Null);
        let body = seal_space_copy(&snapshot, &share_value).ok()?;
        if body.len() > self.timing.max {
            host.log("space links: a copy is over the relay's size");
            return None;
        }
        let share_id = string_of(share.g("id"));
        let time = self.next_time(&share_id, number_or_zero(share.g("putAt")));
        let expires_at = (self.now)() + self.timing.life;
        let hash = URL_SAFE_NO_PAD.encode(Sha256::digest(&body));
        let signature = key.sign(&format!("botkins-relay-space-v1:{}:{share_id}:{expires_at}:{hash}:{time}", room_of(&key.public_key)))?;
        let headers = vec![
            ("content-type".to_owned(), "application/octet-stream".to_owned()),
            ("x-botkins-key".to_owned(), key.public_key.clone()),
            ("x-botkins-time".to_owned(), time.to_string()),
            ("x-botkins-sig".to_owned(), signature),
            ("x-botkins-salt".to_owned(), string_of(share.g("salt"))),
            ("x-botkins-expires".to_owned(), expires_at.to_string()),
        ];
        let request =
            Request { method: "PUT", url: format!("{}/v1/spaces/{share_id}", origin(&relay.base)), headers, body: Some(body), timeout_ms: self.timing.timeout };
        // When it was put: now, or the signed time when that is ahead (two copies within one second).
        (host.fetch(request).await? == 204).then(|| ((self.now)().max(time * 1000), expires_at))
    }

    /// Takes one copy back. It stays in the list until the relay says it is gone.
    async fn take<H: LinksHost>(&mut self, host: &mut H, copy: &Value) {
        let copy = D::of(copy);
        let copy_id = string_of(copy.g("id"));
        let key = if copy.g("key").nullish() { host.relay().key } else { copy.g("key").0.and_then(RelayKey::from_value) };
        // Without the key it was put with, nothing can take it back; it ends by itself.
        let Some(key) = key.filter(RelayKey::is_valid) else { return self.gone(host, copy) };
        if copy.g("until").truthy() && number_or_zero(copy.g("until")) <= (self.now)() as f64 && !self.signed.contains_key(&copy_id) {
            return self.gone(host, copy);
        }
        let time = self.next_time(&copy_id, number_or_zero(copy.g("after")));
        let Some(signature) = key.sign(&format!("botkins-relay-space-del-v1:{}:{copy_id}:{time}", room_of(&key.public_key))) else {
            return self.gone(host, copy);
        };
        let headers = vec![
            ("x-botkins-key".to_owned(), key.public_key.clone()),
            ("x-botkins-time".to_owned(), time.to_string()),
            ("x-botkins-sig".to_owned(), signature),
            ("x-botkins-salt".to_owned(), string_of(copy.g("salt"))),
        ];
        let request = Request {
            method: "DELETE",
            url: format!("{}/v1/spaces/{copy_id}", origin(&string_of(copy.g("relay")))),
            headers,
            body: None,
            timeout_ms: self.timing.timeout,
        };
        let status = host.fetch(request).await.unwrap_or(0);
        // Gone (204), never there (404), or not ours to take back with this key (403): nothing is left to do.
        if matches!(status, 204 | 403 | 404) {
            return self.gone(host, copy);
        }
        self.fail(&format!("del:{copy_id}"));
    }

    fn gone<H: LinksHost>(&mut self, host: &mut H, copy: D) {
        self.failed.remove(&format!("del:{}", string_of(copy.g("id"))));
        let team = host.team();
        let rest: Vec<Value> = D::of(&team).g("spaceCopies").list().iter().filter(|one| !strict_equals(D::of(one).g("id"), copy.g("id"))).cloned().collect();
        let mut out = team.as_object().cloned().unwrap_or_default();
        out.insert("spaceCopies".into(), Value::Array(rest));
        host.set_team(Value::Object(out));
    }
}

/// `{ ...copy, key }`.
fn with_key(copy: &Value, key: &Value) -> Value {
    let mut out = spread(D::of(copy));
    out.insert("key".into(), key.clone());
    Value::Object(out)
}
