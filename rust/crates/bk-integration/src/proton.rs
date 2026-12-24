//! The web for the Proton Pass installer: `reqwest` behind `bk_credentials::proton::install::Fetch`
//! (`mobile/link-host/proton-install.mjs`, `redirect: "error"`).
//!
//! The installer owns the whole-download deadline, the size limit and the hash check; this only opens
//! the connection and hands the body over as a stream, so nothing of it sits in memory. Dropping the
//! future or the body closes the connection. A redirect is refused, never followed: the address is the
//! one the app pinned. An error says one of a few fixed sentences, never an address or a reply.

use std::{future::Future, io, pin::Pin, time::Duration};

use bk_credentials::proton::install::{Download, Fetch};
use futures_util::TryStreamExt;
use reqwest::{Client, Url, redirect::Policy};
use tokio_util::io::StreamReader;

const CONNECT_WAIT: Duration = Duration::from_secs(15);
/// Until the server answers, and then between two pieces of the body, so a connection that went quiet
/// doesn't hold the install for its full time.
const QUIET_WAIT: Duration = Duration::from_secs(30);

/// Downloads the pinned Proton Pass tool over https.
#[derive(Clone, Debug)]
pub struct ProtonFetch {
    client: Client,
}

impl ProtonFetch {
    /// The system's proxy settings apply.
    pub fn new() -> io::Result<Self> {
        Self::make(true, QUIET_WAIT)
    }

    fn make(system_proxy: bool, quiet_wait: Duration) -> io::Result<Self> {
        let mut builder = bk_trust::client()
            .user_agent(concat!("Botkins/", env!("CARGO_PKG_VERSION")))
            .redirect(Policy::none())
            .connect_timeout(CONNECT_WAIT)
            .read_timeout(quiet_wait)
            .pool_max_idle_per_host(0);
        if !system_proxy {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|_| fail(io::ErrorKind::Other, "Botkins couldn't start the Proton Pass download."))?;
        Ok(Self { client })
    }
}

impl Fetch for ProtonFetch {
    fn get<'a>(&'a self, url: &'a str) -> Pin<Box<dyn Future<Output = io::Result<Download>> + Send + 'a>> {
        Box::pin(async move {
            let url = Url::parse(url).ok().filter(permitted).ok_or_else(|| fail(io::ErrorKind::InvalidInput, "The Proton Pass address isn't allowed."))?;
            let answer = self.client.get(url).send().await.map_err(|error| classify(&error))?;
            let status = answer.status();
            if status.is_redirection() {
                return Err(fail(io::ErrorKind::Other, "The Proton Pass download was redirected."));
            }
            if !status.is_success() {
                return Ok(Download { ok: false, body: None });
            }
            let body = StreamReader::new(answer.bytes_stream().map_err(|error| classify(&error)));
            Ok(Download { ok: true, body: Some(Box::pin(body)) })
        })
    }
}

fn fail(kind: io::ErrorKind, message: &'static str) -> io::Error {
    io::Error::new(kind, message)
}

/// Why a request or its body failed, in a fixed sentence: the error's own text carries the address.
fn classify(error: &reqwest::Error) -> io::Error {
    if error.is_timeout() {
        fail(io::ErrorKind::TimedOut, "The Proton Pass download stopped answering.")
    } else if error.is_connect() {
        fail(io::ErrorKind::ConnectionRefused, "Botkins couldn't reach Proton Pass.")
    } else if error.is_redirect() {
        fail(io::ErrorKind::Other, "The Proton Pass download was redirected.")
    } else {
        fail(io::ErrorKind::Other, "The Proton Pass download was interrupted.")
    }
}

