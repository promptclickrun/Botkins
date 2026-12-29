//! A provider view of *already restored* historical read results. Never
//! shorten an active call, a constraint, a summary or the checkpoint input.
//! The original, filtered pair is immutable and can only be expanded as a
//! historical observation. No filesystem access or extra copy on disk.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::time::Instant;

const LIFE: Duration = Duration::from_secs(300);
const MAX_BYTES: usize = 512 * 1024;
const MAX_VIEWS: usize = 16;
const MIN_HISTORY: usize = 48 * 1024;
const MIN_RESULT: usize = 6 * 1024;
const FIRST: usize = 8;
const LAST: usize = 12;

struct View {
    path: String,
    original: String,
    header: String,
    handle: String,
    offered: AtomicBool,
}

impl View {
    fn new(path: &str, text: &str, handle: String) -> Option<Self> {
        let lines = text.lines().collect::<Vec<_>>();
        if lines.len() <= FIRST + LAST || text.starts_with(router::FAILED) {
            return None;
        }
        let first = lines[..FIRST].join("\n");
        let last = lines[lines.len() - LAST..].join("\n");
        let omitted = lines.len() - FIRST - LAST;
        let meta = json!({"snapshot":handle,"path":path,"source":"earlier filtered read, not current file",
            "omittedLines":omitted,"expand":"read with filePath and snapshot only"});
        let header = format!("{meta}\n{first}\n[… {omitted} historical lines omitted …]\n{last}");
        if header.len() * 2 > text.len() {
            return None;
        }
        Some(Self { path: path.into(), original: text.into(), header, handle, offered: AtomicBool::new(false) })
    }
}

pub(super) struct History {
    views: HashMap<String, View>,
    pub access: String,
    revision: u64,
    at: Instant,
}

fn eligible(spec: &Spec) -> bool {
    spec.coding
        && spec.approval == "all"
        && Session::native_candidate(spec)
        && !spec.native_plan
        && spec.plugin_hooks.is_empty()
        && spec.mcp_servers.is_empty()
        && spec.more.get("helper") != Some(&Value::Bool(true))
}

impl History {
    pub fn prepare(spec: &Spec, items: &[Value], prompt: &str, access: Option<&str>, revision: u64) -> Option<Self> {
        let access = access.filter(|s| !s.is_empty())?;
        if !eligible(spec) {
            return None;
        }
        let mut bytes = 0;
        let mut candidates = Vec::new();
        for pair in items.windows(2) {
            let (call, result) = (&pair[0], &pair[1]);
            if call["name"] != "read" || call["type"] != "function_call" || result["type"] != "function_call_output" || call["call_id"] != result["call_id"] {
                continue;
            }
            let Some(id) = call["call_id"].as_str().filter(|id| id.starts_with(HISTORY_CALL_PREFIX)) else { continue };
            let Some(text) = result["output"].as_str().filter(|s| s.len() >= MIN_RESULT && s.len() <= crate::caps::READ_HARD_MAX_BYTES) else { continue };
            let args: Value = serde_json::from_str(call["arguments"].as_str()?).ok()?;
            let path = args["filePath"].as_str()?;
            if path.is_empty() || path.len() > 4096 || args.get("snapshot").is_some() || args.get("ranges").is_some() {
                continue;
            }
            bytes += text.len();
            candidates.push((id, path.to_owned(), text));
        }
        if bytes < MIN_HISTORY || candidates.len() < 2 {
            return None;
        }
        // Keep the most recent large result and explicitly referenced files.
        candidates.pop();
        let mut retained = 0;
        let mut views = HashMap::new();
        for (id, path, text) in candidates {
            if prompt.contains(&path) || retained + text.len() > MAX_BYTES {
                continue;
            }
            // Bind the opaque reference to the authorized historical pair and
            // its live scope. Neither scope nor receipt data leave the host.
            let handle = hex::encode(
                Sha256::new()
                    .chain_update(b"history-view-v1\0")
                    .chain_update(access.as_bytes())
                    .chain_update([0])
                    .chain_update(id.as_bytes())
                    .chain_update([0])
                    .chain_update(text.as_bytes())
                    .finalize(),
            );
            if let Some(view) = View::new(&path, text, handle[..32].to_owned()) {
                views.insert(id.into(), view);
                retained += text.len();
                if views.len() >= MAX_VIEWS {
                    break;
                }
            }
        }
        (!views.is_empty()).then(|| Self { views, at: Instant::now(), access: access.to_owned(), revision })
    }

    fn active(&self, revision: u64) -> bool {
        revision == self.revision && self.at.elapsed() < LIFE
    }

    /// Project only the wire copy after the existing compaction decision.
    /// An old pair outside the selected checkpoint cannot introduce a handle.
    pub fn project(&self, request: &Value, revision: u64) -> Option<Value> {
        if !self.active(revision) {
            return None;
        }
        let items = request["input"].as_array()?;
        let mut changes = Vec::new();
        for (index, item) in items.iter().enumerate() {
            if item["type"] == "function_call_output"
                && let Some(id) = item["call_id"].as_str()
                && let Some(view) = self.views.get(id)
                && item["output"].as_str() == Some(view.original.as_str())
            {
                changes.push((index, view));
            }
        }
        if changes.is_empty() {
            return None;
        }
        let mut out = request.clone();
        for (index, view) in changes {
            out["input"][index]["output"] = Value::String(view.header.clone());
            view.offered.store(true, Ordering::Release);
        }
        Some(out)
    }

