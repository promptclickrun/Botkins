//! Phone uploads: the names the JavaScript made (`tests/golden/uploads.json`) and the flows of
//! `desktop/test/link-uploads.test.mjs`, with the bounds and refusals the host holds to.

mod common;

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Value, js, json};
use bk_core::BoxFuture;
use bk_linkextras::{Limits, References, Route, Uploads, UploadsOptions, WorkspaceReferences, inert_name, safe_name, status_of};
use common::{World, check, golden};

const WEEK: Duration = Duration::from_secs(7 * 24 * 60 * 60);

fn b64(text: &str) -> String {
    STANDARD.encode(text)
}

fn uuid() -> String {
    bk_base::uuid()
}

fn dir() -> tempfile::TempDir {
    tempfile::tempdir().expect("a temporary folder")
}

fn uploads(dir: &Path, change: impl FnOnce(&mut UploadsOptions)) -> Arc<Uploads> {
    let mut options = UploadsOptions::new(dir);
    change(&mut options);
    Uploads::open(options)
}

fn age(path: impl AsRef<Path>, by: Duration) {
    let file = fs::OpenOptions::new().write(true).open(path.as_ref()).or_else(|_| fs::File::open(path.as_ref())).expect("a file");
    file.set_modified(SystemTime::now() - by).expect("a time");
}

fn names_in(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> =
        fs::read_dir(folder).map(|read| read.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default();
    names.sort();
    names
}

fn used(uploads: &Uploads, device: &str) -> u64 {
    uploads.files(device).iter().filter_map(|file| file.at("size").as_u64()).sum()
}

async fn put(uploads: &Arc<Uploads>, input: Value) -> bk_base::Result<Value> {
    uploads.put("phone", &input, Route::Relay).await
}

async fn put_via(uploads: &Arc<Uploads>, input: Value, via: Route) -> bk_base::Result<Value> {
    uploads.put("phone", &input, via).await
}

fn path_of(record: &Value) -> PathBuf {
    PathBuf::from(record.text("path").expect("a path"))
}

fn refused(result: bk_base::Result<Value>) -> Error {
    result.err().unwrap_or_else(|| panic!("that should have been refused"))
}

#[test]
fn names_come_out_as_the_javascript_made_them() {
    let cases = golden("uploads");
    assert!(cases.len() > 300);
    let text_of = |value: &Value| if value.is_null() || value.as_str() == Some("$undefined") { String::new() } else { js::string(value) };
    for (number, case) in cases.iter().enumerate() {
        let name = text_of(case.at("name"));
        let label = format!("{} #{number} {:?} {}", case.at("fn"), name, case.at("type"));
        let got = match case.text("fn") {
            Some("safeName") => safe_name(&name),
            _ => inert_name(&name, case.at("type").as_str()),
        };
        check(&label, &json!(got), case.at("expect"));
    }
}

#[test]
fn a_long_name_is_cut_by_utf16_units_and_stays_text() {
    for extra in 0..4 {
        let name = format!("{}{}.png", "a".repeat(110 + extra), "😀".repeat(8));
        let safe = safe_name(&name);
        assert!(js::len(&safe) <= 120, "{safe}");
        assert!(safe.ends_with(".png"));
    }
    assert_eq!(js::len(&safe_name(&"😀".repeat(70))), 120);
}

#[tokio::test]
async fn a_file_sent_again_with_the_same_upload_id_counts_once() {
    let folder = dir();
    let u = uploads(folder.path(), |_| {});
    let upload_id = uuid();
    let first = put(&u, json!({"uploadId": upload_id, "name": "a.txt", "data": b64(&"x".repeat(20))})).await.expect("kept");
    assert_eq!(first.text("uploadId"), Some(upload_id.as_str()));
    assert!(first.text("path").unwrap().ends_with(&format!("{upload_id}-a.txt")));
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(path_of(&first)).unwrap().permissions()) & 0o777, 0o600);
    let again = put(&u, json!({"uploadId": upload_id, "name": "a.txt", "data": b64(&"x".repeat(20))})).await.expect("the same record");
    assert_eq!(again.text("path"), first.text("path"));
    assert_eq!(again.whole("size"), Some(20));
    assert_eq!(used(&u, "phone"), 20);
    assert_eq!(names_in(&folder.path().join("uploads/phone")), vec![format!("{upload_id}-a.txt")], "no .partial left");

    // In parts, too: the retry's parts are not counted on top of the kept file.
    let parted = uuid();
    let p1 = put(&u, json!({"uploadId": parted, "name": "b.txt", "data": b64("abc"), "last": false})).await.expect("a part");
    put(&u, json!({"id": p1["id"], "data": b64("def"), "last": true})).await.expect("the end");
    let r1 = put(&u, json!({"uploadId": parted, "name": "b.txt", "data": b64("abc"), "last": false})).await.expect("a retry");
    let done = put(&u, json!({"id": r1["id"], "data": b64("def"), "last": true})).await.expect("the end again");
    assert_eq!(fs::read_to_string(path_of(&done)).unwrap(), "abcdef");
    assert_eq!(used(&u, "phone"), 26);
    u.dispose();
}

