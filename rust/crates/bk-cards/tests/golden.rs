//! Replays what the JavaScript answered (`tests/golden/*.json`, made by `tests/generate.mjs`) and checks
//! the Rust crate gives the same value, with its keys in the same order, or the same refusal.

use std::path::PathBuf;
use std::sync::Arc;

use bk_cards::path_detector::{find_path_spans, is_linkable_path};
use serde_json::{Value, json};

/// The moment the generator holds the JavaScript clock at (2026-01-15T12:30:45.123Z).
#[allow(dead_code)]
const FIXED_NOW: i64 = 1_768_480_245_123;

/// One recorded call: the input, and the value or the message of the refusal.
struct Case {
    input: Value,
    output: Result<Value, String>,
}

fn cases(file: &str, name: &str) -> Vec<Case> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{file}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let body: Value = serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let rows = body.get(name).and_then(Value::as_array).unwrap_or_else(|| panic!("{file}.json has no {name}"));
    rows.iter()
        .map(|row| Case {
            input: row["i"].clone(),
            output: match row.get("e") {
                Some(message) => Err(message.as_str().unwrap_or_default().to_owned()),
                None => Ok(row.get("o").cloned().unwrap_or(Value::Null)),
            },
        })
        .collect()
}

/// A whole number is a whole number whichever way it was written.
fn canonical(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9_007_199_254_740_992.0 && number.as_i64().is_none() => Value::from(float as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, value)| (key.clone(), canonical(value))).collect()),
        other => other.clone(),
    }
}

/// Runs `run` on every recorded input and compares; reports the first differences with the input.
fn replay(file: &str, name: &str, run: impl Fn(&Value) -> Result<Value, String>) {
    replay_cases(file, name, cases(file, name), run);
}

fn replay_cases(file: &str, name: &str, all: Vec<Case>, run: impl Fn(&Value) -> Result<Value, String>) {
    let mut wrong = Vec::new();
    for case in &all {
        let got = run(&case.input).map(shrink);
        let same = match (&got, &case.output) {
            (Ok(a), Ok(b)) => serde_json::to_string(&canonical(a)).ok() == serde_json::to_string(&canonical(b)).ok(),
            (Err(a), Err(b)) => a == b,
            _ => false,
        };
        if !same {
            wrong.push(format!("input {}\n  want {:?}\n  got  {:?}", case.input, case.output, got));
        }
    }
    assert!(wrong.is_empty(), "{file}/{name}: {} of {} differ\n{}", wrong.len(), all.len(), wrong.iter().take(5).cloned().collect::<Vec<_>>().join("\n"));
}

fn text(input: &Value) -> &str {
    input.as_str().unwrap_or_default()
}

#[test]
fn path_spans() {
    replay("paths", "spans", |input| {
        Ok(Value::Array(
            find_path_spans(text(input))
                .into_iter()
                .map(|span| {
                    let mut out = json!({"start": span.start, "end": span.end, "path": span.path});
                    if span.media {
                        out["media"] = Value::Bool(true);
                    }
                    out
                })
                .collect(),
        ))
    });
}

#[test]
fn linkable_paths() {
    replay("paths", "linkable", |input| Ok(json!([is_linkable_path(text(input), false), is_linkable_path(text(input), true)])));
}

#[test]
fn page_looks() {
    use bk_cards::frame_look::{frame_look, scheme_meta};
    replay("look", "look", |input| Ok(json!(frame_look(text(input)).as_str())));
    replay("look", "meta", |input| Ok(json!(scheme_meta(text(input)))));
}

#[test]
fn look_styles() {
    use bk_cards::frame_look::{Look, look_style};
    replay("look", "style", |input| {
        let look = match text(&input[0]) {
            "own" => Look::Own,
            "auto" => Look::Auto,
            _ => Look::App,
        };
        Ok(json!(look_style(look, input[1].as_str())))
    });
}

#[test]
fn app_tokens() {
    let want = &cases("look", "tokens")[0];
    let got: serde_json::Map<String, Value> = bk_cards::frame_look::APP_TOKENS.iter().map(|(k, v)| ((*k).to_owned(), json!(v))).collect();
    assert_eq!(Ok(Value::Object(got)), want.output);
}

