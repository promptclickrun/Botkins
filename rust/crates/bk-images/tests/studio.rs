//! The avatar studio, with a model that answers from a script: a drawing is asked for, checked, compiled
//! and previewed; a refused drawing is asked for again with the compiler's words; a preview can be
//! stopped, refined, saved and read; and compiling happens off the threads that answer calls.

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Map, Value, json};
use bk_core::{Ask, BoxFuture, Engine, Headless, Opening, Reply, Workspace};
use bk_images::avatar::studio::Studio;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// A model that gives each reply in turn, and remembers what it was asked.
struct Model {
    replies: Mutex<Vec<String>>,
    asked: Mutex<Vec<Ask>>,
    slow: bool,
}

impl Engine for Model {
    fn models(&self, _ws: &Arc<Workspace>, _options: Map) -> BoxFuture<bk_base::Result<Vec<Value>>> {
        Box::pin(async { Ok(vec![json!({"provider": "p", "id": "m", "available": true, "efforts": ["low"]})]) })
    }

    fn ask(&self, _ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<bk_base::Result<Reply>> {
        self.asked.lock().push(ask);
        let next = {
            let mut replies = self.replies.lock();
            if replies.is_empty() { String::new() } else { replies.remove(0) }
        };
        let slow = self.slow;
        Box::pin(async move {
            if slow {
                std::future::pending::<()>().await;
            }
            Ok(Reply { text: next, usage: vec![] })
        })
    }
}

fn example(n: usize) -> Value {
    let examples: Value = serde_json::from_str(include_str!("../src/avatar/examples.json")).unwrap();
    let mut drawing = examples[n].clone();
    drawing.as_object_mut().unwrap().remove("description");
    drawing
}

fn workspace(model: Model) -> (Arc<Workspace>, Arc<Model>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "1".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .unwrap();
    let model = Arc::new(model);
    ws.put_engine(model.clone());
    *ws.write().settings_mut() = json!({"avatarModel": {"provider": "p", "model": "m"}});
    (ws, model, dir)
}

async fn done(studio: &Arc<Studio>, token: &str) -> Value {
    for _ in 0..200 {
        let got = studio.result(&json!({"token": token})).await;
        match got {
            Ok(got) if !got.yes("pending") => return got,
            Ok(_) => {}
            Err(error) => return json!({"error": error.message()}),
        }
    }
    panic!("never finished");
}

fn model(replies: Vec<Value>) -> Model {
    Model { replies: Mutex::new(replies.iter().map(|reply| reply.to_string()).collect()), asked: Mutex::new(vec![]), slow: false }
}

#[tokio::test]
async fn a_drawing_is_made_previewed_saved_listed_and_read() {
    let (ws, asked, dir) = workspace(model(vec![example(0)]));
    let studio = Studio::new(ws.dir());
    let token = studio.generate(&ws, &json!({"description": "a low cloud"})).unwrap();
    let token = token.text("token").unwrap().to_owned();
    let result = done(&studio, &token).await;
    assert!(result.text("preview").is_some_and(|preview| preview.starts_with("data:image/png;base64,")), "{result}");
    let id = result.text("id").unwrap().to_owned();
    // The model was asked as a sourceless, unattended, schema-bound question.
    let ask = asked.asked.lock()[0].clone();
    assert_eq!(ask.purpose, "avatar");
    assert!(ask.session.contains_key("outputSchema"));
    assert!(ask.session.get("unattended").is_some_and(|value| value == &json!(true)));
    // Nothing is kept until it is saved.
    assert!(studio.list().as_array().unwrap().is_empty());
    studio.save(&json!({"token": token})).unwrap();
    studio.save(&json!({"token": token})).unwrap();
    assert_eq!(studio.list(), json!([{"id": id, "name": result.at("name")}]));
    let drawing = studio.read(&json!({"id": id, "format": "drawing"})).unwrap();
    assert_eq!(drawing.text("name"), result.at("name").as_str());
    assert!(studio.read(&json!({"id": id, "format": "layers"})).unwrap().at("geometry").is_object());
    assert_eq!(studio.read(&json!({"id": format!("face-{}", "0".repeat(64)), "format": "drawing"})).unwrap_or(Value::Null), Value::Null);
    drop(dir);
}

#[tokio::test]
async fn a_drawing_the_compiler_refuses_is_asked_for_again_with_its_words_and_once() {
    let bad = json!({"name": "Odd", "parts": [{"role": "shell", "fill": "#112233", "d": "M 1 1 L 5 5 L 1 5 Z"}], "eyes": {"left": 1, "right": 2, "y": 3}});
    let (ws, asked, _dir) = workspace(model(vec![bad.clone(), example(1)]));
    let studio = Studio::new(ws.dir());
    let token = studio.generate(&ws, &json!({"description": "odd"})).unwrap();
    let result = done(&studio, token.text("token").unwrap()).await;
    assert!(result.text("id").is_some(), "{result}");
    let second = asked.asked.lock()[1].prompt.clone();
    assert!(second.contains("\"problem\""), "{second}");
    assert!(second.contains("Correct the rejected drawing"), "{second}");

    // A second refusal is final.
    let (ws, asked, _dir) = workspace(model(vec![bad.clone(), bad]));
    let studio = Studio::new(ws.dir());
    let token = studio.generate(&ws, &json!({"description": "odd"})).unwrap();
    let failed = done(&studio, token.text("token").unwrap()).await;
    assert!(failed.text("error").is_some(), "{failed}");
    assert_eq!(asked.asked.lock().len(), 2);
}

#[tokio::test]
async fn a_preview_that_is_stopped_is_gone_and_a_slow_model_ends_at_the_deadline() {
    let (ws, _asked, _dir) = workspace(Model { slow: true, ..model(vec![]) });
    let studio = Studio::new(ws.dir());
    let token = studio.generate(&ws, &json!({"description": "slow"})).unwrap();
    let token = token.text("token").unwrap().to_owned();
    studio.cancel(&json!({"token": token}));
    let gone = studio.result(&json!({"token": token})).await.unwrap_err();
    assert_eq!(gone.message(), "That avatar preview expired. Generate it again.");

    let (ws, _asked, _dir) = workspace(Model { slow: true, ..model(vec![]) });
    let studio = Studio::with_timeout(ws.dir(), Duration::from_millis(150));
    let token = studio.generate(&ws, &json!({"description": "slow"})).unwrap();
    let failed = done(&studio, token.text("token").unwrap()).await;
    assert!(failed.text("error").is_some(), "{failed}");
}

#[tokio::test]
async fn an_unfinished_preview_cannot_be_saved_or_refined() {
    let (ws, _asked, _dir) = workspace(Model { slow: true, ..model(vec![]) });
    let studio = Studio::new(ws.dir());
    let token = studio.generate(&ws, &json!({"description": "slow"})).unwrap();
    let token = token.text("token").unwrap().to_owned();
    assert_eq!(studio.save(&json!({"token": token})).unwrap_err().message(), "Wait for the avatar preview before saving.");
    assert_eq!(studio.generate(&ws, &json!({"refine": token})).unwrap_err().message(), "Wait for the avatar preview before refining it.");
    studio.close();
}

#[tokio::test]
async fn a_refinement_is_a_job_of_its_own_and_leaves_the_first_preview_alone() {
    let changed = json!({"changes": [], "eyes": example(0)["eyes"]});
    let (ws, asked, _dir) = workspace(model(vec![example(0), changed]));
    let studio = Studio::new(ws.dir());
    let first = studio.generate(&ws, &json!({"description": "a cloud"})).unwrap().text("token").unwrap().to_owned();
    let made = done(&studio, &first).await;
    let second = studio.generate(&ws, &json!({"refine": first})).unwrap().text("token").unwrap().to_owned();
    assert_ne!(first, second);
    let refined = done(&studio, &second).await;
    assert_eq!(refined.at("id"), made.at("id"), "an unchanged drawing is the same face");
    assert!(studio.result(&json!({"token": first})).await.unwrap().text("id").is_some(), "the first preview stays");
    assert!(asked.asked.lock()[1].prompt.contains("Refine this drawing"));
}

#[tokio::test(flavor = "current_thread")]
async fn compiling_a_face_does_not_stop_the_threads_that_answer_calls() {
    // On a runtime with one thread, a timer must keep ticking while a face is compiled and rendered.
    let ticks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = ticks.clone();
    let timer = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(5)).await;
            counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    });
    let drawing = example(0);
    let before = ticks.load(std::sync::atomic::Ordering::SeqCst);
    let started = std::time::Instant::now();
    let face = bk_images::avatar::compile(&drawing, true).await;
    let took = started.elapsed();
    timer.abort();
    assert!(face.is_ok());
    if took > Duration::from_millis(60) {
        assert!(ticks.load(std::sync::atomic::Ordering::SeqCst) > before, "the timer stood still for {took:?}");
    }
}

#[tokio::test]
async fn what_a_model_draws_is_checked_against_every_limit_before_it_is_rendered() {
    let mut huge = example(0);
    let part = huge["parts"][0].clone();
    for _ in 0..40 {
        huge["parts"].as_array_mut().unwrap().push(part.clone());
    }
    let refused = bk_images::avatar::compile(&huge, true).await.unwrap_err();
    assert!(refused.message().contains("parts"), "{}", refused.message());
    let mut long = example(0);
    long["parts"][0]["d"] = json!(format!("M 1 1 {}Z", "L 2 2 ".repeat(5000)));
    assert!(bk_images::avatar::compile(&long, true).await.is_err());
    let mut wide = example(0);
    wide["name"] = json!("x".repeat(500));
    assert!(bk_images::avatar::compile(&wide, true).await.is_err());
}
