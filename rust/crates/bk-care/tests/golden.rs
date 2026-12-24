//! Replays what the real JavaScript answered (tests/golden/*.json, written by tests/generate.mjs).

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use bk_base::{Json, Value};
use bk_care::{
    disk::{self, DiskHealth, Problem, Space, WriteError},
    perf::PerfCore,
    platform::{self, MacFiles, MacProblem},
    preview::{Files, Newest, go_back_warning, is_preview, on_preview, preview_release, release_url, with_preview},
    prune::{parse_prune_options, run_from_json, trim_run, trim_step},
    release::{Release, latest_release},
    sentinel,
    stall::{self, Context, Item, TurnLine},
    telemetry::{self, MapEnv},
    updates::InstallError,
    version::{self, Version},
    web::{Web, WebFailure, WebRequest, WebResponse},
};
use bk_core::BoxFuture;
use serde_json::json;

fn golden(name: &str) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    serde_json::from_str(&fs::read_to_string(&file).unwrap_or_else(|error| panic!("{}: {error}", file.display()))).expect("json")
}

fn texts(value: &Value) -> Vec<&Value> {
    value.as_array().expect("a list").iter().collect()
}

// ── versions ────────────────────────────────────────────────────────────────────────────────────

#[test]
fn versions_are_read_and_compared_as_semver_does() {
    let golden = golden("version");
    let mut checked = 0;
    for case in texts(golden.at("valid")) {
        let text = case.text("text").unwrap();
        assert_eq!(Version::valid(text).map(Value::from).unwrap_or(Value::Null), *case.at("valid"), "valid {text:?}");
        let pre = Version::parse(text).map(|version| version.is_prerelease()).unwrap_or(false);
        assert_eq!(pre, case.at("pre").as_array().is_some_and(|list| !list.is_empty()), "pre {text:?}");
        checked += 1;
    }
    for case in texts(golden.at("pairs")) {
        let (a, b) = (case[0].as_str().unwrap(), case[1].as_str().unwrap());
        assert_eq!(version::greater(a, b), Ok(case[2].at("ok").as_bool().unwrap()), "{a} > {b}");
        checked += 1;
    }
    for case in texts(golden.at("broken")) {
        let (a, b) = (case[0].as_str().unwrap(), case[1].as_str().unwrap());
        assert_eq!(version::greater(a, b), Err(case[2].text("error").unwrap().to_owned()), "{a:?} > {b:?}");
        checked += 1;
    }
    assert!(checked > 300, "{checked}");
}

// ── macOS and Linux ─────────────────────────────────────────────────────────────────────────────

struct Spec {
    existing: Vec<String>,
    unwritable: Vec<String>,
}

impl MacFiles for Spec {
    fn exists(&self, path: &Path) -> bool {
        self.existing.iter().any(|held| Path::new(held) == path)
    }
    fn can_write(&self, path: &Path) -> bool {
        !self.unwritable.iter().any(|held| Path::new(held) == path)
    }
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(|text| text.as_str().map(str::to_owned)).collect()
}

#[test]
fn the_mac_check_names_the_real_cause() {
    let golden = golden("platform");
    for case in texts(golden.at("mac")) {
        let spec = case.at("spec");
        let files = Spec { existing: strings(spec.at("existing")), unwritable: strings(spec.at("unwritable")) };
        let home = spec.text("home").filter(|home| !home.is_empty()).map(PathBuf::from);
        let found = platform::diagnose_mac_install(spec.text("execPath").unwrap(), spec.at("inApplications").as_bool(), &files, home.as_deref());
        let expected = case.at("result");
        match found {
            None => assert!(expected.is_null(), "{spec}"),
            Some(MacProblem { code, message }) => assert_eq!(*expected, json!({"code": code, "message": message}), "{spec}"),
        }
    }
    for case in texts(golden.at("failures")) {
        let error = case.at("error");
        let error = InstallError { code: error.text("code").map(str::to_owned), message: error.text("message").unwrap_or("").to_owned() };
        let found = case.at("found");
        let diagnose = || {
            found.text("message").map(|message| MacProblem { code: "X", message: Box::leak(message.to_owned().into_boxed_str()) }).filter(|_| !case.yes("none"))
        };
        assert_eq!(platform::mac_install_failure(&error, &diagnose).map(Value::from).unwrap_or(Value::Null), *case.at("result"), "{case}");
    }
}