#[test]
fn unshadowed() {
    replay("look", "unshadow", |input| Ok(json!(bk_cards::unshadow::unshadow(text(input)))));
}

#[test]
fn guarded_pages() {
    replay("look", "guarded", |input| {
        Ok(json!(
            bk_cards::view_guard::guarded_page(text(input)) == format!("<!doctype html><script>{}</script>{}", bk_cards::view_guard::VIEW_GUARD, text(input))
        ))
    });
}

/// Puts every `{"$rep": [prefix, unit, count]}` back into its long string.
fn expand(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(expand).collect()),
        Value::Object(map) => match map.get("$rep").and_then(Value::as_array).filter(|_| map.len() == 1) {
            Some(parts) => {
                let (prefix, unit, count) = (parts[0].as_str().unwrap_or_default(), parts[1].as_str().unwrap_or_default(), parts[2].as_u64().unwrap_or(0));
                let suffix = parts.get(3).and_then(Value::as_str).unwrap_or_default();
                Value::String(format!("{prefix}{}{suffix}", unit.repeat(count as usize)))
            }
            None => Value::Object(map.iter().map(|(key, value)| (key.clone(), expand(value))).collect()),
        },
        other => other.clone(),
    }
}

fn sql_message(error: bk_base::Error) -> String {
    error.message().to_owned()
}

#[test]
fn panel_sql_allowlist() {
    use bk_cards::panel_db::{Mode, validate_panel_sql};
    replay("panel", "query", |input| validate_panel_sql(text(&expand(input)), Mode::Query).map(Value::from).map_err(sql_message));
    replay("panel", "exec", |input| validate_panel_sql(text(&expand(input)), Mode::Exec).map(Value::from).map_err(sql_message));
}

#[test]
fn panel_sql_tokens() {
    use bk_cards::panel_db::tokenize_sql;
    replay("panel", "tokens", |input| {
        tokenize_sql(text(input))
            .map_err(sql_message)
            .map(|tokens| Value::Array(tokens.iter().map(|t| json!({"kind": t.kind.name(), "value": t.value, "upper": t.upper})).collect()))
    });
}

#[test]
fn panel_sql_params() {
    use bk_cards::panel_db::{Param, Params, normalize_sql_params};
    replay("panel", "params", |input| {
        let input = expand(input);
        let given = if input.get("$undef").is_some() { None } else { Some(&input) };
        let one = |param: &Param| match param {
            Param::Null => Value::Null,
            Param::Text(text) => json!(text),
            Param::Number(n) => bk_base::json::number(*n),
        };
        normalize_sql_params(given).map_err(sql_message).map(|params| match params {
            Params::Positional(values) => json!({"kind": "positional", "values": values.iter().map(one).collect::<Vec<_>>()}),
            Params::Named(values) => json!({"kind": "named", "values": values.iter().map(|(k, v)| (k.clone(), one(v))).collect::<serde_json::Map<_, _>>()}),
        })
    });
}

#[test]
fn panel_database_session() {
    use bk_cards::panel_db::PanelDb;
    replay("panel", "session", |_| {
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let db = PanelDb::new(dir.path());
        let id = "11111111-2222-3333-4444-555555555555";
        let recorded = cases("panel", "session").remove(0).output?;
        let mut out = Vec::new();
        for step in recorded.as_array().cloned().unwrap_or_default() {
            let (op, sql, params) = (text(&step["i"][0]).to_owned(), text(&step["i"][1]).to_owned(), expand(&step["i"][2]));
            let given = if params.is_null() { None } else { Some(&params) };
            let got = match op.as_str() {
                "ensure" => db.ensure(id).map(|_| None),
                "query" => db.query(id, &sql, given).map(|r| Some(r.to_value())),
                _ => db.exec(id, &sql, given).map(|r| Some(r.to_value())),
            };
            let mut row = serde_json::Map::new();
            row.insert("i".into(), step["i"].clone());
            match got {
                Ok(Some(value)) => {
                    row.insert("o".into(), value);
                }
                Ok(None) => {}
                Err(error) => {
                    row.insert("e".into(), json!(error.message()));
                }
            }
            out.push(Value::Object(row));
        }
        Ok(Value::Array(out))
    });
}

