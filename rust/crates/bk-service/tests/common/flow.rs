//! What an update is tested with: a made-up release signed with a made-up key, a server on this
//! computer that serves it (whole, cut off, or not at all), a service manager that only records, and
//! tarballs that try to write where they must not.

use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use bk_base::{Result, Value};
use bk_service::{
    install::{BoxFuture, Latest, Managed, Refresh, Release, ServiceStatus},
    manager::Snapshot,
    rights::{Host, Identity},
};

/// The release folder's name for 1.x.0 on Linux x64.
pub fn folder(version: &str) -> String {
    format!("botkins-terminal-{version}-linux-x64")
}

/// What a plain tarball of a release holds.
pub fn release_files(version: &str) -> Vec<(String, Vec<u8>, u32)> {
    let top = folder(version);
    vec![
        (format!("{top}/bin/botkins"), format!("#!/bin/sh\necho {version}\n").into_bytes(), 0o755),
        (format!("{top}/package.json"), format!("{{\"name\":\"botkins\",\"version\":\"{version}\"}}").into_bytes(), 0o644),
        (format!("{top}/docs/readme.txt"), b"text".to_vec(), 0o644),
    ]
}

/// A tarball (gzip) of these files: (path, bytes, mode).
pub fn tarball(files: &[(String, Vec<u8>, u32)]) -> Vec<u8> {
    let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
    for (path, bytes, mode) in files {
        append(&mut builder, path.as_bytes(), tar::EntryType::Regular, bytes, *mode, None);
    }
    builder.into_inner().expect("a tar").finish().expect("a gzip")
}

/// Adds an entry with the name written into the header as it is: no check, so `..` and `/x` can be tried.
pub fn append(builder: &mut tar::Builder<flate2::write::GzEncoder<Vec<u8>>>, name: &[u8], kind: tar::EntryType, bytes: &[u8], mode: u32, link: Option<&[u8]>) {
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(kind);
    header.set_mode(mode);
    header.set_size(bytes.len() as u64);
    {
        let old = header.as_old_mut();
        old.name[..name.len()].copy_from_slice(name);
        if let Some(link) = link {
            old.linkname[..link.len()].copy_from_slice(link);
        }
    }
    header.set_cksum();
    builder.append(&header, bytes).expect("an entry");
}

/// A tarball made of raw entries: (name, kind, link target, bytes).
pub fn raw_tarball(entries: &[(&str, tar::EntryType, Option<&str>, &[u8])]) -> Vec<u8> {
    let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
    for (name, kind, link, bytes) in entries {
        append(&mut builder, name.as_bytes(), *kind, bytes, 0o644, link.map(str::as_bytes));
    }
    builder.into_inner().expect("a tar").finish().expect("a gzip")
}

/// A made-up release key in a home of its own.
pub struct Key {
    pub home: tempfile::TempDir,
    pub fingerprint: String,
    pub public: Vec<u8>,
}

fn gpg(home: &Path, args: &[&str]) -> std::process::Output {
    std::process::Command::new("gpg").arg("--homedir").arg(home).args(args).output().expect("gpg runs")
}

/// Whether gpg is here; the tests that need it say so and stop when it isn't.
pub fn have_gpg() -> bool {
    std::process::Command::new("gpg").arg("--version").output().is_ok() && std::process::Command::new("gpgv").arg("--version").output().is_ok()
}

impl Key {
    /// Makes a key. Its home is short, since gpg's agent socket lives in it.
    pub fn new(name: &str) -> Self {
        let home = tempfile::Builder::new().prefix("bkg").tempdir_in("/tmp").expect("a gpg home");
        let said =
            gpg(home.path(), &["--batch", "--passphrase", "", "--quick-generate-key", &format!("{name} <{name}@example.invalid>"), "ed25519", "sign", "never"]);
        assert!(said.status.success(), "gpg made no key: {}", String::from_utf8_lossy(&said.stderr));
        let listed = String::from_utf8(gpg(home.path(), &["--list-keys", "--with-colons"]).stdout).expect("text");
        let fingerprint = listed.lines().find(|line| line.starts_with("fpr:")).and_then(|line| line.split(':').nth(9)).expect("a fingerprint").to_owned();
        let public = gpg(home.path(), &["--armor", "--export"]).stdout;
        Self { home, fingerprint, public }
    }

