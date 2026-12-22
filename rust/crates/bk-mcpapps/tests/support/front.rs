//! A local listener in front of the scripted program: each POST is one line to it, and the line it answers is the reply.

use std::{collections::HashMap, path::Path, process::Stdio, sync::Arc};

use bk_base::Value;
use parking_lot::Mutex;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    sync::{Mutex as Async, oneshot},
};

type Waiting = Arc<Mutex<HashMap<String, oneshot::Sender<String>>>>;

/// The listener and the program behind it. Dropping it ends both.
pub struct Front {
    pub url: String,
    _program: Child,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Front {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub async fn start(program: &Path, log: &Path) -> Front {
    let mut child = Command::new(program)
        .env("BOTKINS_TEST_LOG", log)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("the scripted program");
    let stdin = Arc::new(Async::new(child.stdin.take().expect("its stdin")));
    let waiting: Waiting = Arc::default();
    let answers = waiting.clone();
    let stdout = child.stdout.take().expect("its stdout");
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let id = serde_json::from_str::<Value>(&line).ok().map(|message| message["id"].to_string());
            if let Some(sender) = id.and_then(|id| answers.lock().remove(&id)) {
                let _ = sender.send(line);
            }
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a local port");
    let url = format!("http://{}/mcp", listener.local_addr().expect("its address"));
    let task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(serve(stream, stdin.clone(), waiting.clone()));
        }
    });
    Front { url, _program: child, task }
}

async fn serve(mut stream: TcpStream, program: Arc<Async<tokio::process::ChildStdin>>, waiting: Waiting) {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 4096];
    let (head, mut body) = loop {
        let Ok(count) = stream.read(&mut chunk).await else { return };
        if count == 0 {
            return;
        }
        bytes.extend_from_slice(&chunk[..count]);
        if let Some(at) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break (String::from_utf8_lossy(&bytes[..at]).into_owned(), bytes[at + 4..].to_vec());
        }
    };
    let method = head.split_whitespace().next().unwrap_or("");
    let wanted =
        head.lines().find_map(|line| line.to_lowercase().strip_prefix("content-length:").map(|value| value.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
    while body.len() < wanted {
        let Ok(count) = stream.read(&mut chunk).await else { return };
        if count == 0 {
            return;
        }
        body.extend_from_slice(&chunk[..count]);
    }
    if method != "POST" {
        let _ = stream.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
        return;
    }
    let text = String::from_utf8_lossy(&body).into_owned();
    let id = serde_json::from_str::<Value>(&text).ok().filter(|message| message.get("id").is_some()).map(|message| message["id"].to_string());
    let receiver = id.as_ref().map(|id| {
        let (sender, receiver) = oneshot::channel();
        waiting.lock().insert(id.clone(), sender);
        receiver
    });
    let _ = program.lock().await.write_all(format!("{text}\n").as_bytes()).await;
    let reply = match receiver {
        Some(receiver) => match receiver.await {
            Ok(line) => format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{line}", line.len()),
            Err(_) => return,
        },
        None => "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned(),
    };
    let _ = stream.write_all(reply.as_bytes()).await;
}
