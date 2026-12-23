//! The rules of the maker, each with a test: a key never reaches an answer, at most `MAX_RUNNING` at
//! once, a picture is what its bytes say, a picture under way when the host stops is interrupted when
//! it opens again, and a bot can't send a file from anywhere else. Providers are played by a transport
//! that answers from a script; nothing here reaches the network.

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::Duration,
};

use base64::Engine;
use bk_base::{Json, Map, Value, json};
use bk_core::{Answer, Begin, Headless, Opening, Sender, ToolSource, Turn, Use, Vault, Workspace};
use bk_state::{Chat, Run};
use parking_lot::Mutex;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::{
    error::{ImageError, Kind},
    feature::ImageTools,
    maker::{ImageMaker, Job, MAX_RUNNING, Overflow, Place, Seams, settle},
    net::{Failure, Request, Response, Transport},
    providers::{Adapter, Picture},
    seams::Pictures,
};

const KEY: &str = "sk-test-0123456789abcdef";

pub fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
    bytes.extend_from_slice(b"IHDR");
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes.resize(45, 0);
    bytes
}

#[derive(Default)]
struct Memory(Mutex<HashMap<String, String>>);

impl Vault for Memory {
    fn is_locked(&self) -> bool {
        false
    }
    fn get(&self, id: &str) -> Option<String> {
        self.0.lock().get(id).cloned()
    }
    fn put(&self, id: &str, secret: &str, _about: Map) -> bk_base::Result<()> {
        self.0.lock().insert(id.into(), secret.into());
        Ok(())
    }
    fn remove(&self, id: &str) {
        self.0.lock().remove(id);
    }
}

/// A provider that answers from a list and remembers what it was asked.
#[derive(Default)]
struct Script {
    answers: Mutex<VecDeque<(u16, Vec<u8>)>>,
    asked: Mutex<Vec<Request>>,
}

impl Script {
    fn say(self: &Arc<Self>, status: u16, body: Value) -> Arc<Self> {
        self.answers.lock().push_back((status, serde_json::to_vec(&body).unwrap_or_default()));
        self.clone()
    }
}

impl Transport for Script {
    fn send(&self, request: Request) -> bk_core::BoxFuture<Result<Response, Failure>> {
        self.asked.lock().push(request);
        let next = self.answers.lock().pop_front();
        Box::pin(async move {
            match next {
                Some((status, body)) => Ok(Response::whole(status, vec![("content-type".into(), "application/json".into())], body)),
                None => Err(Failure { code: Some("ECONNREFUSED".into()), message: "nothing to say".into() }),
            }
        })
    }
}

fn workspace(dir: &std::path::Path) -> Arc<Workspace> {
    let opening = Opening { dir: dir.into(), version: "1".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).unwrap();
    ws.put_vault(Arc::new(Memory::default()));
    ws
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

async fn ready(ws: &Arc<Workspace>, maker: &ImageMaker) {
    maker.set(ws, &json!({"provider": "openai"})).await.unwrap();
    maker.set_key(ws, "openai", &json!(KEY)).await.unwrap();
}

fn add_run(ws: &Arc<Workspace>, id: &str) {
    let mut state = ws.write();
    state.add_chat(Chat { id: "c1".into(), bot_id: "b1".into(), ..Chat::default() });
    state.add_run(Run { id: id.into(), chat_id: "c1".into(), status: "Working".into(), ..Run::default() });
}

fn job(ws: &Arc<Workspace>, run: &str, id: &str, prompt: &str) -> Job {
    let place = Place { turn: None, run_id: run.into() };
    place.change(ws, |jobs| jobs.push(json!({"id": id, "at": 1, "prompt": prompt, "status": "working", "width": 1, "height": 1, "count": 1, "botId": "b1"})));
    Job { place, id: id.into(), prompt: prompt.into(), aspect: "1:1".into(), count: 1, model: String::new(), bot: "b1".into(), chat: "c1".into() }
}

fn item(ws: &Workspace, run: &str, id: &str) -> Value {
    ws.read().run(run).and_then(|run| run.extra.list("images").iter().find(|item| item.text("id") == Some(id)).cloned()).unwrap_or_default()
}

fn made() -> Value {
    json!({"data": [{"b64_json": b64(&png(1024, 1024))}]})
}

#[tokio::test]
async fn a_picture_is_made_kept_and_recorded_in_its_item() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let script = Arc::new(Script::default()).say(200, made());
    let maker = Arc::new(ImageMaker::new(Seams::new(script.clone())));
    ready(&ws, &maker).await;
    add_run(&ws, "r1");
    let job = job(&ws, "r1", "0123456789abcdef", "a robot");
    let images = maker.run(&ws, &job, Vec::new(), CancellationToken::new()).await.unwrap();
    let path = std::path::PathBuf::from(images[0].text("path").unwrap());
    assert!(path.starts_with(dir.path().join("files/b1/images")) && path.extension().is_some_and(|ext| ext == "png"));
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&path).unwrap().permissions()) & 0o777, 0o600);
    let shown = item(&ws, "r1", "0123456789abcdef");
    assert_eq!(shown.text("status"), Some("done"));
    assert_eq!(shown.text("provider"), Some("OpenAI"));
    assert!(shown.at("progress").is_null() && shown.at("failure").is_null());
    let asked = script.asked.lock();
    assert!(
        asked[0].headers.iter().any(|(name, value)| name.eq_ignore_ascii_case("authorization") && value == &format!("Bearer {KEY}")),
        "the key goes to the provider"
    );
}