/// 64-bit FNV-1a over the UTF-8 bytes, as `tests/gen/lib.mjs` computes it.
fn fnv(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// A long string in an answer as the generator keeps it: its length (in UTF-16 units) and hash.
fn shrink(value: Value) -> Value {
    match value {
        Value::String(text) if bk_base::js::len(&text) > 400 => json!({"$h": fnv(&text), "n": bk_base::js::len(&text)}),
        Value::Array(items) => Value::Array(items.into_iter().map(shrink).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, value)| (key, shrink(value))).collect()),
        other => other,
    }
}

#[test]
fn frame_pages() {
    use bk_cards::frames::{frame_fields, frame_page, guarded_frame_page};
    replay("frames", "page", |input| {
        let data = if input["data"].get("$undef").is_some() { Value::Null } else { input["data"].clone() };
        Ok(json!(frame_page(text(&input["html"]), &data)))
    });
    replay("frames", "guarded", |input| Ok(json!(guarded_frame_page(text(input), &json!({"a": 1})))));
    replay("frames", "fields", |input| {
        let input = expand(input);
        let data = input.get("data");
        frame_fields(&input["html"], data).map_err(sql_message).map(|f| json!({"html": f.html, "json": f.json}))
    });
    replay("frames", "csp", |_| Ok(json!(bk_cards::frames::FRAME_CSP)));
}

#[test]
fn frame_ids() {
    use bk_cards::frames::{normalize_panel_frame_id, normalize_panel_frame_ids};
    replay("frames", "ids", |input| Ok(json!([normalize_panel_frame_id(input), normalize_panel_frame_ids(input)])));
}

#[test]
fn file_pages() {
    use bk_cards::frames::FilePages;
    replay("frames", "filepages", |input| {
        let pages = FilePages::new(2);
        let html = expand(&input[0]);
        let id = pages.add(&html).map_err(sql_message)?;
        Ok(json!([pages.has(&id), pages.page(&id), pages.page("nope")]))
    });
}

/// The ids in what a step answered, as `F1`, `F2`… in the order they first show.
struct Names {
    seen: std::cell::RefCell<Vec<String>>,
}

impl Names {
    fn norm(&self, value: &Value) -> Value {
        let pattern = regex::Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap();
        let text = serde_json::to_string(value).unwrap();
        let out = pattern.replace_all(&text, |caps: &regex::Captures<'_>| {
            let mut seen = self.seen.borrow_mut();
            let at = seen.iter().position(|id| *id == caps[0]).unwrap_or_else(|| {
                seen.push(caps[0].to_owned());
                seen.len() - 1
            });
            format!("F{}", at + 1)
        });
        serde_json::from_str(&out).unwrap()
    }

    fn id(&self, label: &str) -> String {
        let at: usize = label[1..].parse().unwrap();
        self.seen.borrow()[at - 1].clone()
    }
}

fn walk(root: &std::path::Path, at: &std::path::Path, out: &mut Vec<String>) {
    for entry in std::fs::read_dir(at).unwrap().flatten() {
        let path = entry.path();
        if path.is_dir() {
            walk(root, &path, out);
        } else {
            // Named with `/` on every system.
            out.push(path.strip_prefix(root).unwrap().display().to_string().replace('\\', "/"));
        }
    }
}

