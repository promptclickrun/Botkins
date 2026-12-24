//! The control socket, as `terminal-service.test.mjs` tests it: modes, hello, hang-up, a second
//! host, a stale socket, a file in the way, a path that is too long, a body that is too large.
//!
//! They talk over the control socket, which Windows has none of.

#![cfg(unix)]

use std::{
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Result, Value, json};
use bk_control::{API, Client, Dispatch, Info, listen};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Echo {
    seen: Mutex<Vec<String>>,
}

impl Dispatch for Echo {
    fn call(&self, method: String, args: Vec<Value>, cancel: CancellationToken) -> BoxFuture<Result<Value>> {
        self.seen.lock().push(method.clone());
        Box::pin(async move {
            match method.as_str() {
                "echo" => Ok(json!({"said": args})),
                "nothing" => Ok(Value::Null),
                "wait" => {
                    cancel.cancelled().await;
                    Ok(Value::Null)
                }
                _ => Err(Error::coded("UNKNOWN_METHOD", "No such call.")),
            }
        })
    }
}

fn info() -> Info {
    Arc::new(|| {
        let mut map = bk_base::Map::new();
        map.insert("version".into(), json!("1.2.3"));
        map.insert("pid".into(), json!(42));
        map
    })
}

fn mode(path: &std::path::Path) -> u32 {
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[tokio::test]
async fn the_socket_is_the_owners_only_answers_calls_and_says_plainly_when_nothing_is_there() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("run").join("botkins.sock");
    let client = Client::new(&socket).with_timeout(Duration::from_secs(5));
    let error = client.call("status", vec![]).await.unwrap_err();
    assert_eq!(error.code(), Some("NOT_RUNNING"));
    assert!(error.message().contains("Botkins isn't running here"), "{}", error.message());
    assert!(!client.running().await);

    let echo = Arc::new(Echo::default());
    let listening = listen(&socket, echo.clone(), info()).await.unwrap();
    assert_eq!(mode(&socket), 0o600);
    assert_eq!(mode(&dir.path().join("run")), 0o700);
    assert_eq!(client.hello().await.unwrap(), json!({"app": "botkins", "api": API, "version": "1.2.3", "pid": 42}));
    assert!(client.running().await);
    assert_eq!(client.call("echo", vec![json!(1), json!("two"), json!({"three": [3]})]).await.unwrap(), json!({"said": [1, "two", {"three": [3]}]}));
    assert_eq!(client.call("nothing", vec![]).await.unwrap(), Value::Null);
    let error = client.call("missing", vec![]).await.unwrap_err();
    assert_eq!((error.code(), error.message()), (Some("UNKNOWN_METHOD"), "No such call."));

    // A second host on the same folder is refused; the first keeps its socket.
    let error = listen(&socket, echo.clone(), info()).await.err().unwrap();
    assert_eq!(error.code(), Some("ALREADY_RUNNING"));
    assert_eq!(error.message(), "Botkins is already running on this data folder.");
    assert!(client.running().await);

    // A caller that goes away ends its call's wait.
    let error = Client::new(&socket).with_timeout(Duration::from_millis(150)).call("wait", vec![]).await.unwrap_err();
    assert_eq!(error.code(), Some("TIMEOUT"));
    listening.close().await;
    assert!(!socket.exists());
}

#[tokio::test]
async fn a_hang_up_ends_the_wait_of_the_call() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("run").join("botkins.sock");
    struct Watch(Mutex<Option<tokio::sync::oneshot::Sender<()>>>);
    impl Dispatch for Watch {
        fn call(&self, _: String, _: Vec<Value>, cancel: CancellationToken) -> BoxFuture<Result<Value>> {
            let told = self.0.lock().take();
            // The call's own future is dropped with its connection; the token is what tells.
            let watching = cancel.clone();
            tokio::spawn(async move {
                watching.cancelled().await;
                if let Some(told) = told {
                    let _ = told.send(());
                }
            });
            Box::pin(async move {
                cancel.cancelled().await;
                Ok(Value::Null)
            })
        }
    }
    let (tell, ended) = tokio::sync::oneshot::channel();
    let listening = listen(&socket, Arc::new(Watch(Mutex::new(Some(tell)))), info()).await.unwrap();
    let _ = Client::new(&socket).with_timeout(Duration::from_millis(100)).call("wait", vec![]).await;
    tokio::time::timeout(Duration::from_secs(5), ended).await.expect("the wait ended").unwrap();
    listening.close().await;
}