#[tokio::test]
async fn a_key_never_reaches_a_failure_a_status_or_a_test_result() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let echoed = json!({"error": {"message": format!("Incorrect API key provided: {KEY}. Check https://platform.openai.com")}});
    let script = Arc::new(Script::default()).say(401, echoed.clone()).say(401, echoed);
    let maker = Arc::new(ImageMaker::new(Seams::new(script)));
    ready(&ws, &maker).await;
    add_run(&ws, "r1");
    let job = job(&ws, "r1", "aaaaaaaaaaaaaaaa", "a robot");
    let failure = maker.run(&ws, &job, Vec::new(), CancellationToken::new()).await.unwrap_err();
    let everything =
        [failure.told(), item(&ws, "r1", "aaaaaaaaaaaaaaaa").to_string(), maker.test(&ws).await.to_string(), maker.status(&ws, true).await.to_string()]
            .join("\n");
    assert!(!everything.contains(KEY), "{everything}");
    assert!(!everything.contains("0123456789abcdef"), "not even a part of it");
    assert!(everything.contains("•••"), "{everything}");
    assert_eq!(failure.kind, Kind::Setup, "a refused key is for the person to set right");
    let saved = std::fs::read_to_string(dir.path().join("images.json")).unwrap();
    assert!(!saved.contains(KEY), "the settings file holds no key");
}

#[tokio::test]
async fn what_the_server_calls_a_picture_is_judged_by_its_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let script = Arc::new(Script::default()).say(200, json!({"data": [{"b64_json": b64(b"<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>")}]}));
    let maker = Arc::new(ImageMaker::new(Seams::new(script)));
    ready(&ws, &maker).await;
    add_run(&ws, "r1");
    let job = job(&ws, "r1", "bbbbbbbbbbbbbbbb", "a robot");
    let failure = maker.run(&ws, &job, Vec::new(), CancellationToken::new()).await.unwrap_err();
    assert_eq!(failure.kind, Kind::Invalid);
    assert_eq!(item(&ws, "r1", "bbbbbbbbbbbbbbbb").at("failure").text("kind"), Some("invalid"));
    assert!(!dir.path().join("files").exists(), "nothing was kept");
}

/// A provider that holds every request until it is let go, so that several are under way at once.
fn held(gate: Arc<Notify>, started: Arc<Mutex<usize>>) -> Adapter {
    Arc::new(move |_req, ctx| {
        let (gate, started) = (gate.clone(), started.clone());
        Box::pin(async move {
            *started.lock() += 1;
            tokio::select! {
                () = gate.notified() => Ok(vec![Picture { bytes: png(8, 8) }]),
                () = ctx.cancel.cancelled() => Err(ImageError::new(Kind::Stopped)),
            }
        })
    })
}

async fn crowd(overflow: Overflow) -> (Arc<Workspace>, Arc<ImageMaker>, Arc<Notify>, Arc<Mutex<usize>>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let (gate, started) = (Arc::new(Notify::new()), Arc::new(Mutex::new(0)));
    let mut seams = Seams::new(Arc::new(Script::default()));
    seams.overflow = overflow;
    let maker = Arc::new(ImageMaker::new(seams).with_adapter("openai", held(gate.clone(), started.clone())));
    ready(&ws, &maker).await;
    add_run(&ws, "r1");
    (ws, maker, gate, started, dir)
}