#[test]
fn frame_store() {
    use bk_cards::frames::{CreateOptions, FrameFields, Frames, UpdateOptions};
    use bk_state::{Chat, Doc, Docs, State};

    let dir = tempfile::tempdir().unwrap();
    let mut state = State::default();
    for (id, panel) in [("c1", None), ("c2", Some("p9"))] {
        let mut map = serde_json::Map::new();
        map.insert("id".into(), json!(id));
        if let Some(panel) = panel {
            map.insert("panelId".into(), json!(panel));
        }
        state.add_chat(Chat::from_map(map));
    }
    for (id, chat) in [("p1", "c1"), ("p2", "c2"), ("p3", "gone")] {
        state.docs_mut(Docs::Panels).push(json!({"id": id, "chatId": chat}));
    }
    let frames = Frames::new(dir.path());
    frames.start(&mut state);
    let names = Names { seen: Default::default() };
    let mut got: Vec<Value> = Vec::new();
    let mut step = |name: &str, out: Result<Value, bk_base::Error>| {
        let mut row = serde_json::Map::new();
        row.insert("name".into(), json!(name));
        match out {
            Ok(value) => row.insert("o".into(), names.norm(&value)),
            Err(error) => row.insert("e".into(), names.norm(&json!(error.message()))),
        };
        got.push(Value::Object(row));
    };
    let fields = |html: &str, json: &str| FrameFields { html: html.into(), json: json.into() };
    bk_base::time::with_now(FIXED_NOW, || {
        let p1 = frames.create(
            &mut state,
            "panel:p1",
            Some("b1"),
            &fields("<p>one</p>", "{\"n\":1}"),
            &CreateOptions { versioned: true, sqlite: true, title: Some("First".into()), revision: Some(3) },
        );
        let p1 = p1.unwrap();
        step("create panel", Ok(json!({"id": p1, "frame": Frames::all(&state)[0]})));
        step("exec", frames.sqlite.exec(&p1, "create table t (a)", None).map(|r| r.to_value()));
        step("exec2", frames.sqlite.exec(&p1, "insert into t values (1)", None).map(|r| r.to_value()));
        let chat = frames.create(&mut state, "chat:c1", Some("b1"), &fields("<p>chat</p>", "null"), &CreateOptions::default()).unwrap();
        step("create chat frame", Ok(json!({"id": chat, "frame": Frames::all(&state)[1]})));
        let plain = frames.create(&mut state, "chat:c2", None, &fields("<p>x</p>", "null"), &CreateOptions::default()).unwrap();
        step("create no bot", Ok(json!({"id": plain, "frame": Frames::all(&state)[2]})));
        let two = UpdateOptions { title: Some("Second".into()), revision: Some(4), ..Default::default() };
        step("update", frames.update(&mut state, &p1, &fields("<p>two</p>", "{\"n\":2}"), &two).map(|u| u.to_value()));
        step("exec3", frames.sqlite.exec(&p1, "insert into t values (2)", None).map(|r| r.to_value()));
        step("update again", frames.update(&mut state, &p1, &fields("<p>three</p>", "null"), &UpdateOptions::default()).map(|u| u.to_value()));
        step("list", frames.list_versions(&mut state, &p1));
        let backfill = UpdateOptions { previous_title: Some("Old".into()), previous_revision: Some(1), sqlite: true, ..Default::default() };
        step("chat frame update backfills", frames.update(&mut state, &chat, &fields("<p>chat2</p>", "{}"), &backfill).map(|u| u.to_value()));
        step("list chat", frames.list_versions(&mut state, &chat));
        step("list plain", frames.list_versions(&mut state, &plain));
        step("rollback", frames.rollback(&mut state, &p1, "v1").map(|r| r.to_value()));
        step("rolled back query", frames.sqlite.query(&p1, "select count(*) as n from t", None).map(|r| r.to_value()));
        step("after rollback list", frames.list_versions(&mut state, &p1));
        step("rollback v2", frames.rollback(&mut state, &p1, "v2").map(|r| r.to_value()));
        step("rolled back query 2", frames.sqlite.query(&p1, "select count(*) as n from t", None).map(|r| r.to_value()));
        step("rollback bad id", frames.rollback(&mut state, &p1, "x1").map(|r| r.to_value()));
        step("rollback missing", frames.rollback(&mut state, &p1, "v99").map(|r| r.to_value()));
        step("rollback unknown frame", frames.rollback(&mut state, "11111111-2222-3333-4444-555555555555", "v1").map(|r| r.to_value()));
        step("get bad", Frames::get(&state, "nope"));
        step("html", frames.html(&state, &p1).map(Value::from));
        step("data", frames.data(&state, &p1));
        step("page", frames.page(&state, &p1).map(Value::from));
        step("hasSqlite", Ok(json!([frames.has_sqlite(&state, &p1), frames.has_sqlite(&state, &chat), frames.has_sqlite(&state, "x")])));
        step("chatFor panel", Frames::chat_for(&state, &p1).map(|c| json!(c)));
        step("chatFor chat", Frames::chat_for(&state, &chat).map(|c| json!(c)));
        step("chatFor chat with panelId", Frames::chat_for(&state, &plain).map(|c| json!(c)));
        step("panelOf", Frames::panel_of(&state, &p1).and_then(|a| Frames::panel_of(&state, &chat).map(|b| json!([a, b]))));
        let mut last = Err(bk_base::Error::new("none"));
        for i in 0..52 {
            last = frames.update(&mut state, &p1, &fields(&format!("<p>v{i}</p>"), "null"), &UpdateOptions::default()).map(|u| u.to_value());
        }
        step("update many", last);
        step(
            "list pruned",
            frames.list_versions(&mut state, &p1).map(|l| {
                let versions = l["versions"].as_array().unwrap();
                json!({"liveVersion": l["liveVersion"], "count": versions.len(), "first": versions[0]["id"], "last": versions.last().unwrap()["id"]})
            }),
        );
        step("record", Ok(Frames::all(&state)[0].clone()));
        let mut files = Vec::new();
        walk(&dir.path().join("frames"), &dir.path().join("frames"), &mut files);
        let files: Vec<Value> = files
            .into_iter()
            .map(|p| names.norm(&json!(p)))
            .filter_map(|v| v.as_str().map(str::to_owned))
            .filter(|name| !name.ends_with("-wal") && !name.ends_with("-shm"))
            .filter(|name| !regex::Regex::new(r"/v\d+/").unwrap().is_match(name) || regex::Regex::new(r"/v(6|55)/").unwrap().is_match(name))
            .map(Value::from)
            .collect();
        let mut files: Vec<Value> = files;
        files.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
        step("tree", Ok(Value::Array(files)));
        frames.remove_owner(&mut state, "chat:c1", &[]);
        step("remove owner", Ok(Value::Array(Frames::all(&state).iter().map(|f| f["owner"].clone()).collect())));
        frames.remove(&mut state, std::slice::from_ref(&p1));
        step("remove", Ok(Value::Array(Frames::all(&state).iter().map(|f| f["owner"].clone()).collect())));
        step("page gone", frames.page(&state, &p1).map(Value::from));
    });
    let _ = names.id("F1");
    let want = cases("frames", "store").remove(0).output.unwrap();
    let want = want.as_array().unwrap();
    assert_eq!(got.len(), want.len());
    for (got, want) in got.into_iter().zip(want) {
        assert_eq!(serde_json::to_string(&canonical(&shrink(got.clone()))).unwrap(), serde_json::to_string(&canonical(want)).unwrap(), "step {}", want["name"]);
    }
}

