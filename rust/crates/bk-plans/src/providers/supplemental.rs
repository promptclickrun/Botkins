//! The Claude model ids that Botkins lists beside the ones Claude Code offers, as
//! `desktop/desktop/providers/supplemental.mjs`.
//!
//! A list comes with the app. Only an explicit refresh of the models asks GitHub for a newer one, and
//! nothing about the person or their plan goes with that request. Only ids are taken from the answer:
//! never names, abilities, aliases, defaults or routing.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value};
use bk_gateway::{HttpClient, HttpRequest, Redirects};
use futures_util::StreamExt;
use parking_lot::Mutex;
use regex::Regex;
use tokio_util::sync::CancellationToken;

const URL: &str = "https://raw.githubusercontent.com/promptclickrun/Botkins/main/desktop/desktop/providers/supplemental.json";
/// The whole answer, its body included.
const WAIT: Duration = Duration::from_millis(2500);
const MOST_BYTES: usize = 16_384;

/// The ids in a list file, when all of it can be taken.
fn ids(document: &Value) -> Option<Vec<String>> {
    if document.at("version").as_f64() != Some(1.0) {
        return None;
    }
    let listed = document.at("claude").as_array().filter(|listed| listed.len() <= 128)?;
    let explicit = Regex::new(r"^claude-[a-z]+-[0-9]+(?:-[0-9]+)*$").expect("a fixed pattern");
    let mut ids: Vec<String> = Vec::new();
    for id in listed {
        let id = id.as_str().filter(|id| id.len() <= 80 && explicit.is_match(id))?;
        if !ids.iter().any(|held| held == id) {
            ids.push(id.to_owned());
        }
    }
    Some(ids)
}

/// The list as this process last read it well.
pub struct Supplemental {
    http: Arc<dyn HttpClient>,
    ids: Mutex<Vec<String>>,
    /// Held while the list is read, so those who ask meanwhile share that read.
    reading: tokio::sync::Mutex<()>,
    reads: AtomicU64,
}

impl Supplemental {
    pub fn new(http: Arc<dyn HttpClient>) -> Self {
        let bundled = serde_json::from_str::<Value>(include_str!("../../../../../desktop/desktop/providers/supplemental.json")).unwrap_or_default();
        Self { http, ids: Mutex::new(ids(&bundled).unwrap_or_default()), reading: tokio::sync::Mutex::default(), reads: AtomicU64::new(0) }
    }

    pub fn ids(&self) -> Vec<String> {
        self.ids.lock().clone()
    }

    /// Reads the newer list. One that can't be had, or can't all be taken, leaves the last one.
    pub async fn refresh(&self) {
        let before = self.reads.load(Ordering::SeqCst);
        let _reading = self.reading.lock().await;
        if self.reads.load(Ordering::SeqCst) != before {
            return;
        }
        if let Ok(Some(newer)) = tokio::time::timeout(WAIT, self.load()).await {
            *self.ids.lock() = newer;
        }
        self.reads.fetch_add(1, Ordering::SeqCst);
    }

    async fn load(&self) -> Option<Vec<String>> {
        let mut request = HttpRequest::get(URL);
        request.redirects = Redirects::Refuse;
        let answer = self.http.send(request, CancellationToken::new()).await.ok()?;
        if !(200..300).contains(&answer.status) {
            return None;
        }
        let mut body = answer.body;
        let mut bytes = Vec::new();
        while let Some(chunk) = body.next().await {
            bytes.extend_from_slice(&chunk.ok()?);
            if bytes.len() > MOST_BYTES {
                return None;
            }
        }
        ids(&serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()?)
    }
}