async fn begin(ws: &Arc<Workspace>, maker: &Arc<ImageMaker>, id: &str) -> (CancellationToken, tokio::task::JoinHandle<Result<Vec<Value>, ImageError>>) {
    let job = job(ws, "r1", id, "a robot");
    let cancel = CancellationToken::new();
    let (ws, maker, stop) = (ws.clone(), maker.clone(), cancel.clone());
    (cancel, tokio::spawn(async move { maker.run(&ws, &job, Vec::new(), stop).await }))
}

#[tokio::test]
async fn at_most_four_are_made_at_once_and_the_fifth_is_told_so() {
    let (ws, maker, gate, started, _dir) = crowd(Overflow::Fail).await;
    let mut running = Vec::new();
    for n in 0..MAX_RUNNING {
        running.push(begin(&ws, &maker, &format!("job-{n}")).await.1);
    }
    while *started.lock() < MAX_RUNNING {
        tokio::task::yield_now().await;
    }
    let fifth = begin(&ws, &maker, "job-5").await.1.await.unwrap().unwrap_err();
    assert_eq!((fifth.kind, fifth.message.as_str()), (Kind::Provider, "Too many pictures are being made at once on this computer. Try again in a moment."));
    assert_eq!(item(&ws, "r1", "job-5").text("status"), Some("failed"));
    assert_eq!(*started.lock(), MAX_RUNNING, "the fifth never reached the provider");
    for _ in 0..MAX_RUNNING {
        gate.notify_one();
    }
    for done in running {
        assert!(done.await.unwrap().is_ok());
    }
}

#[tokio::test]
async fn when_waiting_the_others_wait_in_order_and_can_be_stopped() {
    let (ws, maker, gate, started, _dir) = crowd(Overflow::Wait).await;
    let mut running = Vec::new();
    for n in 0..MAX_RUNNING {
        running.push(begin(&ws, &maker, &format!("job-{n}")).await.1);
    }
    while *started.lock() < MAX_RUNNING {
        tokio::task::yield_now().await;
    }
    let (stop_fifth, fifth) = begin(&ws, &maker, "job-5").await;
    let (_, sixth) = begin(&ws, &maker, "job-6").await;
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(*started.lock(), MAX_RUNNING, "they wait");
    assert!(maker.is_running("job-5"), "a waiting generation is a running one to retry");
    stop_fifth.cancel();
    assert_eq!(fifth.await.unwrap().unwrap_err().kind, Kind::Stopped);
    assert_eq!(item(&ws, "r1", "job-5").at("failure").text("kind"), Some("stopped"));
    gate.notify_one();
    while *started.lock() < MAX_RUNNING + 1 {
        tokio::task::yield_now().await;
    }
    assert_eq!(item(&ws, "r1", "job-6").text("status"), Some("working"), "the sixth took the place the first left");
    for _ in 0..MAX_RUNNING + 1 {
        gate.notify_one();
    }
    assert!(sixth.await.unwrap().is_ok());
    for done in running {
        let _ = done.await;
    }
}

#[tokio::test]
async fn a_stop_ends_the_request_and_says_stopped() {
    let (ws, maker, _gate, started, _dir) = crowd(Overflow::Fail).await;
    let (stop, running) = begin(&ws, &maker, "job-1").await;
    while *started.lock() < 1 {
        tokio::task::yield_now().await;
    }
    stop.cancel();
    assert_eq!(running.await.unwrap().unwrap_err().kind, Kind::Stopped);
    assert_eq!(item(&ws, "r1", "job-1").at("failure").text("kind"), Some("stopped"));
}

#[tokio::test]
async fn a_picture_under_way_when_the_host_stops_is_interrupted_when_it_opens_again() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    add_run(&ws, "r1");
    let place = Place { turn: None, run_id: "r1".into() };
    place.change(&ws, |jobs| {
        jobs.push(json!({"id": "a", "status": "working", "progress": "Waiting", "percent": 0.5, "again": true}));
        jobs.push(json!({"id": "b", "status": "done"}));
    });
    assert!(settle(&mut ws.write()));
    let a = item(&ws, "r1", "a");
    assert_eq!((a.text("status"), a.at("failure").text("kind")), (Some("failed"), Some("interrupted")));
    assert!(a.at("progress").is_null() && a.at("percent").is_null() && a.at("again").is_null());
    assert_eq!(item(&ws, "r1", "b").text("status"), Some("done"));
    assert!(!settle(&mut ws.write()), "once");
}