#[test]
fn private_addresses() {
    replay("preview", "private", |input| Ok(json!(bk_cards::link_preview::is_private_address(text(input)))));
}

#[test]
fn preview_parsing() {
    use bk_cards::link_preview::parse_preview;
    replay("preview", "parse", |input| {
        let input = expand(input);
        parse_preview(text(&input[0]), text(&input[1])).map_err(sql_message).map(|parsed| parsed.to_value())
    });
}

/// Pages from a table, as the generator's fake fetch served them.
struct Table {
    pages: Value,
    calls: std::sync::Mutex<Vec<String>>,
}

impl bk_cards::link_preview::Fetch for Table {
    fn get(&self, url: &url::Url, _accept: &str, _max: usize) -> bk_core::BoxFuture<bk_base::Result<bk_cards::link_preview::Response>> {
        self.calls.lock().unwrap().push(url.to_string());
        let page = expand(&self.pages[url.as_str()]);
        let response = if page.is_null() {
            bk_cards::link_preview::Response { status: 404, ..Default::default() }
        } else {
            bk_cards::link_preview::Response {
                status: page["status"].as_u64().unwrap_or(200) as u16,
                location: page["location"].as_str().map(str::to_owned),
                content_type: page["headers"]["content-type"].as_str().unwrap_or("text/html").to_owned(),
                bytes: page["body"].as_str().unwrap_or_default().as_bytes().to_vec(),
            }
        };
        Box::pin(async move { Ok(response) })
    }
}

