//! What the secure inputs keep between calls (`desktop/desktop/secure-input.mjs`: the private fields
//! of `SecureInputs` and `cancel`, `listOtpHandles`, `revokeOtpHandle`, `rememberOtpCode`,
//! `rememberSecrets`, `hasRecentSecrets`, `recentScrubKey` and `scrubRecent`).
//!
//! Three things are kept, all in memory only and none of them in the workspace's state:
//! - approved private values, each behind its own handle, for 5 minutes and one use,
//! - protected one-time codes, 32 at most, for 10 minutes and one use,
//! - recently used secrets (10 minutes, 64 at most) and active codes (32 at most), which are only
//!   used to hide them from what is shown.
//!
//! A value is a [`Secret`] and is cleared when it is dropped. A timer exists only while something it
//! guards is held.

use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};

use bk_base::{Json, JsonMut, Map, Value, js};
use bk_core::Turn;
use bk_credentials::{credentials::scrub_text, secret::Secret};
use parking_lot::Mutex;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::{
    otp::{OTP_MAX_HANDLES, OTP_TTL_MS, scrub_active_otp_codes},
    perform::{UsePlan, Values},
};

/// How long approved values wait for `use_secure_input`.
pub const GRANT_TTL_MS: i64 = 5 * 60_000;
/// How long a used secret is still hidden from what is shown.
pub const RECENT_TTL_MS: i64 = 10 * 60_000;
const RECENT_CAP: usize = 64;
const RECENT_MIN_LEN: usize = 4;
const ACTIVE_CODE_CAP: usize = 32;

/// The time, in milliseconds. Tests put their own in place.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Approved values that wait to be used once.
pub struct Grant {
    turn: Weak<Turn>,
    bot_id: String,
    chat_id: String,
    plan: UsePlan,
    /// Key and handle of each value.
    handles: Vec<(String, String)>,
    values: Values,
    expires: i64,
    timer: Option<JoinHandle<()>>,
}

impl Grant {
    /// What was approved.
    pub fn plan(&self) -> &UsePlan {
        &self.plan
    }

    /// The values, taken out to be used. Nothing of them stays here.
    pub fn into_values(mut self) -> (UsePlan, Values) {
        let values = std::mem::take(&mut self.values);
        (std::mem::take(&mut self.plan), values)
    }
}

impl Drop for Grant {
    fn drop(&mut self) {
        if let Some(timer) = self.timer.take() {
            timer.abort();
        }
    }
}

/// A protected one-time code.
pub struct OtpEntry {
    pub id: String,
    pub handle: String,
    pub code: Secret,
    pub origin: String,
    pub source: String,
    pub sender: String,
    pub bot_id: String,
    pub bot_name: String,
    pub chat_id: String,
    pub received_at: i64,
    pub created_at: i64,
    pub expires_at: i64,
    pub payment_handle: Option<String>,
    pub tab_id: Option<Value>,
    pub browser_device_id: Option<String>,
    serial: u64,
    timer: Option<JoinHandle<()>>,
}

impl Drop for OtpEntry {
    fn drop(&mut self) {
        if let Some(timer) = self.timer.take() {
            timer.abort();
        }
    }
}

/// What a protected code is, without its digits.
#[derive(Clone, Debug, PartialEq)]
pub struct OtpView {
    pub serial: u64,
    pub id: String,
    pub origin: String,
    pub source: String,
    pub sender: String,
    pub bot_id: String,
    pub chat_id: String,
    pub expires_at: i64,
    pub has_code: bool,
    pub payment_handle: Option<String>,
    pub tab_id: Option<Value>,
    pub browser_device_id: Option<String>,
}

/// A new protected code to keep.
pub struct NewOtp {
    pub code: Secret,
    pub origin: String,
    pub source: String,
    pub sender: String,
    pub bot_id: String,
    pub bot_name: String,
    pub chat_id: String,
    pub received_at: i64,
    pub payment_handle: Option<String>,
    pub tab_id: Option<Value>,
    pub browser_device_id: Option<String>,
}

#[derive(Default)]
struct Data {
    /// Handle → the grant it belongs to.
    by_handle: HashMap<String, u64>,
    grants: HashMap<u64, Grant>,
    next: u64,
    otp: Vec<OtpEntry>,
    active_codes: Vec<(Secret, i64)>,
    recent: Vec<(Secret, i64)>,
    rev: u64,
    in_flight: HashMap<u64, (CancellationToken, String)>,
}

