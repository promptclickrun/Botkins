//! Which of a phone's old uploads a chat still names, so the link's clean-up never removes a file
//! a message attached. Follows desktop/desktop/upload-references.mjs.
//!
//! Messages are read from the database 64 rows at a time, on a thread of their own, so a large
//! history doesn't hold up the host. Any error reading them is given back, and the clean-up then
//! removes nothing.

use std::collections::{HashMap, HashSet};

use bk_base::{Error, Json, Result, Value, js};
use bk_core::Workspace;
use bk_state::Docs;

/// The rows read at a time.
pub const REFERENCE_SLICE: usize = 64;

/// A path as it appears inside a message's JSON, so a match there is a match on the path itself.
fn as_json(path: &str) -> String {
    let quoted = js::stringify(&Value::String(path.to_owned()));
    quoted[1..quoted.len() - 1].to_owned()
}

/// What is still to be found, and what was.
struct Wanted {
    left: HashMap<String, String>,
    found: HashSet<String>,
}

impl Wanted {
    fn look(&mut self, text: &str) {
        let hits: Vec<String> = self.left.keys().filter(|needle| text.contains(needle.as_str())).cloned().collect();
        for needle in hits {
            if let Some(path) = self.left.remove(&needle) {
                self.found.insert(path);
            }
        }
    }
}

/// The `paths` named by a chat message or a task or epic attachment. What is not saved yet is
/// saved first, so the database holds every message.
pub async fn upload_references(ws: &Workspace, paths: &[String]) -> Result<HashSet<String>> {
    let mut wanted = Wanted { left: paths.iter().map(|path| (as_json(path), path.clone())).collect(), found: HashSet::new() };
    let attachments: Vec<String> = {
        let state = ws.read();
        state.docs(Docs::Tasks).iter().filter(|task| !task.list("attachments").is_empty()).map(|task| js::stringify(task.at("attachments"))).collect()
    };
    for slice in attachments.chunks(REFERENCE_SLICE) {
        if wanted.left.is_empty() {
            break;
        }
        slice.iter().for_each(|text| wanted.look(text));
        tokio::task::yield_now().await;
    }
    if wanted.left.is_empty() {
        return Ok(wanted.found);
    }
    ws.store().flush().await?;
    let store = ws.store().clone();
    // All messages may be read for it, and who tidies up can have the connection for a minute.
    let looked = tokio::task::spawn_blocking(move || -> Result<HashSet<String>> {
        let mut after = 0i64;
        while !wanted.left.is_empty() {
            let rows = store.with_long(|conn| {
                let mut next = conn.prepare_cached("SELECT rowid AS id, data FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?")?;
                let rows = next.query_map((after, REFERENCE_SLICE as i64), |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)))?;
                rows.collect::<rusqlite::Result<Vec<(i64, String)>>>()
            })?;
            rows.iter().for_each(|(_, data)| wanted.look(data));
            let Some(last) = rows.last().filter(|_| rows.len() >= REFERENCE_SLICE) else { break };
            after = last.0;
        }
        Ok(wanted.found)
    });
    looked.await.map_err(|_| Error::system("the messages could not be looked through"))?
}