#[tokio::test]
async fn previews_through_a_table_of_pages() {
    use bk_cards::link_preview::LinkPreviews;
    let recorded = cases("preview", "session").remove(0).output.unwrap();
    let urls: Vec<Value> = cases("preview", "urls").into_iter().map(|case| expand(&case.input)).collect();
    let table = Arc::new(Table { pages: recorded["table"].clone(), calls: Default::default() });
    let previews = LinkPreviews::new(table.clone());
    for (url, want) in urls.iter().zip(recorded["rows"].as_array().unwrap()) {
        let got = previews.preview(url).await;
        let calls: Vec<String> = table.calls.lock().unwrap().drain(..).collect();
        assert_eq!(
            serde_json::to_string(&canonical(&shrink(got.unwrap_or(Value::Null)))).unwrap(),
            serde_json::to_string(&canonical(&want["got"])).unwrap(),
            "preview of {url}"
        );
        assert_eq!(json!(calls), want["calls"], "fetches for {url}");
    }
}

#[test]
fn side_pane_tables() {
    use bk_cards::sidepane::table_fields;
    replay("sidepane", "table", |input| {
        let input = expand(input);
        table_fields(input.get("columns").unwrap_or(&Value::Null), input.get("rows").unwrap_or(&Value::Null))
            .map_err(sql_message)
            .map(|(columns, rows)| json!({"columns": columns, "rows": rows}))
    });
}

#[tokio::test]
async fn side_pane_web_addresses() {
    use bk_cards::link_preview::Lookup;
    use bk_cards::sidepane::web_address;
    let hosts = cases("sidepane", "hosts").remove(0).output.unwrap();
    let lookup: Lookup = Arc::new(move |host| {
        let found = hosts.get(&host).and_then(Value::as_array).cloned();
        Box::pin(async move {
            match found {
                Some(list) => Ok(list.iter().filter_map(|a| a.as_str()?.parse().ok()).collect()),
                None => Err(bk_base::Error::new("ENOTFOUND")),
            }
        })
    });
    for case in cases("sidepane", "web") {
        let input = expand(&case.input);
        let got = web_address(&input, &lookup).await.map(Value::from).map_err(sql_message);
        assert_eq!(got, case.output, "web address {input}");
    }
}

#[test]
fn side_pane_local_literals() {
    replay("sidepane", "literal", |input| Ok(json!(bk_cards::sidepane::local_network_literal(input.as_str().unwrap_or("")))));
}

// ── files and artifacts ─────────────────────────────────────────────────────────────────────────

/// The folder the generator made, made again: `{D}` in the recorded inputs and outputs stands for it.
struct Fixture {
    _dir: tempfile::TempDir,
    root: String,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().expect("a folder");
    // As the product names a file: on Windows without the `\\?\` that `canonicalize` puts before it.
    let root = bk_base::os::realpath(dir.path()).expect("a real path");
    let put = |path: &str| {
        let full = root.join(path);
        std::fs::create_dir_all(full.parent().expect("a parent")).expect("folders");
        std::fs::write(full, "x").expect("a file");
    };
    for path in ["files/chart.png", "files/sub/a b.png", "files/notes.txt", "files/clip.MP4", "outside.png"] {
        put(path);
    }
    std::fs::create_dir_all(root.join("files/dir")).expect("a folder");
    #[cfg(unix)]
    std::os::unix::fs::symlink(root.join("outside.png"), root.join("files/link.png")).expect("a link");
    Fixture { root: root.to_string_lossy().into_owned(), _dir: dir }
}

fn swap(value: &Value, from: &str, to: &str) -> Value {
    match value {
        Value::String(text) => Value::String(text.replace(from, to)),
        Value::Array(items) => Value::Array(items.iter().map(|item| swap(item, from, to)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, value)| (key.clone(), swap(value, from, to))).collect()),
        other => other.clone(),
    }
}

#[test]
fn media_lines_are_written_the_one_way() {
    let fixture = fixture();
    let folder = std::path::PathBuf::from(&fixture.root).join("files");
    replay("files", "media", |input| {
        let text = swap(input, "{D}", &fixture.root);
        let out = bk_cards::artifact_events::normalize_media(text.as_str().unwrap_or_default(), &folder);
        Ok(swap(&Value::String(out), &fixture.root, "{D}"))
    });
}

