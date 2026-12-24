//! Finding the tools that may read mail and calendar, and reading the last days through them. Follows `discoverConnectorTools`,
//! `connectorsStatus` and `collectConnectorSegments` of `memory-import.mjs`.
//!
//! This is off until the person starts it. Only tools that read, only those the bot's policy and Background Sync allow, only
//! as many calls and bytes as the limits say; what they answer is cut by [`crate::connectors::filter_payload`].

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use bk_base::{Error, Json, Result, Value, js, json, time};
use bk_core::Workspace;
use bk_tools::background::{allow_background_server, composio_tool_blocked_in_background, is_mac_source_allowed_in_background};

use crate::{
    connectors::{
        ConnectorTool, Window, build_call_args, can_satisfy_required_args, classify_tool, connector_error, filter_payload, is_policy_allowed,
        names_mail_or_calendar, thrown,
    },
    export::Segment,
    importer::Importer,
    limits::{CONNECTORS_MAX_CALLS, CONNECTORS_MAX_DAYS, CONNECTORS_MAX_ITEMS, CONNECTORS_MAX_SOURCE_BYTES, CONNECTORS_MAX_TOTAL_BYTES},
    sources::Scan,
    text::format_import_model_label,
};

/// The tools found, by what they read, each with the name the person sees.
pub struct Found {
    pub mail: Vec<(String, ConnectorTool)>,
    pub calendar: Vec<(String, ConnectorTool)>,
    /// What Background Sync keeps out, by name, once each.
    pub blocked: Vec<String>,
}

/// What a scan read.
pub struct Collected {
    pub available: bool,
    pub mail: Vec<Segment>,
    pub calendar: Vec<Segment>,
    pub used: Vec<String>,
    pub errors: Vec<(String, String)>,
    pub blocked: Vec<String>,
    pub items: usize,
    pub bytes: usize,
}

fn block(blocked: &mut Vec<String>, name: &str) {
    if !blocked.iter().any(|known| known == name) {
        blocked.push(name.to_owned());
    }
}

fn unique(found: &[(String, ConnectorTool)]) -> Vec<Value> {
    let mut seen: Vec<&str> = Vec::new();
    for (label, _) in found {
        if !seen.contains(&label.as_str()) {
            seen.push(label);
        }
    }
    seen.into_iter().map(Value::from).collect()
}

impl Importer {
    fn new_scan(&self, prefix: &str, length: usize) -> Scan {
        let id = format!("{prefix}{}", &bk_base::uuid()[..length]);
        Scan { run_id: id.clone(), chat_id: id, stopped: Arc::new(AtomicBool::new(false)), ended: Arc::new(AtomicBool::new(false)) }
    }