struct Folders(std::path::PathBuf, Vec<std::path::PathBuf>);

impl Pictures for Folders {
    fn roots(&self, _chat: &Chat, _bot: &str) -> Vec<std::path::PathBuf> {
        vec![self.0.clone()]
    }
    fn recorded_in(&self, _chat: &str, path: &std::path::Path) -> bool {
        self.1.iter().any(|file| bk_base::os::realpath(file).is_ok_and(|real| real == path))
    }
}

#[test]
fn a_bot_can_send_only_pictures_from_its_own_places() {
    let dir = tempfile::tempdir().unwrap();
    let (mine, elsewhere, uploaded) = (dir.path().join("mine"), dir.path().join("elsewhere"), dir.path().join("uploads"));
    for folder in [&mine, &elsewhere, &uploaded] {
        std::fs::create_dir_all(folder).unwrap();
        std::fs::write(folder.join("a.png"), png(4, 4)).unwrap();
    }
    std::fs::write(mine.join("note.txt"), "not a picture, though long enough").unwrap();
    let mut seams = Seams::new(Arc::new(Script::default()));
    seams.pictures = Arc::new(Folders(mine.clone(), vec![uploaded.join("a.png")]));
    let maker = ImageMaker::new(seams);
    let chat = Chat { id: "c1".into(), bot_id: "b1".into(), ..Chat::default() };
    let give = |path: &std::path::Path| maker.inputs(&[path.to_string_lossy().into_owned()], &chat, "b1");
    assert_eq!(give(&mine.join("a.png")).unwrap()[0].name, "input-1.png");
    assert!(give(&uploaded.join("a.png")).is_ok(), "an upload recorded for this chat");
    assert!(give(&elsewhere.join("a.png")).unwrap_err().message().starts_with("Only pictures from this chat or your own folders"));
    assert!(give(&mine.join("note.txt")).unwrap_err().message().starts_with("That isn't a PNG, JPEG, WebP or GIF picture"));
    assert_eq!(maker.inputs(&["a.png".into()], &chat, "b1").unwrap_err().message(), "Give each picture's absolute path.");
    assert!(give(&mine.join("none.png")).unwrap_err().message().starts_with("There is no picture at"));
    #[cfg(unix)]
    {
        let link = mine.join("link.png");
        std::os::unix::fs::symlink(elsewhere.join("a.png"), &link).unwrap();
        assert!(give(&link).is_err(), "a link out of the folder leads out of it");
    }
}

