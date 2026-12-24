//! Where a credential attached to a workflow step may be sent (`desktop/desktop/workflow-credential-
//! destinations.mjs`: `credentialDestinationAllowed`). `bk-workflows` holds the same rule for the
//! attachments themselves; it is repeated here so the secure inputs do not depend on that crate.

use url::Url;

/// Whether `target` (a full URL) is allowed by one of the step's destinations. A bare host allows
/// that exact host on the default HTTPS port; a prefix allows its own origin and a path that is the
/// prefix or under it. A list with nothing in it allows nothing.
pub fn credential_destination_allowed(target: &str, destinations: &[String]) -> bool {
    let Ok(url) = Url::parse(target) else { return false };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let host = url.host_str().unwrap_or_default().to_lowercase();
    for entry in destinations.iter().filter(|entry| !entry.is_empty()) {
        if !entry.starts_with("https://") {
            if host == *entry && url.port().is_none() {
                return true;
            }
            continue;
        }
        let Ok(pin) = Url::parse(entry) else { continue };
        if pin.origin() != url.origin() {
            continue;
        }
        let prefix = pin.path();
        if prefix == "/" || url.path() == prefix {
            return true;
        }
        let base = if prefix.ends_with('/') { prefix.to_owned() } else { format!("{prefix}/") };
        if url.path().starts_with(&base) {
            return true;
        }
    }
    false
}
