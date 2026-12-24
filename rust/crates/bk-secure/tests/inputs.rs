//! What the secure inputs keep, over time: approved values, protected one-time codes and the
//! secrets that stay hidden after they were used (`desktop/test/secure-input.test.mjs`).

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use bk_base::json;
use bk_credentials::secret::Secret;
use bk_secure::inputs::{GRANT_TTL_MS, NewOtp, RECENT_TTL_MS, SecureInputs};
use bk_secure::perform::UsePlan;
use bk_secure::plan::describe;

const CANARY: &str = "canary-secret-value-91";

fn plan() -> UsePlan {
    let described = describe(
        &json!({"operation": "bearer_get", "url": "https://example.org/x", "title": "Fetch", "fields": [{"key": "token", "label": "Token", "kind": "secret"}]}),
        false,
    )
    .expect("a plan");
    UsePlan::from_described(&described)
}

fn values(secret: &str) -> Vec<(String, Secret)> {
    vec![("token".to_owned(), Secret::new(secret))]
}

/// A clock a test moves by hand.
fn clock(start: i64) -> (Arc<AtomicI64>, Arc<dyn Fn() -> i64 + Send + Sync>) {
    let now = Arc::new(AtomicI64::new(start));
    let read = now.clone();
    (now, Arc::new(move || read.load(Ordering::SeqCst)))
}

fn new_otp(code: &str, bot: &str, chat: &str) -> NewOtp {
    NewOtp {
        code: Secret::new(code),
        origin: "https://example.org".into(),
        source: "mail".into(),
        sender: "Example".into(),
        bot_id: bot.into(),
        bot_name: "Pip".into(),
        chat_id: chat.into(),
        received_at: 1,
        payment_handle: None,
        tab_id: None,
        browser_device_id: None,
    }
}

#[tokio::test(start_paused = true)]
async fn approved_values_are_for_one_turn_one_bot_all_their_handles_and_one_use() {
    let held = tempfile::tempdir().expect("a folder");
    let ws = common::workspace(held.path());
    let (mine, other) = (common::turn(&ws, "chat", "pip"), common::turn(&ws, "chat", "pip"));
    let (_, wall) = clock(1_000);
    let inputs = SecureInputs::new().with_wall_clock(wall);
    let handles = inputs.keep_grant(&mine, "pip", "chat", plan(), values(CANARY));
    assert_eq!(handles.len(), 1);
    let handle = handles[0].1.clone();
    let named = json!({"token": handle});
    assert!(inputs.find_grant(&mine, "pip", &named).is_some());
    assert!(inputs.find_grant(&mine, "pip", &json!([handle])).is_some(), "a list of handles names the same grant");
    assert!(inputs.find_grant(&other, "pip", &named).is_none(), "another turn of the same chat cannot use it");
    assert!(inputs.find_grant(&mine, "other-bot", &named).is_none(), "another bot cannot use it");
    assert!(inputs.find_grant(&mine, "pip", &json!({"token": "wrong"})).is_none());
    assert!(inputs.find_grant(&mine, "pip", &json!({"other": handle})).is_none(), "a handle under another key is not the grant");
    assert!(inputs.find_grant(&mine, "pip", &json!({})).is_none());
    assert!(inputs.find_grant(&mine, "pip", &json!({"token": handle, "extra": handle})).is_none(), "extra handles are not the whole grant");
    let grant = inputs.take_grant(&handle).expect("the grant");
    let (_, taken) = grant.into_values();
    assert_eq!(taken[0].1.expose(), CANARY);
    assert!(inputs.take_grant(&handle).is_none(), "a grant is used once");
    assert!(inputs.find_grant(&mine, "pip", &named).is_none());
    assert_eq!(inputs.held(), (0, 0));
}

#[tokio::test(start_paused = true)]
async fn approved_values_expire_after_five_minutes_even_if_nobody_asks() {
    let held = tempfile::tempdir().expect("a folder");
    let ws = common::workspace(held.path());
    let turn = common::turn(&ws, "chat", "pip");
    let (now, wall) = clock(1_000);
    let inputs = SecureInputs::new().with_wall_clock(wall);
    let handle = inputs.keep_grant(&turn, "pip", "chat", plan(), values(CANARY))[0].1.clone();
    now.fetch_add(GRANT_TTL_MS - 1, Ordering::SeqCst);
    assert!(inputs.find_grant(&turn, "pip", &json!({"token": handle})).is_some());
    now.fetch_add(1, Ordering::SeqCst);
    assert!(inputs.find_grant(&turn, "pip", &json!({"token": handle})).is_none(), "the time is checked on every read");
    assert_eq!(inputs.held().0, 1, "…and the timer has not yet run");
    tokio::time::sleep(Duration::from_millis(GRANT_TTL_MS as u64 + 10)).await;
    assert_eq!(inputs.held().0, 0, "the timer wipes it");
    assert!(inputs.take_grant(&handle).is_none());
}

