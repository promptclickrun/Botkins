//! The account service client against a small server of the test's own.

use bk_linkclient::profile::{PROFILE_ORIGIN, ProfileApi};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// Serves one request per connection: `answer(path, body, authorization)` gives the status and JSON.
async fn serve(answer: fn(&str, &Value, &str) -> (u16, Value)) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().expect("an address").port());
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            tokio::spawn(async move {
                let mut held = Vec::new();
                let mut chunk = [0u8; 4096];
                let (head, body) = loop {
                    let read = stream.read(&mut chunk).await.unwrap_or(0);
                    if read == 0 {
                        return;
                    }
                    held.extend_from_slice(&chunk[..read]);
                    let text = String::from_utf8_lossy(&held).to_string();
                    if let Some((head, rest)) = text.split_once("\r\n\r\n") {
                        let length = head
                            .lines()
                            .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length: ").and_then(|n| n.trim().parse::<usize>().ok()))
                            .unwrap_or(0);
                        if rest.len() >= length {
                            break (head.to_owned(), rest[..length].to_owned());
                        }
                    }
                };
                let path = head.split_whitespace().nth(1).unwrap_or("").to_owned();
                let authorization = head
                    .lines()
                    .find_map(|line| line.strip_prefix("authorization: ").or_else(|| line.strip_prefix("Authorization: ")))
                    .unwrap_or("")
                    .to_owned();
                let (status, reply) = answer(&path, &serde_json::from_str(&body).unwrap_or(Value::Null), &authorization);
                let reply = reply.to_string();
                let _ = stream
                    .write_all(
                        format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len())
                            .as_bytes(),
                    )
                    .await;
            });
        }
    });
    origin
}

#[tokio::test]
async fn a_sign_in_starts_with_a_challenge_and_ends_with_a_session() {
    let origin = serve(|path, body, _| match path {
        "/v1/enroll/start" => {
            let challenge = body["challenge"].as_str().unwrap_or("");
            assert_eq!(challenge.len(), 43, "the challenge is a SHA-256 hash");
            (200, json!({"id": "a".repeat(32), "code": "123456", "challenge": challenge}))
        }
        "/v1/enroll/finish" => {
            let verifier = body["verifier"].as_str().unwrap_or("");
            assert_eq!(body["id"], json!("a".repeat(32)));
            assert_eq!(verifier.len(), 43);
            (200, json!({"session": {"token": "t", "profileId": "p"}}))
        }
        "/v1/home" => (401, json!({"error": "Sign in again."})),
        _ => (404, json!({})),
    })
    .await;
    let api = ProfileApi::new(&origin).expect("a client");
    let attempt = api.start("Laptop").await.expect("a sign-in starts");
    assert_eq!((attempt.code.as_str(), attempt.url.as_str()), ("123456", format!("{PROFILE_ORIGIN}/#{}", "a".repeat(32)).as_str()));
    let challenge = bk_linkclient::keys::b64u(&Sha256::digest(attempt.verifier.as_bytes()));
    assert_eq!(challenge.len(), 43);
    let session = api.finish(&attempt).await.expect("finishes").expect("a session");
    assert_eq!(session["token"], "t");
    let error = api.home("t").await.expect_err("a refused token");
    assert_eq!((error.status, error.message.as_str()), (401, "Sign in again."));
}

#[tokio::test]
async fn an_odd_sign_in_answer_is_refused() {
    let origin = serve(|_, _, _| (200, json!({"id": "short", "code": "12"}))).await;
    let error = ProfileApi::new(&origin).expect("a client").start("Laptop").await.expect_err("an invalid request");
    assert_eq!(error.message, "Botkins received an invalid sign-in request.");
}

#[tokio::test]
async fn calls_carry_the_token_and_the_computer() {
    let origin = serve(|path, body, authorization| {
        assert_eq!(authorization, "Bearer secret-token");
        assert_eq!(path, "/v1/hosts/put");
        assert_eq!(body, &json!({"serverId": "s", "serverKey": "k", "name": "n", "hosts": ["h:1"], "member": false}));
        (200, json!({}))
    })
    .await;
    let host = bk_linkclient::enroll::ProfileHost { server_id: "s".into(), server_key: "k".into(), name: "n".into(), hosts: vec!["h:1".into()], member: None };
    ProfileApi::new(&origin).expect("a client").put_host("secret-token", &host).await.expect("saved");
}