#[tokio::test]
async fn concurrent_commits_of_one_upload_id_keep_one_file() {
    let folder = dir();
    let u = uploads(folder.path(), |_| {});
    let upload_id = uuid();
    let input = json!({"uploadId": upload_id, "name": "c.txt", "data": b64("same")});
    let (a, b) = tokio::join!(put(&u, input.clone()), put(&u, input));
    assert_eq!(a.unwrap().text("path").map(str::to_owned), b.unwrap().text("path").map(str::to_owned));
    assert_eq!(names_in(&folder.path().join("uploads/phone")), vec![format!("{upload_id}-c.txt")]);
    u.dispose();
}

#[tokio::test]
async fn different_bytes_under_a_kept_upload_id_are_refused_with_409() {
    let folder = dir();
    let u = uploads(folder.path(), |_| {});
    let upload_id = uuid();
    let kept = put(&u, json!({"uploadId": upload_id, "name": "d.txt", "data": b64("one")})).await.unwrap();
    let error = refused(put(&u, json!({"uploadId": upload_id, "name": "d.txt", "data": b64("two")})).await);
    assert_eq!(status_of(&error), Some(409));
    assert_eq!(error.message(), "A different file was already sent with this upload id.");
    assert_eq!(fs::read_to_string(path_of(&kept)).unwrap(), "one");
    assert_eq!(names_in(&folder.path().join("uploads/phone")), vec![format!("{upload_id}-d.txt")]);
    u.dispose();
}

#[tokio::test]
async fn low_disk_space_refuses_the_full_size_and_drops_only_the_failing_partial() {
    let folder = dir();
    let free = Arc::new(AtomicU64::new(13));
    let reading = free.clone();
    let u = uploads(folder.path(), |options| {
        options.limits = Limits { file: 4, reserve: 5, ..Limits::default() };
        options.available = Arc::new(move |_| Ok(reading.load(Ordering::SeqCst)));
    });
    let kept = put(&u, json!({"name": "kept", "data": b64("keep")})).await.unwrap();
    let part = json!({"uploadId": uuid(), "name": "f.bin", "data": b64("abc"), "totalBytes": 9, "last": false});
    let error = refused(put_via(&u, part.clone(), Route::Http).await);
    assert_eq!((status_of(&error), error.message()), (Some(507), "Not enough free space on your computer. Free up space and try again."));
    free.store(14, Ordering::SeqCst);
    let first = put_via(&u, part, Route::Http).await.expect("room now");
    free.store(10, Ordering::SeqCst);
    let error = refused(put_via(&u, json!({"id": first["id"], "offset": 3, "totalBytes": 9, "data": b64("defghi"), "last": true}), Route::Http).await);
    assert_eq!(status_of(&error), Some(507));
    assert_eq!(names_in(&folder.path().join("uploads/phone")), vec![path_of(&kept).file_name().unwrap().to_string_lossy().into_owned()]);
    free.store(5, Ordering::SeqCst);
    assert_eq!(status_of(&refused(put(&u, json!({"name": "new", "data": b64("x")})).await)), Some(507));
    assert!(refused(put(&u, json!({"uploadId": "not-a-uuid", "name": "g.bin", "data": b64("x")})).await).message().contains("can't be sent"));
    u.dispose();
}

#[tokio::test]
async fn a_check_of_free_space_that_fails_refuses_with_507() {
    let folder = dir();
    let u = uploads(folder.path(), |options| options.available = Arc::new(|_| Err(std::io::Error::other("no statfs"))));
    let error = refused(put(&u, json!({"name": "a", "data": b64("x")})).await);
    assert_eq!((status_of(&error), error.message()), (Some(507), "Couldn't check free space on your computer."));
    assert!(names_in(&folder.path().join("uploads/phone")).is_empty(), "nothing is left behind");
    u.dispose();
}

