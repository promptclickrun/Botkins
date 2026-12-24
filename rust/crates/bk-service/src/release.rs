//! Getting a release and checking what was got. Follows `download` and `verify` of
//! `update-install.mjs` and `verifyRelease` of `linux-service/botkins-update-helper.mjs`.
//!
//! What is installed is only ever a file whose checksum is in `SHA256SUMS`, and `SHA256SUMS` only
//! counts when it carries a good signature from the Botkins release key, whose fingerprint is
//! written here. An unsigned release, or one signed by another key, is never installed.

use std::path::Path;

use bk_base::{Error, Result};
use bk_care::web::{certificate_failure, trusting};
use sha2::{Digest, Sha256};

use crate::{fsx, install::BoxFuture};

/// The project's own releases: the one address an update is taken from.
pub const RELEASES: &str = "https://github.com/promptclickrun/Botkins/releases/download/";
/// The fingerprint of the Botkins release key.
pub const FINGERPRINT: &str = "366DD24D230E9F6BAE3EDE0AEB0AB1B21A7BAA7E";

/// Downloads one address into one file.
pub trait Fetch: Send + Sync {
    /// Gets `url` into `file` (new, readable by this user alone) when the answer is a success, and
    /// answers its HTTP status; nothing is written for any other. An error is why nothing came.
    fn get<'a>(&'a self, url: &'a str, file: &'a Path) -> BoxFuture<'a, std::result::Result<u16, String>>;
}

/// The network: redirects are followed, a file may take five minutes.
pub struct Http {
    client: reqwest::Client,
}

impl Http {
    pub fn new(user_agent: &str) -> Self {
        let client = trusting(reqwest::Client::builder()).user_agent(user_agent).timeout(std::time::Duration::from_secs(300)).build().unwrap_or_default();
        Self { client }
    }
}

impl Fetch for Http {
    fn get<'a>(&'a self, url: &'a str, file: &'a Path) -> BoxFuture<'a, std::result::Result<u16, String>> {
        Box::pin(async move {
            use tokio::io::AsyncWriteExt;
            let mut response =
                self.client.get(url).send().await.map_err(|error| certificate_failure(&error).map_or_else(|| error.to_string(), str::to_owned))?;
            let status = response.status().as_u16();
            if !response.status().is_success() {
                return Ok(status);
            }
            let mut out = tokio::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(file).await.map_err(|error| error.to_string())?;
            while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
                out.write_all(&chunk).await.map_err(|error| error.to_string())?;
            }
            out.flush().await.map_err(|error| error.to_string())?;
            Ok(status)
        })
    }
}

/// Downloads a release's tarball and its signed checksums into `dir`. The address is built from the
/// fixed `base` and the version alone: nothing a chat, a setting or the environment says names it.
pub async fn download(fetch: &dyn Fetch, version: &str, name: &str, dir: &Path, base: &str) -> Result<()> {
    for file in [name, "SHA256SUMS", "SHA256SUMS.asc"] {
        let url = format!("{base}v{version}/{file}");
        match fetch.get(&url, &dir.join(file)).await {
            Ok(status) if (200..300).contains(&status) => {}
            Ok(status) => return Err(Error::new(format!("The release file {file} couldn't be downloaded (HTTP {status})."))),
            Err(why) => return Err(Error::new(format!("The release file {file} couldn't be downloaded ({why})."))),
        }
    }
    Ok(())
}

/// Checks a tarball against the signed checksums.
pub trait Verify: Send + Sync {
    /// Fails unless `dir/SHA256SUMS` has a good signature (`SHA256SUMS.asc`) from the key in
    /// `keyring`, and lists `name` once with the checksum of the file `dir/name`.
    fn check<'a>(&'a self, dir: &'a Path, name: &'a str, keyring: &'a Path) -> BoxFuture<'a, Result<()>>;
}

/// The check with `gpgv`, as the JavaScript does it, against one fingerprint.
pub struct Gpgv {
    pub fingerprint: String,
    pub runner: Box<dyn crate::tools::Runner>,
}

impl Gpgv {
    /// With the Botkins release key.
    pub fn release() -> Self {
        Self { fingerprint: FINGERPRINT.into(), runner: Box::new(crate::tools::System) }
    }
}

