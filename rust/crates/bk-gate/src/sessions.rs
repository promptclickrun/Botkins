//! The sessions of the devices: two keys that were agreed for this one, and which numbers were used.
//!
//! Follows `session`, `prune` and `rpc` in desktop/desktop/link/server.mjs.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use bk_base::{Json, Map, Value, js, now_ms};
use bk_link::crypto::{INFO_TO_HOST, INFO_TO_PHONE, Key, KeyPair, b64u, hkdf32, open, push_nonce, random, seal, seq_nonce, unb64u};
use bk_linksync::session::Session;
use parking_lot::Mutex;

const IDLE_MS: i64 = 12 * 60 * 60_000;
const MOST_OWN: usize = 48;
const MOST_MEMBERS: usize = 32;
const MOST_PER_DEVICE: usize = 6;
const REPLAY_WINDOW: u64 = 4096;
/// The nonces that are remembered of each device, to refuse a request that was recorded.
const MAX_NONCES: usize = 64;
/// The largest number that JavaScript counts to without a gap.
const MAX_NUMBER: u64 = (1 << 53) - 1;

#[derive(Default)]
struct Numbers {
    max: u64,
    seen: HashSet<u64>,
}

/// An open session.
pub struct Open {
    pub id: String,
    pub device: String,
    /// The team member whose device it is.
    pub member: Option<String>,
    to_host: Key,
    to_phone: Key,
    numbers: Mutex<Numbers>,
    /// When it was last heard.
    pub used: AtomicU64,
    pushes: AtomicU64,
    /// Which of the sessions this is: of two that were heard at the same moment, the later one stays.
    order: u64,
    pub sync: Arc<Session>,
}

/// Why what a device sent isn't answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Bad {
    Short,
    /// The number was used, or is too old.
    Replay,
    Sealed,
}

/// A call as it was sealed.
pub struct Sealed {
    pub seq: u64,
    pub method: String,
    pub args: Vec<Value>,
}

impl Open {
    pub fn heard(&self) -> i64 {
        i64::try_from(self.used.load(Ordering::Relaxed)).unwrap_or(i64::MAX)
    }

    pub fn touch(&self) {
        self.used.store(u64::try_from(now_ms()).unwrap_or(0), Ordering::Relaxed);
    }

    /// Opens a call. Each number is taken once, so a recorded message can't be played again. One
    /// that doesn't open takes none.
    pub fn open(&self, body: &[u8]) -> Result<Sealed, Bad> {
        if body.len() < 24 {
            return Err(Bad::Short);
        }
        let seq = <[u8; 8]>::try_from(&body[..8]).map(u64::from_be_bytes).map_err(|_| Bad::Short)?;
        let mut numbers = self.numbers.lock();
        let old = numbers.max > REPLAY_WINDOW && seq <= numbers.max - REPLAY_WINDOW;
        if seq == 0 || seq > MAX_NUMBER || old || numbers.seen.contains(&seq) {
            return Err(Bad::Replay);
        }
        let plain = open(&self.to_host, &seq_nonce(seq), &body[8..], &format!("rpc:{}", self.id)).map_err(|_| Bad::Sealed)?;
        // A paired browser answers with what a page holds: half an emoji, or a deep document.
        let message = std::str::from_utf8(&plain).ok().and_then(|text| js::parse_deep(text).ok()).ok_or(Bad::Sealed)?;
        numbers.seen.insert(seq);
        numbers.max = numbers.max.max(seq);
        if numbers.seen.len() as u64 > REPLAY_WINDOW * 2 {
            let floor = numbers.max.saturating_sub(REPLAY_WINDOW);
            numbers.seen.retain(|seen| *seen > floor);
        }
        drop(numbers);
        self.touch();
        let method = if message.at("m").is_null() { String::new() } else { js::string(message.at("m")) };
        Ok(Sealed { seq, method, args: message.at("a").as_array().cloned().unwrap_or_default() })
    }

    /// The answer to the call with this number.
    pub fn seal_answer(&self, seq: u64, text: &str) -> Vec<u8> {
        seal(&self.to_phone, &seq_nonce(seq), text.as_bytes(), &format!("ok:{}", self.id))
    }

    /// A piece of the follow that this call began: its number, and what is sealed under it.
    pub fn seal_piece(&self, seq: u64, first: bool, text: &str) -> Vec<u8> {
        let nonce = push_nonce(self.pushes.fetch_add(1, Ordering::Relaxed) + 1);
        let aad = format!("push:{}:{seq}:{}", self.id, if first { "first" } else { "more" });
        let mut piece = nonce[4..].to_vec();
        piece.extend(seal(&self.to_phone, &nonce, text.as_bytes(), &aad));
        piece
    }
}