#[tokio::test]
async fn direct_totals_are_immutable_across_paths_retries_pauses_and_the_final_receipt() {
    let folder = dir();
    let now = Arc::new(AtomicU64::new(1_800_000_000_000));
    let clock = now.clone();
    let u = uploads(folder.path(), |options| {
        options.limits = Limits { file: 4, ..Limits::default() };
        options.now = Arc::new(move || clock.load(Ordering::SeqCst) as i64);
    });
    let start = json!({"uploadId": uuid(), "name": "video", "data": b64("abcd"), "totalBytes": 8, "last": false});
    assert!(refused(put_via(&u, start.clone(), Route::Relay).await).message().contains("direct"));
    let first = put_via(&u, start.clone(), Route::Peer).await.expect("a part");
    let end = json!({"id": first["id"], "offset": 4, "totalBytes": 8, "data": b64("efgh"), "last": true});
    for total in [Value::Null, json!(4), json!(8)] {
        let mut changed = end.clone();
        changed["totalBytes"] = total;
        assert!(put_via(&u, changed, Route::Relay).await.is_err());
    }
    let mut nine = end.clone();
    nine["totalBytes"] = json!(9);
    assert_eq!(status_of(&refused(put_via(&u, nine, Route::Http).await)), Some(409));
    let mut short = end.clone();
    short["data"] = json!(b64("e"));
    assert!(put_via(&u, short, Route::Http).await.is_err());
    now.fetch_add(15 * 60_000, Ordering::SeqCst);
    u.sweep();
    let result = put_via(&u, end.clone(), Route::Http).await.expect("it waited");
    assert_eq!(fs::read_to_string(path_of(&result)).unwrap(), "abcdefgh");
    assert!(refused(put_via(&u, end.clone(), Route::Relay).await).message().contains("direct"));
    assert_eq!(put_via(&u, end, Route::Peer).await.unwrap(), result, "the last answer again");
    let mut other = start;
    other["uploadId"] = json!(uuid());
    let next = put_via(&u, other, Route::Peer).await.unwrap();
    now.fetch_add(25 * 60 * 60_000, Ordering::SeqCst);
    u.sweep();
    assert!(!PathBuf::from(format!("{}.partial", next.text("path").unwrap())).exists(), "a day of silence ends it");
    u.dispose();
}

#[tokio::test]
async fn pages_svg_and_scripts_are_kept_as_inert_bin_files() {
    let folder = dir();
    let u = uploads(folder.path(), |_| {});
    let html = put(&u, json!({"name": "page.html", "data": b64("<script>1</script>")})).await.unwrap();
    assert!(html.text("path").unwrap().ends_with("-page.html.bin"));
    let svg = put(&u, json!({"uploadId": uuid(), "name": "pic", "type": "image/svg+xml", "data": b64("<svg/>")})).await.unwrap();
    assert_eq!(svg.text("name"), Some("pic.bin"));
    for kind in ["application/javascript", "text/javascript", "application/xhtml+xml"] {
        assert!(put(&u, json!({"name": "x", "type": kind, "data": b64("1")})).await.unwrap().text("name").unwrap().ends_with(".bin"), "{kind}");
    }
    assert_eq!(put(&u, json!({"name": "photo.png", "type": "image/png", "data": b64("png")})).await.unwrap().text("name"), Some("photo.png"));
    u.dispose();
}

#[tokio::test]
async fn a_phone_without_an_upload_id_sends_a_part_at_a_time() {
    let folder = dir();
    let u = uploads(folder.path(), |_| {});
    let one = put(&u, json!({"name": "notes.txt", "data": b64("hello")})).await.unwrap();
    assert!(one.get("uploadId").is_none());
    assert!(one.text("path").unwrap().ends_with(&format!("{}-notes.txt", one.text("id").unwrap())));
    let first = put(&u, json!({"name": "big.bin", "data": b64("AAA"), "last": false})).await.unwrap();
    assert!(path_of(&first).exists(), "written in place");
    let last = put(&u, json!({"id": first["id"], "data": b64("BBB"), "last": true})).await.unwrap();
    assert_eq!(fs::read_to_string(path_of(&last)).unwrap(), "AAABBB");
    assert!(!names_in(&folder.path().join("uploads/phone")).iter().any(|name| name.ends_with(".partial")));
    u.dispose();
}

