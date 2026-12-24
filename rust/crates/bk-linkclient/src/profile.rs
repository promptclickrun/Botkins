//! The account service (`profile.ts`): device enrollment and a directory of public host addresses.
//! Pairing secrets live on the installation and never go through this client.

use std::time::Duration;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::enroll::ProfileHost;
use crate::keys::b64u;

/// Where the account service is.
pub const PROFILE_ORIGIN: &str = "https://profile.botkins.app";

/// A sign-in in progress: show `code` and open `url`, then ask [`ProfileApi::finish`].
#[derive(Clone, Debug, PartialEq)]
pub struct ProfileAttempt {
    pub id: String,
    pub verifier: String,
    pub url: String,
    pub code: String,
}

/// Why a call to the account service failed. `status` is 0 when it was not reached.
#[derive(Clone, Debug, PartialEq)]
pub struct ProfileError {
    pub status: u16,
    pub message: String,
}

impl std::fmt::Display for ProfileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ProfileError {}

/// The account service's client. `origin` is the service's address (tests point it at their own).
#[derive(Clone)]
pub struct ProfileApi {
    client: reqwest::Client,
    origin: String,
}

impl ProfileApi {
    pub fn new(origin: &str) -> Result<Self, ProfileError> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| ProfileError { status: 0, message: e.to_string() })?;
        Ok(Self { client, origin: origin.trim_end_matches('/').to_owned() })
    }

    async fn request(&self, path: &str, body: Value, token: Option<&str>) -> Result<Value, ProfileError> {
        let mut request = self.client.post(format!("{}/v1/{path}", self.origin)).header("Content-Type", "application/json").body(body.to_string());
        if let Some(token) = token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        let response = request.send().await.map_err(|e| ProfileError { status: 0, message: e.to_string() })?;
        let status = response.status();
        let data: Value = response.bytes().await.ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_else(|| json!({}));
        if !status.is_success() {
            let message = data.get("error").and_then(Value::as_str).unwrap_or("The profile service is unavailable.");
            return Err(ProfileError { status: status.as_u16(), message: message.to_owned() });
        }
        Ok(data)
    }

    /// Starts a sign-in: a fresh verifier, whose hash is the challenge the service keeps.
    pub async fn start(&self, label: &str) -> Result<ProfileAttempt, ProfileError> {
        let verifier =
            b64u(&bk_link::crypto::random::<32>().map_err(|_| ProfileError { status: 0, message: "No secure random numbers are available".into() })?);
        let challenge = b64u(&Sha256::digest(verifier.as_bytes()));
        let data = self.request("enroll/start", json!({"label": label, "challenge": challenge}), None).await?;
        let (id, code) = (data.get("id").and_then(Value::as_str).unwrap_or(""), data.get("code").and_then(Value::as_str).unwrap_or(""));
        let id_ok = id.len() == 32 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        if !id_ok || code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err(ProfileError { status: 0, message: "Botkins received an invalid sign-in request.".into() });
        }
        Ok(ProfileAttempt { id: id.to_owned(), code: code.to_owned(), verifier, url: format!("{PROFILE_ORIGIN}/#{id}") })
    }

    /// The signed-in session once the sign-in was approved; nothing before that.
    pub async fn finish(&self, attempt: &ProfileAttempt) -> Result<Option<Value>, ProfileError> {
        let data = self.request("enroll/finish", json!({"id": attempt.id, "verifier": attempt.verifier}), None).await?;
        Ok(data.get("session").filter(|session| !session.is_null()).cloned())
    }

    pub async fn home(&self, token: &str) -> Result<Value, ProfileError> {
        self.request("home", json!({}), Some(token)).await
    }

    pub async fn update(&self, token: &str, name: &str, avatar: Option<&str>) -> Result<Value, ProfileError> {
        self.request("profile/update", json!({"name": name, "avatar": avatar}), Some(token)).await
    }

    pub async fn delete_account(&self, token: &str, confirmation_email: &str) -> Result<Value, ProfileError> {
        self.request("profile/delete", json!({"confirmationEmail": confirmation_email}), Some(token)).await
    }

    pub async fn approve(&self, token: &str, id: &str, code: &str) -> Result<Value, ProfileError> {
        self.request("devices/approve", json!({"id": id, "code": code}), Some(token)).await
    }

    pub async fn revoke(&self, token: &str, device_id: &str) -> Result<Value, ProfileError> {
        self.request("devices/revoke", json!({"deviceId": device_id}), Some(token)).await
    }

    pub async fn put_host(&self, token: &str, host: &ProfileHost) -> Result<Value, ProfileError> {
        let body =
            json!({"serverId": host.server_id, "serverKey": host.server_key, "name": host.name, "hosts": host.hosts, "member": host.member == Some(true)});
        self.request("hosts/put", body, Some(token)).await
    }

    pub async fn remove_host(&self, token: &str, server_id: &str) -> Result<Value, ProfileError> {
        self.request("hosts/remove", json!({"serverId": server_id}), Some(token)).await
    }

    /// A ticket that proves this profile's right to bind to or connect with a computer.
    pub async fn proof(&self, token: &str, purpose: &str, server_id: &str, server_key: &str, public_key: Option<&str>) -> Result<String, ProfileError> {
        let data = self
            .request("proofs/issue", json!({"purpose": purpose, "serverId": server_id, "serverKey": server_key, "publicKey": public_key}), Some(token))
            .await?;
        Ok(data.get("ticket").and_then(Value::as_str).unwrap_or_default().to_owned())
    }
}