/// The secure inputs' memory.
pub struct SecureInputs {
    data: Arc<Mutex<Data>>,
    /// The clock of the one-time codes.
    now: Clock,
    /// The clock of the recent secrets (the wall clock, as in the JavaScript).
    wall: Clock,
    otp_ttl_ms: i64,
    notify: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl Default for SecureInputs {
    fn default() -> Self {
        Self::new()
    }
}

impl SecureInputs {
    pub fn new() -> Self {
        Self { data: Arc::default(), now: Arc::new(bk_base::now_ms), wall: Arc::new(bk_base::now_ms), otp_ttl_ms: OTP_TTL_MS, notify: Mutex::new(None) }
    }

    /// With a clock for the one-time codes and a time to keep them.
    pub fn with_otp(mut self, now: Clock, ttl_ms: i64) -> Self {
        self.now = now;
        if ttl_ms > 0 {
            self.otp_ttl_ms = ttl_ms;
        }
        self
    }

    /// With a clock for the recent secrets.
    pub fn with_wall_clock(mut self, wall: Clock) -> Self {
        self.wall = wall;
        self
    }

    /// Called when what the person sees of the protected codes changed.
    pub fn on_change(&self, notify: Arc<dyn Fn() + Send + Sync>) {
        *self.notify.lock() = Some(notify);
    }

    fn changed(&self) {
        let notify = self.notify.lock().clone();
        if let Some(notify) = notify {
            notify();
        }
    }

    pub fn now(&self) -> i64 {
        (self.now)()
    }

    pub fn otp_ttl_ms(&self) -> i64 {
        self.otp_ttl_ms
    }

    // ── approved values ─────────────────────────────────────────────────────────────────────────

    /// Keeps the approved values for 5 minutes. Returns each key with its handle, or nothing at all
    /// when there are no values.
    pub fn keep_grant(&self, turn: &Arc<Turn>, bot_id: &str, chat_id: &str, plan: UsePlan, values: Values) -> Vec<(String, String)> {
        let handles: Vec<(String, String)> = values.iter().map(|(key, _)| (key.clone(), bk_base::uuid())).collect();
        if handles.is_empty() {
            return handles;
        }
        let mut data = self.data.lock();
        data.next += 1;
        let id = data.next;
        let timer = self.expire(id, GRANT_TTL_MS, Expire::Grant);
        for (_, handle) in &handles {
            data.by_handle.insert(handle.clone(), id);
        }
        let expires = (self.wall)() + GRANT_TTL_MS;
        data.grants.insert(
            id,
            Grant {
                turn: Arc::downgrade(turn),
                bot_id: bot_id.to_owned(),
                chat_id: chat_id.to_owned(),
                plan,
                handles: handles.clone(),
                values,
                expires,
                timer,
            },
        );
        handles
    }

    /// The grant these handles name, when they are all of it, for this turn and this bot, unexpired.
    /// `handles` is an object (`{ key: handle }`) or a list of handles. Returns the first handle.
    pub fn find_grant(&self, turn: &Arc<Turn>, bot_id: &str, handles: &Value) -> Option<(String, UsePlan)> {
        let list = handles.is_array();
        let ids: Vec<&Value> = match handles {
            Value::Object(map) => map.values().collect(),
            Value::Array(items) => items.iter().collect(),
            _ => Vec::new(),
        };
        let first = ids.first()?.as_str()?;
        let data = self.data.lock();
        let grant = data.grants.get(data.by_handle.get(first)?)?;
        let same_turn = Weak::ptr_eq(&grant.turn, &Arc::downgrade(turn));
        let complete = ids.len() == grant.handles.len()
            && grant.handles.iter().all(|(key, id)| {
                if list { ids.iter().any(|given| given.as_str() == Some(id)) } else { handles.at(key).as_str() == Some(id) && handles.has(key) }
            });
        (same_turn && grant.bot_id == bot_id && grant.expires > (self.wall)() && complete).then(|| (first.to_owned(), grant.plan.clone()))
    }

    /// Takes the grant out, so it can be used once and never again.
    pub fn take_grant(&self, handle: &str) -> Option<Grant> {
        let mut data = self.data.lock();
        let id = data.by_handle.get(handle).copied()?;
        let grant = data.grants.remove(&id)?;
        for (_, held) in &grant.handles {
            data.by_handle.remove(held);
        }
        Some(grant)
    }

    // ── protected one-time codes ────────────────────────────────────────────────────────────────

