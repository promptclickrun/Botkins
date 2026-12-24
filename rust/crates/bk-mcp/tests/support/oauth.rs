//! A scripted MCP server that asks for sign-in, with its own authorization server, on one local listener.

use std::net::SocketAddr;
use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use parking_lot::Mutex;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;

use super::http::{Seen, read_request, respond};

/// What the authorization server knows.
#[derive(Default)]
pub struct Known {
    /// The challenge of the authorization request the test's "browser" made.
    pub challenge: Mutex<Option<String>>,
    pub requests: Mutex<Vec<Seen>>,
    /// Makes the next token answer an error.
    pub refuse: Mutex<Option<String>>,
    pub issued: Mutex<u32>,
}

pub struct Server {
    pub addr: SocketAddr,
    pub known: Arc<Known>,
}

impl Server {
    pub fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    pub fn count(&self, path: &str) -> usize {
        self.known.requests.lock().iter().filter(|seen| seen.path == path).count()
    }

    pub fn bodies(&self, path: &str) -> Vec<String> {
        self.known.requests.lock().iter().filter(|seen| seen.path == path).map(|seen| seen.raw.clone()).collect()
    }
}

pub async fn start() -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    let addr = listener.local_addr().expect("an address");
    let known = Arc::new(Known::default());
    let shared = known.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let known = shared.clone();
            tokio::spawn(async move {
                let Some(request) = read_request(&mut socket).await else { return };
                known.requests.lock().push(request.clone());
                let base = format!("http://{addr}");
                let json_headers = [("content-type", "application/json".to_owned())];
                match (request.method.as_str(), request.path.as_str()) {
                    ("POST", "/mcp") => {
                        let challenge = format!("Bearer resource_metadata=\"{base}/.well-known/oauth-protected-resource/mcp\"");
                        respond(&mut socket, "401 Unauthorized", &[("www-authenticate", challenge)], "").await;
                    }
                    ("GET", "/.well-known/oauth-protected-resource/mcp") => {
                        let body = json!({"resource": format!("{base}/mcp"), "authorization_servers": [format!("{base}/as")], "scopes_supported": ["read"]});
                        respond(&mut socket, "200 OK", &json_headers, &body.to_string()).await;
                    }
                    ("GET", "/.well-known/oauth-authorization-server/as") => {
                        let body = json!({
                            "issuer": format!("{base}/as"),
                            "authorization_endpoint": format!("{base}/as/authorize"),
                            "token_endpoint": format!("{base}/as/token"),
                            "registration_endpoint": format!("{base}/as/register"),
                            "revocation_endpoint": format!("{base}/as/revoke"),
                            "code_challenge_methods_supported": ["S256"],
                        });
                        respond(&mut socket, "200 OK", &json_headers, &body.to_string()).await;
                    }
                    ("POST", "/as/register") => respond(&mut socket, "201 Created", &json_headers, &json!({"client_id": "client-1"}).to_string()).await,
                    ("POST", "/as/revoke") => respond(&mut socket, "200 OK", &[], "").await,
                    ("POST", "/as/token") => {
                        let fields: Vec<(String, String)> = url::form_urlencoded::parse(request.raw.as_bytes()).into_owned().collect();
                        let get = |name: &str| fields.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone());
                        let refused = known.refuse.lock().clone();
                        if let Some(error) = refused {
                            respond(&mut socket, "400 Bad Request", &json_headers, &json!({"error": error}).to_string()).await;
                            return;
                        }
                        let grant = get("grant_type").unwrap_or_default();
                        if grant == "authorization_code" {
                            let wanted = known.challenge.lock().clone();
                            let given = get("code_verifier").map(|verifier| URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())));
                            if get("code").as_deref() != Some("the-code") || wanted != given {
                                respond(
                                    &mut socket,
                                    "400 Bad Request",
                                    &json_headers,
                                    &json!({"error": "invalid_grant", "error_description": "bad code or verifier"}).to_string(),
                                )
                                .await;
                                return;
                            }
                        } else if grant != "refresh_token" || get("refresh_token").as_deref() != Some("refresh-1") {
                            respond(&mut socket, "400 Bad Request", &json_headers, &json!({"error": "invalid_grant"}).to_string()).await;
                            return;
                        }
                        let number = {
                            let mut issued = known.issued.lock();
                            *issued += 1;
                            *issued
                        };
                        let body = json!({"access_token": format!("access-{number}"), "refresh_token": "refresh-1", "expires_in": 3600, "token_type": "bearer", "scope": "read"});
                        respond(&mut socket, "200 OK", &json_headers, &body.to_string()).await;
                    }
                    _ => respond(&mut socket, "404 Not Found", &[], "").await,
                }
            });
        }
    });
    Server { addr, known }
}
