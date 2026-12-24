//! Downloaded faces and the market they come from, with a market played from memory: the catalog is
//! believed only when every digest and size matches, installing writes one file per face, a face that is
//! already here or named by a synced bot is fetched at most once a session, and a damaged file is skipped.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Json, Value, json};
use bk_images::{
    avatar::{faces::DownloadedFaces, market::Market},
    net::{Failure, Request, Response, Transport},
};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};

const BASE: &str = "https://market.test";

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A market's files by path, and what was asked of it.
#[derive(Default)]
struct Shop {
    files: Mutex<HashMap<String, Vec<u8>>>,
    asked: Mutex<Vec<String>>,
}

impl Transport for Shop {
    fn send(&self, request: Request) -> bk_core::BoxFuture<Result<Response, Failure>> {
        let path = request.url.strip_prefix(BASE).unwrap_or(&request.url).to_owned();
        self.asked.lock().push(path.clone());
        let found = self.files.lock().get(&path).cloned();
        Box::pin(async move {
            Ok(match found {
                Some(bytes) => Response::whole(200, vec![], bytes),
                None => Response::whole(404, vec![], vec![]),
            })
        })
    }
}

impl Shop {
    fn put(&self, folder: &str, name: &str, bytes: &[u8]) -> Value {
        let digest = sha(bytes);
        self.files.lock().insert(format!("/{folder}/{digest}/{name}"), bytes.to_vec());
        json!({"sha256": digest, "bytes": bytes.len(), "url": format!("/{folder}/{digest}/{name}")})
    }

    /// A market with one collection of one face; gives the face's id.
    fn stock(&self, svg: &[u8]) -> String {
        let zip = b"PK-the-package";
        let download = self.put("downloads", "fox.zip", zip);
        let preview = self.put("assets", "fox.webp", b"preview");
        let head = self.put("assets", "head.svg", svg);
        let doc = json!({
            "schemaVersion": 1, "renderer": "botkins-head-v1", "id": "fox", "name": "Fox", "package": download,
            "geometry": {"tx": 1, "ty": 2, "scale": 0.5, "left": 90, "right": 140, "y": 150},
            "colors": {"shell": "#aabbcc", "ink": "#101010", "own": ["#000000", "#111111", "#222222", "#333333"]},
            "vector": "head.svg", "original": "original.webp", "layers": {"shell": "layers/shell.webp"},
            "files": {"head.svg": {"sha256": head["sha256"], "bytes": head["bytes"]}},
        });
        let manifest = self.put("assets", "fox.json", doc.to_string().as_bytes());
        let collection = json!({"schemaVersion": 1, "id": "pack", "version": 3, "heads": [{"id": "fox", "name": "Fox", "renderer": "botkins-head-v1", "download": download, "preview": preview, "manifest": manifest}]});
        let reference = self.put("assets", "pack.json", collection.to_string().as_bytes());
        let catalog = json!({"schemaVersion": 1, "collections": [{"id": "pack", "name": "The Pack", "version": 3, "manifest": reference}]});
        self.files.lock().insert("/v1/catalog.json".into(), catalog.to_string().into_bytes());
        format!("face-{}", download["sha256"].as_str().unwrap())
    }
}

fn library(shop: &Arc<Shop>) -> (DownloadedFaces, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    (DownloadedFaces::new(dir.path(), Market::at(shop.clone(), BASE)), dir)
}

#[tokio::test]
async fn a_face_is_browsed_installed_read_and_removed() {
    let shop = Arc::new(Shop::default());
    let id = shop.stock(b"<svg/>");
    let (faces, dir) = library(&shop);
    let listed = faces.browse().await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!((listed[0].text("key"), listed[0].text("name"), listed[0].text("collection")), (Some(id.as_str()), Some("Fox"), Some("The Pack")));
    assert!(faces.installed().is_empty());
    let installed = faces.install(&id).await.unwrap();
    assert_eq!(installed.len(), 1);
    assert_eq!(installed[0].text("source"), Some("<svg/>"));
    assert_eq!(faces.source(&id).as_deref(), Some("<svg/>"));
    let file = dir.path().join("downloaded-faces").join(format!("{id}.json"));
    assert!(file.exists());
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&file).unwrap().permissions()) & 0o777, 0o600);
    assert!(faces.remove(&id).await.unwrap().is_empty());
    assert!(!file.exists());
    assert!(faces.remove("not-a-face").await.is_err());
}

