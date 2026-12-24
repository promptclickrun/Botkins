//! Installing the Proton Pass tool, as `desktop/test/proton-pass-install.test.mjs` tests it: the
//! plan runs nothing, a download that doesn't verify or is cut short leaves nothing behind, and a
//! changed or extra file makes the installation unsafe. The "download" is a fake that serves bytes.

use std::{
    future::Future,
    io::Cursor,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use bk_credentials::proton::{
    install::{Download, Fetch, InstallerOptions, ProtonInstaller},
    pins::Pin as Pinned,
};
use sha2::{Digest, Sha256};
use tokio::io::AsyncRead;
use tokio_util::sync::CancellationToken;

const BINARY: &[u8] = b"fake Proton CLI";

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn pin() -> Pinned {
    Pinned { asset: "fake-pass-cli".into(), size_bytes: BINARY.len() as u64, sha256: sha(BINARY), files: None }
}

/// What a fetch serves each time it is asked.
#[derive(Clone, Copy)]
enum Serve {
    Binary,
    Zeros,
    /// Four bytes, then the transfer stalls until it is stopped.
    Stalls,
}

struct Fake {
    serve: Serve,
    downloads: Arc<AtomicUsize>,
}

/// A body that gives a few bytes and then waits for ever, as a connection that was cut does.
struct Stalled(Cursor<&'static [u8]>);

impl AsyncRead for Stalled {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut tokio::io::ReadBuf<'_>) -> std::task::Poll<std::io::Result<()>> {
        if self.0.position() < self.0.get_ref().len() as u64 {
            return Pin::new(&mut self.0).poll_read(cx, buf);
        }
        std::task::Poll::Pending
    }
}

impl Fetch for Fake {
    fn get<'a>(&'a self, _url: &'a str) -> Pin<Box<dyn Future<Output = std::io::Result<Download>> + Send + 'a>> {
        self.downloads.fetch_add(1, Ordering::SeqCst);
        let body: Pin<Box<dyn AsyncRead + Send>> = match self.serve {
            Serve::Binary => Box::pin(Cursor::new(BINARY)),
            Serve::Zeros => Box::pin(Cursor::new(vec![0u8; BINARY.len()])),
            Serve::Stalls => Box::pin(Stalled(Cursor::new(&BINARY[..4]))),
        };
        Box::pin(async move { Ok(Download { ok: true, body: Some(body) }) })
    }
}

fn make(dir: PathBuf, serve: Serve) -> (ProtonInstaller, Arc<AtomicUsize>) {
    let downloads = Arc::new(AtomicUsize::new(0));
    let fetcher = Arc::new(Fake { serve, downloads: downloads.clone() });
    (
        ProtonInstaller::new(InstallerOptions { dir, platform: Some("linux".into()), arch: Some("x64".into()), glibc: Some(true), pin: Some(pin()), fetcher }),
        downloads,
    )
}

fn names(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map(|entries| entries.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    names.sort();
    names
}

#[tokio::test]
async fn the_install_plan_runs_nothing_and_stale_consent_is_rejected_before_fetching() {
    let dir = tempfile::tempdir().expect("a folder");
    let (installer, downloads) = make(dir.path().to_path_buf(), Serve::Binary);
    let plan = installer.plan().expect("plans");
    assert_eq!(plan.sha256, pin().sha256);
    assert_eq!(downloads.load(Ordering::SeqCst), 0);
    let error = installer.install("wrong", &CancellationToken::new()).await.expect_err("refused");
    assert!(error.message().to_lowercase().contains("review the install"), "{}", error.message());
    assert_eq!(downloads.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn unverified_downloads_and_interrupted_transfers_leave_no_installed_or_staging_files() {
    let dir = tempfile::tempdir().expect("a folder");
    let (bad, _) = make(dir.path().to_path_buf(), Serve::Zeros);
    let error = bad.install(&pin().sha256, &CancellationToken::new()).await.expect_err("fails");
    assert!(error.message().to_lowercase().contains("verify"), "{}", error.message());
    assert_eq!(bad.installed().await, None);
    let (stalled, _) = make(dir.path().to_path_buf(), Serve::Stalls);
    let stop = CancellationToken::new();
    let canceller = stop.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        canceller.cancel();
    });
    assert!(stalled.install(&pin().sha256, &stop).await.is_err());
    assert!(names(dir.path()).is_empty(), "{:?}", names(dir.path()));
}

#[tokio::test]
async fn tampering_forces_a_reinstall_and_a_fresh_host_also_verifies_each_installed_file() {
    let dir = tempfile::tempdir().expect("a folder");
    let (installer, _) = make(dir.path().to_path_buf(), Serve::Binary);
    let plan = installer.plan().expect("plans");
    installer.install(&plan.sha256, &CancellationToken::new()).await.expect("installs");
    let file = plan.destination.join("pass-cli");
    assert_eq!(installer.installed().await, Some(file.clone()));
    // A changed file is told by its time and its size, and here the size stays. A time on Windows moves in steps of some 16 ms.
    if cfg!(windows) {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    std::fs::write(&file, vec![0u8; BINARY.len()]).expect("writes");
    assert_eq!(installer.installed().await, None);
    let (fresh, _) = make(dir.path().to_path_buf(), Serve::Binary);
    assert_eq!(fresh.installed().await, None);
    installer.install(&plan.sha256, &CancellationToken::new()).await.expect("installs");
    assert_eq!(installer.installed().await, Some(file));
    std::fs::write(plan.destination.join("unexpected.dll"), BINARY).expect("writes");
    assert_eq!(installer.installed().await, None, "unverified sidecar files make the installation unsafe");
    installer.install(&plan.sha256, &CancellationToken::new()).await.expect("installs");
    assert_eq!(names(&plan.destination), ["pass-cli"]);
}
