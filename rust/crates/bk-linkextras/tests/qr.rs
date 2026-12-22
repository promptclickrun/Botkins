//! QR codes: the sizes and hashes of what `qr.mjs` drew, with its vendored generator, for many texts and levels.

mod common;

use bk_base::{Json, json};
use bk_linkextras::{qr_modules, qr_path, qr_svg, qr_text};
use common::{check, golden};
use sha2::{Digest, Sha256};

fn hash(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn codes_are_the_same_modules_as_the_javascript_drew() {
    let cases = golden("qr");
    let mut failed = Vec::new();
    for case in &cases {
        let (text, level) = (case.text("text").unwrap_or_default(), case.text("level").unwrap_or_default());
        let label = format!("{text:.30?} {level}");
        if case.has("error") {
            assert_eq!(qr_modules(text, level).expect_err("refused").message(), case.text("error").unwrap_or_default(), "{label}");
        } else if case.has("rows") {
            let modules = qr_modules(text, level).expect("fits");
            let rows: Vec<String> =
                (0..modules.size).map(|r| (0..modules.size).map(|c| if modules.dark(r as i64, c as i64) { '1' } else { '0' }).collect()).collect();
            check(&label, &json!(rows), case.at("rows"));
        } else if case.has("margin") {
            let (margin, dark, light) =
                (case.at("margin").as_u64().unwrap_or(0) as usize, case.text("dark").unwrap_or_default(), case.text("light").unwrap_or_default());
            let (size, d) = qr_path(text, margin, level).expect("fits");
            check(&label, &json!({ "size": size, "d": d }), case.at("expect").at("path"));
            assert_eq!(qr_svg(text, margin, dark, light, level).expect("fits"), case.at("expect").text("svg").unwrap_or_default(), "{label}");
        } else {
            let modules = qr_modules(text, level).expect("fits");
            let (_, d) = qr_path(text, 3, level).expect("fits");
            let got = json!({ "size": modules.size, "path": hash(&d), "svg": hash(&qr_svg(text, 3, "#1A1420", "#FFFFFF", level).expect("fits")), "text": hash(&qr_text(text, level).expect("fits")) });
            if !common::same(&got, case.at("expect")) {
                failed.push(label);
            }
        }
    }
    assert!(failed.is_empty(), "{failed:?}");
}
