//! The crate against the JavaScript host itself: `tests/generate.mjs` runs the real JavaScript modules
//! and writes what they answered to `tests/golden/*.json`; each test here asks the Rust the same
//! question and compares. Requests to each provider, their answers and failures, the settings, the
//! drawing checks and every refusal, the SVG text of a compiled face, and the kit's renderer.

use std::{path::Path, sync::Arc, time::Duration};

use base64::Engine;
use bk_base::{Json, Value, json};
use bk_images::{
    avatar::{self, heads, kit::Botkin, model::normalize_drawing, studio::avatar_args},
    common,
    net::{Body, Failure, Part, Request, Response, Transport},
    providers::{Ctx, Input, Req, adapters},
    settings,
};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};

fn golden(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.json"));
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))).unwrap()
}

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unbase64(text: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(text).unwrap()
}

// ── The providers ───────────────────────────────────────────────────────────────────────────────

/// A provider played from the routes the JavaScript was given.
struct Played {
    routes: Vec<Value>,
    used: Mutex<Vec<usize>>,
    asked: Mutex<Vec<Request>>,
}

fn matches(route: &Value, request: &Request) -> bool {
    if route.text("method").is_some_and(|method| request.method != method) {
        return false;
    }
    if route.yes("any") {
        return true;
    }
    let url = request.url.as_str();
    route.text("equals").is_some_and(|equals| url == equals)
        || route.text("ends").is_some_and(|ends| url.ends_with(ends))
        || route.text("contains").is_some_and(|contains| url.contains(contains))
        || route.text("starts").is_some_and(|starts| url.starts_with(starts))
}

fn answer(spec: &Value) -> Response {
    let status = spec.at("status").as_u64().unwrap() as u16;
    match spec.get("json") {
        Some(body) => Response::whole(status, vec![("content-type".into(), "application/json".into())], serde_json::to_vec(body).unwrap()),
        None => Response::whole(status, vec![("content-type".into(), spec.text("type").unwrap().into())], unbase64(spec.text("bytes").unwrap())),
    }
}

impl Transport for Played {
    fn send(&self, request: Request) -> bk_core::BoxFuture<Result<Response, Failure>> {
        let found = self.routes.iter().position(|route| matches(route, &request));
        self.asked.lock().push(request);
        let reply = found.map(|at| {
            let route = &self.routes[at];
            match route.at("sequence").as_array() {
                Some(sequence) => {
                    let mut used = self.used.lock();
                    used.resize(self.routes.len(), 0);
                    let n = used[at];
                    used[at] += 1;
                    answer(&sequence[n.min(sequence.len() - 1)])
                }
                None => answer(route.at("answer")),
            }
        });
        Box::pin(async move { reply.ok_or(Failure { code: None, message: "No route".into() }) })
    }
}

fn describe(request: &Request) -> Value {
    let headers = if request.headers.is_empty() {
        Value::Null
    } else {
        Value::Object(request.headers.iter().map(|(name, value)| (name.to_lowercase(), json!(value))).collect())
    };
    let body = match &request.body {
        Body::None => Value::Null,
        Body::Text(text) => json!({"json": serde_json::from_str::<Value>(text).unwrap()}),
        Body::Form(parts) => json!({"form": parts.iter().map(|part| match part {
            Part::Field { name, value } => json!({"name": name, "value": value}),
            Part::File { name, filename, mime, bytes } => json!({"name": name, "file": filename, "type": mime, "size": bytes.len()}),
        }).collect::<Vec<_>>()}),
    };
    json!({"url": request.url, "method": request.method, "headers": headers, "body": body})
}