#[derive(Default)]
pub struct Sessions {
    open: HashMap<String, Arc<Open>>,
    nonces: HashMap<String, Vec<String>>,
    count: u64,
}

/// What a device asks for a session with, opened with its key.
pub struct Asked {
    pub eph: String,
    pub nonce: String,
}

/// What the device is told of its new session.
pub struct Made {
    pub session: Arc<Open>,
    pub eph: String,
    pub nonce: String,
}

impl Sessions {
    /// Opens a session. Nothing when the request can't be so, or was seen before.
    pub fn begin(&mut self, device: &str, member: Option<String>, key: &Key, asked: &Asked, sync: impl FnOnce(&str) -> Arc<Session>) -> Option<Made> {
        if js::len(&asked.nonce) > 64 {
            return None;
        }
        // A recorded request that is played again would take one of the device's few sessions.
        let seen = self.nonces.entry(device.to_owned()).or_default();
        if seen.contains(&asked.nonce) {
            return None;
        }
        seen.push(asked.nonce.clone());
        if seen.len() > MAX_NONCES {
            seen.remove(0);
        }
        let mine = KeyPair::generate().ok()?;
        let shared = mine.agree(&unb64u(&asked.eph).ok()?).ok()?;
        let own_nonce = random::<16>().ok()?;
        let salt = [&unb64u(&asked.nonce).ok()?[..], &own_nonce].concat();
        let master = hkdf32(&[shared, *key].concat(), &salt, "botkins/session/v1");
        let id = b64u(&random::<12>().ok()?);
        self.count += 1;
        let session = Arc::new(Open {
            sync: sync(&id),
            id: id.clone(),
            device: device.to_owned(),
            member,
            to_host: hkdf32(&master, &salt, INFO_TO_HOST),
            to_phone: hkdf32(&master, &salt, INFO_TO_PHONE),
            numbers: Mutex::default(),
            used: AtomicU64::new(u64::try_from(now_ms()).unwrap_or(0)),
            pushes: AtomicU64::new(0),
            order: self.count,
        });
        self.open.insert(id, session.clone());
        Some(Made { session, eph: b64u(&mine.public), nonce: b64u(&own_nonce) })
    }

    pub fn get(&self, id: &str) -> Option<Arc<Open>> {
        self.open.get(id).cloned()
    }

    /// Takes the ones away that are over: idle for long, a device's oldest, and the oldest of all.
    pub fn prune(&mut self) -> Vec<Arc<Open>> {
        let now = now_ms();
        let mut sessions: Vec<Arc<Open>> = self.open.values().cloned().collect();
        // The ones that were heard last come first.
        sessions.sort_by_key(|session| std::cmp::Reverse((session.heard(), session.order)));
        let mut by_device: HashMap<String, usize> = HashMap::new();
        let (mut own, mut members) = (0, 0);
        let mut gone = Vec::new();
        for session in sessions {
            let of_device = by_device.entry(session.device.clone()).or_default();
            let (all, most) = if session.member.is_some() { (&mut members, MOST_MEMBERS) } else { (&mut own, MOST_OWN) };
            if now - session.heard() > IDLE_MS || *of_device >= MOST_PER_DEVICE || *all >= most {
                self.open.remove(&session.id);
                gone.push(session);
                continue;
            }
            *of_device += 1;
            *all += 1;
        }
        gone
    }

    pub fn end(&mut self, id: &str) -> Option<Arc<Open>> {
        self.open.remove(id)
    }

    /// Ends the sessions of a device, or of all.
    pub fn end_of(&mut self, device: Option<&str>) -> Vec<Arc<Open>> {
        let ids: Vec<String> =
            self.open.values().filter(|session| device.is_none_or(|device| session.device == device)).map(|session| session.id.clone()).collect();
        ids.iter().filter_map(|id| self.open.remove(id)).collect()
    }

    /// Forgets the nonces of a device that is gone.
    pub fn forget(&mut self, device: &str) {
        self.nonces.remove(device);
    }

    /// When each device was last heard.
    pub fn live(&self) -> Map {
        let mut live: HashMap<&str, i64> = HashMap::new();
        for session in self.open.values() {
            let heard = live.entry(&session.device).or_default();
            *heard = (*heard).max(session.heard());
        }
        live.into_iter().map(|(device, heard)| (device.to_owned(), heard.into())).collect()
    }
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    fn begin(sessions: &mut Sessions, device: &str, member: bool, nonce: u8) -> Option<Made> {
        let eph = KeyPair::generate().unwrap();
        let asked = Asked { eph: b64u(&eph.public), nonce: b64u(&[nonce; 16]) };
        sessions.begin(device, member.then(|| "m1".to_owned()), &[7; 32], &asked, |id| Session::new(id, device))
    }

