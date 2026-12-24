//! The door for guests ("channel-guests-v1"): sealed requests from a browser that opened a guest link.
//!
//! Follows mobile/link-host/guests.mjs. A guest has no pairing, no device and no part of the team.
//! Nothing here reaches a method of the link or the workspace's state: a request becomes a call of
//! [`GuestHost`] or nothing at all, and that side checks the link, its time, its secret and the channel
//! again on every one of them.
//!
//! On the wire a guest's request is a `profile` request with `guest: 1`, so a relay from before guests
//! carries it.
//!
//! - open `{ guest: 1, l: link id, e: the browser's public key, box }`, box `{ s: secret, name?, visitor? }`,
//!   answered `{ guest: 1, e: this computer's one-time key, box }`, box `{ ok }` or `{ refused, message? }`
//! - call `{ guest: 1, s: session, n: number, box }`, box `{ op, args }`, answered `{ guest: 1, box }`
//!   under the same number
//! - `{ guest: 1, lost: true }` asks the browser to open the link again; `{ guest: 1, slow: true }` to wait
//!
//! The opening is sealed to this computer's key, which the link carries, so the relay sees neither the
//! secret nor a refusal. Everything after it is sealed with keys made from both one-time keys too: a link
//! that gets out later opens no conversation the relay kept.

use std::collections::VecDeque;

use bk_base::{Json, JsonMut as _, Map, Value, js, json, now_ms};
use bk_core::BoxFuture;
use bk_link::crypto::{Key, KeyPair, b64u, boxed, hkdf32, open, seal, seq_nonce, unb64u, unbox};
use indexmap::IndexMap;
use parking_lot::Mutex;
use sha2::{Digest as _, Sha256};

const OPEN: &str = "botkins/guest/open/v1";
const ANSWER: &str = "botkins/guest/answer/v1";
const TO_HOST: &str = "botkins/guest/c2s/v1";
const TO_GUEST: &str = "botkins/guest/s2c/v1";

const IDLE: i64 = 30 * 60_000;
const MAX_SESSIONS: usize = 300;
const PER_GUEST: usize = 6;
/// Links opened within a window: by one source, and by everyone together.
const OPENS_EACH: usize = 20;
const OPENS_ALL: usize = 200;
const OPENS_WINDOW: i64 = 60_000;
/// Opening keys remembered, so a copy of an opening does nothing.
const USED: usize = 2000;
const MAX_NUMBER: u64 = (1 << 53) - 1;

/// The workspace's half of guest links, told in data: a refusal crosses by its code.
pub trait GuestHost: Send + Sync {
    /// Where guest links point: `{ url, room, key }`, or null while the relay is off.
    fn address(&self, address: Value);
    /// A browser opened a link: `{ ok }` or `{ refused, message? }`.
    fn enter(&self, asked: Value) -> BoxFuture<Value>;
    /// One request of a guest who is in.
    fn call(&self, who: Value, op: String, args: Value) -> BoxFuture<Value>;
}

struct Session {
    /// What [`GuestHost::enter`] said of the guest.
    who: Value,
    /// The last number used.
    number: Option<u64>,
    at: i64,
    to_host: Key,
    to_guest: Key,
}

#[derive(Default)]
struct Held {
    /// Oldest first: a session that is used moves to the end.
    sessions: IndexMap<String, Session>,
    opens: IndexMap<String, Vec<i64>>,
    used: VecDeque<String>,
}

pub(crate) struct Door {
    held: Mutex<Held>,
}