/// https only. A test may also reach this computer.
fn permitted(url: &Url) -> bool {
    match url.scheme() {
        "https" => url.host_str().is_some_and(|host| !host.is_empty()),
        "http" => cfg!(test) && url.host_str().is_some_and(|host| host == "127.0.0.1"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use std::{
        net::SocketAddr,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
    };

    use bk_credentials::proton::{
        install::{InstallerOptions, PROTON_DOWNLOADS, ProtonInstaller},
        pins::{Pin as Pinned, VERSION},
    };
    use sha2::{Digest, Sha256};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        sync::oneshot,
    };
    use tokio_util::sync::CancellationToken;

    use super::*;

    const WAIT: Duration = Duration::from_secs(5);

    /// What the scripted server does once it has read a request.
    enum Script {
        /// Answers whole.
        Body(Vec<u8>),
        /// Answers 404.
        Missing,
        /// Answers 302 with a `Location` back to itself.
        Redirect,
        /// Sends 200, a length longer than what it then sends, and waits for the client to go.
        Partial(Vec<u8>, oneshot::Sender<()>),
        /// Reads the request and says nothing, waiting for the client to go.
        Silent,
    }

    struct Server {
        address: SocketAddr,
        requests: Arc<AtomicUsize>,
        /// Fires when the client has closed its end.
        gone: oneshot::Receiver<()>,
    }

    impl Server {
        fn url(&self, path: &str) -> String {
            format!("http://{}{path}", self.address)
        }
    }

    async fn read_request(stream: &mut TcpStream) {
        let mut seen = Vec::new();
        let mut byte = [0u8; 1];
        while !seen.ends_with(b"\r\n\r\n") {
            if stream.read(&mut byte).await.unwrap_or(0) == 0 {
                return;
            }
            seen.push(byte[0]);
        }
    }

    async fn serve(script: Script) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let (gone_tx, gone) = oneshot::channel();
        let counted = requests.clone();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_request(&mut stream).await;
            counted.fetch_add(1, Ordering::SeqCst);
            match script {
                Script::Body(body) => {
                    let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                    stream.write_all(head.as_bytes()).await.unwrap();
                    stream.write_all(&body).await.unwrap();
                }
                Script::Missing => {
                    stream.write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await.unwrap();
                }
                Script::Redirect => {
                    let head = format!("HTTP/1.1 302 Found\r\nlocation: http://{address}/next?key=sk-secret\r\ncontent-length: 0\r\n\r\n");
                    stream.write_all(head.as_bytes()).await.unwrap();
                }
                Script::Partial(sent, started) => {
                    let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n", sent.len() + 1024);
                    stream.write_all(head.as_bytes()).await.unwrap();
                    stream.write_all(&sent).await.unwrap();
                    let _ = started.send(());
                }
                Script::Silent => {}
            }
            let mut rest = [0u8; 64];
            while stream.read(&mut rest).await.is_ok_and(|count| count > 0) {}
            let _ = gone_tx.send(());
        });
        Server { address, requests, gone }
    }

    fn fetcher() -> ProtonFetch {
        ProtonFetch::make(false, WAIT).unwrap()
    }

    /// Sends the installer's address to the scripted server and everything else through.
    struct Loopback {
        inner: ProtonFetch,
        base: String,
    }

    impl Fetch for Loopback {
        fn get<'a>(&'a self, url: &'a str) -> Pin<Box<dyn Future<Output = io::Result<Download>> + Send + 'a>> {
            Box::pin(async move {
                let rest = url.strip_prefix(PROTON_DOWNLOADS).expect("the pinned address");
                self.inner.get(&format!("{}{rest}", self.base)).await
            })
        }
    }

    fn installer(dir: &std::path::Path, body: &[u8], base: String) -> ProtonInstaller {
        let sha256: String = Sha256::digest(body).iter().map(|byte| format!("{byte:02x}")).collect();
        let pin = Pinned { asset: "pass-cli-linux-x86_64".into(), size_bytes: body.len() as u64, sha256, files: None };
        ProtonInstaller::new(InstallerOptions {
            dir: dir.to_path_buf(),
            platform: Some("linux".into()),
            arch: Some("x64".into()),
            glibc: Some(true),
            pin: Some(pin),
            fetcher: Arc::new(Loopback { inner: fetcher(), base }),
        })
    }

    fn stages(dir: &std::path::Path) -> usize {
        std::fs::read_dir(dir)
            .map_or(0, |entries| entries.filter_map(Result::ok).filter(|entry| entry.file_name().to_string_lossy().starts_with(".install-")).count())
    }

    #[tokio::test]
    async fn streams_the_body_and_installs_it_once_verified() {
        let tool = vec![7u8; 300 * 1024];
        let server = serve(Script::Body(tool.clone())).await;
        let mut download = fetcher().get(&server.url("/tool")).await.unwrap();
        assert!(download.ok);
        let mut got = Vec::new();
        download.body.take().unwrap().read_to_end(&mut got).await.unwrap();
        assert_eq!(got, tool);

        let server = serve(Script::Body(tool.clone())).await;
        let dir = tempfile::tempdir().unwrap();
        let installer = installer(dir.path(), &tool, format!("http://{}", server.address));
        let plan = installer.plan().unwrap();
        assert!(plan.url.starts_with(PROTON_DOWNLOADS));
        installer.install(&plan.sha256, &CancellationToken::new()).await.unwrap();
        assert_eq!(installer.installed().await, Some(dir.path().join(VERSION).join("pass-cli")));
        assert_eq!(stages(dir.path()), 0);
    }

    #[tokio::test]
    async fn a_missing_file_is_not_a_download_and_other_addresses_are_refused() {
        let server = serve(Script::Missing).await;
        let missing = fetcher().get(&server.url("/tool")).await.unwrap();
        assert!(!missing.ok && missing.body.is_none());
        assert!(fetcher().get("http://example.com/pass-cli").await.is_err());
        assert!(fetcher().get("ftp://127.0.0.1/pass-cli").await.is_err());
    }

    #[tokio::test]
    async fn a_redirect_is_refused_and_not_followed() {
        let server = serve(Script::Redirect).await;
        let error = fetcher().get(&server.url("/tool")).await.err().expect("refused");
        assert_eq!(error.to_string(), "The Proton Pass download was redirected.");
        assert!(!error.to_string().contains("sk-secret") && !error.to_string().contains("127.0.0.1"));
        tokio::time::timeout(WAIT, server.gone).await.unwrap().unwrap();
        assert_eq!(server.requests.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn stopping_mid_download_closes_the_connection_and_leaves_nothing() {
        let (started_tx, started) = oneshot::channel();
        let server = serve(Script::Partial(vec![1u8; 4096], started_tx)).await;
        let dir = tempfile::tempdir().unwrap();
        let installer = Arc::new(installer(dir.path(), &[1u8; 8192], format!("http://{}", server.address)));
        let sha = installer.plan().unwrap().sha256;
        let cancel = CancellationToken::new();
        let running = tokio::spawn({
            let (installer, cancel) = (installer.clone(), cancel.clone());
            async move { installer.install(&sha, &cancel).await }
        });
        tokio::time::timeout(WAIT, started).await.unwrap().unwrap();
        cancel.cancel();
        let failure = tokio::time::timeout(WAIT, running).await.unwrap().unwrap().unwrap_err();
        assert_eq!(failure.to_string(), "This was stopped.");
        tokio::time::timeout(WAIT, server.gone).await.unwrap().unwrap();
        assert_eq!(stages(dir.path()), 0);
        assert!(installer.installed().await.is_none());
    }

    #[tokio::test]
    async fn dropping_the_request_before_an_answer_closes_the_connection() {
        let server = serve(Script::Silent).await;
        let fetch = fetcher();
        let url = server.url("/tool");
        assert!(tokio::time::timeout(Duration::from_millis(200), fetch.get(&url)).await.is_err());
        tokio::time::timeout(WAIT, server.gone).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn a_silent_server_or_a_stalled_body_times_out_with_a_fixed_message() {
        let fetch = ProtonFetch::make(false, Duration::from_millis(150)).unwrap();
        let server = serve(Script::Silent).await;
        let error = fetch.get(&server.url("/tool")).await.err().expect("timed out");
        assert_eq!((error.kind(), error.to_string().as_str()), (io::ErrorKind::TimedOut, "The Proton Pass download stopped answering."));

        let (started, _kept) = oneshot::channel();
        let server = serve(Script::Partial(vec![2u8; 16], started)).await;
        let mut body = fetch.get(&server.url("/tool")).await.unwrap().body.unwrap();
        let mut got = Vec::new();
        let error = body.read_to_end(&mut got).await.unwrap_err();
        assert_eq!((error.kind(), error.to_string().as_str()), (io::ErrorKind::TimedOut, "The Proton Pass download stopped answering."));
        assert_eq!(got.len(), 16);
    }
}