    fn call(session: &Open, seq: u64, message: &Value) -> Vec<u8> {
        let mut body = seq.to_be_bytes().to_vec();
        body.extend(seal(&session.to_host, &seq_nonce(seq), js::stringify(message).as_bytes(), &format!("rpc:{}", session.id)));
        body
    }

    #[test]
    fn a_number_is_taken_once_and_an_old_one_not_at_all() {
        let mut sessions = Sessions::default();
        let session = begin(&mut sessions, "d", false, 1).unwrap().session;
        let hello = json!({"m": "link.sync", "a": [{"wait": 1}]});
        let opened = session.open(&call(&session, 5000, &hello)).unwrap();
        assert_eq!((opened.seq, opened.method.as_str(), opened.args.len()), (5000, "link.sync", 1));
        assert!(session.open(&call(&session, 905, &hello)).is_ok());
        for replayed in [5000, 905, 904, 0, u64::MAX] {
            assert_eq!(session.open(&call(&session, replayed, &hello)).err(), Some(Bad::Replay), "{replayed}");
        }
        assert_eq!(session.open(&[0; 23]).err(), Some(Bad::Short));
        // One that doesn't open takes no number.
        let mut broken = call(&session, 6000, &hello);
        *broken.last_mut().unwrap() ^= 1;
        assert_eq!(session.open(&broken).err(), Some(Bad::Sealed));
        assert!(session.open(&call(&session, 6000, &hello)).is_ok());
        for index in 1..=9_000 {
            let _ = session.open(&call(&session, 6000 + index, &json!({"m": "x"})));
        }
        assert!(session.numbers.lock().seen.len() as u64 <= REPLAY_WINDOW * 2);
    }

    #[test]
    fn a_paired_browser_answers_with_whatever_a_page_holds() {
        let mut sessions = Sessions::default();
        let session = begin(&mut sessions, "d", false, 1).unwrap().session;
        let sealed = |seq: u64, text: &str| {
            let mut body = seq.to_be_bytes().to_vec();
            body.extend(seal(&session.to_host, &seq_nonce(seq), text.as_bytes(), &format!("rpc:{}", session.id)));
            body
        };
        // `JSON.stringify` writes half an emoji as an escape.
        let cut = session.open(&sealed(1, r#"{"m":"link.browser.answer","a":["ask",{"ok":true,"result":{"title":"cut \ud83d"}}]}"#)).unwrap();
        assert_eq!(cut.args[1].at("result").text("title"), Some("cut \u{fffd}"));
        let deep = format!(r#"{{"m":"link.browser.answer","a":["ask",{}1{}]}}"#, "[".repeat(300), "]".repeat(300));
        assert_eq!(session.open(&sealed(2, &deep)).unwrap().args.len(), 2);
        assert_eq!(session.open(&sealed(3, r#"{"m":"link.browser.answer","a":["#)).err(), Some(Bad::Sealed));
    }

    #[test]
    fn a_recorded_request_opens_no_second_session() {
        let mut sessions = Sessions::default();
        assert!(begin(&mut sessions, "d", false, 1).is_some());
        assert!(begin(&mut sessions, "d", false, 1).is_none());
        assert!(begin(&mut sessions, "another", false, 1).is_some());
    }

    #[test]
    fn the_oldest_sessions_make_room() {
        let mut sessions = Sessions::default();
        for nonce in 0..9 {
            begin(&mut sessions, "d", false, nonce);
        }
        let gone = sessions.prune();
        assert_eq!((gone.len(), sessions.open.len()), (3, MOST_PER_DEVICE));
        assert!(gone.iter().all(|session| session.order <= 3), "the newest stay");
        for device in 0..20 {
            for nonce in 0..4 {
                begin(&mut sessions, &format!("m{device}"), true, nonce);
                begin(&mut sessions, &format!("o{device}"), false, nonce);
            }
        }
        sessions.prune();
        let members = sessions.open.values().filter(|session| session.member.is_some()).count();
        assert_eq!((members, sessions.open.len() - members), (MOST_MEMBERS, MOST_OWN));
        // One that wasn't heard for half a day is over.
        let idle = sessions.open.values().next().unwrap().clone();
        idle.used.store(1, Ordering::Relaxed);
        let gone = sessions.prune();
        assert!(gone.len() == 1 && gone[0].id == idle.id);
    }

    #[test]
    fn a_piece_is_sealed_under_a_number_of_its_own() {
        let mut sessions = Sessions::default();
        let session = begin(&mut sessions, "d", false, 1).unwrap().session;
        for (count, first) in [(1u64, true), (2, false)] {
            let piece = session.seal_piece(9, first, "news");
            assert_eq!(piece[..8], count.to_be_bytes());
            let aad = format!("push:{}:9:{}", session.id, if first { "first" } else { "more" });
            assert_eq!(open(&session.to_phone, &push_nonce(count), &piece[8..], &aad).unwrap(), b"news");
        }
    }
}