#[tokio::test(start_paused = true)]
async fn stopping_a_chat_forgets_its_grants_and_codes_and_stops_its_work() {
    let held = tempfile::tempdir().expect("a folder");
    let ws = common::workspace(held.path());
    let (one, two) = (common::turn(&ws, "chat-1", "pip"), common::turn(&ws, "chat-2", "pip"));
    let inputs = SecureInputs::new();
    let h1 = inputs.keep_grant(&one, "pip", "chat-1", plan(), values(CANARY))[0].1.clone();
    let h2 = inputs.keep_grant(&two, "pip", "chat-2", plan(), values("second-canary-value"))[0].1.clone();
    inputs.keep_otp(new_otp("482913", "pip", "chat-1"));
    inputs.keep_otp(new_otp("135790", "pip", "chat-2"));
    let (_, flight_one) = inputs.begin_flight("chat-1");
    let (_, flight_two) = inputs.begin_flight("chat-2");
    inputs.cancel(Some("chat-1"));
    assert!(inputs.take_grant(&h1).is_none());
    assert!(inputs.take_grant(&h2).is_some(), "another chat keeps its values");
    assert_eq!(inputs.held(), (0, 1));
    assert!(flight_one.is_cancelled());
    assert!(!flight_two.is_cancelled());
    inputs.remember_secrets(&["recent-secret-value"], RECENT_TTL_MS);
    inputs.cancel(Some("chat-2"));
    assert_eq!(inputs.held(), (0, 0));
    assert!(flight_two.is_cancelled());
    assert_eq!(inputs.scrub_recent("recent-secret-value"), "•••", "stopping one chat does not forget what was used");
    inputs.cancel(None);
    assert_eq!(inputs.scrub_recent("recent-secret-value"), "recent-secret-value", "stopping everything does");
}

#[tokio::test(start_paused = true)]
async fn a_protected_code_is_used_once_expires_and_never_listed_with_its_digits() {
    let (now, clock_fn) = clock(10_000);
    let inputs = SecureInputs::new().with_otp(clock_fn.clone(), 600_000).with_wall_clock(clock_fn);
    let handle = inputs.keep_otp(new_otp("482913", "pip", "chat"));
    assert!(handle.starts_with("[credential:") && handle.ends_with(']'));
    let listed = serde_json::to_string(&inputs.list_otp_handles()).expect("json");
    assert!(!listed.contains("482913"), "{listed}");
    assert!(listed.contains(&handle));
    let view = inputs.otp(&handle).expect("the code");
    assert!(view.has_code);
    assert_eq!(view.expires_at, 10_000 + 600_000);
    assert!(inputs.otp_is_current(&handle, view.serial));
    assert!(!inputs.otp_is_current(&handle, view.serial + 1), "a code that replaced it is not it");
    assert!(inputs.take_otp_code(&handle, view.serial + 1).is_none());
    let code = inputs.take_otp_code(&handle, view.serial).expect("the code, once");
    assert_eq!(code.expose(), "482913");
    assert!(inputs.take_otp_code(&handle, view.serial).is_none());
    assert!(inputs.otp(&handle).is_none());
    assert_eq!(inputs.scrub_recent("code 482913 here"), "code ••• here", "a used code is hidden from then on");
    now.fetch_add(600_000, Ordering::SeqCst);
    assert_eq!(inputs.scrub_recent("code 482913 here"), "code 482913 here", "…for as long as a code lives");
    let second = inputs.keep_otp(new_otp("135790", "pip", "chat"));
    now.fetch_add(599_999, Ordering::SeqCst);
    assert_eq!(inputs.list_otp_handles().len(), 1);
    now.fetch_add(1, Ordering::SeqCst);
    assert!(inputs.list_otp_handles().is_empty(), "a code past its time is not listed");
    assert!(inputs.take_otp_code(&second, 1).is_none());
}

