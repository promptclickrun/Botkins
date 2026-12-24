//! Himalaya Mail on disk: the pinned download, its unpacking and the account's files
//! (`desktop/desktop/himalaya.mjs`, `desktop/test/himalaya-send-approval.test.mjs`).

#[cfg(unix)]
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bk_base::Result;
#[cfg(unix)]
use bk_base::json;
use bk_core::BoxFuture;
use bk_secure::himalaya::{Download, Install, extract_program, himalaya_path, install_himalaya};
#[cfg(unix)]
use bk_secure::himalaya::{account_toml, config_path, mail_settings, password_command, read_account, write_account};

/// A network that answers with what a test gives it and counts how often it was asked.
struct Fake {
    status: u16,
    body: Vec<u8>,
    asked: Arc<AtomicUsize>,
    urls: Arc<Mutex<Vec<String>>>,
}

impl Download for Fake {
    fn get(&self, url: &str) -> BoxFuture<Result<(u16, Vec<u8>)>> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        self.urls.lock().expect("urls").push(url.to_owned());
        let (status, body) = (self.status, self.body.clone());
        Box::pin(async move { Ok((status, body)) })
    }
}

fn fake(status: u16, body: &[u8]) -> (Fake, Arc<AtomicUsize>, Arc<Mutex<Vec<String>>>) {
    let (asked, urls) = (Arc::new(AtomicUsize::new(0)), Arc::new(Mutex::new(Vec::new())));
    (Fake { status, body: body.to_vec(), asked: asked.clone(), urls: urls.clone() }, asked, urls)
}

/// A `.tgz` with these files, as `(path, bytes, is a link)`.
fn archive(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    for (path, bytes, link) in entries {
        let mut header = tar::Header::new_gnu();
        if *link {
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_size(0);
            builder.append_link(&mut header, path, "/etc/passwd").expect("a link");
        } else {
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, path, *bytes).expect("a file");
        }
    }
    let tar = builder.into_inner().expect("an archive");
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    std::io::Write::write_all(&mut gz, &tar).expect("compressed");
    gz.finish().expect("a gzip")
}

#[test]
fn only_the_program_is_taken_out_of_an_archive_and_a_link_is_not_a_program() {
    let dir = tempfile::tempdir().expect("a folder");
    extract_program(&archive(&[("README", b"read me", false), ("./himalaya", b"#!/bin/sh\n", false), ("share/doc", b"x", false)]), dir.path(), "himalaya")
        .expect("unpacked");
    let names: Vec<String> = std::fs::read_dir(dir.path()).expect("a folder").flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(names, ["himalaya"]);
    assert_eq!(std::fs::read(dir.path().join("himalaya")).expect("the program"), b"#!/bin/sh\n");
    let linked = tempfile::tempdir().expect("a folder");
    extract_program(&archive(&[("himalaya", b"", true)]), linked.path(), "himalaya").expect("nothing to take");
    assert!(!linked.path().join("himalaya").exists(), "an archive cannot plant a link");
    assert!(extract_program(b"not an archive", dir.path(), "himalaya").is_err());
}

#[tokio::test]
async fn the_download_is_checked_before_anything_is_installed() {
    let data = tempfile::tempdir().expect("a folder");
    let (network, asked, urls) = fake(200, b"not the release at all");
    let install = Install { download: &network, platform: "darwin", arch: "arm64", extract: None };
    let error = install_himalaya(data.path(), &install).await.expect_err("a wrong checksum");
    assert_eq!(error.message(), "The Himalaya download didn't match its checksum, so Botkins didn't install it.");
    assert_eq!(urls.lock().expect("urls").as_slice(), ["https://github.com/pimalaya/himalaya/releases/download/v3.0.0/himalaya.aarch64-darwin.tgz"]);
    assert!(
        !data.path().join("tools").exists() || std::fs::read_dir(data.path().join("tools/himalaya")).map_or(true, |mut left| left.next().is_none()),
        "nothing was left behind"
    );
    assert!(!himalaya_path(data.path(), "darwin").exists());
    let (down, _, _) = fake(404, b"");
    let error = install_himalaya(data.path(), &Install { download: &down, platform: "linux", arch: "x64", extract: None }).await.expect_err("not found");
    assert_eq!(error.message(), "Botkins couldn't download Himalaya 3.0.0 (404). Try again.");
    let before = asked.load(Ordering::SeqCst);
    let error = install_himalaya(data.path(), &Install { download: &network, platform: "freebsd", arch: "x64", extract: None }).await.expect_err("no build");
    assert_eq!(error.message(), "Himalaya Mail has no build for this computer (freebsd x64).");
    assert_eq!(asked.load(Ordering::SeqCst), before, "nothing is downloaded for a computer without a build");
}

#[tokio::test]
async fn an_installed_program_is_not_downloaded_again() {
    let data = tempfile::tempdir().expect("a folder");
    let program = himalaya_path(data.path(), "linux");
    std::fs::create_dir_all(program.parent().expect("a folder")).expect("a folder");
    std::fs::write(&program, "installed").expect("a file");
    let (network, asked, _) = fake(500, b"");
    let found = install_himalaya(data.path(), &Install { download: &network, platform: "linux", arch: "x64", extract: None }).await.expect("found");
    assert_eq!(found, program);
    assert_eq!(asked.load(Ordering::SeqCst), 0);
}

#[cfg(unix)]
#[test]
fn an_account_is_written_privately_and_never_holds_the_password() {
    use std::os::unix::fs::PermissionsExt;
    const PASSWORD: &str = "mail-canary-password-77aa31";
    let data = tempfile::tempdir().expect("a folder");
    let settings = mail_settings(&json!({"provider": "gmail", "email": "ann@gmail.com", "password": PASSWORD})).expect("settings");
    let toml = account_toml(&settings, &password_command("darwin"));
    assert!(!toml.contains(PASSWORD), "the password goes to the vault, never to the config");
    let path = config_path(data.path(), "ann", "00000000-0000-4000-8000-000000000001");
    write_account(&path, &toml).expect("written");
    assert_eq!(std::fs::metadata(&path).expect("a file").permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::metadata(path.parent().expect("a folder")).expect("a folder").permissions().mode() & 0o777, 0o700);
    let left: Vec<_> = std::fs::read_dir(path.parent().expect("a folder")).expect("a folder").flatten().collect();
    assert_eq!(left.len(), 1, "no staging file is left behind");
    write_account(&path, "changed = true\n").expect("replaced");
    assert_eq!(std::fs::read_to_string(&path).expect("a file"), "changed = true\n");
    let account = read_account(&path).expect("read back");
    assert_eq!(account.email, None);
    assert!(Path::new(&path).starts_with(data.path().join("people")));
}