#[tokio::test]
async fn bounds_on_size_number_and_shape_are_refused_in_words() {
    let folder = dir();
    let u = uploads(folder.path(), |options| options.limits = Limits { file: 10, open: 2, ..Limits::default() });
    let cases = [
        (json!({"name": "a", "data": b64("")}), "That file is empty."),
        (json!({"name": "a", "data": 5}), "That file can't be sent."),
        (json!({"name": "a"}), "That file can't be sent."),
        (json!({"name": "a", "data": "not base64!"}), "Send up to 4 MB at a time."),
        (json!({"name": "a", "data": "A".repeat(5_592_410)}), "Send up to 4 MB at a time."),
        (json!({"name": "a", "data": b64("12345678901")}), "Files up to 0 MB can be sent."),
        (json!({"id": "nope", "data": b64("x"), "last": true}), "That upload isn't open any more. Send the file again."),
        (json!({"id": "nope", "offset": 0, "data": b64("x")}), "Invalid file offset."),
        (json!({"id": 5, "offset": 3, "data": b64("x")}), "Invalid file offset."),
        (json!({"id": "x", "offset": 3, "data": b64("")}), "Invalid file offset."),
        (json!({"cancelUploadId": "x"}), "Invalid upload cancellation."),
        (json!({"cancelUploadId": uuid(), "data": "x"}), "Invalid upload cancellation."),
        (json!({"cancelUploadId": null}), "Invalid upload cancellation."),
    ];
    for (input, want) in cases {
        let error = refused(put(&u, input.clone()).await);
        assert_eq!(error.message(), want, "{input}");
    }
    // Open uploads are counted: a third unfinished one is refused, a finished one frees its place.
    let a = put(&u, json!({"name": "a", "data": b64("1"), "last": false})).await.unwrap();
    put(&u, json!({"name": "b", "data": b64("1"), "last": false})).await.unwrap();
    assert_eq!(refused(put(&u, json!({"name": "c", "data": b64("1"), "last": false})).await).message(), "Too many files are being sent at once.");
    put(&u, json!({"id": a["id"], "data": b64("2"), "last": true})).await.unwrap();
    put(&u, json!({"name": "c", "data": b64("1"), "last": false})).await.unwrap();
    // A file that grows past the limit is dropped with what was received.
    let growing = put(&u, json!({"name": "g", "data": b64("123456"), "last": false}));
    assert!(growing.await.is_err(), "no room for a third open file");
    assert!(put(&u, json!({"id": a["id"], "data": b64("2"), "last": true})).await.is_err());
    u.dispose();
}

#[tokio::test]
async fn a_part_that_takes_a_file_over_the_limit_leaves_nothing_behind() {
    let folder = dir();
    let u = uploads(folder.path(), |options| options.limits = Limits { file: 10, ..Limits::default() });
    let first = put(&u, json!({"name": "big", "data": b64("123456"), "last": false})).await.unwrap();
    let error = refused(put(&u, json!({"id": first["id"], "data": b64("123456"), "last": true})).await);
    assert!(error.message().starts_with("Files up to "));
    assert!(names_in(&folder.path().join("uploads/phone")).is_empty(), "the part that was kept is gone");
    assert_eq!(u.files("phone").len(), 0);
    u.dispose();
}

#[tokio::test]
async fn an_upload_can_be_cancelled_and_forgets_its_partial() {
    let folder = dir();
    let u = uploads(folder.path(), |options| options.limits = Limits { file: 4, ..Limits::default() });
    let upload_id = uuid();
    let first = put_via(&u, json!({"uploadId": upload_id, "name": "v", "data": b64("abcd"), "totalBytes": 8, "last": false}), Route::Peer).await.unwrap();
    let partial = format!("{}.partial", first.text("path").unwrap());
    assert!(PathBuf::from(&partial).exists());
    assert_eq!(put_via(&u, json!({"cancelUploadId": upload_id.to_uppercase()}), Route::Peer).await.unwrap(), Value::Null);
    assert!(!PathBuf::from(&partial).exists());
    assert!(put_via(&u, json!({"id": first["id"], "offset": 4, "totalBytes": 8, "data": b64("efgh"), "last": true}), Route::Peer).await.is_err());
    u.dispose();
}

