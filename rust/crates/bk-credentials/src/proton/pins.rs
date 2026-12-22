//! The Proton Pass command-line tool the app installs, by size and hash
//! (`mobile/link-host/proton-pins.mjs`). Updated by `scripts/update-pass-cli.mjs`, never by the
//! running app.

/// The version that is pinned.
pub const VERSION: &str = "2.7.1";

/// One download.
#[derive(Clone, Debug)]
pub struct Pin {
    pub asset: String,
    pub size_bytes: u64,
    pub sha256: String,
    /// For an archive: the files it holds, and the hash of each.
    pub files: Option<Vec<(String, String)>>,
}

fn plain(asset: &str, size_bytes: u64, sha256: &str) -> Pin {
    Pin { asset: asset.into(), size_bytes, sha256: sha256.into(), files: None }
}

/// The pin for a platform and CPU (`darwin-arm64`).
pub fn pin_for(key: &str) -> Option<Pin> {
    Some(match key {
        "darwin-arm64" => plain("pass-cli-macos-aarch64", 39_848_576, "0f5f749372c77f279f92463c56c3dda777fc3157e5f90ef49ade17bca7e46ba3"),
        "darwin-x64" => plain("pass-cli-macos-x86_64", 42_576_608, "ea3a6a133292230008e577ebcdf1a0a604177fd9107fdee287c8ed84ef164cd9"),
        "linux-arm64" => plain("pass-cli-linux-aarch64", 37_544_600, "43616b8c38b44dae702679b376726889a1f9dc767cf86932b29b03d89a93b283"),
        "linux-x64" => plain("pass-cli-linux-x86_64", 54_883_456, "3e9520fe79ab4698e03905c8bf0fff4889b3028975e832a5f801a9c82008b612"),
        "win32-x64" => Pin {
            files: Some(vec![
                ("pass-cli.exe".into(), "a6cfe134e64301da757bddce280bbf167306b194581880f86e5d202ee675463c".into()),
                ("libcrypto-3-x64.dll".into(), "88b1760db84d724cf5bc40be5dcbcd0a835e42c3ed239e397a61f73acabbf4c8".into()),
            ]),
            ..plain("pass-cli-windows-x86_64.zip", 15_899_991, "d803bea784ee55abe6091fd4e493d8c3cfefaef48748b03760be73401fa3838a")
        },
        _ => return None,
    })
}