    /// The read-only tools of mail and calendar that this bot may use in the background.
    pub async fn discover(&self, ws: &Arc<Workspace>, bot_id: &str, scan: &Scan) -> Found {
        let settings = ws.read().settings().clone();
        let mut mail: Vec<(String, ConnectorTool)> = Vec::new();
        let mut calendar: Vec<(String, ConnectorTool)> = Vec::new();
        let mut blocked: Vec<String> = Vec::new();
        let sources = &self.sources;

        let mac_mail = bk_base::json::truthy(settings.at("macTools").at("mail")) && settings.at("macTools").at("mail") != "off";
        if mac_mail && !is_mac_source_allowed_in_background(&settings, "mail") {
            block(&mut blocked, "Mac Mail");
        }
        for tool in sources.mac_tools(bot_id, scan) {
            if classify_tool(&tool.name, &tool.server_name) == Some("mail")
                && can_satisfy_required_args(&tool, "mail")
                && is_policy_allowed(&sources.policy(bot_id, scan, &tool))
            {
                mail.push(("Mac Mail".to_owned(), tool));
            }
        }

        let known = sources.servers();
        let listed: Vec<Value> = known.clone().or_else(|| settings_servers(ws)).unwrap_or_default();
        let routing: Vec<Value> = known.unwrap_or_default();
        for server in &listed {
            if server.is_null() || server.at("enabled") == &Value::Bool(false) {
                continue;
            }
            let label = ["name", "id"].iter().find_map(|key| server.filled(key)).unwrap_or_default();
            if names_mail_or_calendar(label) && !allow_background_server(&routing, server, |name| sources.server_setting(bot_id, name)) {
                block(&mut blocked, if label.is_empty() { "MCP server" } else { label });
            }
        }

        let allow: Arc<dyn Fn(&Value) -> bool + Send + Sync> = {
            let (sources, routing, bot_id) = (sources.clone(), routing.clone(), bot_id.to_owned());
            Arc::new(move |server| allow_background_server(&routing, server, |name| sources.server_setting(&bot_id, name)))
        };
        if let Ok(tools) = sources.mcp_tools(bot_id, scan, allow).await {
            for tool in tools {
                let kind = classify_tool(&tool.name, &tool.server_name);
                if !composio_tool_blocked_in_background(&settings, &tool.name).is_empty() {
                    match kind {
                        Some("mail") => block(&mut blocked, "Mail (Composio)"),
                        Some(_) => block(&mut blocked, "Calendar (Composio)"),
                        None => {}
                    }
                    continue;
                }
                let Some(kind) = kind else { continue };
                if !can_satisfy_required_args(&tool, kind) || !is_policy_allowed(&sources.policy(bot_id, scan, &tool)) {
                    continue;
                }
                let label = [Some(tool.server_name.as_str()), tool.family.as_deref(), Some(tool.name.as_str())]
                    .into_iter()
                    .flatten()
                    .find(|label| !label.is_empty())
                    .unwrap_or_default()
                    .to_owned();
                if kind == "mail" {
                    mail.push((label, tool));
                } else {
                    calendar.push((label, tool));
                }
            }
        }
        Found { mail, calendar, blocked }
    }

    /// Which mail and calendar connectors are on and allowed for a bot, without calling any of them.
    pub async fn connectors_status(&self, bot_id: Option<&str>) -> Result<Value> {
        let ws = self.workspace()?;
        let bot_id = self.known_bot(&ws, bot_id)?;
        let scan = self.new_scan("import-probe-", 8);
        let found = self.discover(&ws, &bot_id, &scan).await;
        let (mail, calendar) = (unique(&found.mail), unique(&found.calendar));
        let model = self.resolve_model(&ws, &bot_id).await;
        let label = model.as_ref().map(format_import_model_label).unwrap_or_default();
        let mut answer = json!({
            "available": !mail.is_empty() || !calendar.is_empty(),
            "mail": mail,
            "calendar": calendar,
            "blockedByBackgroundSync": found.blocked,
        });
        if !label.is_empty() {
            answer.as_object_mut().map(|map| map.insert("modelLabel".into(), label.into()));
        }
        Ok(answer)
    }

    /// Reads the last days of mail and calendar. The scan is cancelled with the import; the tools are told by the flag of the [`Scan`].
    pub async fn collect(&self, ws: &Arc<Workspace>, bot_id: &str, days: &Value, cancel: &tokio_util::sync::CancellationToken) -> Result<Collected> {
        let wanted = js::to_number(days);
        let wanted = if wanted.is_nan() || wanted == 0.0 { CONNECTORS_MAX_DAYS as f64 } else { wanted.floor() };
        let window_days = wanted.clamp(1.0, CONNECTORS_MAX_DAYS as f64) as i64;
        let scan = self.new_scan("import-scan-", 12);
        let watch = {
            let (stopped, cancel) = (scan.stopped.clone(), cancel.clone());
            tokio::spawn(async move {
                cancel.cancelled().await;
                stopped.store(true, Ordering::Relaxed);
            })
        };
        let _live = self.sources.begin(&scan);
        let outcome = self.collect_scan(ws, bot_id, window_days, &scan, cancel).await;
        scan.ended.store(true, Ordering::Relaxed);
        watch.abort();
        outcome
    }

