//! A saved password that is filled into a page and submitted: what the answer says is what happened to the submission, however long the browser
//! takes to come to it. Every password is made up.

mod common;

use std::{
    sync::{Arc, Mutex, atomic::Ordering},
    time::Duration,
};

use bk_base::{Json, Value, json};
use bk_browser::secure::{FillOptions, SecureError};
use bk_checkout::scripts::SECURE_FILL;
use common::*;

const PASSWORD: &str = "made-up-password-71";

struct SignIn {
    page: Fixture,
    /// Every path that was asked for.
    events: Arc<Mutex<Vec<String>>>,
}

impl SignIn {
    /// A sign-in page whose form runs `submit`, on a site that takes 3 seconds to answer `/session`.
    async fn new(submit: &str) -> Option<Self> {
        let html = format!(
            r#"<form method="post" action="/session"><input type="password" name="password"><button>Sign in</button></form>
            <script>document.forms[0].onsubmit = event => {{ fetch('/pressed', {{ keepalive: true }}); {submit} }};</script>"#
        );
        let html = document(&html, true);
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        let pages = move |path: &str| {
            seen.lock().expect("events").push(path.to_owned());
            if path == "/session" {
                // In place: the other tasks, and their timers, go on meanwhile.
                tokio::task::block_in_place(|| std::thread::sleep(Duration::from_secs(3)));
            }
            Some(("text/html", html.clone()))
        };
        Some(Self { page: Fixture::serving(pages, "/login", None).await?, events })
    }

    async fn fill(&self) -> Result<Value, Box<SecureError>> {
        let payload = json!({
            "tabId": self.page.tab_id, "origin": self.page.origin, "allowLocalHttp": true, "submit": true,
            "fields": [{"key": "password", "name": "password", "kind": "password", "value": PASSWORD}],
        });
        self.page.engine.secure_fill(&payload, FillOptions { script: SECURE_FILL, cancel: None }).await.map_err(Box::new)
    }

    fn asked(&self, path: &str) -> usize {
        self.events.lock().expect("events").iter().filter(|seen| *seen == path).count()
    }
}

/// Signs in on a page that goes to another site when it is submitted, on a computer where the browser comes to that only after `delay`.
async fn is_stopped_after(delay: Duration) {
    let submit = "event.preventDefault(); location.assign(`http://localhost:${location.port}/away`);";
    let Some(site) = SignIn::new(submit).await else { return };
    let (_listening, held) = hold_leaving(&site.page.engine, site.page.tab_id, delay).await;
    let answer = site.fill().await;
    assert_eq!(held.load(Ordering::SeqCst), 1, "the page's leaving was held");
    let error = answer.expect_err("the submission was stopped");
    assert_eq!(error.secure_code.as_deref(), Some("cross_site_submit"), "{error:?}");
    assert!(!format!("{error:?}").contains(PASSWORD), "{error:?}");
    pause(300).await;
    assert_eq!(site.asked("/away"), 0, "nothing reached the other site");
    assert_eq!(site.asked("/pressed"), 1, "it was submitted once");
    site.page.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sign_in_that_is_stopped_late_is_not_called_submitted() {
    is_stopped_after(Duration::from_millis(1200)).await;
}

/// Later than the watch of a fill lasts when the page sends nothing to another site.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sign_in_that_is_stopped_very_late_is_still_stopped() {
    is_stopped_after(Duration::from_millis(3500)).await;
}

/// The site may take its time with the password: that it was sent to the site is known before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sign_in_at_a_slow_site_is_submitted() {
    for submit in ["", "event.preventDefault(); fetch('/session', { method: 'POST' });"] {
        let Some(site) = SignIn::new(submit).await else { return };
        let result = site.fill().await.unwrap_or_else(|error| panic!("{submit}: {error:?}"));
        assert_eq!(result.at("submitted"), &json!(true), "{submit}: {result}");
        assert_eq!((site.asked("/pressed"), site.asked("/session")), (1, 1), "{submit}: it was submitted once");
        site.page.close().await;
    }
}
