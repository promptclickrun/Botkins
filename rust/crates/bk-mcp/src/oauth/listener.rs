//! The place on this computer where a browser hands a sign-in back, and the page that shows a sign-in code.
//!
//! Both listen on a loopback address only. Any page in the person's browser can reach that address, so nothing
//! it sends may do more than be turned away.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use bk_base::{Error, Result};
use parking_lot::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use url::Url;

use super::rules::{escape_html, page};

/// How long a sign-in is waited for when its caller doesn't say.
pub const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The answer of a browser: the code, and the server's own name when it gave one (RFC 9207).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    pub code: String,
    pub iss: Option<String>,
}

/// What an answer's values mean.
struct Verdict {
    status: u16,
    title: &'static str,
    body: &'static str,
    /// The refusal for a terminal.
    said: &'static str,
    fail: Option<Error>,
    done: Option<Answer>,
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

struct Shared {
    expected: Mutex<Option<String>>,
    answered: AtomicBool,
    tx: Mutex<Option<oneshot::Sender<Result<Answer>>>>,
    callback: Option<Url>,
}

impl Shared {
    fn settle(&self, outcome: Result<Answer>) {
        self.answered.store(true, Ordering::SeqCst);
        if let Some(tx) = self.tx.lock().take() {
            let _ = tx.send(outcome);
        }
    }

    /// What an answer's values mean, for one the browser brought here and for one the person pasted: `done` or `fail`
    /// ends the sign-in, anything else is turned away and the sign-in stays open.
    fn judge(&self, params: &[(String, String)]) -> Verdict {
        let get = |name: &str| params.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str());
        let marked = match (self.expected.lock().as_deref(), get("state")) {
            (Some(wanted), Some(given)) => constant_time_eq(given.as_bytes(), wanted.as_bytes()),
            _ => false,
        };
        let none = |status, title, body, said| Verdict { status, title, body, said, fail: None, done: None };
        if !marked {
            return none(
                400,
                "Sign-in didn't match",
                "This answer doesn't belong to the sign-in Botkins started. Start again from Botkins.",
                "That address is not the answer to this sign-in. Open the page this sign-in gave you, sign in there, and copy the address the browser goes to then.",
            );
        }
        if let Some(error) = get("error").filter(|error| !error.is_empty()) {
            let message = if error == "access_denied" {
                "Sign-in was cancelled.".to_owned()
            } else {
                let detail = get("error_description").filter(|text| !text.is_empty()).unwrap_or(error);
                format!("Sign-in failed: {}", bk_base::js::head(detail, 300))
            };
            return Verdict {
                status: 200,
                title: "Sign-in wasn't completed",
                body: "You can close this tab and return to Botkins.",
                said: "",
                fail: Some(Error::new(message)),
                done: None,
            };
        }
        let Some(code) = get("code").filter(|code| !code.is_empty()) else {
            return none(
                400,
                "Sign-in didn't finish",
                "The answer had no code. Start again from Botkins.",
                "That address has no code in it. Copy the whole address, to its end.",
            );
        };
        Verdict {
            status: 200,
            title: "Signed in",
            body: "You can close this tab and return to Botkins.",
            said: "",
            fail: None,
            done: Some(Answer { code: code.to_owned(), iss: get("iss").filter(|iss| !iss.is_empty()).map(str::to_owned) }),
        }
    }
}

/// Listens for the browser's answer.
pub struct Listener {
    pub port: u16,
    shared: Arc<Shared>,
    receive: Mutex<Option<oneshot::Receiver<Result<Answer>>>>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

fn host_allowed(host: &str, callback: Option<&Url>) -> bool {
    match callback {
        Some(callback) => {
            let wanted = match (callback.host_str(), callback.port()) {
                (Some(host), Some(port)) => format!("{host}:{port}"),
                (Some(host), None) => host.to_owned(),
                _ => String::new(),
            };
            host == wanted
        }
        None => {
            let lower = host.to_lowercase();
            let name = lower.split(':').next().unwrap_or("");
            let port = lower.strip_prefix(name).unwrap_or("");
            matches!(name, "127.0.0.1" | "localhost")
                && (port.is_empty() || (port.len() > 1 && port.starts_with(':') && port[1..].bytes().all(|byte| byte.is_ascii_digit())))
        }
    }
}

async fn read_head(socket: &mut TcpStream) -> Option<String> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        let count = tokio::time::timeout(Duration::from_secs(10), socket.read(&mut chunk)).await.ok()?.ok()?;
        if count == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..count]);
        if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
        if buffer.len() > 16_384 {
            return None;
        }
    }
    Some(String::from_utf8_lossy(&buffer).into_owned())
}

