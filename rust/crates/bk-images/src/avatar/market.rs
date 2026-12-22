//! The market of downloadable faces (`link/face-market.mjs`). Discovery runs only when the person opens
//! More faces. The package digest is also its look id, so two revisions can never exchange artwork.
//! Every byte is checked against the digest the catalog gave before it is believed, and an answer is
//! never read past the size the catalog said.

use std::sync::{Arc, LazyLock};

use bk_base::{Error, Json, Map, Result, Value, js, json};
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::net::{Request, Transport, read_body};

pub const MARKET: &str = "https://avatars-staging.botkins.app";
pub const FACE_CAP: &str = "downloadable-faces-v1";
const MAX_BYTES: usize = 4 * 1024 * 1024;
const UNVERIFIED: &str = "This face catalog or download could not be verified.";

/// A face id from the digest of its package.
pub fn face_id(digest: &str) -> String {
    format!("face-{digest}")
}

/// Whether a text is a face id.
pub fn is_face_id(value: &str) -> bool {
    static ID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^face-[0-9a-f]{64}$").unwrap_or_else(|error| panic!("a pattern of this crate is wrong: {error}")));
    ID.is_match(value)
}

fn pattern(text: &'static str) -> Regex {
    Regex::new(text).unwrap_or_else(|error| panic!("a pattern of this crate is wrong: {error}"))
}

fn check(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(Error::new(UNVERIFIED)) }
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A face the catalog lists.
#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub key: String,
    pub slug: String,
    pub name: String,
    pub collection: Option<String>,
    pub preview: String,
    pub manifest: Value,
}

impl Item {
    /// As the apps get it.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("key".into(), json!(self.key));
        out.insert("slug".into(), json!(self.slug));
        out.insert("name".into(), json!(self.name));
        if let Some(collection) = &self.collection {
            out.insert("collection".into(), json!(collection));
        }
        out.insert("preview".into(), json!(self.preview));
        out.insert("manifest".into(), self.manifest.clone());
        Value::Object(out)
    }
}

/// Where faces are fetched from.
#[derive(Clone)]
pub struct Market {
    transport: Arc<dyn Transport>,
    base: String,
}

impl Market {
    pub fn new(transport: Arc<dyn Transport>) -> Self {
        Self { transport, base: MARKET.into() }
    }

    /// A market somewhere else (a test's).
    pub fn at(transport: Arc<dyn Transport>, base: &str) -> Self {
        Self { transport, base: base.trim_end_matches('/').to_owned() }
    }