#[cfg(unix)]
#[test]
fn a_tarball_executable_is_beside_a_current_link_that_points_at_its_folder() {
    let golden = golden("platform");
    for case in texts(golden.at("linux")) {
        let root = tempfile::tempdir().unwrap();
        for entry in case.at("entries").as_array().unwrap() {
            let path = root.path().join(entry[0].as_str().unwrap());
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            if entry[1] == "file" {
                fs::write(&path, "").unwrap();
            } else {
                std::os::unix::fs::symlink(entry[2].as_str().unwrap(), &path).unwrap();
            }
        }
        let found = platform::is_linux_tarball_executable(&root.path().join(case.text("exe").unwrap()));
        assert_eq!(found, case.at("result").as_bool().unwrap(), "{}", case.text("name").unwrap());
    }
}

// ── what telemetry says ─────────────────────────────────────────────────────────────────────────

#[test]
fn what_locks_telemetry_off_is_what_javascript_finds() {
    let golden = golden("telemetry-words");
    for case in texts(golden.at("locks")) {
        let env = MapEnv(case.at("env").as_object().unwrap().iter().map(|(key, value)| (key.clone(), value.as_str().unwrap().to_owned())).collect());
        let found = telemetry::locked_off(&env, case.at("config").as_bool());
        assert_eq!(found.map(Value::from).unwrap_or(Value::Null), *case.at("result"), "{case}");
    }
}

#[test]
fn errors_harnesses_and_runs_are_named_as_javascript_names_them() {
    let golden = golden("telemetry-words");
    for case in texts(golden.at("errors")) {
        let error = case.at("error");
        let found = telemetry::error_code(error.text("code"), error.text("name"));
        assert_eq!(found, case.text("result").unwrap(), "{error}");
    }
    for case in texts(golden.at("harnesses")) {
        let value = if case.at("value").yes("missing") { Value::Null } else { case.at("value").clone() };
        assert_eq!(telemetry::harness_name(&value).map(Value::from).unwrap_or(Value::Null), *case.at("result"), "{value}");
    }
    for case in texts(golden.at("runs")) {
        let run = run_from_json(case.at("run").clone());
        assert_eq!(telemetry::run_kind(&run, case.yes("group")), case.text("kind").unwrap(), "{case}");
    }
    for case in texts(golden.at("outcomes")) {
        let run = run_from_json(json!({"status": case.at("status")}));
        assert_eq!(telemetry::run_outcome(&run), case.text("result").unwrap(), "{case}");
    }
}

// ── what the sentinel says ──────────────────────────────────────────────────────────────────────

#[test]
fn problems_are_redacted_signed_and_classed_as_javascript_does() {
    let golden = golden("sentinel-words");
    for case in texts(golden.at("redact")) {
        assert_eq!(sentinel::redact(case.text("text").unwrap()), case.text("result").unwrap(), "{}", case.text("text").unwrap());
    }
    for case in texts(golden.at("signature")) {
        let parts: Vec<&str> = case.at("parts").as_array().unwrap().iter().map(|part| part.as_str().unwrap()).collect();
        assert_eq!(sentinel::signature(&parts), case.text("result").unwrap(), "{parts:?}");
    }
    for case in texts(golden.at("toolClass")) {
        let (name, output) = (case.text("name").unwrap(), case.text("output").unwrap());
        assert_eq!(sentinel::tool_class(name, output), case.text("result").unwrap(), "{name:?} {output:?}");
    }
}

// ── stalls, the runtime's health and the disk ───────────────────────────────────────────────────

fn items(count: u64, base: &str) -> Vec<Item> {
    (0..count).map(|at| Item { label: format!("{base}{at}"), ms: i64::try_from(100 * (at + 1) + at).unwrap() }).collect()
}

#[test]
fn a_stall_is_told_in_the_same_line() {
    let golden = golden("health");
    let contexts: Vec<Context> = texts(golden.at("contexts"))
        .into_iter()
        .map(|context| Context {
            turns: context
                .list("turns")
                .iter()
                .map(|turn| TurnLine {
                    chat: turn.text("chat").unwrap().to_owned(),
                    harness: turn.text("harness").unwrap().to_owned(),
                    kind: turn.text("kind").unwrap().to_owned(),
                    ms: turn.at("ms").as_i64().unwrap(),
                })
                .collect(),
            locks: strings(context.at("locks")),
        })
        .collect();
    for case in texts(golden.at("stall")) {
        let (n, m) = (case.whole("n").unwrap().unsigned_abs(), case.whole("m").unwrap().unsigned_abs());
        let context = &contexts[usize::try_from(case.whole("ctx").unwrap()).unwrap()];
        let line = stall::stall_line(case.at("ms").as_f64().unwrap(), &items(n, "b"), &items(m, "d"), context, None);
        assert_eq!(line, case.text("line").unwrap());
    }
}