    /// The detached, armored signature of a file's text.
    pub fn sign(&self, text: &[u8]) -> Vec<u8> {
        let work = tempfile::tempdir().expect("a folder");
        std::fs::write(work.path().join("text"), text).expect("text");
        let said = gpg(
            self.home.path(),
            &["--batch", "--yes", "--armor", "--detach-sign", "-o", &work.path().join("sig").to_string_lossy(), &work.path().join("text").to_string_lossy()],
        );
        assert!(said.status.success(), "gpg signed nothing: {}", String::from_utf8_lossy(&said.stderr));
        std::fs::read(work.path().join("sig")).expect("a signature")
    }
}

impl Drop for Key {
    fn drop(&mut self) {
        let _ = std::process::Command::new("gpgconf").arg("--homedir").arg(self.home.path()).args(["--kill", "all"]).output();
    }
}

/// How the server answers for a file.
#[derive(Clone)]
pub enum Serve {
    Whole(Vec<u8>),
    /// Says it has this many bytes and sends half of them, then closes.
    Cut(Vec<u8>),
    Missing,
}

/// A server on this computer for what a release is made of: `/v<version>/<file>`.
pub struct Server {
    pub base: String,
    files: Arc<Mutex<BTreeMap<String, Serve>>>,
}

impl Server {
    pub fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
        let base = format!("http://127.0.0.1:{}/", listener.local_addr().expect("an address").port());
        let files: Arc<Mutex<BTreeMap<String, Serve>>> = Arc::default();
        let held = files.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let held = held.clone();
                std::thread::spawn(move || {
                    let mut request = Vec::new();
                    let mut byte = [0u8; 1];
                    while !request.ends_with(b"\r\n\r\n") {
                        if stream.read(&mut byte).unwrap_or(0) == 0 {
                            return;
                        }
                        request.push(byte[0]);
                    }
                    let line = String::from_utf8_lossy(&request);
                    let path = line.split_whitespace().nth(1).unwrap_or("/").trim_start_matches('/').to_owned();
                    let answer = held.lock().expect("lock").get(&path).cloned().unwrap_or(Serve::Missing);
                    match answer {
                        Serve::Whole(bytes) => {
                            let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len()).as_bytes());
                            let _ = stream.write_all(&bytes);
                        }
                        Serve::Cut(bytes) => {
                            let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len()).as_bytes());
                            let _ = stream.write_all(&bytes[..bytes.len() / 2]);
                        }
                        Serve::Missing => {
                            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        }
                    }
                });
            }
        });
        Self { base, files }
    }

    pub fn put(&self, version: &str, file: &str, how: Serve) {
        self.files.lock().expect("lock").insert(format!("v{version}/{file}"), how);
    }
}

/// A release as the server holds it: the tarball, its sums and the signature of the sums.
pub fn publish(server: &Server, key: &Key, version: &str, archive: Vec<u8>) {
    use sha2::{Digest, Sha256};
    let name = format!("{}.tar.gz", folder(version));
    let sum: String = Sha256::digest(&archive).iter().map(|byte| format!("{byte:02x}")).collect();
    let sums = format!("{sum}  {name}\n");
    let signature = key.sign(sums.as_bytes());
    server.put(version, &name, Serve::Whole(archive));
    server.put(version, "SHA256SUMS", Serve::Whole(sums.into_bytes()));
    server.put(version, "SHA256SUMS.asc", Serve::Whole(signature));
}

/// An installed copy: `<root>/inst/<folder>/` and `current`.
pub struct Installed {
    pub root: PathBuf,
    pub install_root: PathBuf,
    pub entry: PathBuf,
}