#[tokio::test]
async fn each_provider_gets_the_requests_the_javascript_sends_and_reads_its_answers_the_same_way() {
    let table: std::collections::HashMap<&str, _> = adapters().into_iter().map(|(id, adapter)| (if id == "foundry" { "azure" } else { id }, adapter)).collect();
    for case in golden("adapters").as_array().unwrap() {
        let id = case.text("id").unwrap();
        let played = Arc::new(Played { routes: case.list("routes").to_vec(), used: Mutex::new(Vec::new()), asked: Mutex::new(Vec::new()) });
        let mut ctx = Ctx::new(played.clone());
        let given = case.at("ctx");
        ctx.key = given.text("key").map(str::to_owned);
        ctx.base = given.text("base").unwrap_or("").to_owned();
        ctx.local = given.yes("local");
        ctx.endpoint = given.text("endpoint").unwrap_or("").to_owned();
        ctx.api_version = given.text("apiVersion").unwrap_or("").to_owned();
        ctx.route = given.text("route").unwrap_or("auto").to_owned();
        ctx.poll = Some(Duration::from_millis(1));
        ctx.seed = given.at("seed").as_u64().map(|seed| seed as u32);
        let progress = Arc::new(Mutex::new(Vec::<Value>::new()));
        let seen = progress.clone();
        ctx.progress = Arc::new(move |words, share| seen.lock().push(json!([words, share])));
        let wanted = case.at("req");
        let req = Req {
            prompt: wanted.text("prompt").unwrap().into(),
            aspect: wanted.text("aspect").unwrap().into(),
            count: wanted.at("count").as_u64().unwrap() as usize,
            model: wanted.text("model").unwrap().into(),
            inputs: wanted
                .list("inputs")
                .iter()
                .map(|input| Input {
                    bytes: unbase64(input.text("bytes").unwrap()),
                    mime: input.text("mime").unwrap().into(),
                    name: input.text("name").unwrap_or("").into(),
                })
                .collect(),
        };
        let made = table[case.text("adapter").unwrap()](req, ctx).await;
        let result = match made {
            Ok(pictures) => json!({"pictures": pictures.iter().map(|picture| sha(&picture.bytes)).collect::<Vec<_>>()}),
            Err(error) => json!({"error": {"kind": error.kind.name(), "message": error.message, "detail": error.detail}}),
        };
        assert_eq!(&result, case.at("result"), "{id}: what it made or said");
        // How many times a local server's progress is looked at depends on the clock, not on the code.
        let polled = |call: &Value| call.text("url").is_some_and(|url| url.contains("/progress"));
        // ComfyUI's client id is made up fresh each time.
        let same = |mut call: Value| {
            if let Some(id) = call.pointer_mut("/body/json/client_id") {
                *id = json!("client");
            }
            call
        };
        let asked: Vec<Value> = played.asked.lock().iter().map(describe).filter(|call| !polled(call)).map(same).collect();
        let expected: Vec<Value> = case.list("calls").iter().filter(|call| !polled(call)).cloned().map(same).collect();
        assert_eq!(asked.len(), expected.len(), "{id}: how many requests\n{asked:#?}");
        for (n, (got, want)) in asked.iter().zip(&expected).enumerate() {
            for key in ["url", "method", "headers", "body"] {
                // The multipart parts of a file the JavaScript names "blob" when it has no name.
                assert_eq!(got.at(key), want.at(key), "{id}: request {n}, {key}");
            }
        }
        if !case.at("progress").is_null() {
            assert_eq!(&Value::Array(progress.lock().clone()), case.at("progress"), "{id}: progress");
        }
    }
}

// ── Shared checks and settings ──────────────────────────────────────────────────────────────────

#[test]
fn what_a_provider_says_is_cleaned_as_the_javascript_cleans_it() {
    for case in golden("clean_detail").as_array().unwrap() {
        let secrets: Vec<String> = case.list("secrets").iter().filter_map(|secret| secret.as_str().map(str::to_owned)).collect();
        assert_eq!(common::clean_detail(case.text("text").unwrap(), &secrets), case.text("clean").unwrap(), "{}", case.text("text").unwrap());
    }
}

#[test]
fn pictures_are_told_by_their_bytes_as_the_javascript_tells_them() {
    for case in golden("sniff").as_array().unwrap() {
        let kind = common::sniff(&unbase64(case.text("bytes").unwrap()));
        let want = case.at("kind");
        match kind {
            None => assert!(want.is_null(), "{case}"),
            Some(kind) => {
                assert_eq!(want.text("mime"), Some(kind.mime), "{case}");
                assert_eq!(want.at("width").as_u64().map(|n| n as u32), kind.width, "{case}");
                assert_eq!(want.at("height").as_u64().map(|n| n as u32), kind.height, "{case}");
            }
        }
    }
}