/// Windows names one file in many ways. Every one of them is judged by where the file really is.
#[cfg(windows)]
#[test]
fn a_windows_path_is_judged_by_where_it_leads() {
    use std::process::Command;

    let dir = tempfile::tempdir().unwrap();
    let (mine, elsewhere) = (dir.path().join("Mine"), dir.path().join("elsewhere"));
    for folder in [&mine, &elsewhere, &dir.path().join("Mine-not")] {
        std::fs::create_dir_all(folder).unwrap();
        std::fs::write(folder.join("a.png"), png(4, 4)).unwrap();
    }
    let mut seams = Seams::new(Arc::new(Script::default()));
    seams.pictures = Arc::new(Folders(mine.clone(), Vec::new()));
    let maker = ImageMaker::new(seams);
    let chat = Chat { id: "c1".into(), bot_id: "b1".into(), ..Chat::default() };
    let give = |path: &str| maker.inputs(&[path.to_owned()], &chat, "b1");
    let refused = |path: &str| {
        let error = give(path).unwrap_err().message().to_owned();
        assert!(error.starts_with("Only pictures from this chat or your own folders"), "{path}: {error}");
    };
    let text = |path: std::path::PathBuf| path.to_string_lossy().into_owned();
    let own = text(mine.join("a.png"));
    let root = text(dir.path().to_path_buf());

    // Its own file, however it is written.
    let mut letters = own.chars();
    let drive = letters.next().unwrap();
    let other_case = format!("{}{}", if drive.is_ascii_uppercase() { drive.to_ascii_lowercase() } else { drive.to_ascii_uppercase() }, letters.as_str());
    for path in [other_case, own.replace('\\', "/"), format!("{root}\\Mine/a.png"), format!("{root}\\MINE\\A.PNG"), format!(r"\\?\{own}")] {
        assert!(give(&path).is_ok(), "{path}");
    }

    // A step up, and a folder whose name only begins like its own.
    refused(&format!(r"{root}\Mine\..\elsewhere\a.png"));
    refused(&format!("{root}/Mine/../elsewhere/a.png"));
    refused(&text(dir.path().join("Mine-not").join("a.png")));

    // A junction needs no right that a person or a bot lacks.
    let junction = mine.join("junction");
    let made = Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&junction).arg(&elsewhere).output().unwrap();
    assert!(made.status.success(), "{made:?}");
    refused(&text(junction.join("a.png")));

    // Another computer or a device is refused before it is looked at: Windows would sign in to it to answer.
    for path in [r"\\nowhere.invalid\share\a.png", "//nowhere.invalid/share/a.png", r"\\?\UNC\nowhere.invalid\share\a.png", r"\\.\pipe\a.png"] {
        refused(path);
    }

    // Not a whole path: no drive, or a drive with no top.
    for path in [r"\Mine\a.png", "C:a.png", "a.png"] {
        assert_eq!(give(path).unwrap_err().message(), "Give each picture's absolute path.", "{path}");
    }
}

#[tokio::test]
async fn keys_are_kept_apart_and_never_given_back() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let maker = ImageMaker::new(Seams::new(Arc::new(Script::default())));
    let status = maker.set_key(&ws, "openai", &json!(format!("  {KEY}  "))).await.unwrap();
    assert!(!status.to_string().contains(KEY));
    assert_eq!(ws.vault().get("images-openai").as_deref(), Some(KEY));
    for bad in [json!("two words"), json!(" "), json!("x".repeat(8001))] {
        assert_eq!(maker.set_key(&ws, "openai", &bad).await.unwrap_err().message(), "That isn't a key: it is one word with no spaces.");
    }
    assert_eq!(maker.set_key(&ws, "chatgpt", &json!("k")).await.unwrap_err().message(), "ChatGPT subscription takes no key here.");
    maker.set_key(&ws, "openai", &Value::Null).await.unwrap();
    assert!(ws.vault().get("images-openai").is_none());
    // A server that moves loses the key saved for it.
    maker.set(&ws, &json!({"servers": {"compatible": "http://localhost:8080/v1"}})).await.unwrap();
    maker.set_key(&ws, "compatible", &json!("local-key")).await.unwrap();
    maker.set(&ws, &json!({"servers": {"compatible": "http://localhost:8080/v1/"}})).await.unwrap();
    assert!(ws.vault().get("images-compatible").is_some(), "the same address, written another way, keeps its key");
    maker.set(&ws, &json!({"servers": {"compatible": "http://localhost:9999/v1"}})).await.unwrap();
    assert!(ws.vault().get("images-compatible").is_none());
}

#[tokio::test]
async fn the_tool_runs_in_a_turn_and_tells_where_the_pictures_are() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let script = Arc::new(Script::default()).say(200, made());
    let maker = Arc::new(ImageMaker::new(Seams::new(script)));
    ready(&ws, &maker).await;
    let chat = Chat { id: "c1".into(), bot_id: "b1".into(), ..Chat::default() };
    let run = Run { id: "r9".into(), chat_id: "c1".into(), status: "Working".into(), ..Run::default() };
    let begin = Begin {
        chat_id: "c1".into(),
        run_id: "r9".into(),
        bot_id: "b1".into(),
        sender: Sender::default(),
        recovering: false,
        child_id: Some("child".into()),
        view: Some(chat),
        own_run: Some(run),
        cancel: None,
    };
    let turn = Turn::new(&ws, begin);
    let source = ImageTools { maker: maker.clone() };
    let tools = source.tools(&ws, &turn);
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "generate_image");
    let call = |args: Value| Use { ws: ws.clone(), turn: turn.clone(), call_id: "t".into(), args, cancel: CancellationToken::new() };
    for (args, said) in [
        (json!({}), "Give a prompt: what the picture shows."),
        (json!({"prompt": "x", "count": 5}), "count is a whole number from 1 to 4."),
        (json!({"prompt": "x", "aspect_ratio": "4:3"}), "aspect_ratio is one of 1:1, 3:2, 2:3, 16:9, 9:16."),
        (json!({"prompt": "x", "images": "a"}), "images is a list of at most 4 absolute paths."),
        (json!({"prompt": "x".repeat(4001)}), "The prompt is at most 4000 characters."),
    ] {
        assert_eq!(tools[0].run(call(args)).await.unwrap_err().message(), said);
    }
    let Answer::Text(text) = tools[0].run(call(json!({"prompt": "a robot", "count": 1}))).await.unwrap() else { panic!("text") };
    assert!(text.starts_with("Made 1 picture with OpenAI (gpt-image-"), "{text}");
    assert!(text.contains("so don't send them again with MEDIA: lines. Saved as:\n"), "{text}");
    let shown = turn.run(&ws.read(), |run| run.extra.list("images").to_vec()).unwrap();
    assert_eq!(shown[0].text("status"), Some("done"));
}