fn write_error(error: &Value) -> WriteError {
    let errno = match error.at("errno") {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.parse().ok(),
        _ => None,
    };
    WriteError { code: error.text("code").map(str::to_owned), errno, message: error.text("message").unwrap_or("").to_owned() }
}

fn space(value: &Value) -> Option<Space> {
    value.is_object().then(|| Space { free: value.at("free").as_u64().unwrap(), total: value.at("total").as_u64().unwrap() })
}

#[test]
fn a_full_disk_is_known_and_worded_as_javascript_does() {
    let golden = golden("health");
    let disk_golden = golden.at("disk");
    for case in texts(disk_golden.at("errors")) {
        let error = write_error(case.at("error"));
        assert_eq!(disk::is_disk_full(&error), case.yes("full"), "{case}");
        assert_eq!(disk::is_write_failure(&error), case.yes("write"), "{case}");
        assert_eq!(disk::failure_code(&error), case.text("code").unwrap(), "{case}");
    }
    for case in texts(disk_golden.at("problems")) {
        let held = case.at("problem");
        let problem = Problem {
            folder: held.text("folder").unwrap().into(),
            code: held.text("code").unwrap().into(),
            first_at: 0,
            last_at: 0,
            count: 1,
            from: String::new(),
            space: space(held.at("space")),
        };
        assert_eq!(disk::describe(&problem), case.text("message").unwrap());
    }
}

#[test]
fn a_full_disk_is_said_once_per_spell() {
    let golden = golden("health");
    for scenario in texts(golden.at("disk").at("scenarios")) {
        let spaces = scenario.at("space").clone();
        let clock = Arc::new(AtomicI64::new(0));
        let now = clock.clone();
        let record = Arc::new(DiskHealth::new(Arc::new(move || now.load(Ordering::SeqCst)), Arc::new(move |folder| spaces.get(folder).and_then(space))));
        let heard = Arc::new(parking_lot::Mutex::new(Vec::<Value>::new()));
        let hear = heard.clone();
        let _stop = record.on_problem(move |problem| hear.lock().push(problem.to_json()));
        for (step, expected) in scenario.list("steps").iter().zip(scenario.list("results")) {
            clock.store(step.at("at").as_i64().unwrap(), Ordering::SeqCst);
            assert_eq!(heard.lock().len() as i64, expected.at("heard").as_i64().unwrap());
            let found = match step.text("op").unwrap() {
                "report" => {
                    record.report(&write_error(step.at("error")), step.text("path").unwrap(), step.text("from").unwrap()).map(|problem| problem.to_json())
                }
                "note" => match (step.text("folder"), step.text("code")) {
                    (Some(folder), Some(code)) => record.note(folder, code, step.text("from").unwrap()).map(|problem| problem.to_json()),
                    _ => None,
                },
                _ => {
                    assert_eq!(Value::Array(record.problems()), *expected.at("result"), "{step}");
                    continue;
                }
            };
            assert_eq!(found.unwrap_or(Value::Null), *expected.at("result"), "{step}");
        }
        assert_eq!(*heard.lock(), *scenario.list("heard"));
    }
}

#[test]
fn the_runtimes_health_is_summed_up_as_javascript_sums_it_up() {
    let golden = golden("perf");
    for run in texts(&golden) {
        let (interval, mut at) = (run.at("interval").as_i64().unwrap(), run.at("start").as_i64().unwrap());
        let mut core = PerfCore::new(at);
        for step in run.list("steps") {
            at += step.at("gap").as_i64().unwrap();
            let ms = |key: &str| step.at(key).as_f64().unwrap() / 1e6;
            core.tick(
                at,
                interval,
                bk_care::perf::Minute { p50: ms("p50"), p99: ms("p99"), max: ms("max") },
                step.at("active").as_f64().unwrap(),
                step.at("utilization").as_f64().unwrap(),
            );
        }
        for check in run.list("checks") {
            let found = core.health(check.at("at").as_i64().unwrap(), usize::try_from(check.at("maxBytes").as_i64().unwrap()).unwrap());
            assert_eq!(found, *check.at("health"), "{} bytes", check.at("maxBytes"));
        }
    }
}

// ── pruning, the pure parts ─────────────────────────────────────────────────────────────────────