#[test]
fn base64_is_read_as_node_reads_it() {
    for case in golden("base64").as_array().unwrap() {
        let got = common::from_base64(case.text("text").unwrap(), 1000);
        match (got, case.text("bytes")) {
            (Ok(bytes), Some(want)) => assert_eq!(base64::engine::general_purpose::STANDARD.encode(bytes), want, "{case}"),
            (Err(error), None) => {
                assert_eq!(case.at("error").text("message"), Some(error.message.as_str()), "{case}");
                assert_eq!(case.at("error").text("kind"), Some(error.kind.name()), "{case}");
            }
            (got, _) => panic!("{case}: {got:?}"),
        }
    }
}

#[test]
fn settings_change_and_refuse_as_they_do_in_the_javascript() {
    let file = golden("settings");
    let base = settings::normalise(file.at("base"));
    assert_eq!(&base.to_value(), file.at("base"));
    for case in file.list("cases") {
        let start = if case.has("start") { settings::normalise(case.at("start")).to_value() } else { base.to_value() };
        match (settings::apply(&start, case.at("patch")), case.get("ok")) {
            (Ok(applied), Some(want)) => {
                assert_eq!(&applied.settings.to_value(), want.at("settings"), "{case}");
                assert_eq!(json!(applied.key_dropped), *want.at("keyDropped"), "{case}");
            }
            (Err(error), None) => {
                assert_eq!(case.at("error").text("message"), Some(error.message()), "{case}");
                assert_eq!(case.at("error").text("code"), error.code(), "{case}");
            }
            (got, _) => panic!("{case}: {:?}", got.map(|applied| applied.settings.to_value())),
        }
    }
}

#[test]
fn what_each_provider_needs_is_said_as_the_javascript_says_it() {
    let base = settings::normalise(&json!({}));
    for case in golden("needs").as_array().unwrap() {
        let id = case.text("id").unwrap();
        let chosen = settings::apply(&base.to_value(), &json!({"provider": id})).unwrap().settings;
        let facts = settings::Facts {
            has_key: case.yes("hasKey"),
            foundry: settings::FoundryFacts { endpoint: case.text("endpoint").unwrap().into(), has_key: case.yes("hasKey") },
            signed_in: case.yes("signedIn"),
        };
        assert_eq!(settings::needs_for(&chosen, id, &facts).as_deref(), case.text("needs"), "{case}");
        assert_eq!(settings::model_for(&chosen, id), case.text("model").unwrap(), "{case}");
        assert_eq!(settings::server_for(&chosen, id), case.text("server").unwrap(), "{case}");
    }
}

// ── Avatars ─────────────────────────────────────────────────────────────────────────────────────

#[test]
fn every_drawing_is_accepted_or_refused_in_the_javascripts_words() {
    let cases = golden("avatar_validate");
    assert!(cases.as_array().unwrap().len() >= 60);
    for case in cases.as_array().unwrap() {
        match (avatar::validate(case.at("drawing")), case.get("ok")) {
            (Ok(drawing), Some(want)) => assert_eq!(&drawing.to_value(), want, "{}", case.at("drawing")),
            (Err(problem), None) => assert_eq!(Some(problem.as_str()), case.text("error"), "{}", case.at("drawing")),
            (got, _) => panic!("{}: {got:?} but the JavaScript said {case}", case.at("drawing")),
        }
    }
}

#[tokio::test]
async fn a_compiled_face_has_the_javascripts_svg_colors_and_refusals() {
    for case in golden("avatar_compile").as_array().unwrap() {
        match (avatar::compile(case.at("drawing"), case.yes("quality")).await, case.get("ok")) {
            (Ok(face), Some(want)) => {
                let got = face.to_value();
                assert_eq!(got.at("drawing"), want.at("drawing"));
                assert_eq!(got.at("source"), want.at("source"));
                assert_eq!(got.at("geometry"), want.at("geometry"));
                assert_eq!(got.at("colors"), want.at("colors"), "{}", want.at("drawing").text("name").unwrap());
                let names: Vec<&str> = got.at("layers").as_object().unwrap().keys().map(String::as_str).collect();
                let wanted: Vec<&str> = want.list("layerNames").iter().filter_map(Value::as_str).collect();
                assert_eq!(names, wanted);
                if let Some(preview) = want.text("preview") {
                    same_pixels(&face.preview, preview, want.at("drawing").text("name").unwrap());
                }
            }
            (Err(fault), None) => assert_eq!(Some(fault.message()), case.text("error")),
            (got, _) => panic!("{case}: {:?}", got.map(|face| face.drawing.name)),
        }
    }
}

