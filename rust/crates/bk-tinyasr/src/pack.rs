use anyhow::{Result, ensure};
use flate2::read::GzDecoder;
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
    time::Duration,
};

const VERSION: &str = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84";
pub const VAD: &str = "silero_vad.onnx.gz";
pub static CANCEL: AtomicU64 = AtomicU64::new(0);
static FILES: LazyLock<BTreeMap<String, (u64, String)>> = LazyLock::new(|| serde_json::from_str(include_str!("packs.json")).unwrap());

static LANGUAGES: LazyLock<BTreeMap<String, String>> = LazyLock::new(|| serde_json::from_str(include_str!("languages.json")).unwrap());

pub fn model(lang: &str) -> Result<&'static str> {
    // Keep the short Chinese code used by existing preferences and voice imports.
    let key = if lang == "zh" { "zh-Hans" } else { lang };
    LANGUAGES.get(key).map(String::as_str).ok_or_else(|| anyhow::anyhow!("Unsupported language"))
}

fn verify(bytes: &[u8], name: &str) -> Result<()> {
    let (size, hash) = &FILES[name];
    ensure!(bytes.len() as u64 == *size && Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect::<String>() == *hash, "Damaged pack");
    Ok(())
}

pub fn load(root: &Path, name: &str) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    fs::File::open(root.join(name))?.take(FILES[name].0 + 1).read_to_end(&mut bytes)?;
    verify(&bytes, name)?;
    let mut data = Vec::new();
    GzDecoder::new(&bytes[..]).take(96 << 20).read_to_end(&mut data)?;
    ensure!(data.len() < 96 << 20);
    Ok(data)
}

pub fn remove(root: &Path) -> Result<()> {
    for name in FILES.keys().map(String::as_str).chain(["pending"]) {
        match fs::remove_file(root.join(name)) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            result => result?,
        }
    }
    Ok(())
}

// One recognition pack plus shared VAD. Never evict an existing language silently.
pub fn install(root: &Path, model: &str, id: u64) -> Result<()> {
    fs::create_dir_all(root)?;
    ensure!(!FILES.keys().any(|key| key != model && key != VAD && root.join(key).exists()), "Remove the previous pack first");
    let tmp = root.join("pending");
    let _ = fs::remove_file(&tmp);
    let outcome = (|| -> Result<()> {
        for name in [VAD, model] {
            if load(root, name).is_ok() {
                continue;
            }
            let path = root.join(name);
            let _ = fs::remove_file(&path);
            let active = || ensure_active(id);
            active()?;
            let url = format!("https://raw.githubusercontent.com/dkaraush/tinyasr/{VERSION}/models/{name}");
            let mut response = fetch(&url)?;
            let mut source = response.body_mut().as_reader().take(FILES[name].0 + 1);
            let mut bytes = Vec::new();
            let mut buf = [0; 32768];
            loop {
                active()?;
                let n = source.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&buf[..n]);
            }
            verify(&bytes, name)?;
            let mut file = fs::File::create_new(&tmp)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            active()?;
            fs::rename(&tmp, path)?;
        }
        Ok(())
    })();
    let _ = fs::remove_file(tmp);
    outcome
}
pub fn fetch(url: &str) -> Result<ureq::http::Response<ureq::Body>> {
    #[allow(deprecated)] // The host uses ring on all platforms.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let config = ureq::get(url).config();
    #[cfg(target_os = "linux")]
    let config = {
        use ureq::tls::{Certificate, RootCerts, TlsConfig};
        let roots = rustls_native_certs::load_native_certs();
        if roots.certs.is_empty() {
            config
        } else {
            let certs = roots.certs.iter().map(|v| Certificate::from_der(v).to_owned());
            config.tls_config(TlsConfig::builder().root_certs(RootCerts::from(certs)).build())
        }
    };
    // ureq's body timeout is cumulative, even while bytes are arriving. Bound
    // the wait for headers separately and keep one deadline through redirects and EOF.
    let response =
        config.https_only(true).timeout_global(Some(Duration::from_secs(150))).timeout_recv_response(Some(Duration::from_secs(30))).build().call()?;
    Ok(response)
}

pub fn ensure_active(id: u64) -> Result<()> {
    ensure!(CANCEL.load(Ordering::Relaxed) != id, "Cancelled");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn catalog() {
        assert_eq!(LANGUAGES.len(), 94);
        assert!(LANGUAGES.values().all(|file| FILES.contains_key(file)));
        assert_eq!(model("zh").unwrap(), model("zh-Hant").unwrap());
        assert_eq!(model("ar-Levantine").unwrap(), "ar.tzf.gz");
        assert_eq!(model("fa").unwrap(), "fa.tzf.gz");
    }

    #[test]
    #[ignore = "Requires an existing upstream model checkout. Never downloads."]
    fn cached_languages() {
        let dir = std::path::PathBuf::from(std::env::var_os("TINYASR_MODELS").unwrap());
        let vad = load(&dir, VAD).unwrap();
        for name in FILES.keys().filter(|name| name.ends_with(".tzf.gz")) {
            let asr = load(&dir, name).unwrap();
            let models = tinyasr::Models::load(tinyasr::Files { asr: &asr, vad: &vad }).unwrap();
            for (lang, _) in LANGUAGES.iter().filter(|(_, pack)| *pack == name) {
                assert!(tinyasr::Session::new(&models, lang, Default::default()).is_ok(), "{name}: {lang} {:?}", models.langs());
            }
        }
    }

    #[test]
    #[ignore = "Downloads the pinned public English pack and deliberately takes over 15 seconds"]
    fn slow_public_body() -> Result<()> {
        let name = model("en")?;
        let url = format!("https://raw.githubusercontent.com/dkaraush/tinyasr/{VERSION}/models/{name}");
        let mut body = fetch(&url)?.into_body().into_reader().take(FILES[name].0 + 1);
        let mut bytes = vec![0];
        body.read_exact(&mut bytes)?;
        // Force network reads after the previous cumulative body timeout.
        std::thread::sleep(Duration::from_secs(16));
        body.read_to_end(&mut bytes)?;
        verify(&bytes, name)
    }

    #[test]
    fn paths_and_digests() {
        assert!(model("../en").is_err());
        assert_eq!(model("es").unwrap(), model("en").unwrap());
        assert!(verify(&[0; 100], VAD).is_err());
        assert!(verify(&vec![1; FILES[VAD].0 as usize], VAD).is_err());
        assert!(FILES.values().all(|(size, hash)| *size < 40 << 20 && hash.len() == 64));
    }
}