#[test]
fn prune_options_and_trims_are_as_javascript_makes_them() {
    let golden = golden("prune-pure");
    for case in texts(golden.at("parsed")) {
        let options = (!case.at("options").yes("missing")).then(|| case.at("options").clone());
        let defaults = if case.at("defaults").yes("missing") { json!({"auto": false, "keepDays": 30, "mode": "trim"}) } else { case.at("defaults").clone() };
        let found = parse_prune_options(options.as_ref(), &defaults);
        let expected = case.at("result");
        match found {
            Ok(options) => assert_eq!(
                json!({"keepDays": options.keep_days, "keepRuns": options.keep_runs, "mode": options.mode.name(), "dryRun": options.dry_run}),
                *expected.at("ok"),
                "{case}"
            ),
            Err(error) => assert_eq!(expected.text("error"), Some(error.to_string().as_str()), "{case}"),
        }
    }
    for case in texts(golden.at("trimmed")) {
        let run = case.at("run");
        let found = trim_run(run).map(|(trimmed, removed)| json!({"trimmed": trimmed, "removed": removed}));
        assert_eq!(found.unwrap_or(Value::Null), *case.at("result"), "{run}");
        if let (Some(steps), Some(expected)) = (run.at("steps").as_array(), case.at("steps").as_array()) {
            for (step, expected) in steps.iter().zip(expected) {
                assert_eq!(trim_step(step), *expected, "{step}");
            }
        }
    }
    for case in texts(golden.at("nonRuns")) {
        let run = if case.at("run").yes("missing") { Value::Null } else { case.at("run").clone() };
        assert!(trim_run(&run).is_none() && case.at("result").is_null());
    }
}

// ── finding the latest release ──────────────────────────────────────────────────────────────────

/// GitHub as a scenario tells it.
struct Scenario(Value);

impl Scenario {
    fn answer(spec: &Value, text: &str) -> Result<WebResponse, WebFailure> {
        if let Some(thrown) = spec.get("throw") {
            return Err(thrown.text("code").or(thrown.text("name")).unwrap_or("").to_owned());
        }
        let mut headers = std::collections::BTreeMap::new();
        if let Some(location) = spec.text("location").filter(|location| !location.is_empty()) {
            headers.insert("location".to_owned(), location.to_owned());
        }
        Ok(WebResponse { status: u16::try_from(spec.at("status").as_u64().unwrap()).unwrap(), headers, body: text.as_bytes().to_vec() })
    }
}

impl Web for Scenario {
    fn send(&self, request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        let name = request.url.rsplit('/').next().unwrap_or("").to_owned();
        let found = if request.url.starts_with("https://api.github.com/") {
            Self::answer(self.0.at("api"), self.0.at("api").text("body").unwrap_or(""))
        } else if request.url == "https://github.com/promptclickrun/Botkins/releases/latest" {
            Self::answer(self.0.at("page"), "")
        } else if name == "SHA256SUMS" {
            Self::answer(self.0.at("sums"), self.0.at("sums").text("text").unwrap_or(""))
        } else {
            Self::answer(self.0.at("heads").get(&name).unwrap_or(&json!({"status": 404})), "")
        };
        Box::pin(async move { found })
    }
}

#[tokio::test]
async fn the_latest_release_is_found_or_refused_as_javascript_does() {
    let golden = golden("release");
    let (mut found, mut refused) = (0, 0);
    for case in texts(&golden) {
        let web = Scenario(case.at("scenario").clone());
        let token = case.text("token").filter(|token| !token.is_empty());
        let result = latest_release(&web, token, case.yes("mac")).await;
        let expected = case.at("result");
        match result {
            Ok(release) => {
                found += 1;
                assert_eq!(json!({"version": release.version, "assets": release.assets}), *expected.at("ok"), "{case}");
            }
            Err(cause) => {
                refused += 1;
                assert_eq!(Some(cause.message().as_str()), expected.text("error"), "{case}");
            }
        }
    }
    assert!(found > 10 && refused > 10);
}

// ── preview builds ──────────────────────────────────────────────────────────────────────────────

/// GitHub's feed, its API and the files of each release, as a scenario tells them.
///
/// JavaScript took a preview's own name (`X.Y.Z-preview.N`) for what a preview is, so it passed over
/// every plain version in the feed. Here a plain one that isn't the latest is a preview too, which
/// tests/preview.rs is for: what is compared is what both hosts know, so those lines are left out.
struct Previews(Value);

