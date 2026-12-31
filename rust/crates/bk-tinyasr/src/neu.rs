// Official CPU revision 63e0677cc343cc022d7ed74c61530c768868de39.
// No network manifest. Runtime code and presets ship separately in the native app.
use crate::pack;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::Path,
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
};
const ORIGIN: &str = "https://github.com/promptclickrun/bighelp/releases/download/neutts-mini-1-63e0677-v1";
const ENCODER: &str = "neutts-voice-encoder-q8_0.gguf";
type Files = BTreeMap<String, (u64, String)>;
static PINS: LazyLock<Files> = LazyLock::new(|| serde_json::from_str(include_str!("neu-assets.json")).unwrap());
pub static RECEIVED: AtomicU64 = AtomicU64::new(0);
fn selected(msg: &Value) -> Files {
    PINS.iter()
        .filter(|(name, _)| (name.as_str() != ENCODER || msg["encoder"] == true) && (!name.starts_with("japanese/") || msg["japanese"] == true))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}
pub fn info(msg: &Value) -> Value {
    let bytes: u64 = selected(msg).values().map(|(n, _)| n).sum();
    json!({"bytes":bytes})
}
pub fn download(root: &Path, msg: &Value, id: u64) -> Result<()> {
    ensure!(PINS.len() == 19 && id > 0);
    RECEIVED.store(0, Ordering::Relaxed);
    fs::create_dir_all(root)?;
    let target = root.with_file_name("NeuTTS");
    let result = install(
        &target,
        &selected(msg),
        || pack::ensure_active(id),
        |name| {
            let asset = name.replace('/', "-");
            Ok(Box::new(pack::fetch(&format!("{ORIGIN}/{asset}"))?.into_body().into_reader()) as Box<dyn Read>)
        },
        |bytes| {
            RECEIVED.store(bytes, Ordering::Relaxed);
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            fs::write(root.join("voice-progress"), bytes.to_string())?;
            Ok(())
        },
    );
    let _ = fs::remove_file(root.join("voice-progress"));
    result
}
fn install(
    root: &Path,
    files: &Files,
    active: impl Fn() -> Result<()>,
    open: impl Fn(&str) -> Result<Box<dyn Read>>,
    progress: impl Fn(u64) -> Result<()>,
) -> Result<()> {
    let stage = root.join("voice-stage");
    let model = root.join("model");
    let old = root.join("voice-backup");
    fs::create_dir_all(root)?;
    if old.exists() {
        if model.exists() {
            fs::remove_dir_all(&old)?;
        } else {
            fs::rename(&old, &model)?;
        }
    }
    if stage.exists() {
        fs::remove_dir_all(&stage)?;
    }
    fs::create_dir_all(stage.join("japanese"))?;
    let result = (|| -> Result<()> {
        let mut total = 0;
        for (name, (len, pin)) in files {
            let leaf = name.strip_prefix("japanese/").unwrap_or(name);
            ensure!(!leaf.is_empty() && !leaf.starts_with('.') && leaf.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)));
            active()?;
            ensure!(*len > 0 && *len <= 128 << 20 && total + len <= 260 << 20);
            let mut input = open(name)?.take(len + 1);
            let mut output = fs::File::create_new(stage.join(name))?;
            let mut hash = Sha256::new();
            let mut bytes = 0;
            let mut buf = [0; 65536];
            loop {
                active()?;
                let count = input.read(&mut buf)?;
                if count == 0 {
                    break;
                }
                bytes += count as u64;
                ensure!(bytes <= *len);
                hash.update(&buf[..count]);
                output.write_all(&buf[..count])?;
                if bytes % 1048576 < count as u64 {
                    progress(total + bytes)?;
                }
            }
            ensure!(bytes == *len && hash.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>() == *pin);
            output.sync_all()?;
            total += bytes;
            progress(total)?;
        }
        fs::write(stage.join("verified.json"), serde_json::to_vec(files)?)?;
        active()?;
        if model.exists() {
            fs::rename(&model, &old)?;
        }
        if let Err(error) = fs::rename(&stage, &model) {
            if old.exists() {
                fs::rename(&old, &model)?;
            }
            return Err(error.into());
        }
        let _ = fs::remove_dir_all(&old);
        Ok(())
    })();
    let _ = fs::remove_dir_all(stage);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, io::Cursor};
    #[test]
    fn optional_files() {
        for (encoder, japanese, count) in [(false, false, 9), (false, true, 18), (true, false, 10), (true, true, 19)] {
            let files = selected(&json!({"encoder":encoder,"japanese":japanese}));
            assert_eq!(files.len(), count);
            assert!(files.contains_key("LICENSE") && files.contains_key("NeuTerms.txt"));
            assert_eq!(files.contains_key(ENCODER), encoder);
            assert_eq!(files.contains_key("japanese/COPYING"), japanese);
        }
    }
    #[test]
    fn rejected_downloads_preserve_installed_model_and_allow_retry() {
        let root = std::env::temp_dir().join(format!("bk-neu-{}", std::process::id()));
        let model = root.join("model/data");
        fs::create_dir_all(root.join("model")).unwrap();
        fs::write(&model, b"previous").unwrap();
        let pins = Files::from([("data".into(), (4, Sha256::digest(b"good").iter().map(|b| format!("{b:02x}")).collect::<String>()))]);
        for data in ["bad!", "goo", "good!", "good"] {
            let cancel = Cell::new(false);
            let value = install(
                &root,
                &pins,
                || {
                    ensure!(!cancel.get());
                    Ok(())
                },
                |_| Ok(Box::new(Cursor::new(data))),
                |_| {
                    cancel.set(true);
                    Ok(())
                },
            );
            assert!(value.is_err());
            assert_eq!(fs::read(&model).unwrap(), b"previous");
            assert!(!root.join("voice-stage").exists());
        }
        install(&root, &pins, || Ok(()), |_| Ok(Box::new(Cursor::new("good"))), |_| Ok(())).unwrap();
        assert_eq!(fs::read(model).unwrap(), b"good");
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    #[ignore = "downloads the public shared CPU pack to an isolated test directory"]
    fn release_download() {
        let dir = std::env::var_os("BOTKINS_VOICE_TEST_DIR").unwrap();
        let root = Path::new(&dir).join("TinyASR");
        assert!(!root.exists() && !root.with_file_name("NeuTTS").exists());
        download(&root, &json!({"encoder":true,"japanese":true}), 1).unwrap();
        assert_eq!(RECEIVED.load(Ordering::Relaxed), 235134578);
    }
}