    /// Only the exact filtered snapshot named in this turn. File reads for
    /// current facts still go through the ordinary, confined path.
    pub fn expand(&self, args: &Value, revision: Option<u64>) -> Outcome<String> {
        let unavailable = || Failure::new("This historical result is unavailable. Use an ordinary read for current file contents.");
        if !revision.is_some_and(|r| self.active(r)) || args.as_object().is_none_or(|map| map.len() != 2) {
            return Err(unavailable());
        }
        let view = self
            .views
            .values()
            .find(|view| {
                view.offered.load(Ordering::Acquire)
                    && args["snapshot"].as_str() == Some(view.handle.as_str())
                    && args["filePath"].as_str() == Some(view.path.as_str())
            })
            .ok_or_else(unavailable)?;
        Ok(view.original.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Spec, Value) {
        let spec = Spec { coding: true, approval: "all".into(), session_id: "chat".into(), bot_id: Some("bot".into()), ..Spec::default() };
        let mut rows = vec![user_message("Keep the constraints.")];
        for file in 0..5 {
            let id = format!("{HISTORY_CALL_PREFIX}{file}");
            let args = json!({"filePath":format!("{file}.txt")});
            rows.push(json!({"type":"function_call","name":"read","arguments":args.to_string(),"call_id":id}));
            rows.push(tool_result(&id, &format!("first-{file}\n{}hidden-{file}\n{}final-{file}", "é row\n".repeat(970), "π row\n".repeat(550))));
        }
        rows.push(user_message("Correction: do not act."));
        rows.push(tool_result("live", &"unfiltered".repeat(4000)));
        (spec, json!({"instructions":"Stable","input":rows}))
    }

    #[tokio::test(start_paused = true)]
    async fn exact_saved_result_only_until_expiry_or_a_revision_change() {
        let (spec, body) = setup();
        let items = body["input"].as_array().unwrap();
        let view = History::prepare(&spec, items, "Review 2.txt", Some("one"), 3).unwrap();
        let mut args = json!({"filePath":"0.txt","snapshot":view.views[&format!("{HISTORY_CALL_PREFIX}0")].handle});
        assert!(view.expand(&args, Some(3)).is_err());
        let projected = view.project(&body, 3).unwrap();
        assert_eq!(projected["instructions"], body["instructions"]);
        for i in [0, 1, 6, 10, 11, 12] {
            assert_eq!(projected["input"][i], body["input"][i])
        }
        let output = projected["input"][2]["output"].as_str().unwrap();
        assert!(output.contains("first-0") && output.contains("final-0") && output.contains("omittedLines"));
        assert!(!output.contains("hidden-0"));
        assert_eq!(view.expand(&args, Some(3)).unwrap(), body["input"][2]["output"]);
        for r in [None, Some(2), Some(4)] {
            assert!(view.expand(&args, r).is_err())
        }
        assert!(view.project(&body, 4).is_none());
        let other = History::prepare(&spec, items, "", Some("two"), 3).unwrap();
        other.project(&body, 3).unwrap();
        assert!(other.expand(&args, Some(3)).is_err());
        for wrong in [
            json!({"filePath":"0.txt","snapshot":"forged"}),
            json!({"filePath":"new.txt","snapshot":args["snapshot"]}),
            json!({"filePath":"0.txt","snapshot":args["snapshot"],"offset":1}),
        ] {
            assert!(view.expand(&wrong, Some(3)).is_err());
        }
        tokio::time::advance(LIFE - Duration::from_millis(1)).await;
        assert!(view.expand(&args, Some(3)).is_ok());
        tokio::time::advance(Duration::from_millis(1)).await;
        assert!(view.expand(&args, Some(3)).is_err());
        assert!(view.project(&body, 3).is_none());
        args["snapshot"] = Value::Null;
        assert!(view.expand(&args, Some(3)).is_err());
    }

    #[test]
    fn no_view_for_manual_short_unrestored_or_unscoped_results() {
        let (spec, body) = setup();
        let rows = body["input"].as_array().unwrap();
        let create = |s: &Spec| History::prepare(s, rows, "", Some("one"), 1);
        for edit in ["temporary", "sources", "shared", "approval", "hook", "mcp", "plan", "helper", "background", "owner", "coding"] {
            let mut next = spec.clone();
            match edit {
                "temporary" => next.temporary = true,
                "sources" => next.sources_only = true,
                "shared" => {
                    next.more.insert("sharedChat".into(), json!(true));
                }
                "approval" => next.approval = "ask".into(),
                "hook" => next.plugin_hooks.push("onPostToolUse".into()),
                "mcp" => {
                    next.mcp_servers.insert("docs".into(), json!({}));
                }
                "plan" => next.native_plan = true,
                "helper" => {
                    next.more.insert("helper".into(), json!(true));
                }
                "background" => next.unattended = true,
                "owner" => next.bot_id = None,
                _ => next.coding = false,
            }
            assert!(create(&next).is_none(), "{edit}");
        }
        assert!(History::prepare(&spec, rows, "", None, 0).is_none());
        assert!(History::prepare(&spec, &rows[..3], "", Some("one"), 0).is_none());
        let view = create(&spec).unwrap();
        assert!(view.project(&json!({"input":&rows[9..]}), 1).is_none());
        let mut stale = body.clone();
        for i in [2, 4, 6, 8] {
            stale["input"][i]["output"] = json!("replaced");
        }
        assert!(view.project(&stale, 1).is_none());
        let mut forged = body.clone();
        for item in forged["input"].as_array_mut().unwrap() {
            item["call_id"] = json!("new")
        }
        assert!(History::prepare(&spec, forged["input"].as_array().unwrap(), "", Some("one"), 0).is_none());
    }
}