/// An id of `length` base64url characters.
fn is_id(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn lost() -> Value {
    json!({ "guest": 1, "lost": true })
}

impl Held {
    /// Whether this source, or everyone together, has opened too many links lately.
    fn crowded(&mut self, from: &str) -> bool {
        let now = now_ms();
        let mut all = 0;
        self.opens.retain(|_, times| {
            times.retain(|at| now - at < OPENS_WINDOW);
            all += times.len();
            !times.is_empty()
        });
        let mine = self.opens.get(from).map_or(0, Vec::len);
        if mine >= OPENS_EACH || all >= OPENS_ALL {
            return true;
        }
        self.opens.entry(from.to_owned()).or_default().push(now);
        false
    }

    /// Drops what is idle, what is beyond one guest's share and what is beyond everyone's.
    fn sweep(&mut self, guest: Option<&str>) {
        let now = now_ms();
        self.sessions.retain(|_, session| now - session.at <= IDLE);
        let mine: Vec<String> = self.sessions.iter().filter(|(_, session)| session.who.text("guestId") == guest).map(|(id, _)| id.clone()).collect();
        for id in mine.iter().take((mine.len() + 1).saturating_sub(PER_GUEST)) {
            self.sessions.shift_remove(id);
        }
        while self.sessions.len() >= MAX_SESSIONS {
            self.sessions.shift_remove_index(0);
        }
    }
}

impl Door {
    pub fn new() -> Self {
        Self { held: Mutex::default() }
    }

    /// One request of a guest's browser, from `from` (a tag of the relay's). `keys` are this
    /// computer's link keys.
    pub async fn receive(&self, host: &dyn GuestHost, keys: &KeyPair, message: &Value, from: &str) -> Value {
        if message.text("box").is_none() {
            return lost();
        }
        match message.get("l") {
            None => self.call(host, message).await,
            Some(_) => self.open(host, keys, message, from).await,
        }
    }

    async fn open(&self, host: &dyn GuestHost, keys: &KeyPair, message: &Value, from: &str) -> Value {
        if self.held.lock().crowded(from) {
            return json!({ "guest": 1, "slow": true });
        }
        let opened = || {
            let (link, ephemeral) = (message.text("l")?, message.text("e")?);
            let theirs = unb64u(ephemeral).ok()?;
            if !is_id(link, 16) || theirs.len() != 32 {
                return None;
            }
            let first = keys.agree(&theirs).ok()?;
            let asked = unbox(&hkdf32(&first, &theirs, OPEN), message.text("box")?, &format!("guest-open:{link}")).ok()?;
            asked.text("s").filter(|secret| js::len(secret) <= 100)?;
            Some((link, ephemeral, theirs, first, asked))
        };
        let Some((link, ephemeral, theirs, first, asked)) = opened() else { return lost() };
        {
            let mut held = self.held.lock();
            if held.used.iter().any(|used| used == ephemeral) {
                return lost();
            }
            held.used.push_back(ephemeral.to_owned());
            if held.used.len() > USED {
                held.used.pop_front();
            }
        }
        let Some((pair, second)) = KeyPair::generate().ok().and_then(|pair| {
            let second = pair.agree(&theirs).ok()?;
            Some((pair, second))
        }) else {
            return lost();
        };
        let both = [first, second].concat();
        let salt = [theirs.as_slice(), &pair.public].concat();
        let answer = |value: &Value| match boxed(&hkdf32(&both, &salt, ANSWER), value, &format!("guest-open:{link}")) {
            Ok(sealed) => json!({ "guest": 1, "e": b64u(&pair.public), "box": sealed }),
            Err(_) => lost(),
        };
        // Only what the secret hashes to goes on (bk-guests `secret_hash`), so it is in no message, log
        // or crash report past here.
        let secret = asked.text("s").unwrap_or_default();
        let hash = b64u(&Sha256::digest(format!("botkins-guest-v1\0{secret}").as_bytes()));
        let mut entering = Map::new();
        entering.insert("linkId".into(), link.into());
        entering.insert("hash".into(), hash.into());
        for (key, most) in [("name", 200), ("visitor", 100)] {
            if let Some(text) = asked.text(key) {
                entering.insert(key.into(), js::head(text, most).into());
            }
        }
        let entered = host.enter(Value::Object(entering)).await;
        let who = entered.at("ok").at("who");
        if !who.is_object() {
            return answer(&entered);
        }
        let id = b64u(&bk_base::random_bytes::<16>());
        {
            let mut held = self.held.lock();
            held.sweep(who.text("guestId"));
            let session =
                Session { who: who.clone(), number: None, at: now_ms(), to_host: hkdf32(&both, &salt, TO_HOST), to_guest: hkdf32(&both, &salt, TO_GUEST) };
            held.sessions.insert(id.clone(), session);
        }
        let mut ok = json!({ "session": id });
        if let Some(visitor) = entered.at("ok").filled("visitor") {
            ok.put("visitor", visitor);
        }
        answer(&json!({ "ok": ok }))
    }

    async fn call(&self, host: &dyn GuestHost, message: &Value) -> Value {
        let Some(id) = message.text("s").filter(|id| is_id(id, 22)) else { return lost() };
        let number = message.at("n").as_f64().filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n <= MAX_NUMBER as f64).map(|n| n as u64);
        let (who, asked, number, to_guest) = {
            let mut held = self.held.lock();
            let now = now_ms();
            let Some(at) = held.sessions.get_index_of(id) else { return lost() };
            let Some((_, session)) = held.sessions.get_index_mut(at) else { return lost() };
            if now - session.at > IDLE {
                return lost();
            }
            // Each number is used once, in order: a copied request is refused before it is read.
            let Some(number) = number.filter(|number| session.number.is_none_or(|last| *number > last)) else { return lost() };
            let read = unb64u(message.text("box").unwrap_or_default())
                .ok()
                .and_then(|sealed| open(&session.to_host, &seq_nonce(number), &sealed, &format!("guest:{id}")).ok())
                .and_then(|plain| serde_json::from_slice::<Value>(&plain).ok());
            let Some(asked) = read else { return lost() };
            session.number = Some(number);
            session.at = now;
            let (who, to_guest) = (session.who.clone(), session.to_guest);
            let last = held.sessions.len() - 1;
            held.sessions.move_index(at, last);
            (who, asked, number, to_guest)
        };
        let op = asked.get("op").map_or_else(|| "undefined".to_owned(), js::string);
        let answer = host.call(who, op, asked.at("args").clone()).await;
        if ["off", "expired", "archived", "gone"].iter().any(|ended| answer.text("refused") == Some(ended)) {
            self.held.lock().sessions.shift_remove(id);
        }
        let sealed = seal(&to_guest, &seq_nonce(number), js::stringify(&answer).as_bytes(), &format!("guest:{id}"));
        json!({ "guest": 1, "box": b64u(&sealed) })
    }
}

