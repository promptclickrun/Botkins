//! The market's recipe checks, previews, catalog entries and review bundles, held to what
//! `link/recipe-market.mjs` answers (`tests/golden/market-*.json.gz`).

mod common;

use bk_base::{Json, Value, js};
use bk_recipes::market::{
    MarketOptions, PreviewOptions, build_recipe_publish_review_bundle, canonical_catalog_payload, check_recipe_compatibility, expand_recipe_to_preview_surface,
    is_safe_public_https_url, validate_catalog_recipe_entry, validate_marketplace_recipe, validate_recipe_asset_descriptor,
};
use common::{apply, base, golden, hash};
use serde_json::json;

fn pairs(list: &Value) -> Vec<(String, String)> {
    list.as_array().unwrap().iter().map(|pair| (pair[0].as_str().unwrap().to_owned(), pair[1].as_str().unwrap().to_owned())).collect()
}

#[test]
fn recipes_pass_the_markets_checks_as_in_javascript() {
    let vectors = golden("market-validate");
    let mut checked = 0;
    for vector in &vectors {
        match vector.text("kind") {
            Some("urls") => {
                for case in vector["cases"].as_array().unwrap() {
                    assert_eq!(is_safe_public_https_url(&case[0]), case[1] == true, "{case}");
                }
                continue;
            }
            Some("compat") => {
                for case in vector["cases"].as_array().unwrap() {
                    let min = if case[0].is_null() { Value::Null } else { case[0].clone() };
                    let got = check_recipe_compatibility(&min, case[1].get("hostCatalogVersion"), case[1].get("clientCatalogVersion"));
                    assert_eq!(got.to_value(), case[2], "{case}");
                }
                continue;
            }
            _ => {}
        }
        let input = if let Some(big) = vector.get("big").and_then(Value::as_u64) {
            Value::String(format!("{{\"a\":\"{}\"}}", "a".repeat(big as usize)))
        } else if let Some(raw) = vector.get("raw") {
            raw.clone()
        } else {
            let recipe = apply(base(vector.text("b").unwrap()), vector["o"].as_array().unwrap());
            if vector.get("text").is_some_and(|t| t == true) { Value::String(js::stringify(&recipe)) } else { recipe }
        };
        let options =
            MarketOptions { current_catalog_version: vector.get("current").and_then(Value::as_i64), stored: vector.get("stored").is_some_and(|s| s == true) };
        let got = validate_marketplace_recipe(&input, &options);
        let label = format!("{vector}");
        let errors: Vec<(String, String)> = got.errors.iter().map(|e| (e.path.clone(), e.message.clone())).collect();
        assert_eq!(errors, pairs(&vector["e"]), "{label}");
        assert_eq!(got.valid(), vector["ok"] == true, "{label}");
        if got.valid() {
            assert_eq!(Some(got.compatible), vector["c"].as_bool(), "{label}");
            assert_eq!(hash(&js::stringify(got.recipe.as_ref().unwrap())), vector.text("h").unwrap(), "{label}");
        }
        checked += 1;
    }
    assert!(checked > 150, "{checked}");
}

#[test]
fn previews_draw_what_javascript_draws() {
    for vector in golden("market-preview") {
        let recipe = apply(base(vector.text("b").unwrap()), vector["o"].as_array().unwrap());
        let opts = &vector["opts"];
        let options = PreviewOptions {
            surface_id: opts.text("surfaceId").map(str::to_owned),
            stored: opts.get("stored").is_some_and(|s| s == true),
            host_catalog_version: opts.get("hostCatalogVersion").cloned(),
            client_catalog_version: opts.get("clientCatalogVersion").cloned(),
        };
        let label = format!("{vector}");
        match expand_recipe_to_preview_surface(&recipe, &options) {
            Ok(got) => {
                let want = &vector["ok"];
                assert_eq!(got.update_required, want["updateRequired"] == true, "{label}");
                assert_eq!(got.compatibility.to_value(), want["compatibility"], "{label}");
                assert_eq!(got.fallback_text, want.text("fallbackText").unwrap(), "{label}");
                match (&got.surface, want["surface"].as_str()) {
                    (Some(surface), Some(digest)) => {
                        let mut untimed = surface.clone();
                        for key in ["createdAt", "updatedAt"] {
                            untimed.as_object_mut().unwrap().shift_remove(key);
                        }
                        assert_eq!(hash(&js::stringify(&untimed)), digest, "{label}");
                        assert_eq!(surface.text("surfaceId"), want.text("surfaceId"), "{label}");
                    }
                    (None, None) => {}
                    other => panic!("{label}: {other:?}"),
                }
            }
            Err(error) => assert_eq!(error.to_string(), vector.text("err").unwrap(), "{label}"),
        }
    }
}

