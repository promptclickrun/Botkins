//! Replays the golden vectors of tests/golden (written by tests/generate.mjs from the real JavaScript modules) on the Rust ports:
//! pure.json is one answer per function and argument list, goals.json is a script on a goal folder (what each step answered, and the
//! files left in the end). A failure names the function and what differs.

use std::path::Path;

use bk_base::{Error, Json, Map, Result, Value, json};
use bk_routines::panels::{checked_state, clean_asks};
use bk_spaces::{
    board::is_showing,
    goal_study::format_goal_briefing_letter,
    goal_workspaces as goals,
    model_json::{parse_model_json, safe_stop_reason},
    panel_snapshot::{SnapshotFrames, build_static_panel_snapshot, panel_has_sqlite_frames, sanitize_inert_html},
    space_events::{SpaceEventQueue, hand_space_events},
};
use regex::Regex;

fn golden(name: &str) -> Vec<Value> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(name);
    serde_json::from_str(&std::fs::read_to_string(path).expect("the golden file")).expect("JSON")
}

/// A value as the JavaScript would write it: whole floats are integers, and the objects' fields in any order.
fn canon(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(f) if number.is_f64() && f.fract() == 0.0 && f.abs() < 1e15 => Value::from(f as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(canon).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            Value::Object(keys.into_iter().map(|key| (key.clone(), canon(&map[key]))).collect())
        }
        other => other.clone(),
    }
}