async fn reply(socket: &mut TcpStream, status: u16, extra: &str, body: &str) {
    let reason = if status == 200 {
        "OK"
    } else if status == 404 {
        "Not Found"
    } else {
        "Bad Request"
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/html; charset=utf-8\r\ncache-control: no-store\r\n{extra}content-security-policy: default-src 'none'; style-src 'unsafe-inline'\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    );
    let _ = socket.write_all(head.as_bytes()).await;
    let _ = socket.write_all(body.as_bytes()).await;
    let _ = socket.shutdown().await;
}

/// The method, target and `Host` of a request.
fn parse_head(head: &str) -> Option<(String, String, String)> {
    let mut lines = head.lines();
    let mut first = lines.next()?.split(' ');
    let (method, target) = (first.next()?.to_owned(), first.next()?.to_owned());
    let host = lines
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("host"))
        .map(|(_, value)| value.trim().to_owned())
        .unwrap_or_default();
    Some((method, target, host))
}

impl Listener {
    /// Binds a loopback port (0 for any) and starts listening.
    pub async fn bind(port: u16, callback: Option<&Url>, timeout: Duration) -> std::io::Result<Self> {
        let address = if callback.and_then(Url::host_str) == Some("[::1]") { format!("[::1]:{port}") } else { format!("127.0.0.1:{port}") };
        let socket = TcpListener::bind(address).await?;
        let port = socket.local_addr()?.port();
        let (tx, rx) = oneshot::channel();
        let shared = Arc::new(Shared { expected: Mutex::new(None), answered: AtomicBool::new(false), tx: Mutex::new(Some(tx)), callback: callback.cloned() });
        let serving = shared.clone();
        let accept = tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = socket.accept().await else { return };
                let serving = serving.clone();
                tokio::spawn(async move { serve(socket, serving).await });
            }
        });
        let timing = shared.clone();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(timeout).await;
            timing.settle(Err(Error::new("Sign-in timed out. Try again.")));
        });
        Ok(Self { port, shared, receive: Mutex::new(Some(rx)), tasks: Mutex::new(vec![accept, timer]) })
    }

    /// Says which `state` the answer must carry and waits for the answer.
    pub fn wait(&self, state: &str) -> impl std::future::Future<Output = Result<Answer>> + Send + use<> {
        *self.shared.expected.lock() = Some(state.to_owned());
        let receive = self.receive.lock().take();
        async move {
            match receive {
                Some(receive) => receive.await.unwrap_or_else(|_| Err(Error::new("Sign-in was cancelled."))),
                None => Err(Error::new("Sign-in was cancelled.")),
            }
        }
    }

    /// A handle that can end the sign-in and take a pasted answer, without holding the listener.
    pub fn handle(&self) -> Handle {
        Handle(self.shared.clone())
    }

    /// Stops listening.
    pub fn close(&self) {
        for task in self.tasks.lock().drain(..) {
            task.abort();
        }
    }
}

/// What can still be done to a sign-in once it is waiting.
#[derive(Clone)]
pub struct Handle(Arc<Shared>);

impl Handle {
    /// For a browser on another device (a terminal host): the person pastes the address the browser was sent back
    /// to, and it is judged by the same rules. The first answer ends the sign-in; a second is refused.
    pub fn take(&self, address: &str, redirect: &str) -> Result<()> {
        if self.0.answered.load(Ordering::SeqCst) {
            return Err(Error::coded("ANSWERED", "This sign-in has its answer already."));
        }
        let text = bk_base::js::trim(address);
        let url = if bk_base::js::len(text) <= 8000 { Url::parse(text).ok() } else { None };
        let Some(url) = url else { return Err(Error::new("That is not a web address. Copy the whole address from the browser's address bar.")) };
        // Only the address this sign-in told the server to send the browser back to: the same place, to the letter.
        let back = Url::parse(redirect).map_err(|_| Error::new("That is not a web address. Copy the whole address from the browser's address bar."))?;
        let host = |url: &Url| url.host_str().map(|host| format!("{host}{}", url.port().map_or(String::new(), |port| format!(":{port}"))));
        // (Compared as text: an app's own scheme has no origin, and two such origins are never equal as values.)
        let origin = |url: &Url| url.origin().ascii_serialization();
        if url.scheme() != back.scheme() || host(&url) != host(&back) || origin(&url) != origin(&back) || url.path() != back.path() {
            return Err(Error::new(format!("That is not the address this sign-in sends the browser back to. That address starts with {redirect}.")));
        }
        let params: Vec<(String, String)> = url.query_pairs().map(|(key, value)| (key.into_owned(), value.into_owned())).collect();
        let verdict = self.0.judge(&params);
        if let Some(error) = verdict.fail {
            self.0.settle(Err(error));
            return Ok(());
        }
        let Some(done) = verdict.done else { return Err(Error::new(verdict.said)) };
        self.0.settle(Ok(done));
        Ok(())
    }