#[cfg(test)]
mod tests {
    use std::{
        sync::Arc,
        task::{Context, Poll, Waker},
    };

    use bk_base::time::with_now;

    use super::*;

    const LINK: &str = "abcdefgh12345678";
    const SECRET: &str = "the-link's-secret-as-the-address-has-it";

    /// The workspace's half: one link, whose secret is [`SECRET`].
    #[derive(Default)]
    struct Fake {
        entered: Mutex<Vec<Value>>,
        calls: Mutex<Vec<String>>,
        /// What every call is refused with.
        refuses: Mutex<Option<&'static str>>,
    }

    impl GuestHost for Fake {
        fn address(&self, _address: Value) {}

        fn enter(&self, asked: Value) -> BoxFuture<Value> {
            let known = asked.text("hash") == Some(b64u(&Sha256::digest(format!("botkins-guest-v1\0{SECRET}").as_bytes())).as_str());
            let who = json!({ "linkId": asked.at("linkId"), "guestId": asked.text("name").unwrap_or("Maya"), "epoch": 1 });
            self.entered.lock().push(asked);
            let answer = if known { json!({ "ok": { "who": who, "visitor": "v1" } }) } else { json!({ "refused": "gone" }) };
            Box::pin(std::future::ready(answer))
        }

        fn call(&self, _who: Value, op: String, args: Value) -> BoxFuture<Value> {
            self.calls.lock().push(op.clone());
            let refused = *self.refuses.lock();
            let answer = refused.map_or_else(|| json!({ "ok": { "op": op, "args": args } }), |code| json!({ "refused": code }));
            Box::pin(std::future::ready(answer))
        }
    }

