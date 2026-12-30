//! Local speech models, ported from `desktop/test/local-speech.test.mjs`: the pinned catalog, the
//! installer's streamed hash check, cancel and resume, removal, the programs that read and write
//! speech on this computer. Downloads are a fake that serves bytes from memory; the programs are
//! a fake runner that writes down what it was asked.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use bk_base::{Json, Result, Value, json::json};
use bk_core::BoxFuture;
use bk_voice::{
    bundle::{Places, ptts_asset, resolve_ptts, resolve_sherpa, sherpa_asset},
    catalog::{self, CATALOG, File, Model, Sample},
    digest::sha256_hex,
    installer::{Fetched, Fetcher, Options, SpeechModels},
    local::{Failed, LocalOptions, LocalSpeech, Output, Runner, duration_delta, sherpa_text},
    voice::LocalHelper,
};
use parking_lot::Mutex;
use tokio::sync::mpsc;

const CHUNK: usize = 16_384;
const ZEROS: &str = "0000000000000000000000000000000000000000";

#[derive(Default)]
struct Serves {
    files: HashMap<String, Vec<u8>>,
    ranges: bool,
    corrupt: bool,
    /// The first whole download of `a.bin` stops after this many chunks, until it is dropped.
    stall_after: usize,
    asked: Mutex<Vec<(String, u64)>>,
}

impl Fetcher for Serves {
    fn get(&self, url: String, from: u64) -> BoxFuture<Result<Fetched>> {
        self.asked.lock().push((url.clone(), from));
        let mut bytes = self.files.get(&url).cloned().unwrap_or_default();
        if self.corrupt && url.ends_with("a.bin") {
            *bytes.last_mut().unwrap() ^= 1;
        }
        let ranged = from > 0 && self.ranges;
        if ranged {
            bytes = bytes[from as usize..].to_vec();
        }
        let stall = if from == 0 && url.ends_with("a.bin") { self.stall_after } else { 0 };
        Box::pin(async move {
            let (tell, body) = mpsc::channel(1);
            tokio::spawn(async move {
                for (sent, chunk) in bytes.chunks(CHUNK).enumerate() {
                    if stall > 0 && sent >= stall {
                        tell.closed().await;
                        return;
                    }
                    if tell.send(Ok(chunk.to_vec())).await.is_err() {
                        return;
                    }
                }
            });
            Ok(Fetched { status: if ranged { 206 } else { 200 }, body })
        })
    }
}

fn model(a: &[u8], b: &[u8]) -> Model {
    let file = |path: &str, name: &str, bytes: &[u8]| File {
        path: path.to_owned(),
        url: format!("https://huggingface.co/x/resolve/{ZEROS}/{name}"),
        size: bytes.len() as u64,
        sha256: sha256_hex(bytes),
    };
    Model {
        id: "test-model".into(),
        kind: "tts".into(),
        name: "Test".into(),
        detail: String::new(),
        engine: "phonon".into(),
        host_engine: Some("phonon".into()),
        version: "1".into(),
        license: "MIT".into(),
        license_url: "https://x".into(),
        attribution: String::new(),
        languages: vec!["en".into()],
        default_voice: Some("default".into()),
        voices: vec![json!({"id": "default", "name": "Default"})],
        files: vec![file("a.bin", "a.bin", a), file("sub/b.json", "b.json", b)],
        preview: None::<Sample>,
        min_phone_ram_mb: 1,
    }
}

struct Fixture {
    tmp: tempfile::TempDir,
    store: Arc<SpeechModels>,
    serves: Arc<Serves>,
    a: Vec<u8>,
}