#[test]
fn a_models_reply_is_tidied_as_the_javascript_tidies_it() {
    for case in golden("avatar_normalize").as_array().unwrap() {
        match (normalize_drawing(case.at("raw")), case.get("ok")) {
            (Ok(got), Some(want)) => assert_eq!(&got, want, "{}", case.at("raw")),
            (Err(shape), None) => assert_eq!(Some(shape.0.as_str()), case.text("error"), "{}", case.at("raw")),
            (got, _) => panic!("{}: {got:?} but the JavaScript said {case}", case.at("raw")),
        }
    }
}

#[test]
fn avatar_calls_are_cut_to_their_shape_and_refused_with_the_javascripts_sentences() {
    for case in golden("avatar_args").as_array().unwrap() {
        let args = case.list("args");
        match (avatar_args(case.text("method").unwrap(), args), case.get("ok")) {
            (Ok(got), Some(want)) => assert_eq!(&json!([got]), want, "{case}"),
            (Err(error), None) => assert_eq!(Some(error.message()), case.text("error"), "{case}"),
            (got, _) => panic!("{case}: {got:?}"),
        }
    }
}

#[test]
fn the_kit_draws_each_look_in_each_pose_as_the_javascript_does() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/design/botkins-kit");
    let Some(botkin) = Botkin::open(&dir, Arc::new(|_| None)) else {
        eprintln!("no design kit beside the crate: the kit's renderer is not compared");
        return;
    };
    for case in golden("kit").as_array().unwrap() {
        let look = case.at("look");
        assert_eq!(botkin.look_id(look), case.text("lookId").unwrap(), "{look}");
        for (pose, want) in case.at("svgs").as_object().unwrap() {
            let got = botkin.svg(look, pose).unwrap();
            assert_eq!(got.as_deref().map(|svg| sha(svg.as_bytes())).as_deref(), want.as_str(), "{look} in {pose}");
        }
    }
}

#[test]
fn the_heads_a_device_may_pick_are_those_the_javascript_lists() {
    let file = golden("heads");
    let ids: Vec<&str> = heads::head_ids();
    assert_eq!(json!(ids), *file.at("ids"));
    assert_eq!(json!(heads::ORIGINAL_HEAD_IDS), *file.at("original"));
    assert_eq!(json!(heads::HEAD_CAPABILITIES), *file.at("caps"));
    let picker = heads::HeadPicker::new(ids.iter().map(|id| (*id).to_owned()).collect(), |id| id.as_str());
    for pick in file.list("picks") {
        let caps: Vec<&str> = pick.list("caps").iter().filter_map(Value::as_str).collect();
        assert_eq!(json!(picker.pick(&caps)), *pick.at("ids"));
    }
}

/// Two renderings of the same drawing, as pixels: the rasterizers are different builds of the same
/// library, so a few edge pixels may differ by a few levels, and no more.
fn same_pixels(ours: &str, theirs: &str, name: &str) {
    let (ours, theirs) = (resvg::tiny_skia::Pixmap::decode_png(&unbase64(ours)).unwrap(), resvg::tiny_skia::Pixmap::decode_png(&unbase64(theirs)).unwrap());
    assert_eq!((ours.width(), ours.height()), (theirs.width(), theirs.height()), "{name}: size");
    let (mut off, mut worst) = (0usize, 0i32);
    for (a, b) in ours.data().iter().zip(theirs.data()) {
        let gap = (i32::from(*a) - i32::from(*b)).abs();
        worst = worst.max(gap);
        off += usize::from(gap > 8);
    }
    let share = off as f64 / ours.data().len() as f64;
    assert!(share < 0.002, "{name}: {:.3}% of the values differ by more than 8 (worst {worst})", share * 100.0);
}