    fn descriptor<'a>(&self, reference: &'a Value, name: &str, folder: &str) -> Result<&'a Value> {
        let hash = pattern(r"^[0-9a-f]{64}$");
        let sha = reference.text("sha256").unwrap_or("");
        let bytes = reference.at("bytes").as_f64();
        check(hash.is_match(sha) && bytes.is_some_and(|bytes| bytes.fract() == 0.0 && bytes > 0.0 && bytes <= MAX_BYTES as f64))?;
        check(reference.text("url") == Some(&format!("/{folder}/{sha}/{name}")))?;
        Ok(reference)
    }

    async fn get(&self, path: &str, limit: usize) -> Result<Vec<u8>> {
        let response = self.transport.send(Request::get(format!("{}{path}", self.base))).await.map_err(|failure| Error::new(failure.message))?;
        if !(200..=299).contains(&response.status) {
            return Err(Error::new(format!("The face store is unavailable ({}).", response.status)));
        }
        read_body(response, limit).await.map_err(|_| Error::new(UNVERIFIED))
    }

    async fn checked(&self, reference: &Value) -> Result<Vec<u8>> {
        let bytes = reference.at("bytes").as_u64().unwrap_or(0) as usize;
        let data = self.get(reference.text("url").unwrap_or(""), bytes).await?;
        check(data.len() == bytes && Some(sha256(&data).as_str()) == reference.text("sha256"))?;
        Ok(data)
    }

    fn json(data: &[u8]) -> Result<Value> {
        serde_json::from_slice(data).map_err(|_| Error::new(UNVERIFIED))
    }

    /// The faces the market lists, each checked.
    pub async fn list_faces(&self) -> Result<Vec<Item>> {
        let slug = pattern(r"^[a-z][a-z0-9-]{0,39}$");
        let root = Self::json(&self.get("/v1/catalog.json", MAX_BYTES).await?)?;
        check(root.at("schemaVersion").as_i64() == Some(1) && root.at("collections").is_array())?;
        let mut result = Vec::new();
        for group in root.list("collections") {
            let id = js::string(group.at("id"));
            check(slug.is_match(&id))?;
            let reference = self.descriptor(group.at("manifest"), &format!("{id}.json"), "assets")?;
            let collection = Self::json(&self.checked(reference).await?)?;
            check(
                collection.at("schemaVersion").as_i64() == Some(1)
                    && collection.at("id") == group.at("id")
                    && collection.at("version") == group.at("version")
                    && collection.at("heads").is_array(),
            )?;
            for item in collection.list("heads") {
                if item.text("renderer") != Some("botkins-head-v1") {
                    continue;
                }
                let head = js::string(item.at("id"));
                check(slug.is_match(&head) && item.text("name").is_some_and(|name| js::len(name) <= 100))?;
                self.descriptor(item.at("download"), &format!("{head}.zip"), "downloads")?;
                self.descriptor(item.at("preview"), &format!("{head}.webp"), "assets")?;
                self.descriptor(item.at("manifest"), &format!("{head}.json"), "assets")?;
                result.push(Item {
                    key: face_id(item.at("download").text("sha256").unwrap_or("")),
                    slug: head,
                    name: item.text("name").unwrap_or("").to_owned(),
                    collection: group.text("name").map(str::to_owned),
                    preview: format!("{}{}", self.base, item.at("preview").text("url").unwrap_or("")),
                    manifest: item.at("manifest").clone(),
                });
            }
        }
        Ok(result)
    }

    /// A face's manifest, checked.
    pub async fn read_face(&self, item: &Item) -> Result<Value> {
        let color = pattern(r"(?i)^#[0-9a-f]{6}$");
        let reference = self.descriptor(&item.manifest, &format!("{}.json", item.slug), "assets")?;
        let doc = Self::json(&self.checked(reference).await?)?;
        check(
            doc.at("schemaVersion").as_i64() == Some(1)
                && doc.text("renderer") == Some("botkins-head-v1")
                && doc.text("id") == Some(&item.slug)
                && doc.text("name") == Some(&item.name),
        )?;
        let package = self.descriptor(doc.at("package"), &format!("{}.zip", item.slug), "downloads")?;
        check(face_id(package.text("sha256").unwrap_or("")) == item.key)?;
        let geometry = doc.at("geometry");
        check(
            ["tx", "ty", "scale", "left", "right", "y"].iter().all(|key| geometry.at(key).as_f64().is_some_and(f64::is_finite))
                && geometry.at("scale").as_f64().is_some_and(|scale| scale > 0.0),
        )?;
        let colors = doc.at("colors");
        let own = colors.list("own");
        check(
            colors.text("shell").is_some_and(|shell| color.is_match(shell))
                && colors.text("ink").is_some_and(|ink| color.is_match(ink))
                && own.len() == 4
                && own.iter().all(|value| value.as_str().is_some_and(|value| color.is_match(value))),
        )?;
        check(
            doc.text("vector") == Some("head.svg")
                && doc.text("original") == Some("original.webp")
                && doc.at("layers").text("shell") == Some("layers/shell.webp"),
        )?;
        for (role, path) in doc.at("layers").as_object().into_iter().flatten() {
            check(["shell", "accent", "paper", "shade", "rest"].contains(&role.as_str()) && path.as_str() == Some(&format!("layers/{role}.webp")))?;
        }
        Ok(doc)
    }

    /// One of a face's files, checked.
    pub async fn face_file(&self, doc: &Value, name: &str) -> Result<Vec<u8>> {
        check(pattern(r"^(head\.svg|original\.webp|layers/(shell|accent|paper|shade|rest)\.webp)$").is_match(name))?;
        let info = doc.at("files").at(name);
        check(info.is_object())?;
        let file = name.rsplit('/').next().unwrap_or(name);
        let mut reference = info.as_object().cloned().unwrap_or_default();
        reference.insert("url".into(), json!(format!("/assets/{}/{file}", info.text("sha256").unwrap_or(""))));
        let reference = Value::Object(reference);
        self.descriptor(&reference, file, "assets")?;
        self.checked(&reference).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_face_id_is_a_digest_with_a_name() {
        assert!(is_face_id(&face_id(&"a".repeat(64))));
        assert!(!is_face_id(&face_id("short")));
        assert!(!is_face_id(&format!("face-{}", "A".repeat(64))));
    }
}