fn fixture(ranges: bool, corrupt: bool, stall_after: usize) -> Fixture {
    let a = vec![7u8; 300_000];
    let b = b"tokenizer".to_vec();
    let catalog = vec![model(&a, &b)];
    let mut files = HashMap::new();
    files.insert(catalog[0].files[0].url.clone(), a.clone());
    files.insert(catalog[0].files[1].url.clone(), b);
    let serves = Arc::new(Serves { files, ranges, corrupt, stall_after, asked: Mutex::new(Vec::new()) });
    let tmp = tempfile::tempdir().unwrap();
    let mut options = Options::new(tmp.path(), serves.clone());
    options.catalog = catalog;
    options.engines = Arc::new(|| HashSet::from(["phonon".to_owned()]));
    Fixture { tmp, store: SpeechModels::new(options), serves, a }
}

async fn until(check: impl Fn() -> bool) {
    for _ in 0..400 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("timed out");
}

fn job_state(store: &SpeechModels) -> Option<String> {
    store.list()[0].get("job").and_then(|job| job.text("state").map(str::to_owned))
}

#[test]
fn the_shipped_catalog_pins_every_file_and_lists_the_five_models() {
    catalog::verify(&CATALOG).unwrap();
    let ids: Vec<&str> = CATALOG.iter().map(|model| model.id.as_str()).collect();
    assert_eq!(ids, ["phonon-31m-en", "kokoro-82m-fast", "kokoro-82m-balanced", "kitten-tts-2-nano-en", "parakeet-tdt-0.6b-v3"]);
    assert_eq!(catalog::model("parakeet-tdt-0.6b-v3").unwrap().min_phone_ram_mb, 6144);
    let hosted: Vec<&str> = CATALOG.iter().filter(|model| model.host_engine.is_some()).map(|model| model.id.as_str()).collect();
    assert_eq!(hosted, ["phonon-31m-en", "parakeet-tdt-0.6b-v3"]);
}

#[test]
fn the_catalog_check_refuses_an_unpinned_or_unsafe_entry() {
    let good = CATALOG[0].clone();
    let broken = |change: &dyn Fn(&mut Model)| {
        let mut model = good.clone();
        change(&mut model);
        catalog::verify(&[model]).unwrap_err().message().to_owned()
    };
    assert!(broken(&|m| m.files[0].url = format!("http://huggingface.co/a/resolve/{ZEROS}/x")).contains("https"));
    assert!(broken(&|m| m.files[0].url = "https://huggingface.co/gradium/phonon-31m-en/resolve/main/config.json".into()).contains("pinned to a commit"));
    assert!(broken(&|m| m.files[0].url = "https://evil.example/config.json".into()).contains("pinned host"));
    assert!(broken(&|m| m.files[0].sha256 = "abc".into()).contains("sha256"));
    assert!(broken(&|m| m.files[0].path = "../escape".into()).contains("path"));
    assert!(catalog::verify(&[good.clone(), good]).unwrap_err().message().contains("repeated"));
}

#[test]
fn the_pinned_archives_cover_the_five_desktop_targets() {
    for (platform, arch, binary) in
        [("darwin", "arm64", "ptts"), ("darwin", "x64", "ptts"), ("linux", "arm64", "ptts"), ("linux", "x64", "ptts"), ("win32", "x64", "ptts.exe")]
    {
        assert_eq!(ptts_asset(platform, arch).unwrap().binary, binary, "{platform} {arch}");
        assert!(sherpa_asset(platform, arch).is_some(), "{platform} {arch}");
    }
    assert!(ptts_asset("win32", "arm64").is_none());
    assert_eq!(ptts_asset("linux", "x64").unwrap().binary, "ptts");
    assert_eq!(ptts_asset("windows", "x86_64").unwrap().binary, "ptts.exe");
    assert_eq!(ptts_asset("macos", "aarch64").unwrap().key, "darwin-arm64");
}