    pub fn cancel(&self) {
        self.0.settle(Err(Error::new("Sign-in was cancelled.")));
    }
}

async fn serve(mut socket: TcpStream, shared: Arc<Shared>) {
    let Some(head) = read_head(&mut socket).await else { return };
    let not_found = "This address only finishes a Botkins sign-in.";
    let Some((method, target, host)) = parse_head(&head) else { return reply(&mut socket, 400, "", &page("Not found", not_found)).await };
    let Ok(url) = Url::parse("http://127.0.0.1").and_then(|base| base.join(&target)) else {
        return reply(&mut socket, 400, "", &page("Not found", not_found)).await;
    };
    if !host_allowed(&host, shared.callback.as_ref()) {
        return reply(&mut socket, 400, "", &page("Not found", not_found)).await;
    }
    let path = shared.callback.as_ref().map_or("/callback", Url::path);
    if method != "GET" || url.path() != path {
        return reply(&mut socket, 404, "", &page("Not found", not_found)).await;
    }
    let params: Vec<(String, String)> = url.query_pairs().map(|(key, value)| (key.into_owned(), value.into_owned())).collect();
    let verdict = shared.judge(&params);
    reply(&mut socket, verdict.status, "", &page(verdict.title, verdict.body)).await;
    if let Some(error) = verdict.fail {
        shared.settle(Err(error));
    }
    if let Some(done) = verdict.done {
        shared.settle(Ok(done));
    }
}

/// A page on this computer that shows a sign-in code and leads on to the page to type it on.
pub struct CodePage {
    pub url: String,
    task: JoinHandle<()>,
    timer: JoinHandle<()>,
}

impl CodePage {
    pub fn close(&self) {
        self.task.abort();
        self.timer.abort();
    }
}

/// Serves the code page at `GET /` of a free loopback port until `lasts` is over or it is closed.
pub async fn code_page(name: &str, code: &str, to: &str, lasts: Duration) -> std::io::Result<CodePage> {
    let body = format!(
        "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Sign in to {n}</title><body style=\"font:16px system-ui;margin:12vh auto;max-width:30rem;text-align:center;color:#1a1420\"><h1 style=\"font-size:1.4rem\">Sign in to {n}</h1><p>Enter this code on Microsoft's sign-in page:</p><p style=\"font:600 2rem ui-monospace,monospace;letter-spacing:.12em;user-select:all\">{c}</p><p><a href=\"{p}\" style=\"display:inline-block;padding:.6rem 1.2rem;border-radius:.6rem;background:#1a1420;color:#fff;text-decoration:none\">Continue to Microsoft</a></p><p style=\"color:#6b6470\">Botkins finishes by itself once you are signed in. You can then close this tab.</p></body>",
        n = escape_html(name),
        c = escape_html(code),
        p = escape_html(to)
    );
    let socket = TcpListener::bind("127.0.0.1:0").await?;
    let port = socket.local_addr()?.port();
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = socket.accept().await else { return };
            let body = body.clone();
            tokio::spawn(async move {
                let Some(head) = read_head(&mut socket).await else { return };
                let fine = parse_head(&head).is_some_and(|(method, target, host)| host_allowed(&host, None) && method == "GET" && target == "/");
                let text = if fine { body } else { "Not found".to_owned() };
                let status = if fine { "200 OK" } else { "404 Not Found" };
                let out = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncache-control: no-store\r\nreferrer-policy: no-referrer\r\ncontent-security-policy: default-src 'none'; style-src 'unsafe-inline'\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
                    text.len()
                );
                let _ = socket.write_all(out.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    let ended = task.abort_handle();
    let timer = tokio::spawn(async move {
        tokio::time::sleep(lasts).await;
        ended.abort();
    });
    Ok(CodePage { url: format!("http://127.0.0.1:{port}/"), task, timer })
}