#[test]
fn names_say_what_a_file_is() {
    replay("files", "kinds", |input| {
        let found = bk_cards::artifact_files::name_kind(text(input), false);
        Ok(json!({"kind": found.kind, "mime": found.mime}))
    });
    replay("files", "folderKind", |input| {
        let found = bk_cards::artifact_files::name_kind(text(input), true);
        Ok(json!({"kind": found.kind, "mime": found.mime}))
    });
}

#[test]
fn write_tools_name_their_outputs() {
    replay("files", "destinations", |input| {
        let (name, args) = (text(&input[0]), &input[1]);
        Ok(json!(bk_cards::artifact_events::destinations(name, args)))
    });
}

#[test]
fn paths_are_whole_or_refused() {
    replay("files", "absolute", |input| {
        Ok(input.as_str().and_then(bk_cards::artifact_files::absolute_file_path).map_or(Value::Null, |path| json!(path.to_string_lossy())))
    });
}

#[test]
fn file_details_follow_the_disk() {
    let fixture = fixture();
    let mut expected = cases("files", "details");
    // A directory containing a regular file has three links on the macOS
    // fixture volume, two on Linux. Assert the count this volume reports.
    // Regular files, including refusal of symlinks, still use the golden.
    #[cfg(unix)]
    for case in &mut expected {
        use std::os::unix::fs::MetadataExt;
        if let Ok(folder) = &mut case.output
            && folder["kind"] == "folder"
        {
            let path = swap(&case.input, "{D}", &fixture.root);
            let meta = std::fs::symlink_metadata(path.as_str().unwrap()).unwrap();
            assert!(meta.is_dir());
            folder["links"] = meta.nlink().into();
        }
    }
    replay_cases("files", "details", expected, |input| {
        let path = swap(input, "{D}", &fixture.root);
        let found = bk_cards::artifact_files::file_details(path.as_str().unwrap_or_default());
        let out = found.map_or(
            Value::Null,
            |d| json!({"name": d.name, "kind": d.kind, "mime": d.mime, "size": d.size, "path": d.path, "hasVersion": d.version.is_some(), "links": d.links}),
        );
        Ok(swap(&out, &fixture.root, "{D}"))
    });
}

#[test]
fn file_names_are_made_safe() {
    replay("files", "safeFileName", |input| Ok(json!(bk_cards::artifact_files::safe_file_name(input.as_str().unwrap_or_default()))));
    replay("files", "safeName", |input| Ok(json!(bk_cards::artifacts::safe_name(expand(input).as_str().unwrap_or_default()))));
}

#[test]
fn folders_list_in_natural_order() {
    replay("files", "order", |input| {
        let mut rows: Vec<(String, String)> =
            input.as_array().unwrap().iter().map(|row| (row[0].as_str().unwrap().to_owned(), row[1].as_str().unwrap().to_owned())).collect();
        rows.sort_by(|a, b| bk_cards::artifacts::by_folder_then_name(&(a.0.as_str(), a.1.as_str()), &(b.0.as_str(), b.1.as_str())));
        Ok(json!(rows.into_iter().map(|row| row.1).collect::<Vec<_>>()))
    });
}

#[test]
fn media_ranges_and_types() {
    use bk_cards::media::{ArtifactMedia, MediaRequest};
    replay("files", "ranges", |input| {
        let media = ArtifactMedia::new("x");
        let read: bk_cards::media::Reader = Arc::new(|_, _| Box::pin(async { Ok(Value::Null) }));
        let url = media.add("video/mp4", 10, read, json!("v1")).map_err(|error| error.to_string())?;
        let reply = media.response(&MediaRequest { url, method: "GET".into(), range: input.as_str().map(str::to_owned) });
        let headers: serde_json::Map<String, Value> = reply.headers.iter().map(|(key, value)| (key.clone(), json!(value))).collect();
        Ok(json!({"status": reply.status, "headers": headers}))
    });
    replay("files", "mimes", |input| {
        let media = ArtifactMedia::new("x");
        let read: bk_cards::media::Reader = Arc::new(|_, _| Box::pin(async { Ok(Value::Null) }));
        media.add(input.as_str().unwrap_or(""), 4, read, json!("v")).map_err(|error| error.to_string())?;
        Ok(json!(bk_cards::artifact_files::media_mime(input.as_str().unwrap_or("")).unwrap_or_default()))
    });
}