/// What the random and the clock make different: the ids of entries (a time and random bits) and `updatedAt` (a file's time).
fn plain(value: &Value, ids: &Regex) -> Value {
    match value {
        Value::String(text) => Value::String(ids.replace_all(text, "<id>").into_owned()),
        Value::Array(items) => Value::Array(items.iter().map(|item| plain(item, ids)).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, item)| {
                    let item = if key == "updatedAt" && item.is_number() { Value::String("T".into()) } else { plain(item, ids) };
                    (ids.replace_all(key, "<id>").into_owned(), item)
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

fn short(value: &Value) -> String {
    let text = value.to_string();
    if text.chars().count() > 400 { format!("{}…", text.chars().take(400).collect::<String>()) } else { text }
}

/// What a case expects of an answer: `{ok}`, `{error}`, or neither (the JavaScript answered `undefined`).
fn outcome(answer: Result<Option<Value>>) -> Value {
    match answer {
        Ok(Some(value)) => json!({"ok": value}),
        Ok(None) => json!({}),
        Err(error) => json!({"error": error.to_string()}),
    }
}

fn expected(case: &Value) -> Value {
    let mut out = Map::new();
    for key in ["ok", "error"] {
        if let Some(value) = case.get(key) {
            out.insert(key.into(), value.clone());
        }
    }
    Value::Object(out)
}

fn text(args: &[Value], at: usize) -> &str {
    args.get(at).and_then(Value::as_str).unwrap_or_default()
}

fn int(args: &[Value], at: usize) -> i64 {
    args.get(at).and_then(Value::as_f64).map_or(0, |number| number as i64)
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}

/// The pages and databases a snapshot case lists: `{ frameId: { html, data, sqlite, tables, gone } }`.
struct Table(Value);

impl SnapshotFrames for Table {
    fn html(&self, frame: &str) -> Result<String> {
        let found = self.0.at(frame);
        if !found.is_object() || json::truthy(found.at("gone")) {
            return Err(Error::new("This view no longer exists."));
        }
        Ok(found.text("html").unwrap_or_default().to_owned())
    }
    fn data(&self, frame: &str) -> Result<Value> {
        Ok(self.0.at(frame).at("data").clone())
    }
    fn has_sqlite(&self, frame: &str) -> bool {
        json::truthy(self.0.at(frame).at("sqlite"))
    }
    fn static_tables(&self, frame: &str) -> Result<Map> {
        Ok(self.0.at(frame).at("tables").as_object().cloned().unwrap_or_default())
    }
}

fn pure(case: &Value) -> Result<Option<Value>> {
    let args = case.list("args");
    let ok = |value: Value| Ok(Some(value));
    match case.text("fn").unwrap_or_default() {
        "sanitizeInertHtml" => ok(sanitize_inert_html(text(args, 0)).into()),
        "buildStaticPanelSnapshot" => ok(build_static_panel_snapshot(&args[0], &Table(args[1].clone()), int(args, 2), json::truthy(&args[3]))?),
        "panelHasSqliteFrames" => {
            let table = Table(args[1].clone());
            let frames: Option<&dyn SnapshotFrames> = if json::truthy(&args[2]) { Some(&table) } else { None };
            ok(panel_has_sqlite_frames(&args[0], frames).into())
        }
        "handSpaceEvents" => {
            let mut seen = Vec::new();
            hand_space_events(&args[0], |event| seen.push(Value::Object(event.clone())));
            ok(Value::Array(seen))
        }
        "handSpaceEventsNotList" => {
            let mut seen = Vec::new();
            hand_space_events(&args[0], |event| seen.push(Value::Object(event.clone())));
            ok(Value::Array(seen))
        }
        "spaceEventQueue" => {
            let mut queue = SpaceEventQueue::new(int(args, 0) as usize);
            let mut taken = Vec::new();
            for step in args[1].as_array().map(Vec::as_slice).unwrap_or_default() {
                let step = step.as_array().cloned().unwrap_or_default();
                if step[0] == "add" {
                    queue.add(step[1].clone());
                } else {
                    taken.push(Value::Array(queue.take(step[1].as_u64().map(|most| most as usize))));
                }
            }
            ok(Value::Array(taken))
        }
        "parseModelJson" => ok(parse_model_json(text(args, 0), args.get(1).and_then(Value::as_str)).unwrap_or(Value::Null)),
        "safeStopReason" => ok(safe_stop_reason(args.first().and_then(Value::as_str)).into()),
        "assertSafeGoalId" => ok(goals::assert_safe_goal_id(text(args, 0))?.into()),
        "assertSafeBotId" => ok(goals::assert_safe_bot_id(text(args, 0))?.into()),
        "assertSafeNoteRelPath" => ok(goals::assert_safe_note_rel_path(text(args, 0))?.into()),
        "parseBriefMetadata" => ok(goals::parse_brief_metadata(text(args, 0), text(args, 1))),
        "normalizeStudyState" => ok(goals::normalize_study_state(&args[0], int(args, 1)).unwrap_or(Value::Null)),
        "buildGoalLeadEntry" => {
            let secrets = strings(&args[4]);
            let secrets: Vec<&str> = secrets.iter().map(String::as_str).collect();
            ok(goals::build_goal_lead_entry(text(args, 0), &args[1], int(args, 2), args[3].as_str().unwrap_or("upkeep:goal-study"), &secrets)?)
        }
        "doesContextConfirmLead" => ok(goals::does_context_confirm_lead(&args[0], text(args, 1)).into()),
        "formatGoalLeadsPromptSection" => ok(goals::format_goal_leads_prompt_section(args[0].as_array().map(Vec::as_slice).unwrap_or_default()).into()),
        "buildGoalLetterA2UIMessages" => ok(Value::Array(goals::build_goal_letter_a2ui_messages(&args[0], &args[1], &args[2], json::truthy(&args[3]))?)),
        "buildGoalLetterReadUpdateMessages" => {
            ok(Value::Array(goals::build_goal_letter_read_update_messages(text(args, 0), text(args, 1), json::truthy(&args[2]))))
        }
        "formatGoalBriefingLetter" => {
            let given = &args[0];
            let secrets = strings(given.at("secrets"));
            let secrets: Vec<&str> = secrets.iter().map(String::as_str).collect();
            ok(format_goal_briefing_letter(
                given.text("goalTitle").unwrap_or_default(),
                given.text("date").unwrap_or_default(),
                given.at("headline"),
                given.at("body"),
                given.at("nextStep"),
                &secrets,
            )
            .map_or(Value::Null, Value::from))
        }
        "isShowing" => ok(is_showing(&args[0], int(args, 1)).into()),
        "checkedState" => ok(checked_state(&args[0])?),
        "cleanAsks" => ok(Value::from(clean_asks(&args[0])?)),
        other => Err(Error::new(format!("no function {other}"))),
    }
}

#[test]
fn the_pure_functions_answer_as_the_javascript_did() {
    let ids = Regex::new("gol_[0-9A-Z]{26}").expect("a pattern");
    let cases = golden("pure.json");
    assert!(cases.len() > 250, "the golden file has its cases");
    let mut failures = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let got = outcome(pure(case));
        let (want, got) = (canon(&plain(&expected(case), &ids)), canon(&plain(&got, &ids)));
        if want != got {
            failures.push(format!(
                "#{index} {} {}\n    expected {}\n    got      {}",
                case.text("fn").unwrap_or_default(),
                short(case.at("args")),
                short(&want),
                short(&got)
            ));
        }
    }
    eprintln!("{} pure cases compared", cases.len());
    assert!(failures.is_empty(), "{} differences:\n{}", failures.len(), failures.iter().take(30).cloned().collect::<Vec<_>>().join("\n"));
}

// ── The script on a goal folder ────────────────────────────────────────────────────────────────

fn tree(root: &Path) -> Value {
    fn walk(path: &Path, rel: &str, out: &mut Map) {
        let Ok(read) = std::fs::read_dir(path) else { return };
        let mut names: Vec<String> = read.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in names {
            let full = path.join(&name);
            let item = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if full.is_dir() {
                walk(&full, &item, out);
            } else if let Ok(content) = std::fs::read_to_string(&full) {
                out.insert(item, content.into());
            }
        }
    }
    let mut out = Map::new();
    walk(root, "", &mut out);
    Value::Object(out)
}

fn number(value: &Value, default: f64) -> f64 {
    value.as_f64().unwrap_or(default)
}

fn step(dir: &Path, step: &Value, lead: &mut Option<String>) -> Result<Option<Value>> {
    let args: Vec<Value> = {
        let substituted = serde_json::to_string(step.at("args")).unwrap_or_default().replace("{lead0}", lead.as_deref().unwrap_or("none"));
        serde_json::from_str::<Value>(&substituted).ok().and_then(|value| value.as_array().cloned()).unwrap_or_default()
    };
    let secrets = strings(step.at("secrets"));
    let secrets: Vec<&str> = secrets.iter().map(String::as_str).collect();
    let (goal, ok) = (text(&args, 0), |value: Value| Ok(Some(value)));
    match step.text("fn").unwrap_or_default() {
        "readGoalWorkspace" => {
            let given = &args[1];
            let mut options = goals::WorkspaceRead::default();
            options.progress_limit = number(given.at("progressLimit"), options.progress_limit);
            options.brief_limit = number(given.at("briefLimit"), options.brief_limit);
            options.include_brief_content = given.get("includeBriefContent").map_or(options.include_brief_content, json::truthy);
            options.include_archived_briefs = json::truthy(given.at("includeArchivedBriefs"));
            options.notes_limit = number(given.at("notesLimit"), options.notes_limit);
            options.include_note_content = json::truthy(given.at("includeNoteContent"));
            options.files_limit = number(given.at("filesLimit"), options.files_limit);
            ok(goals::read_goal_workspace(dir, goal, &options, None)?)
        }
        "writeGoalMd" => ok(goals::write_goal_md(dir, goal, text(&args, 1), &secrets)?),
        "readGoalMd" => ok(goals::read_goal_md(dir, goal)?.into()),
        "appendGoalProgress" => {
            let given = &args[1];
            let mut input = goals::ProgressInput::new(given.text("text").unwrap_or_default());
            input.bot_id = given.text("botId");
            input.source = given.get("source").cloned();
            input.confidence = given.number("confidence");
            input.tags = given.list("tags").to_vec();
            input.secrets = secrets.iter().map(|secret| (*secret).to_owned()).collect();
            ok(goals::append_goal_progress(dir, goal, &input, None, given.number("now").map_or(0, |now| now as i64))?)
        }
        "readGoalProgress" => {
            let given = &args[1];
            let options = goals::ProgressRead {
                limit: number(given.at("limit"), 50.0),
                since: number(given.at("since"), 0.0),
                include_tombstoned: json::truthy(given.at("includeTombstoned")),
            };
            ok(goals::read_goal_progress(dir, goal, &options)?)
        }
        "writeGoalBrief" => {
            let given = &args[1];
            let input = goals::BriefWrite {
                date: given.text("date").unwrap_or_default(),
                content: given.text("content").unwrap_or_default(),
                bypass_weekly_cap: json::truthy(given.at("bypassWeeklyCap")),
                secrets: secrets.iter().map(|secret| (*secret).to_owned()).collect(),
            };
            ok(goals::write_goal_brief(dir, goal, &input, int(&args, 2))?)
        }
        "canWriteWeeklyBrief" => ok(goals::can_write_weekly_brief(dir, goal, int(&args, 1))?),
        "listGoalBriefs" => {
            let given = &args[1];
            let options = goals::BriefList {
                include_archived: json::truthy(given.at("includeArchived")),
                include_content: json::truthy(given.at("includeContent")),
                limit: number(given.at("limit"), 20.0),
            };
            ok(goals::list_goal_briefs(dir, goal, &options, None)?)
        }
        "readGoalBrief" => ok(goals::read_goal_brief(dir, goal, text(&args, 1), None)?.unwrap_or(Value::Null)),
        "markGoalLetterRead" => ok(goals::mark_goal_letter_read(dir, goal, text(&args, 1), json::truthy(&args[2]), int(&args, 3))?),
        "isGoalLetterRead" => ok(goals::is_goal_letter_read(dir, goal, text(&args, 1))?.into()),
        "getGoalLetterSummary" => ok(goals::get_goal_letter_summary(dir, goal, None)?.unwrap_or(Value::Null)),
        "writeGoalNote" => {
            let written = goals::write_goal_note(dir, goal, text(&args, 1), text(&args, 2), &secrets)?;
            // As the recording: the next note is a newer one, also where file times are kept in ticks.
            std::thread::sleep(std::time::Duration::from_millis(20));
            ok(written)
        }
        "listGoalNotes" => {
            let given = &args[1];
            let options =
                goals::NoteList { limit: number(given.at("limit"), 50.0), include_content: json::truthy(given.at("includeContent")), max_content_bytes: 8192 };
            ok(goals::list_goal_notes(dir, goal, &options)?)
        }
        "listGoalFiles" => ok(goals::list_goal_files(dir, goal, args.get(1).and_then(Value::as_f64).unwrap_or(f64::NAN))?),
        "writeGoalStudy" => ok(goals::write_goal_study(dir, goal, &args[1], int(&args, 2))?),
        "readGoalStudy" => ok(goals::read_goal_study(dir, goal)?.unwrap_or(Value::Null)),
        "goalFolderExists" => ok(goals::goal_folder_exists(dir, goal).into()),
        "upsertGoalLead" => {
            let made = goals::upsert_goal_lead(dir, goal, &args[1], None, int(&args, 2), "upkeep:goal-study", &[])?;
            if lead.is_none() {
                *lead = made.at("entry").text("id").map(str::to_owned);
            }
            ok(made)
        }
        "readGoalLeads" => {
            let given = &args[1];
            let now = given.number("now").map_or_else(bk_base::now_ms, |now| now as i64);
            ok(Value::Array(goals::read_goal_leads(dir, goal, json::truthy(given.at("includeResolved")), now)?))
        }
        "findMatchingGoalLeads" => {
            let given = &args[2];
            let now = given.number("now").map_or_else(bk_base::now_ms, |now| now as i64);
            ok(Value::Array(goals::find_matching_goal_leads(
                dir,
                goal,
                text(&args, 1),
                now,
                given.number("max").map_or(3, |max| max as usize),
                json::truthy(given.at("markOffered")),
            )?))
        }
        "resolveGoalLead" => {
            let given = &args[3];
            let now = given.number("now").map_or_else(bk_base::now_ms, |now| now as i64);
            ok(goals::resolve_goal_lead(dir, goal, text(&args, 1), text(&args, 2), given.text("goalId"), now, "owner")?.unwrap_or(Value::Null))
        }
        "pruneGoalLeads" => ok(goals::prune_goal_leads(dir, goal, int(&args, 1))?),
        "tree" => ok(tree(dir)),
        "deleteGoalLetterReadState" => ok(goals::delete_goal_letter_read_state(dir, goal)?.into()),
        "deleteGoalWorkspace" => ok(goals::delete_goal_workspace(dir, goal)?),
        other => Err(Error::new(format!("no function {other}"))),
    }
}

#[test]
fn a_goal_folder_behaves_as_the_javascript_one_did() {
    let ids = Regex::new("gol_[0-9A-Z]{26}").expect("a pattern");
    let scripts = golden("goals.json");
    let mut failures = Vec::new();
    let mut steps = 0;
    for script in &scripts {
        let folder = tempfile::tempdir().expect("a temporary folder");
        let dir = folder.path();
        let mut lead = None;
        for (index, want) in script.list("steps").iter().enumerate() {
            let got = outcome(step(dir, want, &mut lead).map_err(|error| Error::new(error.to_string().replace(&dir.to_string_lossy().into_owned(), "<data>"))));
            steps += 1;
            let (want_outcome, got) = (canon(&plain(&expected(want), &ids)), canon(&plain(&got, &ids)));
            if want_outcome != got {
                failures.push(format!(
                    "{} #{index} {}\n    expected {}\n    got      {}",
                    script.text("name").unwrap_or_default(),
                    want.text("fn").unwrap_or_default(),
                    short(&want_outcome),
                    short(&got)
                ));
            }
        }
    }
    eprintln!("{steps} goal folder steps compared");
    assert!(failures.is_empty(), "{} differences:\n{}", failures.len(), failures.iter().take(20).cloned().collect::<Vec<_>>().join("\n"));
}