impl Verify for Gpgv {
    fn check<'a>(&'a self, dir: &'a Path, name: &'a str, keyring: &'a Path) -> BoxFuture<'a, Result<()>> {
        Box::pin(verify_release(self.runner.as_ref(), dir, name, keyring, &self.fingerprint))
    }
}

/// Checks the tarball in `dir` against the signed checksums, with the release key that came with
/// the installed copy. Fails unless the signature is the Botkins release key's and the checksum matches.
pub async fn verify(dir: &Path, name: &str, key_file: &Path, verifier: &dyn Verify) -> Result<()> {
    verify_with(&crate::tools::System, dir, name, key_file, verifier).await
}

/// [`verify`] with the tool that turns the key into a keyring given.
pub async fn verify_with(runner: &dyn crate::tools::Runner, dir: &Path, name: &str, key_file: &Path, verifier: &dyn Verify) -> Result<()> {
    let keyring = dir.join("release.gpg");
    let args: Vec<String> =
        ["--batch", "--yes", "--homedir", &dir.to_string_lossy(), "--dearmor", "--output", &keyring.to_string_lossy(), &key_file.to_string_lossy()]
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect();
    let made = runner.run("gpg", &args, None).await;
    if made.code != 0 {
        return Err(Error::new(if made.code == 127 {
            "GnuPG is needed to check a release's signature, and it isn't installed. Install it (Debian and Ubuntu: `apt-get install gnupg`), then update again."
        } else {
            "The release key couldn't be read, so the release can't be checked."
        }));
    }
    verifier.check(dir, name, &keyring).await
}

/// The check of the signature of `SHA256SUMS` by `fingerprint`, and of the tarball by the sum in it.
pub async fn verify_release(runner: &dyn crate::tools::Runner, dir: &Path, name: &str, keyring: &Path, fingerprint: &str) -> Result<()> {
    let sums = dir.join("SHA256SUMS");
    let (sums_text, asc) = (sums.to_string_lossy().into_owned(), format!("{}.asc", sums.display()));
    let args: Vec<String> = ["--homedir", &dir.to_string_lossy(), "--status-fd=1", "--keyring", &keyring.to_string_lossy(), &asc, &sums_text]
        .iter()
        .map(|arg| (*arg).to_owned())
        .collect();
    let status = runner.run("gpgv", &args, None).await;
    if status.code == 127 {
        return Err(Error::new("spawnSync gpgv ENOENT"));
    }
    if status.code != 0 {
        let stderr = if status.stderr.is_empty() { String::new() } else { format!("\n{}", status.stderr) };
        return Err(Error::new(format!("Command failed: gpgv {}{stderr}", args.join(" "))));
    }
    let wanted = format!("[GNUPG:] VALIDSIG {fingerprint}");
    if !status.stdout.split('\n').any(|line| line.split(' ').take(3).collect::<Vec<_>>().join(" ") == wanted) {
        return Err(Error::new("Unknown Botkins release signing key."));
    }
    let listed = std::fs::read_to_string(&sums).map_err(|error| Error::new(error.to_string()))?;
    let matches: Vec<&str> = listed.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).filter_map(|line| sum_of(line, name)).collect();
    let mut hash = Sha256::new();
    let mut file = std::fs::File::open(dir.join(name)).map_err(|error| Error::new(error.to_string()))?;
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let read = std::io::Read::read(&mut file, &mut chunk).map_err(|error| Error::new(error.to_string()))?;
        if read == 0 {
            break;
        }
        hash.update(&chunk[..read]);
    }
    if matches.len() != 1 || matches[0] != fsx::hex(&hash.finalize()) {
        return Err(Error::new("The archive does not match its signed checksum."));
    }
    Ok(())
}

/// The checksum on a line `<64 hex digits>  <name>` for this name.
fn sum_of<'a>(line: &'a str, name: &str) -> Option<&'a str> {
    let (sum, rest) = (line.get(..64)?, line.get(64..)?);
    let file = rest.strip_prefix("  ")?;
    let plain = sum.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    (plain && !file.is_empty() && !file.contains(['\r', '\u{2028}', '\u{2029}']) && file == name).then_some(sum)
}
