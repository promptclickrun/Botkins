//! The pinned programs that run local speech on this computer: `ptts` (Phonon, Gradium, MIT OR
//! Apache-2.0) for reading voices and `sherpa-onnx-offline` (k2-fsa, Apache-2.0, with Microsoft's
//! ONNX Runtime, MIT) for Parakeet. They are staged by the app's build next to it (resources, the
//! terminal's `vendor` folder, the Docker image) after a check against the SHA-256 listed here. No
//! model is bundled, and the sherpa builds are the "no-tts" ones, which leave out eSpeak NG (GPL).
//!
//! Follows desktop/desktop/speech/ptts-bundle.mjs and sherpa-bundle.mjs.

use std::path::{Path, PathBuf};

pub const PTTS_VERSION: &str = "0.8.0";
pub const PTTS_LICENSE: &str = "MIT OR Apache-2.0";
pub const SHERPA_VERSION: &str = "2.0.3";
pub const SHERPA_LICENSE: &str = "Apache-2.0 (sherpa-onnx); MIT (ONNX Runtime)";

/// One archive of a program.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asset {
    /// "darwin-arm64" and the like.
    pub key: &'static str,
    pub file: String,
    pub url: String,
    pub sha256: &'static str,
    pub folder: String,
    pub binary: &'static str,
    /// What is copied next to the binary, as paths inside the archive folder (sherpa only).
    pub files: Vec<String>,
}

/// The release of ptts for each target: (key, target, sha256, format).
const PTTS: [(&str, &str, &str, &str); 5] = [
    ("darwin-arm64", "aarch64-apple-darwin", "2a17eb88fff18b7c76a064dda8044831e239777170928938901025d90ac5527c", "tar.gz"),
    ("darwin-x64", "x86_64-apple-darwin", "03669f8cb657532debd4b676792b74e14e0a9006cfd8184dcf5bb72b7d865c18", "tar.gz"),
    ("linux-arm64", "aarch64-unknown-linux-gnu", "c1d504f7bd6d58e346730da2202e38decdba1dcb5128069dd8cbbd8f21cc0015", "tar.gz"),
    ("linux-x64", "x86_64-unknown-linux-gnu", "a1738a28e3e9c2879de9de7df383d0a080e4f17b95b9eeb332dac5f01af7c209", "tar.gz"),
    ("win32-x64", "x86_64-pc-windows-msvc", "b95e39cedd3888ad3170ae8cd51e10f42752f48520d98849b7783546bc6258df", "zip"),
];

/// The release of sherpa-onnx for each target: (key, name, sha256, libraries, windows).
const SHERPA: [(&str, &str, &str, &[&str], bool); 5] = [
    ("darwin-arm64", "osx-arm64-shared-no-tts", "611aee84500fbc8a1295c05c15afeefa74380602ddc1a212e8a703cfe76981fd", &["lib/libonnxruntime.dylib"], false),
    ("darwin-x64", "osx-x64-shared-no-tts", "d44a9a15dfd318e4db403676056fd89a4984b363dd466a74f130928eb62a325d", &["lib/libonnxruntime.dylib"], false),
    ("linux-arm64", "linux-aarch64-shared-cpu", "c42748225180235bdd4ba10f8c4575b54beb8d5b26a5303bb3051026a0fe4e53", &["lib/libonnxruntime.so"], false),
    ("linux-x64", "linux-x64-shared-no-tts", "c16987540bc90cd10bab271023b2dcfb0864892b5af74cb1c9a9c7f1c4efe3af", &["lib/libonnxruntime.so"], false),
    (
        "win32-x64",
        "win-x64-shared-MT-Release-no-tts",
        "e1536db1fcd1dde829f3cf26dfdbf60909aee6984983f6cd16b03b1352ac43fc",
        &["bin/onnxruntime.dll", "bin/onnxruntime_providers_shared.dll"],
        true,
    ),
];

