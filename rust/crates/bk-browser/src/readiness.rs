//! Telling a bot that a page is a wall: a dedicated "access denied" page or a human-verification
//! interstitial. Ordinary pages that mention security checks are left alone, a check is never
//! interacted with, and a navigation is never retried or sent to another host.
//!
//! Follows `desktop/desktop/browser/page-readiness.mjs`.

use std::{future::Future, time::Duration};

use bk_base::{Error, Json, Value, js, json};
use regex::Regex;
use std::sync::LazyLock;

// `(?i-u)`: JavaScript's `/i` and `\b` without the `u` flag are ASCII, and so are these.
static DENIED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)^(access denied|request blocked|403 forbidden)(?-u:\b)").expect("a valid pattern"));
static CHALLENGE_TITLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)^(just a moment|security (check|verification)|are you (a )?human|verify (that )?you('re| are) human|attention required)(?-u:\b)")
        .expect("a valid pattern")
});
static CHALLENGE_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)security (verification|check)|checking your browser|verify (that )?you('re| are) human|human verification").expect("a valid pattern")
});

/// What kind of wall a page is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wall {
    Denied,
    Verification,
}

/// Looks at a page's title, dialog, elements and text. A page with a search or text box is a page.
pub fn classify(page: &Value) -> Option<Wall> {
    if !json::truthy(page) || page.truthy("dialog") {
        return None;
    }
    let title = if page.at("title").is_null() { String::new() } else { js::string(page.at("title")) };
    let title = js::trim(&title);
    if DENIED.is_match(title) {
        return Some(Wall::Denied);
    }
    if page.list("elements").iter().any(|element| ["searchbox", "combobox", "textbox"].contains(&element.text("role").unwrap_or(""))) {
        return None;
    }
    let text = if page.at("text").is_null() { String::new() } else { js::string(page.at("text")) };
    (CHALLENGE_TITLE.is_match(title) && CHALLENGE_TEXT.is_match(js::slice(&text, 0, 1500))).then_some(Wall::Verification)
}

/// Looks at the answer of a navigation or a snapshot, and says so when the page is a wall. For a
/// verification page after a navigation it reads again, twice, after 0.9 and 2.1 seconds, as such
/// pages often go on by themselves.
///
/// `read` reads the working tab again; `wait` waits (a test gives a quick one).
pub async fn page_readiness<R, RF, W, WF>(name: &str, result: Value, read: Option<R>, mut wait: W) -> Result<Value, Error>
where
    R: Fn() -> RF,
    RF: Future<Output = Result<Value, Error>>,
    W: FnMut(Duration) -> WF,
    WF: Future<Output = Result<(), Error>>,
{
    let navigation = name == "browser_open" || name == "browser_navigate" || (name == "browser_batch" && result.yes("navigated"));
    let tab_ok = result.at("tabId").as_i64().is_some_and(|id| id.abs() < 9_007_199_254_740_992)
        || result.at("tabId").as_f64().is_some_and(|id| id.fract() == 0.0 && id.abs() < 9.007_199_254_740_992e15);
    if (!navigation && name != "browser_snapshot") || !tab_ok || !result.truthy("browser") || result.truthy("dialog") {
        return Ok(result);
    }
    let mut page = if json::truthy(result.at("snapshot")) { result.at("snapshot").clone() } else { result.clone() };
    let mut status = classify(&page);
    let Some(first) = status else { return Ok(result) };
    status = Some(first);
    if navigation
        && status == Some(Wall::Verification)
        && let Some(read) = &read
    {
        for ms in [900u64, 2100] {
            wait(Duration::from_millis(ms)).await?;
            let next = read().await?;
            if next.at("tabId") != result.at("tabId") || next.at("browser") != result.at("browser") {
                return Err(Error::new("The working tab changed. Read it again before continuing."));
            }
            page = next;
            status = classify(&page);
            let full = page.text("text").is_some_and(|text| !js::trim(text).is_empty()) || !page.list("elements").is_empty() || page.truthy("dialog");
            if status != Some(Wall::Verification) && (status.is_some() || full) {
                break;
            }
            status = Some(Wall::Verification);
        }
    }
    let mut out = result.clone();
    if navigation {
        let fields = out.as_object_mut().ok_or_else(|| Error::new("The working tab changed. Read it again before continuing."))?;
        // A field the page lacks is gone from the answer too (`undefined` is not written).
        for key in ["title", "url"] {
            if page.has(key) {
                fields.insert(key.into(), page.at(key).clone());
            } else {
                fields.shift_remove(key);
            }
        }
        if json::truthy(result.at("snapshot")) {
            fields.insert("snapshot".into(), page.clone());
        }
    }
    let Some(status) = status else { return Ok(out) };
    let fields = out.as_object_mut().ok_or_else(|| Error::new("The working tab changed. Read it again before continuing."))?;
    fields.insert("ok".into(), json!(false));
    match status {
        Wall::Denied => {
            fields.insert("access".into(), json!("denied"));
            fields.insert("note".into(), json!("The site denied this request. Stop here."));
        }
        Wall::Verification => {
            fields.insert("access".into(), json!("verification"));
            fields.insert("needsTakeover".into(), json!(true));
            fields.insert("takeoverReason".into(), json!("captcha"));
            fields.insert(
                "note".into(),
                json!("The site needs human verification. Stop actions on this tab. Ask the person to complete the check here, then read a fresh snapshot."),
            );
        }
    }
    Ok(out)
}