    /// Everything here is ready at once, so the clock can be held around it.
    fn now<T>(work: impl Future<Output = T>) -> T {
        let mut work = std::pin::pin!(work);
        match work.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("that had something to wait for"),
        }
    }

    /// The guest page's side of one opened link.
    struct Page {
        session: String,
        to_host: Key,
        to_guest: Key,
    }

    impl Page {
        fn call(&self, number: u64, op: &str) -> Value {
            let asked = js::stringify(&json!({ "op": op, "args": { "n": number } }));
            let sealed = seal(&self.to_host, &seq_nonce(number), asked.as_bytes(), &format!("guest:{}", self.session));
            json!({ "guest": 1, "s": self.session, "n": number, "box": b64u(&sealed) })
        }

        fn read(&self, number: u64, reply: &Value) -> Value {
            let sealed = unb64u(reply.text("box").expect("an answer")).unwrap();
            let plain = open(&self.to_guest, &seq_nonce(number), &sealed, &format!("guest:{}", self.session)).unwrap();
            serde_json::from_slice(&plain).unwrap()
        }
    }

    struct Desk {
        door: Door,
        keys: Arc<KeyPair>,
        host: Fake,
    }

    impl Desk {
        fn new() -> Self {
            Self { door: Door::new(), keys: Arc::new(KeyPair::generate().unwrap()), host: Fake::default() }
        }

        fn receive(&self, message: &Value, from: &str) -> Value {
            now(self.door.receive(&self.host, &self.keys, message, from))
        }

        /// Opens the link as the page does: what was sent, what came back, and the session when there is one.
        fn open(&self, secret: &str, name: &str, from: &str) -> (Value, Value, Option<(Value, Option<Page>)>) {
            let mine = KeyPair::generate().unwrap();
            let first = mine.agree(&self.keys.public).unwrap();
            let asked = json!({ "s": secret, "name": name });
            let sealed = boxed(&hkdf32(&first, &mine.public, OPEN), &asked, &format!("guest-open:{LINK}")).unwrap();
            let message = json!({ "guest": 1, "l": LINK, "e": b64u(&mine.public), "box": sealed });
            let reply = self.receive(&message, from);
            let Some(theirs) = reply.text("e").map(|e| unb64u(e).unwrap()) else { return (message, reply, None) };
            let both = [first, mine.agree(&theirs).unwrap()].concat();
            let salt = [mine.public.as_slice(), &theirs].concat();
            let value = unbox(&hkdf32(&both, &salt, ANSWER), reply.text("box").unwrap(), &format!("guest-open:{LINK}")).unwrap();
            let page = value.at("ok").text("session").map(|session| Page {
                session: session.to_owned(),
                to_host: hkdf32(&both, &salt, TO_HOST),
                to_guest: hkdf32(&both, &salt, TO_GUEST),
            });
            (message, reply, Some((value, page)))
        }

        fn visit(&self, name: &str, from: &str) -> Page {
            self.open(SECRET, name, from).2.expect("answered").1.expect("a session")
        }
    }

    #[test]
    fn a_session_is_sealed_both_ways_and_nothing_can_be_read_or_repeated() {
        let desk = Desk::new();
        let (message, reply, answered) = desk.open(SECRET, "Maya", "a");
        let (value, page) = answered.unwrap();
        let page = page.unwrap();
        assert!(!format!("{message}{reply}").contains(SECRET));
        assert_eq!(value.at("ok").text("visitor"), Some("v1"));
        let entered = desk.host.entered.lock()[0].clone();
        assert!(!entered.to_string().contains(SECRET), "only the secret's hash goes on: {entered}");
        assert_eq!(desk.receive(&message, "a"), lost(), "a copied opening does nothing");
        assert_eq!(desk.open("wrong", "Eve", "a").2.unwrap().0, json!({ "refused": "gone" }));

        let first = page.call(0, "view");
        assert_eq!(page.read(0, &desk.receive(&first, "a")).at("ok").text("op"), Some("view"));
        assert_eq!(desk.receive(&first, "a"), lost(), "a copied request does nothing");
        let mut moved = page.call(1, "view");
        moved["n"] = json!(2);
        assert_eq!(desk.receive(&moved, "a"), lost(), "a request under another number");
        let mut elsewhere = page.call(1, "view");
        elsewhere["s"] = json!("x".repeat(22));
        assert_eq!(desk.receive(&elsewhere, "a"), lost());
        assert_eq!(desk.host.calls.lock().len(), 1);
        assert_eq!(page.read(3, &desk.receive(&page.call(3, "page"), "a")).at("ok").text("op"), Some("page"));
        assert_eq!(desk.receive(&page.call(2, "view"), "a"), lost(), "a number that was passed by");

        *desk.host.refuses.lock() = Some("off");
        assert_eq!(page.read(4, &desk.receive(&page.call(4, "view"), "a")), json!({ "refused": "off" }));
        assert_eq!(desk.receive(&page.call(5, "view"), "a"), lost(), "its session is gone too");
    }

    #[test]
    fn opens_and_sessions_are_limited() {
        let desk = Desk::new();
        let slow = |from: &str, times: usize| (0..times).filter(|_| desk.open("x", "Eve", from).1.at("slow") == &Value::Bool(true)).count();
        assert_eq!(slow("b", 30), 10, "20 a minute for one source");
        // Nine more sources at 20 each make 200, which is all there is for everyone.
        for n in 0..9 {
            assert_eq!(slow(&format!("c{n}"), 20), 0);
        }
        assert_eq!(slow("d", 1), 1);
        with_now(now_ms() + OPENS_WINDOW, || assert_eq!(slow("d", 1), 0));

        let desk = Desk::new();
        let pages: Vec<Page> = (0..7).map(|_| desk.visit("Maya", "a")).collect();
        assert_eq!(desk.receive(&pages[0].call(0, "view"), "a"), lost(), "six sessions for one guest");
        for page in &pages[1..] {
            assert!(desk.receive(&page.call(0, "view"), "a").text("box").is_some());
        }
        // Idle for half an hour, and it has to be opened again.
        with_now(now_ms() + IDLE + 1000, || assert_eq!(desk.receive(&pages[6].call(1, "view"), "a"), lost()));
    }

    #[test]
    fn there_are_only_so_many_sessions_and_the_oldest_goes_first() {
        let desk = Desk::new();
        let begun = now_ms();
        // Each a guest of its own, from as many sources and minutes as the limits on opening take.
        let pages: Vec<Page> = (0..=MAX_SESSIONS)
            .map(|n| with_now(begun + (n / OPENS_ALL) as i64 * OPENS_WINDOW, || desk.visit(&format!("Guest {n}"), &format!("s{}", n / OPENS_EACH))))
            .collect();
        assert_eq!(desk.receive(&pages[0].call(0, "view"), "a"), lost());
        assert!(desk.receive(&pages[1].call(0, "view"), "a").text("box").is_some());
    }

    #[test]
    fn an_opening_with_a_secret_no_address_could_hold_is_not_looked_at() {
        let desk = Desk::new();
        assert_eq!(desk.open(&"s".repeat(101), "Maya", "a").1, lost());
        assert!(desk.host.entered.lock().is_empty());
        assert_eq!(desk.open(&"s".repeat(100), "Maya", "a").2.unwrap().0, json!({ "refused": "gone" }));
    }
}