fn failed_item(ws: &Arc<Workspace>, run: &str, id: &str, failure: Value) {
    let place = Place { turn: None, run_id: run.into() };
    place.change(ws, |jobs| {
        jobs.push(json!({"id": id, "at": 1, "prompt": "a robot", "status": "failed", "failure": failure, "width": 1, "height": 1, "count": 1, "botId": "b1"}));
    });
}

#[tokio::test]
async fn try_again_makes_a_failed_picture_in_its_place_and_refuses_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let script = Arc::new(Script::default()).say(200, made());
    let maker = Arc::new(ImageMaker::new(Seams::new(script)));
    ready(&ws, &maker).await;
    add_run(&ws, "r1");
    failed_item(&ws, "r1", "aaaaaaaaaaaaaaaa", json!({"kind": "provider"}));
    failed_item(&ws, "r1", "bbbbbbbbbbbbbbbb", json!({"kind": "refused"}));
    let anyone = |_: &str, _: &str| true;
    let nobody = |_: &str, _: &str| false;
    assert_eq!(
        maker.retry(&ws, "c1", "r1", "bbbbbbbbbbbbbbbb", None, &anyone).unwrap_err().message(),
        "The provider refused that prompt. Ask the bot for a different picture."
    );
    assert_eq!(maker.retry(&ws, "c1", "r1", "zzzzzzzzzzzzzzzz", None, &anyone).unwrap_err().message(), "That picture isn't in this chat any more.");
    assert_eq!(maker.retry(&ws, "other", "r1", "aaaaaaaaaaaaaaaa", None, &anyone).unwrap_err().message(), "That picture isn't in this chat any more.");
    assert_eq!(maker.retry(&ws, "c1", "r1", "aaaaaaaaaaaaaaaa", Some("stranger"), &nobody).unwrap_err().message(), "That picture isn't in this chat any more.");
    assert_eq!(maker.retry(&ws, "c1", "r1", "aaaaaaaaaaaaaaaa", None, &anyone).unwrap(), json!({"ok": true}));
    assert_eq!(item(&ws, "r1", "aaaaaaaaaaaaaaaa").text("status"), Some("working"));
    for _ in 0..200 {
        if item(&ws, "r1", "aaaaaaaaaaaaaaaa").text("status") == Some("done") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(item(&ws, "r1", "aaaaaaaaaaaaaaaa").text("status"), Some("done"));
    assert_eq!(maker.retry(&ws, "c1", "r1", "aaaaaaaaaaaaaaaa", None, &anyone).unwrap_err().message(), "That picture was made.");
}

#[tokio::test]
async fn a_picture_still_being_made_cannot_be_tried_again() {
    let dir = tempfile::tempdir().unwrap();
    let ws = workspace(dir.path());
    let maker = Arc::new(ImageMaker::new(Seams::new(Arc::new(Script::default()))));
    add_run(&ws, "r1");
    let _making = job(&ws, "r1", "cccccccccccccccc", "a robot");
    let anyone = |_: &str, _: &str| true;
    assert_eq!(maker.retry(&ws, "c1", "r1", "cccccccccccccccc", None, &anyone).unwrap_err().message(), "That picture is still being made.");
}