#[tokio::test]
async fn a_phone_that_is_removed_takes_its_files_and_uploads_with_it() {
    let folder = dir();
    let u = uploads(folder.path(), |_| {});
    let first = put(&u, json!({"name": "a", "data": b64("1"), "last": false})).await.unwrap();
    put(&u, json!({"name": "b", "data": b64("1")})).await.unwrap();
    u.forget("phone");
    assert!(!folder.path().join("uploads/phone").exists());
    assert!(put(&u, json!({"id": first["id"], "data": b64("2"), "last": true})).await.is_err());
    assert!(u.own_file("phone", folder.path().join("uploads/phone/x").to_str().unwrap()).is_none());
    // Not a phone's id: no path of its own.
    for device in ["", "../x", "a/b", &"x".repeat(61), "a b"] {
        assert_eq!(refused(u.put(device, &json!({"name": "a", "data": b64("1")}), Route::Relay).await).message(), "This phone isn't paired.");
    }
    u.dispose();
}

#[cfg(unix)]
#[tokio::test]
async fn a_file_never_leaves_the_phones_folder_by_a_link_or_by_dots() {
    let folder = dir();
    let u = uploads(folder.path(), |_| {});
    let kept = put(&u, json!({"name": "mine.txt", "data": b64("mine")})).await.unwrap();
    let phone = folder.path().join("uploads/phone");
    let other = folder.path().join("uploads/other");
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join("theirs.txt"), "theirs").unwrap();
    fs::write(folder.path().join("secret.txt"), "secret").unwrap();
    // The file's own path is its own.
    assert!(u.own_file("phone", kept.text("path").unwrap()).is_some());
    // Another phone's file, a file outside, a link to either, and a ".." walk out of the folder are not.
    std::os::unix::fs::symlink(other.join("theirs.txt"), phone.join("link-theirs")).unwrap();
    std::os::unix::fs::symlink(folder.path().join("secret.txt"), phone.join("link-secret")).unwrap();
    std::os::unix::fs::symlink(&other, phone.join("link-dir")).unwrap();
    for path in [
        other.join("theirs.txt").to_string_lossy().into_owned(),
        folder.path().join("secret.txt").to_string_lossy().into_owned(),
        phone.join("link-theirs").to_string_lossy().into_owned(),
        phone.join("link-secret").to_string_lossy().into_owned(),
        phone.join("link-dir/theirs.txt").to_string_lossy().into_owned(),
        format!("{}/../other/theirs.txt", phone.display()),
        format!("{}/../../secret.txt", phone.display()),
        phone.to_string_lossy().into_owned(),
        "relative/path.txt".to_owned(),
        format!("{}.partial", kept.text("path").unwrap()),
    ] {
        assert!(u.own_file("phone", &path).is_none(), "{path}");
    }
    // A staged file is written through no link: a link in the place of the partial is refused.
    let upload_id = uuid();
    let name = format!("{upload_id}-evil.txt");
    std::os::unix::fs::symlink(folder.path().join("secret.txt"), phone.join(format!("{name}.partial"))).unwrap();
    let error = refused(put(&u, json!({"uploadId": upload_id, "name": "evil.txt", "data": b64("overwrite")})).await);
    assert_eq!(error.message(), "That file couldn't be saved on your computer.");
    assert_eq!(fs::read_to_string(folder.path().join("secret.txt")).unwrap(), "secret", "what the link led to is untouched");
    // A phone's folder that is itself a link is refused as well.
    let evil = folder.path().join("uploads/evil");
    std::os::unix::fs::symlink(&other, &evil).unwrap();
    assert!(u.put("evil", &json!({"uploadId": uuid(), "name": "x", "data": b64("x")}), Route::Relay).await.is_err());
    assert!(!other.join("x").exists());
    u.dispose();
}

