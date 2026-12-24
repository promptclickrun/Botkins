//! Archives, hostile ones first, replayed on what the JavaScript reader made of each.

mod common;

use std::sync::atomic::AtomicBool;

use base64::Engine as _;
use bk_base::{Json, json};
use bk_memory_import::archive::parse_zip_archive;
use common::{replay, segment_value, zip_limits as limits};

#[test]
fn archives_are_read_or_refused_as_the_javascript_reader_does() {
    let dir = tempfile::tempdir().expect("a folder");
    let count = replay("zips", |case| {
        let given = &case.a[0];
        let bytes = base64::engine::general_purpose::STANDARD.decode(given.text("zip").unwrap_or_default()).expect("base 64");
        let path = dir.path().join("case.zip");
        std::fs::write(&path, bytes).expect("a file");
        let provider = given.text("provider").unwrap_or("auto");
        let parsed = parse_zip_archive(&path, provider, &limits(given.at("limits")), &AtomicBool::new(false));
        Some(parsed.map(|parsed| {
            json!({
                "detectedProvider": parsed.detected_provider,
                "ambiguousProvider": parsed.ambiguous_provider,
                "provider": parsed.provider,
                "entriesScanned": parsed.entries_scanned,
                "bytesRead": parsed.bytes_read,
                "segments": parsed.segments.iter().map(segment_value).collect::<Vec<_>>(),
            })
        }))
    });
    assert!(count > 70, "{count} cases");
}