pub fn install_old(root: &Path, version: &str, key: &Key) -> Installed {
    let install_root = root.join("inst");
    for (path, bytes, mode) in release_files(version) {
        let file = install_root.join(&path);
        std::fs::create_dir_all(file.parent().expect("a parent")).expect("a folder");
        std::fs::write(&file, bytes).expect("a file");
        std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(mode)).expect("a mode");
    }
    std::fs::write(install_root.join(folder(version)).join("release.asc"), &key.public).expect("the key");
    std::os::unix::fs::symlink(folder(version), install_root.join("current")).expect("current");
    let entry = install_root.join("current").join("bin").join("botkins");
    Installed { root: root.to_path_buf(), install_root, entry }
}

/// What `current` is now: the folder's name, and that it can start (its program and its version file are whole).
pub fn current_version(install_root: &Path) -> String {
    let target = std::fs::canonicalize(install_root.join("current")).expect("current resolves to a folder");
    let name = target.file_name().expect("a name").to_string_lossy().into_owned();
    assert!(target.join("bin/botkins").is_file(), "{name} has its program");
    let own: Value = serde_json::from_slice(&std::fs::read(target.join("package.json")).expect("package.json")).expect("json");
    assert!(name.contains(own["version"].as_str().expect("a version")), "{name} holds {own}");
    name
}

pub struct Newer(pub String, pub Vec<String>);

impl Latest for Newer {
    fn latest(&self) -> BoxFuture<'_, Result<Release>> {
        Box::pin(async move { Ok(Release { version: self.0.clone(), assets: self.1.clone() }) })
    }
}

pub fn assets(version: &str) -> Vec<String> {
    vec![format!("{}.tar.gz", folder(version)), "SHA256SUMS".into(), "SHA256SUMS.asc".into()]
}

/// A service manager that only keeps a record, and says how the service stands.
#[derive(Default)]
pub struct Recorder {
    pub calls: Mutex<Vec<String>>,
    /// The service is not running after this many looks.
    pub dies_after: Mutex<Option<usize>>,
    pub looks: Mutex<usize>,
    pub restart_takes: Mutex<Duration>,
}

impl Managed for Recorder {
    fn keeps_files(&self) -> bool {
        false
    }
    fn snapshot(&self) -> Result<Option<Snapshot>> {
        Ok(None)
    }
    fn restore<'a>(&'a self, _saved: &'a Option<Snapshot>, _written: Option<&'a [String]>) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async { Ok(false) })
    }
    fn restart(&self) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            self.calls.lock().expect("lock").push("restart".into());
            let wait = *self.restart_takes.lock().expect("lock");
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
            }
            Ok(())
        })
    }
    fn status(&self) -> BoxFuture<'_, Result<ServiceStatus>> {
        Box::pin(async move {
            let mut looks = self.looks.lock().expect("lock");
            *looks += 1;
            let alive = self.dies_after.lock().expect("lock").is_none_or(|after| *looks <= after);
            Ok(ServiceStatus { active: alive, pid: Some(4242) })
        })
    }
}

pub struct NoRefresh;

impl Refresh for NoRefresh {
    fn refresh<'a>(&'a self, _folder: &'a Path) -> BoxFuture<'a, Result<Option<Vec<String>>>> {
        Box::pin(async { Ok(None) })
    }
}

/// A process that is not root and changes nothing.
pub struct Plain;

impl Identity for Plain {
    fn is_root(&self) -> bool {
        false
    }
    fn assume(&self, _uid: u32, _gid: u32) -> std::io::Result<()> {
        Ok(())
    }
    fn restore(&self) -> std::io::Result<()> {
        Ok(())
    }
}

pub fn plain_host() -> Host {
    // The user these tests run as stands for root: its folders are the ones that are trusted.
    // SAFETY: `getuid` takes no arguments and cannot fail.
    Host { identity: Box::new(Plain), root_uid: unsafe { libc::getuid() } }
}