#[tokio::test]
async fn a_face_cannot_be_installed_before_the_catalog_was_opened() {
    let shop = Arc::new(Shop::default());
    let id = shop.stock(b"<svg/>");
    let (faces, _dir) = library(&shop);
    assert_eq!(faces.install(&id).await.unwrap_err().message(), "Open More faces to select a download.");
}

#[tokio::test]
async fn a_download_that_does_not_match_its_digest_is_not_believed() {
    let shop = Arc::new(Shop::default());
    let id = shop.stock(b"<svg/>");
    let (faces, dir) = library(&shop);
    faces.browse().await.unwrap();
    // The same bytes under the digest, but changed in the shop.
    let path = shop.files.lock().keys().find(|path| path.ends_with("/head.svg")).cloned().unwrap();
    shop.files.lock().insert(path, b"<svg onload=x/>".to_vec());
    let error = faces.install(&id).await.unwrap_err();
    assert_eq!(error.message(), "This face catalog or download could not be verified.");
    assert!(faces.installed().is_empty());
    assert!(!dir.path().join("downloaded-faces").join(format!("{id}.json")).exists());
}

#[tokio::test]
async fn a_catalog_with_a_wrong_size_or_address_is_not_believed() {
    let shop = Arc::new(Shop::default());
    shop.stock(b"<svg/>");
    let mut catalog: Value = serde_json::from_slice(&shop.files.lock()["/v1/catalog.json"]).unwrap();
    catalog["collections"][0]["manifest"]["url"] = json!("/assets/elsewhere/pack.json");
    shop.files.lock().insert("/v1/catalog.json".into(), catalog.to_string().into_bytes());
    let (faces, _dir) = library(&shop);
    assert_eq!(faces.browse().await.unwrap_err().message(), "This face catalog or download could not be verified.");
    let mut catalog: Value = serde_json::from_slice(&shop.files.lock()["/v1/catalog.json"]).unwrap();
    catalog["collections"][0]["manifest"]["bytes"] = json!(99_999_999);
    shop.files.lock().insert("/v1/catalog.json".into(), catalog.to_string().into_bytes());
    assert!(faces.browse().await.is_err());
}

#[tokio::test]
async fn faces_a_bot_names_are_fetched_once_a_session_and_only_if_missing() {
    let shop = Arc::new(Shop::default());
    let id = shop.stock(b"<svg/>");
    let (faces, _dir) = library(&shop);
    let unknown = format!("face-{}", "0".repeat(64));
    let got = faces.ensure(&[id.clone(), unknown.clone(), "nonsense".into(), id.clone()]).await;
    assert_eq!(got.len(), 1);
    let catalogs = shop.asked.lock().iter().filter(|path| *path == "/v1/catalog.json").count();
    assert_eq!(catalogs, 1);
    // Already here: nothing is asked. Unknown to the market: tried once, not again.
    shop.asked.lock().clear();
    faces.ensure(&[id.clone(), unknown.clone()]).await;
    faces.ensure(&[unknown]).await;
    assert!(shop.asked.lock().len() <= 1, "{:?}", shop.asked.lock());
}

#[tokio::test]
async fn an_offline_market_leaves_a_face_to_try_again_later() {
    let shop = Arc::new(Shop::default());
    let (faces, _dir) = library(&shop);
    let id = format!("face-{}", "1".repeat(64));
    assert!(faces.ensure(std::slice::from_ref(&id)).await.is_empty());
    let stocked = shop.stock(b"<svg/>");
    assert_eq!(faces.ensure(&[stocked]).await.len(), 1);
}

#[tokio::test]
async fn a_damaged_file_is_skipped_and_the_rest_are_listed() {
    let shop = Arc::new(Shop::default());
    let id = shop.stock(b"<svg/>");
    let (faces, dir) = library(&shop);
    faces.browse().await.unwrap();
    faces.install(&id).await.unwrap();
    let broken = format!("face-{}", "2".repeat(64));
    std::fs::write(dir.path().join("downloaded-faces").join(format!("{broken}.json")), "{ not json").unwrap();
    assert_eq!(faces.installed().len(), 1);
    assert_eq!(faces.purge().await.len(), 0);
    assert!(!dir.path().join("downloaded-faces").exists());
}
