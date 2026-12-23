//! Signing out of the profile while the keychain is locked: what came with the sign-in stays away when the keychain answers
//! again. The profile, the paired computers and what joins them are the ones the host has.

use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Result, Value, json};
use bk_credentials::{keystore::KeyStore, secret::Secret};
use bk_fleet::{Device, RemoteHosts};
use bk_linkclient::{keys::PairDevice, profile::ProfileApi};
use bk_profile::{Options, ProfileManager};
use bk_window::{FleetSetup, Signal, fleet};

/// A keychain that answers or doesn't.
struct Keychain(AtomicBool);

fn sealed(text: &str) -> String {
    format!("sealed:{}", STANDARD.encode(text))
}

impl KeyStore for Keychain {
    fn wrap(&self, text: &str) -> Result<String> {
        if self.0.load(Ordering::SeqCst) { Ok(sealed(text)) } else { Err(Error::new("The keychain is locked.")) }
    }
    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        let bytes = STANDARD.decode(wrapped.strip_prefix("sealed:")?).ok()?;
        self.0.load(Ordering::SeqCst).then(|| Secret::new(String::from_utf8(bytes).unwrap_or_default()))
    }
}

/// A computer the person paired by hand, one that came through the profile and is in use, and the sign-in.
fn before(folder: &Path) {
    let pairing = |id: &str| {
        let key = |byte: u8| bk_linkclient::keys::b64u(&[byte; 32]);
        let pairing =
            json!({"serverId": id, "serverKey": key(1), "secretKey": key(2), "publicKey": key(3), "deviceId": "device", "hosts": ["127.0.0.1:9"], "name": id});
        json!({"wrapped": sealed(&pairing.to_string())})
    };
    let hosts = json!({"current": "cloud", "unified": false, "joins": [], "hosts": [
        {"name": "Studio", "addedAt": 5, "pairing": pairing("studio")},
        {"name": "Cloud", "addedAt": 6, "profileBound": true, "pairing": pairing("cloud")},
    ]});
    std::fs::write(folder.join("remote-hosts.json"), hosts.to_string()).expect("the pairings");
    let session = json!({"version": 1, "session": {"token": "private-token", "profileId": "p", "deviceId": "d", "name": "Ada"}});
    std::fs::write(folder.join("profile.json"), json!({"protected": sealed(&session.to_string())}).to_string()).expect("the sign-in");
}

fn start(folder: &Path, keychain: &Arc<Keychain>) -> (Arc<RemoteHosts>, Arc<ProfileManager>) {
    let hosts = fleet::open(FleetSetup {
        file: folder.join("remote-hosts.json"),
        keys: Some(keychain.clone()),
        persist_profile_keys: true,
        device: Device::default(),
        signal: Arc::new(Signal::default()),
        on_event: Arc::new(|_| {}),
        local_stt: Arc::new(|| false),
    })
    .expect("the paired computers");
    let profile = ProfileManager::open(Options {
        file: Some(folder.join("profile.json")),
        protect: Some(keychain.clone()),
        // Nothing listens there: signing out also holds without the profile service.
        api: Arc::new(ProfileApi::new("http://127.0.0.1:9").expect("a service")),
        local: None,
        remote: Some(Arc::new(fleet::RemoteProfile(hosts.clone()))),
        workspace: Box::new(|| false),
        device: PairDevice { name: "Mac".into(), platform: "darwin".into(), kind: None, presence_key: None, person: None },
        changed: Box::new(|| {}),
        log: Box::new(|_| {}),
    })
    .expect("the profile");
    (hosts, profile)
}

fn names(hosts: &RemoteHosts) -> Vec<String> {
    hosts.list().iter().map(|row| row["name"].as_str().unwrap_or_default().to_owned()).collect()
}

#[tokio::test]
async fn signing_out_while_the_keychain_is_locked_holds_at_the_next_start() {
    // Locked before the start, and locked while the app runs.
    for open_at_start in [false, true] {
        let folder = tempfile::tempdir().expect("a folder");
        before(folder.path());
        let keychain = Arc::new(Keychain(AtomicBool::new(open_at_start)));
        let (hosts, profile) = start(folder.path(), &keychain);
        assert_eq!(profile.token().is_some(), open_at_start);
        assert_eq!(names(&hosts), ["Studio", "Cloud"]);
        keychain.0.store(false, Ordering::SeqCst);
        profile.sign_out().await.expect("signed out");
        assert_eq!(names(&hosts), ["Studio"], "a computer the person paired by hand stays");
        hosts.stop_all();
        for file in ["profile.json", "remote-hosts.json"] {
            let text = std::fs::read_to_string(folder.path().join(file)).expect("the file");
            assert!(!text.contains("private-token") && !text.contains("secretKey"), "{file} holds a secret as it is");
        }
        keychain.0.store(true, Ordering::SeqCst);
        let (hosts, profile) = start(folder.path(), &keychain);
        assert!(profile.token().is_none(), "signed out still");
        assert_eq!(profile.status(true)["migration"]["needed"], Value::Bool(false), "and not asked again");
        assert_eq!(names(&hosts), ["Studio"]);
        hosts.resume().expect("goes on");
        assert_eq!(hosts.in_use().expect("answers"), None, "the computer that was in use came through the profile");
        hosts.stop_all();
    }
}

/// Asked to sign in because the sign-in didn't open, the person goes on without: nothing is lost by it.
#[tokio::test]
async fn going_on_without_a_profile_keeps_a_sign_in_that_does_not_open() {
    let folder = tempfile::tempdir().expect("a folder");
    before(folder.path());
    let keychain = Arc::new(Keychain(AtomicBool::new(false)));
    let (hosts, profile) = start(folder.path(), &keychain);
    profile.opt_out().await.expect("goes on");
    assert_eq!(names(&hosts), ["Studio", "Cloud"]);
    hosts.stop_all();
    keychain.0.store(true, Ordering::SeqCst);
    let (hosts, profile) = start(folder.path(), &keychain);
    assert!(profile.token().is_some());
    assert_eq!(hosts.list().iter().map(|row| row["id"].clone()).collect::<Vec<_>>(), [json!("studio"), json!("cloud")]);
    hosts.stop_all();
}