fn with_names_of_their_own(feed: &str) -> String {
    let plain = regex::Regex::new(r#"<link rel="alternate" type="text/html" href="[^"]*/releases/tag/v[0-9]+\.[0-9]+\.[0-9]+"/>"#).expect("a fixed pattern");
    plain.replace_all(feed, "").into_owned()
}

impl Web for Previews {
    fn send(&self, request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        let case = &self.0;
        let text = |spec: &Value| spec.text("text").unwrap_or("").to_owned();
        let found = if request.url == "https://github.com/promptclickrun/Botkins/releases.atom" {
            Scenario::answer(case.at("feed"), &with_names_of_their_own(&text(case.at("feed"))))
        } else if request.url == "https://api.github.com/repos/promptclickrun/Botkins/releases?per_page=30" {
            Scenario::answer(case.at("api"), &text(case.at("api")))
        } else {
            let path = request.url.strip_prefix("https://github.com/promptclickrun/Botkins/releases/download/v").expect("one of the release's own files");
            let (version, name) = path.split_once('/').expect("a file");
            let missing = json!({"status": 404});
            if name == "SHA256SUMS" {
                let spec = case.at("sums").get(version).unwrap_or(&missing);
                Scenario::answer(spec, &text(spec))
            } else {
                let held = case.at("holds").list(version).iter().any(|held| held.as_str() == Some(name));
                Scenario::answer(&json!({"status": if held { case.at("head").clone() } else { json!(404) }}), "")
            }
        };
        Box::pin(async move { found })
    }
}

fn files_of(kind: &str) -> Files {
    match kind {
        "mac" => {
            Arc::new(|version| ["arm64", "universal"].iter().map(|one| vec![format!("Botkins-{version}-{one}-mac.zip"), "latest-mac.yml".to_owned()]).collect())
        }
        "terminal" => Arc::new(|version| vec![vec![format!("botkins-terminal-{version}-linux-x64.tar.gz"), "SHA256SUMS".into(), "SHA256SUMS.asc".into()]]),
        "image" => Arc::new(|version| vec![vec![format!("Botkins-{version}.AppImage"), "SHA256SUMS".into()]]),
        _ => Arc::new(|version| vec![vec![format!("Botkins-{version}-win.zip")]]),
    }
}

fn told(found: &Newest) -> Value {
    match found {
        Newest::Found(release) => json!({"version": release.version, "assets": release.assets}),
        Newest::Missing(version) => json!({"missing": version}),
        Newest::Nothing => json!({}),
    }
}

#[tokio::test]
async fn the_newest_preview_is_found_offered_and_warned_of_as_javascript_does() {
    let golden = golden("preview");
    for case in golden.list("names") {
        let version = case.text("version").unwrap();
        assert_eq!(is_preview(version), case.yes("preview"), "{version:?}");
        assert_eq!(release_url(Some(version), None), case.text("url").unwrap(), "{version:?}");
    }
    assert_eq!(release_url(None, None), "https://github.com/promptclickrun/Botkins/releases/latest");
    for case in golden.list("warnings") {
        let said = go_back_warning(case.text("from").unwrap(), case.text("to").unwrap(), case.text("opensBackTo"), case.text("backup"));
        assert_eq!(said.as_deref(), case.text("said"), "{case}");
    }
    let (mut found, mut missing, mut nothing, mut failed) = (0, 0, 0, 0);
    for case in golden.list("cases") {
        let (web, files) = (Previews(case.clone()), files_of(case.text("kind").unwrap()));
        let answer = preview_release(&web, case.text("token"), case.text("after").unwrap(), &files).await;
        match &answer {
            Ok(Newest::Found(_)) => found += 1,
            Ok(Newest::Missing(_)) => missing += 1,
            Ok(Newest::Nothing) => nothing += 1,
            Err(_) => failed += 1,
        }
        let answer = answer.map_or_else(|_| json!({"failed": true}), |newest| json!({"ok": told(&newest)}));
        assert_eq!(answer, *case.at("result"), "{case}");
        let stable = Release { version: case.text("stable").unwrap().to_owned(), assets: vec!["a".into()] };
        let (release, note) =
            with_preview(stable, case.text("current").unwrap(), |after| async move { preview_release(&web, case.text("token"), &after, &files).await }).await;
        let mut offer = json!({"release": {"version": release.version, "assets": release.assets}});
        if let Some(note) = note {
            // A plain version that is ahead of the latest is on a preview here, so it doesn't "stay on stable".
            let ahead = on_preview(case.text("current").unwrap(), case.text("stable").unwrap()) && !is_preview(case.text("current").unwrap());
            offer["note"] = if ahead { json!(note.replace("yet.", "yet, so it stays on stable.")) } else { json!(note) };
        }
        assert_eq!(offer, *case.at("offer"), "{case}");
    }
    assert!(found > 20 && missing > 5 && nothing > 10 && failed > 5, "{found} {missing} {nothing} {failed}");
}
