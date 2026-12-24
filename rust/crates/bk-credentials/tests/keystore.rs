//! The host key store, as `desktop/test/keystore.test.mjs` tests it: where the host key comes from,
//! what it wraps, and that the vault keeps its key under it. `/usr/bin/security` is played by a
//! keychain in memory; the real one is never asked.

use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::{Arc, Mutex},
};

use bk_credentials::{
    keystore::{CREDENTIAL, KEYCHAIN_SERVICE, KeyStore, OpenOptions, Sealer, Security, SecurityAnswer, key_from, keychain_account, open_key_store},
    secret::{Key, Secret},
    vault::Vault,
};

/// A stand-in for `/usr/bin/security`: a keychain in memory.
/// One call to the keychain tool: its arguments, and what it was given on standard input.
type Call = (Vec<String>, String);

#[derive(Clone, Default)]
struct FakeKeychain {
    locked: bool,
    items: Arc<Mutex<HashMap<String, String>>>,
    calls: Arc<Mutex<Vec<Call>>>,
}

impl Security for FakeKeychain {
    async fn run(&self, args: &[String], input: &str) -> SecurityAnswer {
        self.calls.lock().expect("lock").push((args.to_vec(), input.to_owned()));
        let answer = |ok: bool, code: &str, out: &str| SecurityAnswer { ok, code: code.to_owned(), out: Secret::new(out) };
        if self.locked {
            return answer(false, "36", "");
        }
        if args[0] == "find-generic-password" {
            let at = |flag: &str| args[args.iter().position(|arg| arg == flag).expect("a flag") + 1].clone();
            let key = format!("{}/{}", at("-s"), at("-a"));
            return match self.items.lock().expect("lock").get(&key) {
                Some(secret) => answer(true, "", &format!("{secret}\n")),
                None => answer(false, "44", ""),
            };
        }
        if args[0] == "-i" {
            let pattern = regex::Regex::new(r#"-s "([^"]+)" -a "([^"]+)" -D "([^"]+)" -w "([^"]+)""#).expect("a pattern");
            let found = pattern.captures(input).expect("an add command");
            self.items.lock().expect("lock").insert(format!("{}/{}", &found[1], &found[2]), found[4].to_owned());
            return answer(true, "", "");
        }
        answer(false, "1", "")
    }
}

fn temp() -> tempfile::TempDir {
    tempfile::tempdir().expect("a temporary folder")
}

fn options(data_dir: &Path, platform: &str) -> OpenOptions {
    OpenOptions { data_dir: data_dir.to_path_buf(), source: "auto".into(), key_file: None, env: BTreeMap::new(), platform: platform.into() }
}

#[cfg(unix)]
fn mode(file: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(file).expect("exists").permissions().mode() & 0o777
}

fn random_key() -> [u8; 32] {
    bk_base::random_bytes::<32>()
}

fn base64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn text(secret: Option<Secret>) -> Option<String> {
    secret.map(|secret| secret.expose().to_owned())
}

#[test]
fn a_host_key_is_32_bytes_as_they_are_in_base64_or_in_hex() {
    let key = random_key();
    let same = |found: Option<Key>| found.map(|key| *key.bytes());
    assert_eq!(same(key_from(&key)), Some(key));
    assert_eq!(same(key_from(format!("{}\n", base64(&key)).as_bytes())), Some(key));
    let hex: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
    assert_eq!(same(key_from(hex.as_bytes())), Some(key));
    for bad in [&b""[..], b"short", &random_key()[..31], base64(&[7u8; 33]).as_bytes()] {
        assert!(key_from(bad).is_none());
    }
}

#[test]
fn what_is_wrapped_opens_only_with_the_same_key_whole() {
    let seal = Sealer::new(Key::new(random_key()));
    let wrapped = seal.wrap("the vault's key").expect("wraps");
    assert!(wrapped.starts_with("bk1."));
    assert_ne!(seal.wrap("the vault's key").expect("wraps"), wrapped, "each wrapping has its own nonce");
    assert_eq!(text(seal.unwrap(&wrapped)), Some("the vault's key".to_owned()));
    assert!(Sealer::new(Key::new(random_key())).unwrap(&wrapped).is_none());
    use base64::Engine;
    let mut bytes = base64::engine::general_purpose::STANDARD.decode(&wrapped[4..]).expect("base64");
    *bytes.last_mut().expect("bytes") ^= 1;
    assert!(seal.unwrap(&format!("bk1.{}", base64(&bytes))).is_none());
    for bad in ["", "bk1.", "bk1.AAAA", "plain"] {
        assert!(seal.unwrap(bad).is_none());
    }
}

#[tokio::test]
async fn a_plain_serve_keeps_its_key_in_a_file_only_its_user_reads_and_finds_it_again() {
    let root = temp();
    let data = root.path().join("data");
    let first = open_key_store(&options(&data, "linux"), &FakeKeychain::default()).await.expect("opens");
    assert_eq!(first.source, "file");
    assert_eq!(first.location, format!("key file {}", data.join("host.key").display()));
    #[cfg(unix)]
    assert_eq!(mode(&data.join("host.key")), 0o600);
    #[cfg(unix)]
    assert_eq!(mode(&data.join("keystore.json")), 0o600);
    let wrapped = first.wrap("secret").expect("wraps");
    let again = open_key_store(&options(&data, "linux"), &FakeKeychain::default()).await.expect("opens");
    assert_eq!(text(again.unwrap(&wrapped)), Some("secret".to_owned()));
    // A key file named on purpose is used where it is, and may sit outside the data folder.
    let other_root = temp();
    let elsewhere = other_root.path().join("etc/host.key");
    let mut named = options(&other_root.path().join("data"), "darwin");
    named.env.insert("BOTKINS_KEY_FILE".into(), elsewhere.display().to_string());
    let other = open_key_store(&named, &FakeKeychain::default()).await.expect("opens");
    assert_eq!(other.source, "file");
    assert!(elsewhere.exists());
    assert!(other.unwrap(&wrapped).is_none());
}

#[tokio::test]
async fn a_key_that_is_not_the_folders_own_is_refused_in_one_sentence_and_never_replaced() {
    let root = temp();
    let data = root.path().join("data");
    let security = FakeKeychain::default();
    open_key_store(&options(&data, "linux"), &security).await.expect("opens");
    let file = data.join("host.key");
    let original = std::fs::read_to_string(&file).expect("reads");
    std::fs::write(&file, format!("{}\n", base64(&random_key()))).expect("writes");
    let error = open_key_store(&options(&data, "linux"), &security).await.expect_err("refused");
    assert!(error.message().contains("is not the one this data folder's secrets were wrapped with"), "{}", error.message());
    std::fs::remove_file(&file).expect("removes");
    let error = open_key_store(&options(&data, "linux"), &security).await.expect_err("refused");
    assert!(error.message().starts_with("The key file ") && error.message().contains(" is missing"), "{}", error.message());
    assert!(!file.exists(), "a missing key is never made anew over wrapped secrets");
    std::fs::write(&file, "not a key\n").expect("writes");
    let error = open_key_store(&options(&data, "linux"), &security).await.expect_err("refused");
    assert!(error.message().contains("doesn't hold a 32-byte key"), "{}", error.message());
    std::fs::write(&file, original).expect("writes");
    assert_eq!(open_key_store(&options(&data, "linux"), &security).await.expect("opens").source, "file");
    let mut tpm = options(&data, "linux");
    tpm.source = "tpm".into();
    assert!(open_key_store(&tpm, &security).await.expect_err("refused").message().starts_with("A key source is one of"));
}

#[tokio::test]
async fn under_systemd_the_key_is_the_units_credential_and_is_never_written_to_the_data_folder() {
    let root = temp();
    let data = root.path().join("data");
    let credentials = root.path().join("credentials");
    std::fs::create_dir(&credentials).expect("makes the folder");
    let key = random_key();
    std::fs::write(credentials.join(CREDENTIAL), format!("{}\n", base64(&key))).expect("writes");
    let mut under_unit = options(&data, "linux");
    under_unit.env.insert("CREDENTIALS_DIRECTORY".into(), credentials.display().to_string());
    let security = FakeKeychain::default();
    let store = open_key_store(&under_unit, &security).await.expect("opens");
    assert_eq!((store.source.as_str(), store.location.as_str()), ("systemd", "systemd credential"));
    assert!(!data.join("host.key").exists());
    let seal = Sealer::new(Key::new(key));
    assert_eq!(text(seal.unwrap(&store.wrap("secret").expect("wraps"))), Some("secret".to_owned()));
    assert!(!std::fs::read_to_string(data.join("keystore.json")).expect("reads").contains(&base64(&key)[..20]));
    // Started by hand, outside the unit: the folder's key is not there, and no other key takes its place.
    let error = open_key_store(&options(&data, "linux"), &security).await.expect_err("refused");
    assert!(error.message().starts_with("The service's unit didn't hand over the host key"), "{}", error.message());
    assert!(!data.join("host.key").exists());
    // A credential of raw bytes works too.
    std::fs::remove_file(credentials.join(CREDENTIAL)).expect("removes");
    std::fs::write(credentials.join(CREDENTIAL), key).expect("writes");
    let again = open_key_store(&under_unit, &security).await.expect("opens");
    assert_eq!(text(again.unwrap(&store.wrap("again").expect("wraps"))), Some("again".to_owned()));
}

#[tokio::test]
async fn on_macos_the_key_is_a_keychain_entry_of_the_folders_own_written_without_a_process_list() {
    let root = temp();
    let data = root.path().join("data");
    let keychain = FakeKeychain::default();
    let store = open_key_store(&options(&data, "darwin"), &keychain).await.expect("opens");
    assert_eq!(store.source, "keychain");
    assert!(store.location.contains("macOS keychain"));
    let account = keychain_account(&data);
    assert!(regex::Regex::new(r"^host-key-[0-9a-f]{16}$").expect("a pattern").is_match(&account));
    let secret = keychain.items.lock().expect("lock").get(&format!("{KEYCHAIN_SERVICE}/{account}")).cloned().expect("an entry");
    assert!(key_from(secret.as_bytes()).is_some());
    for (args, _) in keychain.calls.lock().expect("lock").iter() {
        assert!(!args.join(" ").contains(&secret), "the key is never an argument");
    }
    assert!(!data.join("host.key").exists());
    let wrapped = store.wrap("secret").expect("wraps");
    let again = open_key_store(&options(&data, "darwin"), &keychain).await.expect("opens");
    assert_eq!(text(again.unwrap(&wrapped)), Some("secret".to_owned()));
    // Another data folder has another entry.
    assert_ne!(keychain_account(&temp().path().join("data")), account);
    // The entry is gone, or the keychain is locked: said so, and no new key is made over the wrapped secrets.
    keychain.items.lock().expect("lock").clear();
    let error = open_key_store(&options(&data, "darwin"), &keychain).await.expect_err("refused");
    assert!(error.message().starts_with("The host key is missing from the keychain"), "{}", error.message());
    assert!(keychain.items.lock().expect("lock").is_empty());
    let locked = FakeKeychain { locked: true, ..FakeKeychain::default() };
    let error = open_key_store(&options(&temp().path().join("data"), "darwin"), &locked).await.expect_err("refused");
    assert!(error.message().starts_with("The keychain didn't answer"), "{}", error.message());
    let mut on_linux = options(&temp().path().join("data"), "linux");
    on_linux.source = "keychain".into();
    assert_eq!(open_key_store(&on_linux, &keychain).await.expect_err("refused").message(), "The keychain is a macOS key source.");
}

#[tokio::test]
async fn the_vault_keeps_its_key_under_the_host_key_and_stays_shut_without_it() {
    let root = temp();
    let data = root.path().join("data");
    let mut opts = options(&data, "linux");
    opts.key_file = Some(root.path().join("etc/host.key"));
    let keys = Arc::new(open_key_store(&opts, &FakeKeychain::default()).await.expect("opens"));
    let reference = {
        let mut vault = Vault::new(&data, Some(keys.clone())).expect("opens");
        vault.put("sk-live-1234567890", &bk_base::json!({ "label": "Key", "kind": "secret", "owner": "test" }), None).expect("puts")
    };
    let file = std::fs::read_to_string(data.join("vault.json")).expect("reads");
    let saved: serde_json::Value = serde_json::from_str(&file).expect("JSON");
    assert_eq!(saved["key"]["by"], "os");
    assert!(saved["key"]["data"].as_str().is_some_and(|data| data.starts_with("bk1.")));
    assert!(!data.join("vault.key").exists());
    assert!(!file.contains("sk-live-1234567890") && !std::fs::read_to_string(data.join("keystore.json")).expect("reads").contains("sk-live-1234567890"));
    // The same key opens it again.
    let reopened = Vault::new(&data, Some(keys)).expect("opens");
    assert_eq!(text(reopened.get(&reference)), Some("sk-live-1234567890".to_owned()));
    // A copy of the data folder alone, on another computer: nothing opens, and nothing is overwritten.
    let stolen: Arc<dyn KeyStore> = Arc::new(Sealer::new(Key::new(random_key())));
    let copy = Vault::new(&data, Some(stolen)).expect("opens");
    assert!(copy.locked());
    assert!(copy.get(&reference).is_none());
    assert_eq!(std::fs::read_to_string(data.join("vault.json")).expect("reads"), file);
}