#[test]
fn a_program_is_found_where_it_was_named_or_where_the_app_keeps_it() {
    let tmp = tempfile::tempdir().unwrap();
    let named = tmp.path().join("my-ptts");
    let places = |named: Option<PathBuf>| Places {
        platform: "linux".into(),
        arch: "x64".into(),
        named,
        resources: Some(tmp.path().join("resources")),
        root: tmp.path().join("root"),
    };
    assert!(resolve_ptts(&places(None)).is_none());
    // A name that points at nothing is not replaced by another place.
    std::fs::create_dir_all(tmp.path().join("resources/ptts")).unwrap();
    std::fs::write(tmp.path().join("resources/ptts/ptts"), "x").unwrap();
    assert_eq!(resolve_ptts(&places(None)).unwrap(), tmp.path().join("resources/ptts/ptts"));
    assert!(resolve_ptts(&places(Some(named.clone()))).is_none());
    std::fs::write(&named, "x").unwrap();
    assert_eq!(resolve_ptts(&places(Some(named.clone()))).unwrap(), named);
    assert!(resolve_sherpa(&places(None)).is_none());
}

#[tokio::test]
async fn an_install_streams_checks_and_moves_the_model_into_place_and_removing_deletes_it() {
    let fixture = fixture(true, false, 0);
    let dir = fixture.tmp.path();
    assert_eq!(fixture.store.plan("test-model").unwrap().at("sizeBytes").as_u64(), Some(fixture.a.len() as u64 + 9));
    let started = fixture.store.install("test-model").unwrap();
    assert!(started.text("jobId").is_some());
    until(|| fixture.store.is_installed("test-model")).await;
    assert_eq!(std::fs::read(dir.join("test-model/a.bin")).unwrap(), fixture.a);
    assert!(dir.join("test-model/installed.json").exists());
    assert_eq!(std::fs::read_dir(dir.join(".partial")).unwrap().count(), 0, "nothing is left staged");

    // A fresh start finds it installed.
    let mut options = Options::new(dir, fixture.serves.clone());
    options.catalog = vec![model(&fixture.a, b"tokenizer")];
    options.engines = Arc::new(|| HashSet::from(["phonon".to_owned()]));
    let again = SpeechModels::new(options);
    again.load().await;
    assert!(again.is_installed("test-model"));
    assert_eq!(again.install("test-model").unwrap(), json!({"jobId": null, "installed": true}));
    again.remove("test-model").await.unwrap();
    assert!(!dir.join("test-model").exists());
    assert_eq!(again.list()[0].at("installed").as_bool(), Some(false));
}

#[tokio::test]
async fn a_file_whose_hash_does_not_match_is_refused_and_nothing_is_installed() {
    let fixture = fixture(true, true, 0);
    fixture.store.install("test-model").unwrap();
    until(|| job_state(&fixture.store).as_deref() == Some("failed")).await;
    assert_eq!(fixture.store.list()[0].at("job").text("error"), Some("The download was damaged. Try again."));
    assert!(!fixture.store.is_installed("test-model"));
    assert!(!fixture.tmp.path().join("test-model").exists());
    assert!(!fixture.tmp.path().join(".partial/test-model/a.bin").exists(), "the bad file is deleted");
}

#[tokio::test]
async fn a_canceled_download_keeps_what_it_fetched_and_the_next_install_resumes_with_a_range() {
    let fixture = fixture(true, false, 5);
    fixture.store.install("test-model").unwrap();
    until(|| fixture.store.list()[0].get("job").and_then(|job| job.at("received").as_u64()).unwrap_or(0) >= 5 * CHUNK as u64).await;
    assert_eq!(fixture.store.cancel("test-model").await.unwrap(), json!({"canceled": true}));
    assert!(fixture.store.list()[0].get("job").is_none());
    assert!(!fixture.store.is_installed("test-model"));
    // The last of the five pieces that came may still be on its way to the disk.
    let kept = 5 * CHUNK as u64;
    until(|| std::fs::metadata(fixture.tmp.path().join(".partial/test-model/a.bin")).is_ok_and(|file| file.len() == kept)).await;
    assert!(kept < fixture.a.len() as u64, "only part of the file is kept");
    fixture.store.install("test-model").unwrap();
    until(|| fixture.store.is_installed("test-model")).await;
    let asked = fixture.serves.asked.lock().clone();
    assert!(asked.iter().any(|(url, from)| url.ends_with("a.bin") && *from == kept), "{asked:?}");
    assert_eq!(std::fs::read(fixture.tmp.path().join("test-model/a.bin")).unwrap(), fixture.a);
}

