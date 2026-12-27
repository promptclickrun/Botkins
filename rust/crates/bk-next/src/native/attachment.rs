//! Only the workspace-provided attachment list may name files. Never open
//! a model-supplied URL. Text attachments keep their ordinary path references.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{io::Read, path::Path};

const MAX_IMAGE: u64 = 20 * 1024 * 1024;
fn image(path: &Path) -> Outcome<Value> {
    let failed = || Failure::new("An attached image could not be read. Reattach it and try again.");
    if !path.is_absolute() || !path.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() <= MAX_IMAGE) {
        return Err(failed());
    }
    let mut open = std::fs::OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY);
    }
    let file = open.open(path).map_err(|_| failed())?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(failed());
    }
    let mut bytes = Vec::new();
    file.take(MAX_IMAGE + 1).read_to_end(&mut bytes).map_err(|_| failed())?;
    if bytes.len() > MAX_IMAGE as usize {
        return Err(failed());
    }
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        return Err(failed());
    };
    Ok(json!({"type":"input_image","image_url":format!("data:{mime};base64,{}",STANDARD.encode(bytes))}))
}
pub(super) fn parts(url: &str) -> Option<(&str, &str)> {
    let (mime, bytes) = url.strip_prefix("data:")?.split_once(";base64,")?;
    (matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp") && !bytes.is_empty()).then_some((mime, bytes))
}
impl Session {
    pub(super) async fn native_message(&self, message: &Message, first: bool) -> Outcome<Value> {
        let payload = self.payload(&message.prompt, &message.attachments, first);
        let mut input = user_message(payload["text"].as_str().unwrap_or_default());
        if let Some(images) = payload["files"].as_array() {
            let mut size = 0;
            for entry in images {
                let path = entry["uri"]
                    .as_str()
                    .and_then(|s| url::Url::parse(s).ok())
                    .filter(|u| u.scheme() == "file")
                    .and_then(|u| u.to_file_path().ok())
                    .ok_or_else(|| Failure::new("Invalid image attachment."))?;
                let part = tokio::task::spawn_blocking(move || image(&path)).await.map_err(|_| Failure::new("Image reader stopped."))??;
                size += part["image_url"].as_str().unwrap_or_default().len();
                if size > responses::MAX_EVENT {
                    return Err(Failure::new("The attached images are too large for a single message."));
                }
                input["content"].as_array_mut().expect("user content").push(part);
            }
        }
        Ok(input)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn image_stays_attached_across_wire_protocols_and_arbitrary_files_are_rejected() {
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), "not an image").unwrap();
        assert!(image(file.path()).is_err());
        std::fs::write(file.path(), b"GIF89aDATA").unwrap();
        let part = image(file.path()).unwrap();
        let request = json!({"model":"model","input":[{"role":"user","content":[{"type":"input_text","text":"Look"},part]}]});
        let chat = chat::request(&request).unwrap();
        assert_eq!(chat["messages"][0]["content"][1]["image_url"]["url"], part["image_url"]);
        let messages = anthropic::request(&request).unwrap();
        assert_eq!(messages["messages"][0]["content"][1]["source"]["media_type"], "image/gif");
        assert!(parts("https://invalid.example").is_none());
    }
}