#[test]
fn catalog_entries_bundles_and_payloads_say_what_javascript_says() {
    let recipe = {
        let mut recipe = base("draft");
        recipe["id"] = json!("acme/parcel");
        recipe["author"] = json!({ "id": "acme", "name": "Acme" });
        recipe
    };
    let text = js::stringify(&recipe);
    let sha = bk_recipes::market::sha256_hex(text.as_bytes());
    let good = json!({
        "id": recipe["id"], "version": recipe["version"], "title": recipe["title"], "description": recipe["description"], "author": { "id": "acme", "name": "Acme" },
        "tags": recipe["tags"], "minCatalogVersion": recipe["minCatalogVersion"], "license": "MIT", "publishedAt": "2025-01-01T00:00:00Z",
        "asset": { "url": format!("/assets/{sha}/parcel.recipe.json"), "sha256": sha, "bytes": text.len(), "contentType": "application/json" },
    });
    for vector in golden("market-entries") {
        match vector.text("kind") {
            Some("descriptor") => {
                for case in vector["cases"].as_array().unwrap() {
                    let got = validate_recipe_asset_descriptor(&case[0], case[1].as_str().unwrap());
                    match (&got, case[2].get("err")) {
                        (Ok(asset), None) => assert_eq!(asset.to_value(), case[2]["ok"], "{case}"),
                        (Err(error), Some(want)) => assert_eq!(error.to_string(), want.as_str().unwrap(), "{case}"),
                        _ => panic!("{case}: {got:?}"),
                    }
                }
            }
            Some("payload") => {
                for case in vector["cases"].as_array().unwrap() {
                    assert_eq!(canonical_catalog_payload(&case[0]).unwrap(), case[1].as_str().unwrap());
                }
                assert_eq!(canonical_catalog_payload(&json!(5)).unwrap_err().to_string(), vector.text("notObject").unwrap());
            }
            Some("bundles") => {
                for case in vector["cases"].as_array().unwrap() {
                    let recipe = apply(base(case.text("b").unwrap()), case["o"].as_array().unwrap());
                    let opts = &case["opts"];
                    let got = build_recipe_publish_review_bundle(
                        &recipe,
                        opts.text("license").unwrap_or("MIT"),
                        opts.text("destination").unwrap_or("botkins-marketplace"),
                        opts.get("currentCatalogVersion").and_then(Value::as_i64).unwrap_or(3),
                    );
                    match (got, case.get("err")) {
                        (Ok(mut bundle), None) => {
                            for key in ["publicJson", "componentText", "sampleData"] {
                                let held = bundle[key].clone();
                                bundle[key] = Value::String(hash(&held.as_str().map_or_else(|| js::stringify(&held), str::to_owned)));
                            }
                            assert_eq!(js::stringify(&bundle), js::stringify(&case["ok"]), "{case}");
                        }
                        (Err(error), Some(want)) => assert_eq!(error.to_string(), want.as_str().unwrap(), "{case}"),
                        (got, _) => panic!("{case}: {got:?}"),
                    }
                }
            }
            _ => {
                let mut input = good.clone();
                if let Some(extra) = vector["extra"].as_object() {
                    for (key, value) in extra {
                        input[key] = value.clone();
                    }
                    // `undefined` in the generator drops the field.
                    if vector["extra"].get("asset").is_some_and(|asset| asset.get("contentType").is_none()) && input["asset"].is_object() {
                        input["asset"].as_object_mut().unwrap().shift_remove("contentType");
                    }
                } else {
                    input = json!(5);
                }
                match (validate_catalog_recipe_entry(&input), vector.get("err")) {
                    (Ok(entry), None) => assert_eq!(js::stringify(&entry.to_value()), js::stringify(&vector["ok"]), "{vector}"),
                    (Err(error), Some(want)) => assert_eq!(error.to_string(), want.as_str().unwrap(), "{vector}"),
                    (got, _) => panic!("{vector}: {got:?}"),
                }
            }
        }
    }
}