#[tokio::test]
async fn a_server_that_ignores_range_sends_the_whole_file_again_and_it_still_installs() {
    let fixture = fixture(false, false, 5);
    fixture.store.install("test-model").unwrap();
    until(|| fixture.store.list()[0].get("job").and_then(|job| job.at("received").as_u64()).unwrap_or(0) >= 5 * CHUNK as u64).await;
    fixture.store.cancel("test-model").await.unwrap();
    assert!(fixture.tmp.path().join(".partial/test-model/a.bin").exists());
    fixture.store.install("test-model").unwrap();
    until(|| fixture.store.is_installed("test-model")).await;
    assert_eq!(std::fs::read(fixture.tmp.path().join("test-model/a.bin")).unwrap(), fixture.a);
}

#[tokio::test]
async fn a_download_that_was_cut_off_is_not_used() {
    // The server stops after some chunks and then closes: the file is short, so it is refused.
    struct Short(Arc<Serves>);
    impl Fetcher for Short {
        fn get(&self, url: String, from: u64) -> BoxFuture<Result<Fetched>> {
            let inner = self.0.get(url, from);
            Box::pin(async move {
                let mut fetched = inner.await?;
                let (tell, body) = mpsc::channel(1);
                tokio::spawn(async move {
                    let mut count = 0;
                    while let Some(chunk) = fetched.body.recv().await {
                        count += 1;
                        if count > 3 {
                            return;
                        }
                        if tell.send(chunk).await.is_err() {
                            return;
                        }
                    }
                });
                Ok(Fetched { status: fetched.status, body })
            })
        }
    }
    let fixture = fixture(true, false, 0);
    let mut options = Options::new(fixture.tmp.path().join("other"), Arc::new(Short(fixture.serves.clone())));
    options.catalog = vec![model(&fixture.a, b"tokenizer")];
    options.engines = Arc::new(|| HashSet::from(["phonon".to_owned()]));
    let store = SpeechModels::new(options);
    store.install("test-model").unwrap();
    until(|| job_state(&store).as_deref() == Some("failed")).await;
    assert!(!store.is_installed("test-model"));
    assert!(!fixture.tmp.path().join("other/test-model").exists());
}

#[tokio::test]
async fn a_model_this_computer_cannot_run_yet_is_not_installed_and_a_running_download_is_not_removed() {
    let tmp = tempfile::tempdir().unwrap();
    let store = SpeechModels::new(Options::new(tmp.path(), Arc::new(Serves::default())));
    assert!(store.install("kokoro-82m-fast").unwrap_err().message().contains("can't run on this computer yet"));
    assert!(store.install("nope").unwrap_err().message().contains("doesn't know that speech model"));

    let fixture = fixture(true, false, 3);
    fixture.store.install("test-model").unwrap();
    until(|| fixture.store.list()[0].get("job").and_then(|job| job.at("received").as_u64()).unwrap_or(0) > 0).await;
    assert_eq!(fixture.store.remove("test-model").await.unwrap_err().message(), "Cancel the download first.");
    fixture.store.cancel("test-model").await.unwrap();
}

/// What a program was run with: its path, arguments and environment.
type Run = (PathBuf, Vec<String>, Vec<(String, String)>);

/// A program that was asked to run, and what it answers.
#[derive(Default)]
struct Programs {
    runs: Mutex<Vec<Run>>,
    answer: Mutex<Option<std::result::Result<String, String>>>,
    write_audio: bool,
}