    /// Keeps a protected code. The oldest go first when there are too many. Returns its handle.
    pub fn keep_otp(&self, new: NewOtp) -> String {
        let id = bk_base::uuid();
        let handle = format!("[credential:{id}]");
        let created_at = self.now();
        let code = new.code.expose().to_owned();
        {
            let mut data = self.data.lock();
            while data.otp.len() >= OTP_MAX_HANDLES {
                let Some(oldest) = data.otp.iter().enumerate().min_by_key(|(_, entry)| entry.created_at).map(|(at, _)| at) else { break };
                data.otp.remove(oldest);
            }
            data.next += 1;
            let serial = data.next;
            let timer = self.expire(serial, self.otp_ttl_ms, Expire::Otp);
            data.otp.push(OtpEntry {
                id,
                handle: handle.clone(),
                code: new.code,
                origin: new.origin,
                source: new.source,
                sender: new.sender,
                bot_id: new.bot_id,
                bot_name: new.bot_name,
                chat_id: new.chat_id,
                received_at: new.received_at,
                created_at,
                expires_at: created_at + self.otp_ttl_ms,
                payment_handle: new.payment_handle,
                tab_id: new.tab_id,
                browser_device_id: new.browser_device_id,
                serial,
                timer,
            });
        }
        self.remember_otp_code(&code, self.otp_ttl_ms);
        self.changed();
        handle
    }

    /// What a protected code is, if it is there.
    pub fn otp(&self, handle: &str) -> Option<OtpView> {
        let data = self.data.lock();
        data.otp.iter().find(|entry| entry.handle == handle).map(|entry| OtpView {
            serial: entry.serial,
            id: entry.id.clone(),
            origin: entry.origin.clone(),
            source: entry.source.clone(),
            sender: entry.sender.clone(),
            bot_id: entry.bot_id.clone(),
            chat_id: entry.chat_id.clone(),
            expires_at: entry.expires_at,
            has_code: !entry.code.is_empty(),
            payment_handle: entry.payment_handle.clone(),
            tab_id: entry.tab_id.clone(),
            browser_device_id: entry.browser_device_id.clone(),
        })
    }

    /// Whether this very code (not one that replaced it) is still there and good.
    pub fn otp_is_current(&self, handle: &str, serial: u64) -> bool {
        let now = self.now();
        self.data.lock().otp.iter().any(|entry| entry.handle == handle && entry.serial == serial && entry.expires_at > now && !entry.code.is_empty())
    }

    /// Drops a protected code that is past its time.
    pub fn drop_otp(&self, handle: &str, notify: bool) {
        let gone = {
            let mut data = self.data.lock();
            data.otp.iter().position(|entry| entry.handle == handle).map(|at| data.otp.remove(at)).is_some()
        };
        if gone && notify {
            self.changed();
        }
    }

    /// Takes the code out for its one use, and remembers to hide it from now on.
    pub fn take_otp_code(&self, handle: &str, serial: u64) -> Option<Secret> {
        let now = self.now();
        let taken = {
            let mut data = self.data.lock();
            let at = data.otp.iter().position(|entry| entry.handle == handle)?;
            let entry = &data.otp[at];
            if entry.serial != serial || entry.expires_at <= now || entry.code.is_empty() {
                return None;
            }
            data.otp.remove(at)
        };
        let code = taken.code.clone();
        self.remember_otp_code(code.expose(), self.otp_ttl_ms);
        drop(taken);
        self.changed();
        Some(code)
    }

    /// Count still-valid handles for Permissions without constructing the list of senders.
    pub fn otp_handle_count(&self) -> usize {
        let now = self.now();
        let mut data = self.data.lock();
        data.otp.retain(|entry| entry.expires_at > now && !entry.code.is_empty());
        data.otp.len()
    }

    /// The protected codes that are still good, newest first, without their digits.
    pub fn list_otp_handles(&self) -> Vec<Value> {
        let now = self.now();
        let mut kept: Vec<(i64, Value)> = Vec::new();
        {
            let mut data = self.data.lock();
            data.otp.retain(|entry| entry.expires_at > now && !entry.code.is_empty());
            for entry in &data.otp {
                let mut out = Map::new();
                out.put("id", entry.id.as_str());
                out.put("handle", entry.handle.as_str());
                out.put("origin", entry.origin.as_str());
                out.put("source", entry.source.as_str());
                out.put("sender", entry.sender.as_str());
                out.put("botId", entry.bot_id.as_str());
                out.put("botName", entry.bot_name.as_str());
                out.put("chatId", entry.chat_id.as_str());
                out.put("receivedAt", entry.received_at);
                out.put("createdAt", entry.created_at);
                out.put("expiresAt", entry.expires_at);
                if let Some(pay) = entry.payment_handle.as_deref().filter(|pay| !pay.is_empty()) {
                    out.put("paymentHandle", pay);
                }
                kept.push((entry.created_at, Value::Object(out)));
            }
        }
        // Newest first; a stable sort keeps the older of two equal times first, as `Array.sort` does.
        kept.sort_by_key(|(created, _)| std::cmp::Reverse(*created));
        kept.into_iter().map(|(_, entry)| entry).collect()
    }

