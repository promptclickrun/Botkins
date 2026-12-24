//! The real network client against a listener on this computer: a request never follows a redirect
//! (a key goes only to the address the person chose), a form is written as a browser writes it, and
//! a body that is too big or cut off is told.

use std::sync::Arc;

use bk_voice::net::{Body, Form, Http, Network, Request};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

/// Answers each connection with the next reply and keeps what it was sent.
async fn serve(replies: Vec<Vec<u8>>) -> (String, Arc<parking_lot::Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let kept = seen.clone();
    tokio::spawn(async move {
        for reply in replies {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let mut buffer = vec![0u8; 65536];
            let mut have = 0;
            // Until the head is in, and the body the head promises.
            loop {
                let count = socket.read(&mut buffer[have..]).await.unwrap_or(0);
                if count == 0 {
                    break;
                }
                have += count;
                let text = String::from_utf8_lossy(&buffer[..have]).into_owned();
                if let Some(end) = text.find("\r\n\r\n") {
                    let length = text
                        .lines()
                        .find_map(|line| line.to_lowercase().strip_prefix("content-length: ").and_then(|n| n.trim().parse::<usize>().ok()))
                        .unwrap_or(0);
                    if have >= end + 4 + length {
                        break;
                    }
                }
            }
            kept.lock().push(String::from_utf8_lossy(&buffer[..have]).into_owned());
            let _ = socket.write_all(&reply).await;
            let _ = socket.shutdown().await;
        }
    });
    (address, seen)
}

fn get(url: String) -> Request {
    Request { method: "GET", url, headers: vec![("x-api-key".into(), "secret-key-1".into())], body: Body::Empty }
}

#[tokio::test]
async fn a_redirect_is_not_followed_so_a_key_goes_only_where_it_was_sent() {
    let (elsewhere, seen_elsewhere) = serve(vec![b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nno".to_vec()]).await;
    let redirect = format!("HTTP/1.1 302 Found\r\nlocation: {elsewhere}/stolen\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").into_bytes();
    let (home, seen) = serve(vec![redirect]).await;
    let network = Network::new().unwrap();
    let answer = network.send(get(format!("{home}/v1/models"))).await.unwrap();
    assert_eq!(answer.status, 302);
    assert_eq!(answer.headers.get("location").map(String::as_str), Some(format!("{elsewhere}/stolen").as_str()));
    assert!(seen.lock()[0].to_lowercase().contains("x-api-key: secret-key-1"));
    assert!(seen_elsewhere.lock().is_empty(), "the redirect was followed");
}

#[tokio::test]
async fn the_answer_has_its_status_headers_and_body() {
    let (home, _) =
        serve(vec![b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\ncontent-length: 12\r\nconnection: close\r\n\r\n{\"text\":\"x\"}".to_vec()]).await;
    let network = Network::new().unwrap();
    let answer = network.send(get(format!("{home}/x"))).await.unwrap();
    assert!(answer.ok() && answer.complete);
    assert_eq!(answer.headers.get("content-type").map(String::as_str), Some("application/json"));
    assert_eq!(answer.text(), "{\"text\":\"x\"}");
}

#[tokio::test]
async fn a_body_that_stops_early_is_not_complete_and_nothing_listening_is_unreachable() {
    let (home, _) = serve(vec![b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\nconnection: close\r\n\r\nshort".to_vec()]).await;
    let network = Network::new().unwrap();
    let answer = network.send(get(format!("{home}/x"))).await.unwrap();
    assert!(!answer.complete);
    let gone = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = gone.local_addr().unwrap();
    drop(gone);
    assert!(network.send(get(format!("http://{address}/x"))).await.is_err());
}

#[tokio::test]
async fn a_form_goes_as_multipart_with_its_boundary_and_a_text_body_as_it_is() {
    let reply = b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok".to_vec();
    let (home, seen) = serve(vec![reply.clone(), reply]).await;
    let network = Network::new().unwrap();
    let mut form = Form::default();
    form.file("file", "audio.wav", "audio/wav", b"RIFFdata");
    form.text("model", "whisper-1");
    let sent = Request {
        method: "POST",
        url: format!("{home}/audio/transcriptions"),
        headers: vec![("Authorization".into(), "Bearer k".into())],
        body: Body::Form(form),
    };
    assert_eq!(network.send(sent).await.unwrap().status, 200);
    let text = Request {
        method: "POST",
        url: format!("{home}/audio/speech"),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: Body::Text("{\"a\":1}".into()),
    };
    network.send(text).await.unwrap();
    let seen = seen.lock();
    let head = seen[0].to_lowercase();
    assert!(head.contains("content-type: multipart/form-data; boundary=----formdata-undici-0"), "{head}");
    assert!(seen[0].contains("Content-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\nRIFFdata\r\n"));
    assert!(seen[0].contains("name=\"model\"\r\n\r\nwhisper-1\r\n"));
    assert!(seen[0].trim_end().ends_with("--"));
    assert!(seen[1].ends_with("{\"a\":1}"));
}

#[test]
fn a_form_is_written_as_undici_writes_it_escapes_and_line_ends_included() {
    let mut form = Form::default();
    form.text("a\"b\nc", "line1\nline2\r\nline3\rline4");
    form.file("f", "na\"me\r\n.wav", "audio/wav", &[1, 2, 3]);
    let body = form.encode("BOUNDARY");
    let text = String::from_utf8_lossy(&body).into_owned();
    assert!(text.starts_with("--BOUNDARY\r\nContent-Disposition: form-data; name=\"a%22b%0Ac\"\r\n\r\nline1\r\nline2\r\nline3\r\nline4\r\n"), "{text:?}");
    assert!(text.contains("filename=\"na%22me%0D%0A.wav\"\r\nContent-Type: audio/wav\r\n\r\n\u{1}\u{2}\u{3}\r\n"));
    assert!(text.ends_with("--BOUNDARY--\r\n"));
}