    async fn collect_scan(&self, ws: &Arc<Workspace>, bot_id: &str, days: i64, scan: &Scan, cancel: &tokio_util::sync::CancellationToken) -> Result<Collected> {
        let cancelled = || Error::new("Import cancelled.");
        let stopped = || cancel.is_cancelled() || scan.is_stopped();
        let found = self.discover(ws, bot_id, scan).await;
        if found.mail.is_empty() && found.calendar.is_empty() {
            return Ok(Collected {
                available: false,
                mail: Vec::new(),
                calendar: Vec::new(),
                used: Vec::new(),
                errors: Vec::new(),
                blocked: found.blocked,
                items: 0,
                bytes: 0,
            });
        }
        let now = self.now();
        let since = now - days * 24 * 60 * 60 * 1000;
        let (since_iso, until_iso) = (time::iso(since), time::iso(now));
        let window = Window { since_date: js::head(&since_iso, 10).to_owned(), since_iso, until_iso, limit: CONNECTORS_MAX_ITEMS, days };

        let mut collected = Collected {
            available: true,
            mail: Vec::new(),
            calendar: Vec::new(),
            used: Vec::new(),
            errors: Vec::new(),
            blocked: found.blocked.clone(),
            items: 0,
            bytes: 0,
        };
        let mut calls = 0;
        for (kind, list) in [("mail", &found.mail), ("calendar", &found.calendar)] {
            let mut source_bytes = 0usize;
            let mut segments: Vec<Segment> = Vec::new();
            for (label, tool) in list {
                if stopped() {
                    return Err(cancelled());
                }
                if calls >= CONNECTORS_MAX_CALLS || source_bytes >= CONNECTORS_MAX_SOURCE_BYTES || collected.bytes >= CONNECTORS_MAX_TOTAL_BYTES {
                    break;
                }
                calls += 1;
                let args = build_call_args(tool, kind, &window);
                let answer = (tool.call)(args).await;
                if stopped() {
                    return Err(cancelled());
                }
                let answer = match answer {
                    Ok(answer) => answer,
                    Err(error) => {
                        collected.errors.push((label.clone(), thrown(&error)));
                        continue;
                    }
                };
                if let Some(message) = connector_error(&answer) {
                    collected.errors.push((label.clone(), message));
                    continue;
                }
                let remaining = (CONNECTORS_MAX_SOURCE_BYTES - source_bytes).min(CONNECTORS_MAX_TOTAL_BYTES - collected.bytes);
                let filtered = match filter_payload(&answer, kind, since as f64, now as f64, CONNECTORS_MAX_ITEMS, remaining) {
                    Ok(filtered) => filtered,
                    Err(words) => {
                        collected.errors.push((label.clone(), crate::connectors::cut_error(&words)));
                        continue;
                    }
                };
                if let Some(error) = filtered.error {
                    collected.errors.push((label.clone(), error));
                    continue;
                }
                if let Some(reason) = filtered.unverifiable {
                    collected.errors.push((label.clone(), reason.to_owned()));
                    continue;
                }
                if !collected.used.contains(label) {
                    collected.used.push(label.clone());
                }
                if filtered.text.is_empty() {
                    continue;
                }
                source_bytes += filtered.text.len();
                collected.bytes += filtered.text.len();
                collected.items += filtered.item_count;
                segments.push(Segment { file: label.clone(), line: segments.len() as u64 + 1, heading: None, text: filtered.text });
            }
            if kind == "mail" {
                collected.mail = segments;
            } else {
                collected.calendar = segments;
            }
        }
        Ok(collected)
    }
}

/// The servers the state lists, when the host has no list of its own.
fn settings_servers(ws: &Workspace) -> Option<Vec<Value>> {
    ws.read().key("mcpServers").as_array().cloned()
}