    /// Wipes a protected code by its id or its handle.
    pub fn revoke_otp_handle(&self, id_or_handle: &Value) -> bool {
        let raw = id_or_handle.as_str().map_or("", js::trim);
        if raw.is_empty() {
            return false;
        }
        let gone = {
            let mut data = self.data.lock();
            let at = data.otp.iter().position(|entry| entry.handle == raw).or_else(|| data.otp.iter().position(|entry| entry.id == raw));
            at.map(|at| data.otp.remove(at)).is_some()
        };
        if gone {
            self.changed();
        }
        gone
    }

    // ── what is running ─────────────────────────────────────────────────────────────────────────

    /// Marks work that holds a value as running for a chat. Stopping the chat ends it.
    pub fn begin_flight(&self, chat_id: &str) -> (u64, CancellationToken) {
        let token = CancellationToken::new();
        let mut data = self.data.lock();
        data.next += 1;
        let id = data.next;
        data.in_flight.insert(id, (token.clone(), chat_id.to_owned()));
        (id, token)
    }

    pub fn end_flight(&self, id: u64) {
        self.data.lock().in_flight.remove(&id);
    }

    /// Forgets what belongs to a chat (or to all chats), and stops work that holds a value for it.
    pub fn cancel(&self, chat_id: Option<&str>) {
        let chat = chat_id.filter(|chat| !chat.is_empty());
        let flights = {
            let mut data = self.data.lock();
            let dropped: Vec<u64> = data.grants.iter().filter(|(_, grant)| chat.is_none_or(|chat| grant.chat_id == chat)).map(|(id, _)| *id).collect();
            for id in dropped {
                if let Some(grant) = data.grants.remove(&id) {
                    for (_, handle) in &grant.handles {
                        data.by_handle.remove(handle);
                    }
                }
            }
            data.otp.retain(|entry| chat.is_some_and(|chat| entry.chat_id != chat));
            let flights: Vec<CancellationToken> =
                data.in_flight.values().filter(|(_, held)| chat.is_none_or(|chat| chat == held)).map(|(token, _)| token.clone()).collect();
            if chat.is_none() && !data.recent.is_empty() {
                data.recent.clear();
                data.rev += 1;
            }
            flights
        };
        for token in flights {
            token.cancel();
        }
    }

    // ── what is hidden from what is shown ───────────────────────────────────────────────────────

    /// Keeps an active 4 to 8 digit code to hide it for `ttl_ms`. A longer one is also a recent secret.
    pub fn remember_otp_code(&self, code: &str, ttl_ms: i64) {
        if !(4..=8).contains(&code.len()) || !code.bytes().all(|byte| byte.is_ascii_digit()) {
            return;
        }
        let now = self.now();
        {
            let mut data = self.data.lock();
            let mut changed = !data.active_codes.iter().any(|(held, _)| held.expose() == code);
            let before = data.active_codes.len();
            data.active_codes.retain(|(_, expires)| *expires > now);
            changed |= before != data.active_codes.len();
            match data.active_codes.iter_mut().find(|(held, _)| held.expose() == code) {
                Some(slot) => slot.1 = now + ttl_ms,
                None => data.active_codes.push((Secret::new(code), now + ttl_ms)),
            }
            while data.active_codes.len() > ACTIVE_CODE_CAP {
                data.active_codes.remove(0);
                changed = true;
            }
            if changed {
                data.rev += 1;
            }
        }
        if code.len() >= 6 {
            self.remember_secrets(&[code], ttl_ms);
        }
    }

    /// Keeps secrets to hide them for `ttl_ms` (10 minutes in the JavaScript). Short ones are not kept.
    pub fn remember_secrets(&self, list: &[&str], ttl_ms: i64) {
        let now = (self.wall)();
        let mut data = self.data.lock();
        let before = data.recent.len();
        data.recent.retain(|(_, expires)| *expires > now);
        let mut changed = before != data.recent.len();
        for value in list {
            if js::len(value) < RECENT_MIN_LEN {
                continue;
            }
            match data.recent.iter_mut().find(|(held, _)| held.expose() == *value) {
                Some(slot) => slot.1 = now + ttl_ms,
                None => {
                    data.recent.push((Secret::new(*value), now + ttl_ms));
                    changed = true;
                }
            }
        }
        while data.recent.len() > RECENT_CAP {
            data.recent.remove(0);
            changed = true;
        }
        if changed {
            data.rev += 1;
        }
    }