#[tokio::test]
async fn a_socket_that_was_left_is_replaced_and_a_file_in_its_place_is_not() {
    let dir = tempfile::tempdir().unwrap();
    let run = dir.path().join("run");
    // The host's own folder is 0700; a wider one would make `listen` set the whole process's umask while other tests make folders.
    std::fs::DirBuilder::new().mode(0o700).create(&run).unwrap();
    let socket = run.join("botkins.sock");
    // A host that was killed leaves its socket file behind.
    drop(std::os::unix::net::UnixListener::bind(&socket).unwrap());
    assert!(socket.exists());
    let again = listen(&socket, Arc::new(Echo::default()), info()).await.unwrap();
    assert_eq!(Client::new(&socket).call("echo", vec![]).await.unwrap(), json!({"said": []}));
    again.close().await;

    std::fs::write(&socket, "not a socket").unwrap();
    let error = listen(&socket, Arc::new(Echo::default()), info()).await.err().unwrap();
    assert_eq!(error.code(), Some("SOCKET_PATH"));
    assert_eq!(std::fs::read_to_string(&socket).unwrap(), "not a socket", "what is there is left alone");

    let long = dir.path().join("x".repeat(120)).join("botkins.sock");
    let error = listen(&long, Arc::new(Echo::default()), info()).await.err().unwrap();
    assert_eq!(error.code(), Some("SOCKET_PATH"));
    assert!(error.message().contains("too long"), "{}", error.message());
}

#[tokio::test]
async fn a_request_that_is_not_a_call_or_is_too_large_is_refused_in_the_words_of_the_javascript_host() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("run").join("botkins.sock");
    let listening = listen(&socket, Arc::new(Echo::default()), info()).await.unwrap();
    let ask = |request: Vec<u8>| {
        let socket = socket.clone();
        async move {
            let mut stream = tokio::net::UnixStream::connect(&socket).await.unwrap();
            stream.write_all(&request).await.unwrap();
            let mut answer = Vec::new();
            let _ = stream.read_to_end(&mut answer).await;
            String::from_utf8_lossy(&answer).into_owned()
        }
    };
    let answer = ask(b"GET /nothing HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n".to_vec()).await;
    assert!(answer.starts_with("HTTP/1.1 404"), "{answer}");
    assert!(answer.contains(r#"{"ok":false,"error":{"message":"Unknown request.","code":"UNKNOWN_REQUEST"}}"#), "{answer}");

    let body = br#"{"method":5}"#;
    let request =
        [format!("POST /v1/call HTTP/1.1\r\nhost: x\r\nconnection: close\r\ncontent-length: {}\r\n\r\n", body.len()).into_bytes(), body.to_vec()].concat();
    let answer = ask(request).await;
    assert!(answer.contains("A call names a method and a list of arguments."), "{answer}");
    assert!(answer.contains("BAD_REQUEST"), "{answer}");

    let big = vec![b'a'; bk_control::MAX_BODY + 10];
    let request = [format!("POST /v1/call HTTP/1.1\r\nhost: x\r\nconnection: close\r\ncontent-length: {}\r\n\r\n", big.len()).into_bytes(), big].concat();
    let answer = ask(request).await;
    assert!(answer.contains("That request is too large."), "{}", &answer[..answer.len().min(300)]);
    assert!(answer.contains("TOO_LARGE"));
    listening.close().await;
}
