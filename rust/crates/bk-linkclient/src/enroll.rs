//! Pairing, joining a team and finding an invite (`client.ts`: `pair`, `profileConnect`, `startJoin`,
//! `checkJoin`, `join`, `findInvite`).

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::error::{ErrorCode, Failure, LinkError};
use crate::keys::{PROTOCOL, PairDevice, Pairing, agree, b64u, boxed, key_from, lift, new_keys, unb64u, unbox};
use crate::pairing::{PairTarget, is_key_text, normalize_code};
use crate::relay::is_relay_host;
use crate::wire::{BoxFut, Expect, Fetch, Request, Response, find_host, merge_hosts, timed, url_of};
use bk_base::js;
use bk_link::crypto::{INFO_PAIR, hkdf32, open};

/// The relay that invites are looked up on unless another is named.
pub const DEFAULT_RELAY: &str = "https://relay.botkins.app";
const RELAY_TIMEOUT_MS: u64 = 8000;

fn protocol_version(found: &crate::wire::Hello, message: &str) -> Result<(), LinkError> {
    if found.botkins == Some(PROTOCOL) { Ok(()) } else { Err(LinkError::new(ErrorCode::Protocol, message)) }
}

fn string_of(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn strings_of(value: &Value, key: &str) -> Option<Vec<String>> {
    value.get(key)?.as_array().map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect())
}

/// One POST of the pairing exchanges, with the 10 s deadline they all have.
async fn post(fetch: &dyn Fetch, host: &str, route: &str, body: Value) -> Result<Response, Failure> {
    let url = url_of(host, route);
    let bytes = body.to_string().into_bytes();
    timed(10_000, None, |cancel, _| async move { fetch.send(Request::post(url, bytes, cancel)).await }).await
}

/// Pairs this device with a computer that is showing a pairing code.
///
/// `device.presence_key` is a phone's second public key whose private half can be used only after
/// Face ID, Touch ID or the passcode; a computer keeps it only from a pairing that reached it
/// directly and asks for a signature made with it before a phone may turn the screen on.
pub async fn pair(fetch: &dyn Fetch, target: &PairTarget, device: &PairDevice) -> Result<Pairing, LinkError> {
    let expect = Expect { server_key: target.server_key.clone(), server_id: target.server_id.clone() };
    let found = find_host(fetch, &target.hosts, &expect, None, RELAY_TIMEOUT_MS, None).await?;
    let (host, hello) = (found.host, found.hello);
    protocol_version(&hello, "Update Botkins and your computer's app to the same version.")?;
    if hello.pairing == Some(false) {
        return Err(LinkError::new(ErrorCode::Closed, "That code has expired. Show a new one on your computer."));
    }
    // A scanned code carries the computer's key. A typed one takes the key the computer sends.
    let server_key = target.server_key.clone().unwrap_or_else(|| hello.public_key.clone());
    let keys = new_keys()?;
    let secret = keys.secret_bytes();
    let key = hkdf32(&agree(&secret, &server_key)?, bk_link::crypto::clean_code(&target.code).as_bytes(), INFO_PAIR);
    let sealed = boxed(&key, &serde_json::to_value(device).unwrap_or(Value::Null), &format!("pair:{}", hello.server_id))?;
    let response = post(fetch, &host, "pair", json!({"publicKey": b64u(&keys.public), "box": sealed})).await.map_err(lift)?;
    let body = response.json().unwrap_or(Value::Null);
    let reply_box = string_of(&body, "box").filter(|text| !text.is_empty());
    let Some(reply_box) = reply_box.filter(|_| response.ok) else {
        let error = string_of(&body, "error");
        return Err(match error.as_deref() {
            Some("pair_closed") => LinkError::new(ErrorCode::Closed, "That code has expired. Show a new one on your computer."),
            Some("pair_failed") => LinkError::new(ErrorCode::Code, "That code isn't right. Check it and try again."),
            // Too many wrong tries from this network (someone else's count too, on a shared one).
            Some("pair_wait") => LinkError::new(ErrorCode::Closed, "Too many tries. Show a new code on your computer and try again."),
            _ if response.status == 429 => LinkError::new(ErrorCode::Closed, "Too many tries. Show a new code on your computer and try again."),
            _ => LinkError::new(ErrorCode::Protocol, "Pairing didn't work. Try again."),
        });
    };
    let wrong_code = || LinkError::new(ErrorCode::Code, "That code isn't right. Check it and try again.");
    let reply = unbox(&key, &reply_box, &format!("paired:{}", hello.server_id)).map_err(|_| wrong_code())?;
    let (Some(device_id), Some(server_id), Some(name)) = (string_of(&reply, "device"), string_of(&reply, "serverId"), string_of(&reply, "name")) else {
        return Err(LinkError::new(ErrorCode::Protocol, "Pairing didn't work. Try again."));
    };
    let hosts = merge_hosts(&host, strings_of(&reply, "hosts").as_deref(), &target.hosts, usize::MAX);
    Ok(Pairing { server_id, server_key, device_id, secret_key: b64u(&secret), hosts, name, member: None, presence_tag: None, extra: Default::default() })
}