impl Runner for Programs {
    fn run(&self, binary: PathBuf, args: Vec<String>, env: Vec<(String, String)>, _max_output: usize) -> BoxFuture<std::result::Result<Output, Failed>> {
        if self.write_audio {
            let out = args.iter().position(|arg| arg == "-o").map(|at| args[at + 1].clone());
            if let Some(out) = out {
                std::fs::write(out, b"RIFFfake").unwrap();
            }
        }
        self.runs.lock().push((binary, args, env));
        let answer = self.answer.lock().clone();
        Box::pin(async move {
            match answer {
                Some(Ok(stdout)) => Ok(Output { stdout }),
                Some(Err(detail)) => Err(Failed { detail }),
                None => Ok(Output { stdout: String::new() }),
            }
        })
    }
}

/// A model of the shipped catalog as the installer leaves it: its files at their sizes (sparse), and its marker.
fn installed(data: &std::path::Path, id: &str) {
    let model = catalog::model(id).unwrap();
    let folder = data.join("speech-models").join(id);
    for file in &model.files {
        let path = folder.join(&file.path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::File::create(path).unwrap().set_len(file.size).unwrap();
    }
    std::fs::write(folder.join("installed.json"), format!("{{\"id\":\"{id}\",\"version\":\"{}\"}}\n", model.version)).unwrap();
}

fn speech(data: &std::path::Path, runner: Arc<Programs>, ptts: bool, sherpa: bool) -> Arc<LocalSpeech> {
    LocalSpeech::new(LocalOptions {
        data_dir: data.to_path_buf(),
        fetcher: Arc::new(Serves::default()),
        changed: Arc::new(|| {}),
        ptts: ptts.then(|| PathBuf::from("/bin/ptts")),
        sherpa: sherpa.then(|| PathBuf::from("/bin/sherpa")),
        runner,
        log: Arc::new(|_| {}),
    })
}

#[test]
fn speed_maps_to_phonons_duration_delta() {
    assert_eq!(duration_delta(1.0), 0.0);
    assert!(duration_delta(2.0) < 0.0, "faster is shorter");
    assert!(duration_delta(0.5) > 0.0, "slower is longer");
}

#[test]
fn the_text_of_sherpa_is_the_json_line_it_prints() {
    assert_eq!(sherpa_text("loading...\n{\"lang\":\"\",\"text\":\"  hello there \",\"tokens\":[]}\nDone"), Some("hello there".to_owned()));
    assert_eq!(sherpa_text("nothing here"), None);
    assert_eq!(sherpa_text("{ not json }\n"), None);
}

#[tokio::test]
async fn a_preview_before_install_plays_the_verified_sample_shipped_with_the_app() {
    let tmp = tempfile::tempdir().unwrap();
    let local = speech(tmp.path(), Arc::new(Programs::default()), false, false);
    let made = local.sample("phonon-31m-en", None, None).await.unwrap();
    assert_eq!(made.source, "sample");
    assert_eq!(sha256_hex(&made.audio), catalog::model("phonon-31m-en").unwrap().preview.as_ref().unwrap().sha256);
    assert!(local.sample("kokoro-82m-fast", None, None).await.unwrap_err().message().contains("no sample"));
}

#[tokio::test]
async fn parakeet_writes_speech_through_sherpa_with_the_installed_files_and_reads_its_json_answer() {
    let tmp = tempfile::tempdir().unwrap();
    installed(tmp.path(), "parakeet-tdt-0.6b-v3");
    let runner = Arc::new(Programs::default());
    *runner.answer.lock() = Some(Ok("started\n{\"text\": \" hello from parakeet \"}\n".to_owned()));
    let local = speech(tmp.path(), runner.clone(), false, true);
    local.load().await;
    let text = local.transcribe(b"RIFFwav".to_vec(), "parakeet-tdt-0.6b-v3".to_owned(), Some("en".to_owned())).await.unwrap();
    assert_eq!(text, "hello from parakeet");
    {
        let runs = runner.runs.lock();
        let (binary, args, env) = &runs[0];
        assert_eq!(binary, &PathBuf::from("/bin/sherpa"));
        assert!(env.is_empty());
        // The model's files are joined with this system's separator, which the program reads as it is.
        let inside = std::path::Path::new("speech-models").join("parakeet-tdt-0.6b-v3").join("encoder.").to_string_lossy().into_owned();
        assert!(args.iter().any(|arg| arg.starts_with("--encoder=") && arg.contains(&inside)));
        assert!(args.iter().any(|arg| arg.starts_with("--tokens=") && arg.ends_with("tokens.txt")));
        assert!(args.contains(&"--model-type=nemo_transducer".to_owned()));
    }

    // A program that fails or says nothing is one plain sentence, and a model that isn't installed is asked for first.
    *runner.answer.lock() = Some(Err("segfault".to_owned()));
    assert_eq!(local.transcribe(b"x".to_vec(), "parakeet-tdt-0.6b-v3".into(), None).await.unwrap_err().message(), "The local speech model couldn't read that.");
    *runner.answer.lock() = Some(Ok("no json".to_owned()));
    assert_eq!(local.transcribe(b"x".to_vec(), "parakeet-tdt-0.6b-v3".into(), None).await.unwrap_err().message(), "The local speech model couldn't read that.");
    let bare = tempfile::tempdir().unwrap();
    let none = speech(bare.path(), runner.clone(), false, true);
    assert!(none.transcribe(b"x".to_vec(), "parakeet-tdt-0.6b-v3".into(), None).await.unwrap_err().message().starts_with("Install "));
    assert!(none.transcribe(b"x".to_vec(), "phonon-31m-en".into(), None).await.unwrap_err().message().contains("doesn't do speech to text"));
}

#[tokio::test]
async fn phonon_reads_aloud_through_ptts_with_the_voice_and_the_speed() {
    let tmp = tempfile::tempdir().unwrap();
    installed(tmp.path(), "phonon-31m-en");
    let runner = Arc::new(Programs { write_audio: true, ..Programs::default() });
    let local = speech(tmp.path(), runner.clone(), true, false);
    local.load().await;
    let audio = local.synthesize("Hello there".to_owned(), "phonon-31m-en".to_owned(), None, 1.0).await.unwrap();
    assert_eq!(audio, b"RIFFfake");
    {
        let runs = runner.runs.lock();
        let (binary, args, env) = &runs[0];
        assert_eq!(binary, &PathBuf::from("/bin/ptts"));
        assert_eq!(env, &[("HF_HUB_OFFLINE".to_owned(), "1".to_owned()), ("RUST_LOG".to_owned(), "warn".to_owned())]);
        assert_eq!(&args[args.len() - 2..], ["--", "Hello there"]);
        assert!(args.contains(&"q8".to_owned()));
        assert!(!args.contains(&"--condition".to_owned()), "normal speed adds nothing");
        assert!(!args.contains(&"--voice".to_owned()), "the default voice is not named");
    }
    local.synthesize("Faster".to_owned(), "phonon-31m-en".to_owned(), Some("not-a-voice".to_owned()), 1.5).await.unwrap();
    let runs = runner.runs.lock();
    let args = &runs[1].1;
    assert!(args.iter().any(|arg| arg.starts_with("duration_delta=")), "{args:?}");
    assert!(!args.contains(&"--voice".to_owned()), "an unknown voice is not passed on");
}

#[tokio::test]
async fn nothing_is_run_for_a_model_that_is_not_there_or_has_no_program() {
    let tmp = tempfile::tempdir().unwrap();
    let runner = Arc::new(Programs::default());
    let without_program = speech(tmp.path(), runner.clone(), false, false);
    assert!(without_program.synthesize("x".into(), "phonon-31m-en".into(), None, 1.0).await.unwrap_err().message().contains("can't run on this computer yet"));
    let with_program = speech(tmp.path(), runner.clone(), true, false);
    assert!(with_program.synthesize("x".into(), "phonon-31m-en".into(), None, 1.0).await.unwrap_err().message().starts_with("Install "));
    assert!(runner.runs.lock().is_empty());
    let _: Value = json!(null);
}