/// The key of a platform and processor: "macos", "mac" and "darwin" are one, as are "x86_64" and "x64".
fn key_of(platform: &str, arch: &str) -> String {
    let os = match platform {
        "macos" | "mac" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let cpu = match arch {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    format!("{os}-{cpu}")
}

/// The ptts archive for a platform and processor, if there is one.
pub fn ptts_asset(platform: &str, arch: &str) -> Option<Asset> {
    let key = key_of(platform, arch);
    let (key, target, sha256, format) = PTTS.iter().find(|(known, ..)| *known == key)?;
    let base = format!("https://github.com/gradium-ai/xn-ptts/releases/download/v{PTTS_VERSION}");
    let file = format!("ptts-{PTTS_VERSION}-{target}.{format}");
    Some(Asset {
        key,
        url: format!("{base}/{file}"),
        file,
        sha256,
        folder: format!("ptts-{PTTS_VERSION}-{target}"),
        binary: if *format == "zip" { "ptts.exe" } else { "ptts" },
        files: Vec::new(),
    })
}

/// The sherpa-onnx archive for a platform and processor, if there is one.
pub fn sherpa_asset(platform: &str, arch: &str) -> Option<Asset> {
    let key = key_of(platform, arch);
    let (key, name, sha256, libs, windows) = SHERPA.iter().find(|(known, ..)| *known == key)?;
    let base = format!("https://github.com/k2-fsa/sherpa-onnx/releases/download/v{SHERPA_VERSION}");
    let file = format!("sherpa-onnx-v{SHERPA_VERSION}-{name}.tar.bz2");
    let binary = if *windows { "sherpa-onnx-offline.exe" } else { "sherpa-onnx-offline" };
    let mut files = vec![format!("bin/{binary}")];
    files.extend(libs.iter().map(|lib| (*lib).to_owned()));
    Some(Asset { key, url: format!("{base}/{file}"), file, sha256, folder: format!("sherpa-onnx-v{SHERPA_VERSION}-{name}"), binary, files })
}

/// Where to look for a staged program.
#[derive(Clone, Debug, Default)]
pub struct Places {
    /// "darwin", "linux" or "win32".
    pub platform: String,
    /// "arm64" or "x64".
    pub arch: String,
    /// The path the person or the build named in `BOTKINS_PTTS_BIN` / `BOTKINS_SHERPA_BIN`.
    pub named: Option<PathBuf>,
    /// The app's resources folder.
    pub resources: Option<PathBuf>,
    /// The folder of the app's package (`vendor` and `build` are in it).
    pub root: PathBuf,
}

impl Places {
    /// This computer, with the folders given.
    pub fn here(named: Option<PathBuf>, resources: Option<PathBuf>, root: PathBuf) -> Self {
        Self { platform: bk_core::platform().to_owned(), arch: std::env::consts::ARCH.to_owned(), named, resources, root }
    }
}

fn find(asset: Option<Asset>, places: &Places, folder: &str) -> Option<PathBuf> {
    if let Some(named) = &places.named {
        return named.exists().then(|| named.clone());
    }
    let asset = asset?;
    let candidates: Vec<PathBuf> = places
        .resources
        .iter()
        .map(|resources| resources.join(folder).join(asset.binary))
        .chain([places.root.join("vendor").join(folder).join(asset.binary), places.root.join("build").join(folder).join(asset.key).join(asset.binary)])
        .collect();
    candidates.into_iter().find(|path| Path::new(path).exists())
}

/// Where the staged ptts binary is: the app's resources, the terminal's vendor folder, or a dev build.
pub fn resolve_ptts(places: &Places) -> Option<PathBuf> {
    find(ptts_asset(&places.platform, &places.arch), places, "ptts")
}

/// Where the staged sherpa-onnx program is.
pub fn resolve_sherpa(places: &Places) -> Option<PathBuf> {
    find(sherpa_asset(&places.platform, &places.arch), places, "sherpa")
}