#[tokio::test]
async fn an_idle_upload_goes_after_ten_minutes_with_its_partial() {
    let folder = dir();
    let now = Arc::new(AtomicU64::new(1_800_000_000_000));
    let clock = now.clone();
    let u = uploads(folder.path(), |options| options.now = Arc::new(move || clock.load(Ordering::SeqCst) as i64));
    let first = put(&u, json!({"uploadId": uuid(), "name": "p", "data": b64("a"), "last": false})).await.unwrap();
    let partial = PathBuf::from(format!("{}.partial", first.text("path").unwrap()));
    assert!(partial.exists());
    now.fetch_add(9 * 60_000, Ordering::SeqCst);
    u.expire();
    assert!(partial.exists());
    now.fetch_add(2 * 60_000, Ordering::SeqCst);
    u.expire();
    assert!(!partial.exists());
    assert!(put(&u, json!({"id": first["id"], "data": b64("b"), "last": true})).await.is_err());
    u.dispose();
}

fn seed(folder: &Path, files: &[(&str, &str)]) -> Vec<PathBuf> {
    let phone = folder.join("uploads/phone");
    fs::create_dir_all(&phone).unwrap();
    files
        .iter()
        .map(|(name, text)| {
            let path = phone.join(name);
            fs::write(&path, text).unwrap();
            path
        })
        .collect()
}

#[tokio::test]
async fn old_uploads_a_chat_still_names_are_kept_and_the_rest_go() {
    let world = World::new();
    let folder = world.dir.path().join("link");
    let files = seed(&folder, &[("kept.txt", "k"), ("gone.txt", "g"), ("fresh.txt", "f"), (&format!("{}-left.txt.partial", uuid()), "half")]);
    let (kept, gone, fresh, partial) = (&files[0], &files[1], &files[2], &files[3]);
    for path in [kept, gone] {
        age(path, WEEK + Duration::from_secs(60));
    }
    age(partial, Duration::from_secs(11 * 60));
    // Many rows, so the check reads more than one 64-row slice.
    let real = fs::canonicalize(kept).unwrap();
    world.chats(&[json!({"id": "chat", "botId": "b"})]);
    world.ws.store().flush().await.unwrap();
    for n in 0..150 {
        world
            .ws
            .store()
            .execute(
                "INSERT INTO messages (chat_id, seq, role, data) VALUES (?, ?, 'user', ?)",
                &[json!("chat"), json!(n), json!(json!({"role": "user", "text": format!("message {n}")}).to_string())],
            )
            .unwrap();
    }
    let attached = json!({"role": "user", "attachments": [{"name": "kept.txt", "path": real.to_string_lossy(), "kind": "file"}]});
    world
        .ws
        .store()
        .execute("INSERT INTO messages (chat_id, seq, role, data) VALUES (?, ?, 'user', ?)", &[json!("chat"), json!(150), json!(attached.to_string())])
        .unwrap();
    let u = uploads(&folder, |options| options.referenced = Some(Arc::new(WorkspaceReferences::new(&world.ws))));
    assert!(!partial.exists(), "a stale .partial goes on its own time to live");
    for _ in 0..200 {
        if !gone.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(kept.exists(), "named by a message");
    assert!(!gone.exists(), "old, and no chat names it");
    assert!(fresh.exists(), "young");
    u.dispose();
}

struct Failing(AtomicUsize);

impl References for Failing {
    fn named(&self, _paths: Vec<String>) -> BoxFuture<bk_base::Result<HashSet<String>>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Err(Error::new("database is locked")) })
    }
}

#[tokio::test]
async fn cleanup_removes_nothing_when_the_chats_cannot_be_read() {
    let folder = dir();
    let files = seed(folder.path(), &[("a.txt", "a"), ("b.txt", "b")]);
    for path in &files {
        age(path, WEEK + Duration::from_secs(60));
    }
    let failing = Arc::new(Failing(AtomicUsize::new(0)));
    let logged = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let log = logged.clone();
    let u = uploads(folder.path(), |options| {
        options.referenced = Some(failing.clone());
        options.log = Arc::new(move |line| log.lock().push(line.to_owned()));
    });
    for _ in 0..200 {
        if !logged.lock().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(failing.0.load(Ordering::SeqCst), 1);
    assert!(files.iter().all(|path| path.exists()), "nothing removed");
    assert!(logged.lock().join("\n").contains("couldn't be checked"));
    u.dispose();
}

#[tokio::test]
async fn a_host_without_a_reference_check_removes_old_uploads_by_age() {
    let folder = dir();
    let files = seed(folder.path(), &[("stale.txt", "s")]);
    age(&files[0], WEEK + Duration::from_secs(60));
    uploads(folder.path(), |_| {}).dispose();
    assert!(!files[0].exists());
}