#[tokio::test(start_paused = true)]
async fn a_protected_code_is_wiped_by_its_timer_and_tells_the_host() {
    let told = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let inputs = SecureInputs::new();
    let counter = told.clone();
    inputs.on_change(Arc::new(move || {
        counter.fetch_add(1, Ordering::SeqCst);
    }));
    let handle = inputs.keep_otp(new_otp("482913", "pip", "chat"));
    assert_eq!(told.load(Ordering::SeqCst), 1);
    tokio::time::sleep(Duration::from_secs(601)).await;
    assert!(inputs.otp(&handle).is_none());
    assert_eq!(told.load(Ordering::SeqCst), 2, "the timer tells the host that a code is gone");
    let other = inputs.keep_otp(new_otp("111111", "pip", "chat"));
    assert!(inputs.revoke_otp_handle(&json!(other)));
    assert!(!inputs.revoke_otp_handle(&json!(other)));
    assert!(!inputs.revoke_otp_handle(&json!("")));
    assert!(!inputs.revoke_otp_handle(&json!(5)));
    let by_id = inputs.keep_otp(new_otp("222222", "pip", "chat"));
    let id = inputs.otp(&by_id).expect("the code").id;
    assert!(inputs.revoke_otp_handle(&json!(format!("  {id}  "))), "an id is found too");
}

#[tokio::test(start_paused = true)]
async fn at_most_thirty_two_protected_codes_are_kept_and_the_oldest_goes_first() {
    let (now, clock_fn) = clock(1);
    let inputs = SecureInputs::new().with_otp(clock_fn, 600_000);
    let mut handles = Vec::new();
    for at in 0..34 {
        now.fetch_add(1, Ordering::SeqCst);
        handles.push(inputs.keep_otp(new_otp(&format!("{:06}", 100_000 + at), "pip", "chat")));
    }
    assert_eq!(inputs.held().1, 32);
    assert!(inputs.otp(&handles[0]).is_none() && inputs.otp(&handles[1]).is_none());
    assert!(inputs.otp(&handles[2]).is_some() && inputs.otp(&handles[33]).is_some());
    let listed = inputs.list_otp_handles();
    assert_eq!(listed[0].get("handle"), Some(&json!(handles[33])), "newest first");
}

#[tokio::test(start_paused = true)]
async fn used_secrets_stay_hidden_for_ten_minutes_with_a_cap_and_a_minimum_length() {
    let (now, clock_fn) = clock(1_000);
    let inputs = SecureInputs::new().with_otp(clock_fn.clone(), 600_000).with_wall_clock(clock_fn);
    inputs.remember_secrets(&["abc", "four", "a long secret value"], RECENT_TTL_MS);
    assert_eq!(inputs.hidden(), ["four", "a long secret value"], "a secret of fewer than four characters is not kept");
    assert_eq!(inputs.scrub_recent("abc four a long secret value"), "abc four •••", "the scrubber itself leaves out a value too short to be worth hiding");
    let key = inputs.recent_scrub_key();
    inputs.remember_secrets(&["four"], RECENT_TTL_MS);
    assert_eq!(inputs.recent_scrub_key(), key, "the same secret again changes nothing a reader keeps");
    now.fetch_add(RECENT_TTL_MS - 1, Ordering::SeqCst);
    assert_eq!(inputs.scrub_recent("a long secret value"), "•••");
    now.fetch_add(1, Ordering::SeqCst);
    assert_eq!(inputs.scrub_recent("a long secret value"), "a long secret value");
    assert_ne!(inputs.recent_scrub_key(), key, "an expiry changes the key");
    assert!(!inputs.has_recent_secrets());
    let many: Vec<String> = (0..70).map(|at| format!("secret-number-{at:02}")).collect();
    let refs: Vec<&str> = many.iter().map(String::as_str).collect();
    inputs.remember_secrets(&refs, RECENT_TTL_MS);
    let hidden = inputs.hidden();
    assert_eq!(hidden.len(), 64, "at most 64 are kept");
    assert!(!hidden.contains(&"secret-number-00".to_owned()) && hidden.contains(&"secret-number-69".to_owned()), "the oldest go first");
}

#[tokio::test(start_paused = true)]
async fn a_code_of_six_digits_or_more_is_also_a_used_secret_and_active_codes_are_capped() {
    let (_now, clock_fn) = clock(1_000);
    let inputs = SecureInputs::new().with_otp(clock_fn.clone(), 600_000).with_wall_clock(clock_fn);
    inputs.remember_otp_code("123456", 600_000);
    inputs.remember_otp_code("1234", 600_000);
    inputs.remember_otp_code("123", 600_000);
    inputs.remember_otp_code("12345678a", 600_000);
    let hidden = inputs.hidden();
    assert!(hidden.contains(&"123456".to_owned()));
    assert!(hidden.contains(&"1234".to_owned()));
    assert!(!hidden.contains(&"123".to_owned()));
    for at in 0..40 {
        inputs.remember_otp_code(&format!("{:04}", 5000 + at), 600_000);
    }
    let codes: Vec<String> = inputs.hidden().into_iter().filter(|code| code.len() == 4).collect();
    assert_eq!(codes.len(), 32, "at most 32 active codes");
    assert!(!codes.contains(&"1234".to_owned()), "the oldest go first");
}