/// A computer a profile knows, as the profile service lists it.
#[derive(Clone, Debug, PartialEq)]
pub struct ProfileHost {
    pub server_id: String,
    pub server_key: String,
    pub name: String,
    pub hosts: Vec<String>,
    pub member: Option<bool>,
}

/// Enrolls a profile device with a host already bound to that profile. The generated key is fresh
/// for this enrollment and is kept only in the returned [`Pairing`]. The ticket and device details are
/// sealed to the pinned host key before they cross either LAN or relay. `issue_ticket` asks the
/// profile service for a ticket bound to the new public key.
pub async fn profile_connect(
    fetch: &dyn Fetch,
    target: &ProfileHost,
    device: &PairDevice,
    issue_ticket: &(dyn Fn(String) -> BoxFut<'static, Result<String, String>> + Send + Sync),
) -> Result<Pairing, LinkError> {
    if target.hosts.is_empty() {
        return Err(LinkError::new(ErrorCode::Protocol, "That profile computer is incomplete."));
    }
    let expect = Expect { server_id: Some(target.server_id.clone()), server_key: Some(target.server_key.clone()) };
    let found = find_host(fetch, &target.hosts, &expect, None, RELAY_TIMEOUT_MS, None).await?;
    let mut host = found.host;
    protocol_version(&found.hello, "Update Botkins and your computer's app to the same version.")?;
    let keys = new_keys()?;
    let secret = keys.secret_bytes();
    let public_key = b64u(&keys.public);
    let ticket =
        issue_ticket(public_key.clone()).await.map_err(|_| LinkError::new(ErrorCode::Offline, "The profile service couldn't issue a device ticket."))?;
    if ticket.is_empty() || js::len(&ticket) > 1024 {
        return Err(LinkError::new(ErrorCode::Protocol, "The profile service returned an invalid device ticket."));
    }
    let key = hkdf32(&agree(&secret, &target.server_key)?, target.server_id.as_bytes(), "botkins/profile/v1");
    let sealed = boxed(&key, &json!({"ticket": ticket, "publicKey": public_key, "device": device}), &format!("profile:{}", target.server_id))?;
    let body = json!({"publicKey": public_key, "box": sealed});
    let unreachable = || LinkError::new(ErrorCode::Offline, "That profile computer can't be reached right now.");
    let response = match post(fetch, &host, "profile", body.clone()).await {
        Ok(response) => response,
        Err(_) => {
            let relays: Vec<String> = target.hosts.iter().filter(|entry| is_relay_host(entry)).cloned().collect();
            if is_relay_host(&host) || relays.is_empty() {
                return Err(unreachable());
            }
            let again = find_host(fetch, &relays, &expect, None, RELAY_TIMEOUT_MS, None).await.map_err(|_| unreachable())?;
            host = again.host;
            post(fetch, &host, "profile", body).await.map_err(|_| unreachable())?
        }
    };
    let answer = response.json().unwrap_or(Value::Null);
    let Some(reply_box) = string_of(&answer, "box").filter(|_| response.ok) else {
        return Err(match string_of(&answer, "error").as_deref() {
            Some("profile_revoked" | "profile_denied") => LinkError::new(ErrorCode::Revoked, "That profile is no longer allowed on this computer."),
            _ => LinkError::new(ErrorCode::Protocol, "The profile computer refused this device."),
        });
    };
    let invalid = || LinkError::new(ErrorCode::Protocol, "The profile computer returned an invalid answer.");
    let reply = unbox(&key, &reply_box, &format!("profile-ok:{}", target.server_id)).map_err(|_| invalid())?;
    let incomplete = || LinkError::new(ErrorCode::Protocol, "The profile computer returned an incomplete answer.");
    let (Some(device_id), Some(name), Some(hosts)) = (string_of(&reply, "device"), string_of(&reply, "name"), strings_of(&reply, "hosts")) else {
        return Err(incomplete());
    };
    if string_of(&reply, "serverId").as_deref() != Some(&target.server_id) || string_of(&reply, "serverKey").as_deref() != Some(&target.server_key) {
        return Err(incomplete());
    }
    Ok(Pairing {
        server_id: target.server_id.clone(),
        server_key: target.server_key.clone(),
        device_id,
        secret_key: b64u(&secret),
        hosts: merge_hosts(&host, Some(&hosts), &target.hosts, usize::MAX),
        name,
        member: (reply.get("member") == Some(&Value::Bool(true))).then_some(true),
        presence_tag: None,
        extra: Default::default(),
    })
}

/// What a person has typed or scanned to join a team.
#[derive(Clone, Debug, PartialEq)]
pub struct JoinTarget {
    pub code: String,
    pub hosts: Vec<String>,
    pub server_key: String,
    pub server_id: Option<String>,
    pub name: Option<String>,
}

/// The key pair of one join request, as text.
#[derive(Clone, Debug, PartialEq)]
pub struct JoinKeys {
    pub public_key: String,
    pub secret_key: String,
}

/// One join request. Keep it to check the same request again without using a second key.
#[derive(Clone, Debug, PartialEq)]
pub struct JoinAttempt {
    pub target: JoinTarget,
    pub device: PairDevice,
    pub keys: JoinKeys,
    pub server_id: Option<String>,
}

/// How a join request stands.
#[derive(Clone, Debug, PartialEq)]
pub enum JoinResult {
    /// Waiting for the owner to say yes. `team` is `{name}` as the computer sent it.
    Pending {
        request_id: String,
        team: Value,
    },
    Approved(Box<Pairing>),
    Denied,
}

fn join_failure(body: &Value, status: u16, target: &JoinTarget) -> LinkError {
    match string_of(body, "error").as_deref() {
        Some("join_closed") => LinkError::new(ErrorCode::JoinClosed, "That invite is closed or has expired."),
        Some("join_wait") => LinkError::new(ErrorCode::JoinWait, "Too many invites were tried. Wait a moment before trying again."),
        _ if status == 429 => LinkError::new(ErrorCode::JoinWait, "Too many invites were tried. Wait a moment before trying again."),
        Some("join_owner") => LinkError::new(ErrorCode::JoinOwner, "That code belongs to a device that is already paired as the owner."),
        _ => LinkError::new(ErrorCode::Protocol, format!("Joining {} didn't work. Try again.", team_name(target))),
    }
}

fn team_name(target: &JoinTarget) -> &str {
    target.name.as_deref().filter(|name| !name.is_empty()).unwrap_or("that team")
}

async fn send_join(fetch: &dyn Fetch, attempt: &JoinAttempt) -> Result<(JoinResult, JoinAttempt), LinkError> {
    let mut target = attempt.target.clone();
    target.code = normalize_code(&target.code);
    let expect = Expect { server_id: target.server_id.clone(), server_key: Some(target.server_key.clone()) };
    let found = find_host(fetch, &target.hosts, &expect, None, RELAY_TIMEOUT_MS, None)
        .await
        .map_err(|error| LinkError::new(if error.code == ErrorCode::NotFound { ErrorCode::Offline } else { error.code }, error.message))?;
    let (host, hello) = (found.host, found.hello);
    protocol_version(&hello, "Update Botkins and the team's app to the same version.")?;
    let secret = key_from(&attempt.keys.secret_key)?;
    let key = hkdf32(&agree(&secret, &target.server_key)?, target.code.as_bytes(), "botkins-join-v1");
    let sealed = boxed(&key, &serde_json::to_value(&attempt.device).unwrap_or(Value::Null), &format!("join:{}", hello.server_id))?;
    let response = post(fetch, &host, "join", json!({"key": attempt.keys.public_key, "box": sealed}))
        .await
        .map_err(|_| LinkError::new(ErrorCode::Offline, format!("Can't reach {} right now. Try again when the owner's computer is on.", team_name(&target))))?;
    let body = response.json().unwrap_or_else(|| json!({}));
    let Some(reply_box) = string_of(&body, "box").filter(|text| response.ok && !text.is_empty()) else {
        return Err(join_failure(&body, response.status, &target));
    };
    let answer = unbox(&key, &reply_box, &format!("joined:{}", hello.server_id))
        .map_err(|_| LinkError::new(ErrorCode::Protocol, "That team's answer could not be opened."))?;
    let mut next_target = target.clone();
    next_target.server_id = Some(hello.server_id.clone());
    let next = JoinAttempt { target: next_target, device: attempt.device.clone(), keys: attempt.keys.clone(), server_id: Some(hello.server_id.clone()) };
    let status = string_of(&answer, "status");
    let present = |key: &str| string_of(&answer, key).filter(|text| !text.is_empty());
    match status.as_deref() {
        Some("pending") => {
            if let (Some(request_id), Some(team)) = (present("requestId"), answer.get("team").filter(|team| team.as_bool() != Some(false) && !team.is_null())) {
                return Ok((JoinResult::Pending { request_id, team: team.clone() }, next));
            }
        }
        Some("denied") => return Ok((JoinResult::Denied, next)),
        Some("approved") => {
            if let (Some(device_id), Some(server_id), Some(name), Some(hosts)) =
                (present("device"), present("serverId"), present("name"), strings_of(&answer, "hosts"))
            {
                let hosts = merge_hosts(&host, Some(&hosts), &target.hosts, usize::MAX);
                let pairing = Pairing {
                    server_id,
                    server_key: target.server_key.clone(),
                    device_id,
                    secret_key: attempt.keys.secret_key.clone(),
                    hosts,
                    name,
                    member: Some(true),
                    presence_tag: None,
                    extra: Default::default(),
                };
                return Ok((JoinResult::Approved(Box::new(pairing)), next));
            }
        }
        _ => {}
    }
    Err(LinkError::new(ErrorCode::Protocol, "That team's answer was incomplete."))
}

/// Starts one join request. Keep `attempt` to check the same request without using a second key.
pub async fn start_join(fetch: &dyn Fetch, target: &JoinTarget, device: &PairDevice) -> Result<(JoinResult, JoinAttempt), LinkError> {
    let keys = new_keys()?;
    let mut target = target.clone();
    target.code = normalize_code(&target.code);
    let attempt = JoinAttempt {
        target,
        device: device.clone(),
        keys: JoinKeys { public_key: b64u(&keys.public), secret_key: b64u(&keys.secret_bytes()) },
        server_id: None,
    };
    send_join(fetch, &attempt).await
}

/// Repeats the sealed request with the same key, which checks status on the host.
pub async fn check_join(fetch: &dyn Fetch, attempt: &JoinAttempt) -> Result<JoinResult, LinkError> {
    send_join(fetch, attempt).await.map(|(result, _)| result)
}

/// A join call that starts a request, or checks the one `previous` names.
pub async fn join(fetch: &dyn Fetch, target: &JoinTarget, device: &PairDevice, previous: Option<&JoinAttempt>) -> Result<(JoinResult, JoinAttempt), LinkError> {
    match previous {
        Some(attempt) => send_join(fetch, attempt).await,
        None => start_join(fetch, target, device).await,
    }
}

/// The sealed card an invite directory holds, opened.
#[derive(Clone, Debug, PartialEq)]
pub struct InviteTarget {
    pub code: String,
    pub hosts: Vec<String>,
    pub server_key: String,
    pub server_id: String,
    pub name: String,
    pub room: String,
    pub relay_base: String,
}

/// Reads and opens the relay's sealed invite directory entry.
pub async fn find_invite(fetch: &dyn Fetch, code: &str, relay_base: Option<&str>, expected_server_key: Option<&str>) -> Result<InviteTarget, LinkError> {
    let clean = normalize_code(code);
    let base = relay_base.filter(|text| !text.is_empty()).unwrap_or(DEFAULT_RELAY).trim_end_matches('/').to_owned();
    if js::len(&clean) != 10 {
        return Err(LinkError::new(ErrorCode::JoinClosed, "Enter the ten-character invite code."));
    }
    let lookup = b64u(&Sha256::digest(format!("botkins-invite-v1:{clean}").as_bytes()));
    let url = format!("{base}/v1/invites/{lookup}");
    let response = timed(10_000, None, |cancel, _| async move { fetch.send(Request::get(url, cancel)).await })
        .await
        .map_err(|_| LinkError::new(ErrorCode::Offline, "The invite service can't be reached right now."))?;
    let body = response.json().unwrap_or_else(|| json!({}));
    if response.status == 404 {
        return Err(LinkError::new(ErrorCode::JoinClosed, "That invite is closed or has expired."));
    }
    let Some(card_text) = string_of(&body, "card").filter(|_| response.ok) else {
        return Err(LinkError::new(ErrorCode::Offline, "The invite service couldn't find that team."));
    };
    let card_key = hkdf32(clean.as_bytes(), b"botkins-invite-card-v1", &lookup);
    let closed = || LinkError::new(ErrorCode::JoinClosed, "That invite code couldn't be opened.");
    let sealed = unb64u(&card_text).map_err(|_| closed())?;
    if sealed.len() > 4096 || sealed.len() < 28 {
        return Err(closed());
    }
    let nonce: [u8; 12] = sealed[..12].try_into().map_err(|_| closed())?;
    let plain = open(&card_key, &nonce, &sealed[12..], "").map_err(|_| closed())?;
    let card: Value = serde_json::from_slice(&plain).map_err(|_| closed())?;
    let server_id = string_of(&card, "serverId").filter(|id| !id.is_empty());
    let server_key = string_of(&card, "serverKey").filter(|key| is_key_text(key));
    let room = string_of(&card, "room").filter(|room| is_key_text(room));
    let (Some(server_id), Some(server_key), Some(room), Some(name), true, true) = (
        server_id,
        server_key,
        room,
        string_of(&card, "name"),
        card.get("v").and_then(Value::as_u64) == Some(1),
        card.get("hosts").is_some_and(Value::is_array),
    ) else {
        return Err(LinkError::new(ErrorCode::Protocol, "That invite card is not a supported Botkins invite."));
    };
    if let Some(expected) = expected_server_key.filter(|key| !key.is_empty())
        && server_key != expected
    {
        return Err(LinkError::new(ErrorCode::JoinClosed, "That invite points to a different computer."));
    }
    Ok(InviteTarget {
        code: clean,
        server_id,
        server_key,
        name: js::head(&name, 60).to_owned(),
        hosts: strings_of(&card, "hosts").unwrap_or_default(),
        room,
        relay_base: base,
    })
}