    pub fn has_recent_secrets(&self) -> bool {
        let data = self.data.lock();
        !data.recent.is_empty() || !data.active_codes.is_empty()
    }

    /// A number that changes whenever the set of hidden secrets changes, so rows made with it can be reused.
    pub fn recent_scrub_key(&self) -> u64 {
        let (wall, now) = ((self.wall)(), self.now());
        let mut data = self.data.lock();
        let before = data.recent.len();
        data.recent.retain(|(_, expires)| *expires > wall);
        let mut changed = before != data.recent.len();
        let before = data.active_codes.len();
        data.active_codes.retain(|(_, expires)| *expires > now);
        changed |= before != data.active_codes.len();
        if changed {
            data.rev += 1;
        }
        data.rev
    }

    /// The text with the recent secrets and active codes taken out.
    pub fn scrub_recent(&self, text: &str) -> String {
        if text.is_empty() {
            return String::new();
        }
        let (wall, now) = ((self.wall)(), self.now());
        let (secrets, codes) = {
            let mut data = self.data.lock();
            let mut changed = false;
            let before = data.recent.len();
            data.recent.retain(|(_, expires)| *expires > wall);
            changed |= before != data.recent.len();
            let before = data.active_codes.len();
            data.active_codes.retain(|(_, expires)| *expires > now);
            changed |= before != data.active_codes.len();
            if changed {
                data.rev += 1;
            }
            let secrets: Vec<Secret> = data.recent.iter().map(|(secret, _)| secret.clone()).collect();
            let codes: Vec<Secret> = data.active_codes.iter().map(|(code, _)| code.clone()).collect();
            (secrets, codes)
        };
        let mut out = text.to_owned();
        if !secrets.is_empty() {
            let list: Vec<&str> = secrets.iter().map(Secret::expose).collect();
            out = scrub_text(&out, &list);
        }
        if !codes.is_empty() {
            let list: Vec<&str> = codes.iter().map(Secret::expose).collect();
            out = scrub_active_otp_codes(&out, &list);
        }
        out
    }

    /// Every secret that is hidden right now, as texts for a scrubber to take out.
    pub fn hidden(&self) -> Vec<String> {
        let (wall, now) = ((self.wall)(), self.now());
        let data = self.data.lock();
        data.recent
            .iter()
            .filter(|(_, expires)| *expires > wall)
            .map(|(secret, _)| secret.expose().to_owned())
            .chain(data.active_codes.iter().filter(|(_, expires)| *expires > now).map(|(code, _)| code.expose().to_owned()))
            .collect()
    }

    /// A timer that forgets a grant or a code when its time is up. Without a runtime there is none:
    /// every read checks the time as well.
    fn expire(&self, key: u64, ttl_ms: i64, what: Expire) -> Option<JoinHandle<()>> {
        let runtime = tokio::runtime::Handle::try_current().ok()?;
        let data = Arc::downgrade(&self.data);
        let notify = self.notify.lock().clone();
        let wait = std::time::Duration::from_millis(u64::try_from(ttl_ms).unwrap_or(0));
        Some(runtime.spawn(async move {
            tokio::time::sleep(wait).await;
            let Some(data) = data.upgrade() else { return };
            let mut data = data.lock();
            match what {
                Expire::Grant => {
                    if let Some(mut grant) = data.grants.remove(&key) {
                        // The task that is running is this one: it must not abort itself.
                        grant.timer = None;
                        for (_, handle) in &grant.handles {
                            data.by_handle.remove(handle);
                        }
                    }
                }
                Expire::Otp => {
                    if let Some(at) = data.otp.iter().position(|entry| entry.serial == key) {
                        let mut entry = data.otp.remove(at);
                        entry.timer = None;
                        drop(data);
                        if let Some(notify) = notify {
                            notify();
                        }
                    }
                }
            }
        }))
    }

    /// How many grants and protected codes are held. For tests and for deciding what to show.
    pub fn held(&self) -> (usize, usize) {
        let data = self.data.lock();
        (data.grants.len(), data.otp.len())
    }
}

#[derive(Clone, Copy)]
enum Expire {
    Grant,
    Otp,
}
