//! The pure functions of this crate against what the JavaScript answered (`tests/generate.mjs`).

mod common;

use bk_base::{Json, Value, json};
use bk_credentials::{
    credentials::{ManagerRef, available_fields_of, detect_card_brand, make_manager_credential_id, parse_manager_credential_id, scrub, scrubber_for},
    domain::{ParseOptions, extract_site_list, hostname_of, origin_matches, parse_web_url, pin_origin, registrable_domain, site_match_score},
    grants::{grant_tuple_key, normalize_destination, operation_label},
    keystore::{KeyStore, Sealer, is_key, key_from},
    proton::{
        install::{unsupported_proton, unzip_pass_cli},
        login::proton_page,
        pins::pin_for,
        setup::proton_vaults,
    },
    recipients::{
        canonical_recipient_approval_key, canonicalize_email_recipient, canonicalize_imessage_recipient, canonicalize_recipient, extract_email_send_targets,
        extract_imessage_send_targets, is_composio_email_send_tool, normalize_recipient_account, normalize_recipient_connector,
    },
    totp::{Algorithm, decode_base32, generate_totp, parse_totp_spec},
};
use common::{cases, check, flag, golden};

fn algorithm(algorithm: Algorithm) -> &'static str {
    match algorithm {
        Algorithm::Sha1 => "sha1",
        Algorithm::Sha256 => "sha256",
        Algorithm::Sha512 => "sha512",
    }
}

#[test]
fn totp() {
    let file = golden("totp");
    for case in cases(&file, "parse") {
        let got = parse_totp_spec(case.at("input").as_str().unwrap_or_default())
            .map(|spec| json!({ "secret": spec.secret, "algorithm": algorithm(spec.algorithm), "digits": spec.digits, "period": spec.period }))
            .map_err(|error| error.message().to_owned());
        check(case, got);
    }
    for case in cases(&file, "decode") {
        let got = decode_base32(case.at("input").as_str().unwrap_or_default())
            .map(|bytes| bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>().into())
            .map_err(|error| error.message().to_owned());
        check(case, got);
    }
    for case in cases(&file, "generate") {
        let now = case.at("now").as_i64().unwrap_or_default();
        let got = generate_totp(case.at("input").as_str().unwrap_or_default(), now, case.yes("allowCodePassthrough"))
            .map(|code| json!({ "code": code.code, "period": code.period, "remainingSeconds": code.remaining_seconds }))
            .map_err(|error| error.message().to_owned());
        check(case, got);
    }
}

#[test]
fn domain() {
    let file = golden("domain");
    for case in cases(&file, "parse") {
        let options = ParseOptions { allow_http: flag(case, "allowHttp"), allow_bare_host: flag(case, "allowBareHost") };
        let got = parse_web_url(case.at("input").as_str().unwrap_or_default(), options)
            .map_or(Value::Null, |url| json!({ "href": url.href(), "hostname": url.hostname(), "origin": url.origin(), "protocol": url.protocol() }));
        check(case, Ok(got));
    }
    for case in cases(&file, "pin") {
        let got = pin_origin(case.at("input").as_str().unwrap_or_default(), case.yes("allowLocalHttp")).map_or(Value::Null, Value::from);
        check(case, Ok(got));
    }
    for case in cases(&file, "matches") {
        let got = origin_matches(case.text("actual").unwrap_or_default(), case.text("pinned").unwrap_or_default(), case.yes("allowLocalHttp"));
        check(case, Ok(got.into()));
    }
    for case in cases(&file, "registrable") {
        check(case, Ok(registrable_domain(case.text("input").unwrap_or_default()).map_or(Value::Null, Value::from)));
    }
    for case in cases(&file, "hostname") {
        check(case, Ok(hostname_of(case.text("input").unwrap_or_default()).map_or(Value::Null, Value::from)));
    }
    for case in cases(&file, "sites") {
        let input = case.at("input");
        let input = if input.at("undefined") == &Value::Bool(true) && input.is_object() { Value::Null } else { input.clone() };
        check(case, Ok(extract_site_list(&input).into()));
    }
    for case in cases(&file, "score") {
        let got = site_match_score(case.text("target").unwrap_or_default(), case.at("candidates"));
        check(case, Ok(got.into()));
    }
}

/// An input the generator marked as `undefined` is absent: the Rust functions take null for it.
fn defined(value: &Value) -> Value {
    if value.is_object() && value.at("undefined") == &Value::Bool(true) { Value::Null } else { value.clone() }
}

fn strings(list: &Value) -> Vec<&str> {
    list.as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default()
}

#[test]
fn scrub_matches_the_javascript() {
    let file = golden("scrub");
    for case in cases(&file, "replace") {
        let secrets = strings(case.at("secrets"));
        check(case, Ok(scrubber_for(&secrets).replace(case.text("text").unwrap_or_default()).into()));
    }
    for case in cases(&file, "streamCut") {
        let secrets = strings(case.at("secrets"));
        check(case, Ok(scrubber_for(&secrets).stream_cut(case.text("text").unwrap_or_default()).into()));
    }
    for case in cases(&file, "deep") {
        check(case, Ok(scrub(case.at("value"), &["hunter2-secret"])));
    }
    for case in cases(&file, "text") {
        check(case, Ok(scrub(case.at("value"), &["hunter2"])));
    }
}

#[test]
fn manager_ids_and_cards() {
    let file = golden("cards");
    let token = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    for case in cases(&file, "make") {
        let got = make_manager_credential_id(&token(case.at("manager")), &token(case.at("vaultId")), &token(case.at("itemId")))
            .map(Value::from)
            .map_err(|error| error.message().to_owned());
        check(case, got);
    }
    for case in cases(&file, "parse") {
        let id = defined(case.at("id"));
        let got = id
            .as_str()
            .and_then(parse_manager_credential_id)
            .map_or(Value::Null, |ManagerRef { manager, vault_id, item_id }| json!({ "manager": manager, "vaultId": vault_id, "itemId": item_id }));
        check(case, Ok(got));
    }
    for case in cases(&file, "brand") {
        let input = defined(case.at("input"));
        let text = if input.is_null() { "null".to_owned() } else { bk_base::js::string(&input) };
        check(case, Ok(detect_card_brand(&text).map_or(Value::Null, Value::from)));
    }
    for case in cases(&file, "fields") {
        check(case, Ok(available_fields_of(case.at("entry")).into()));
    }
}

fn option(text: Option<String>) -> Value {
    text.map_or(Value::Null, Value::from)
}

#[test]
fn recipients_match_the_javascript() {
    let file = golden("recipients");
    for case in cases(&file, "email") {
        check(case, Ok(option(canonicalize_email_recipient(&defined(case.at("raw")), case.yes("allowAngleBracket")))));
    }
    for case in cases(&file, "imessage") {
        check(case, Ok(option(canonicalize_imessage_recipient(&defined(case.at("raw"))))));
    }
    for case in cases(&file, "generic") {
        check(case, Ok(option(canonicalize_recipient(case.at("channel"), case.at("raw"), false))));
    }
    for case in cases(&file, "connector") {
        check(case, Ok(option(normalize_recipient_connector(&defined(case.at("value"))))));
    }
    for case in cases(&file, "account") {
        check(case, Ok(normalize_recipient_account(&defined(case.at("value"))).into()));
    }
    for case in cases(&file, "composio") {
        check(case, Ok(is_composio_email_send_tool(case.at("tool")).into()));
    }
    for case in cases(&file, "emailTargets") {
        check(case, Ok(extract_email_send_targets(&defined(case.at("args")), case.yes("allowAngleBracket")).to_value("email")));
    }
    for case in cases(&file, "imessageTargets") {
        check(case, Ok(extract_imessage_send_targets(case.at("args"), case.at("resolvedChat")).to_value("imessage")));
    }
    for case in cases(&file, "approvalKey") {
        check(case, Ok(canonical_recipient_approval_key(&defined(case.at("tool")), &defined(case.at("args"))).into()));
    }
}

#[test]
fn grants_match_the_javascript() {
    let file = golden("grants");
    for case in cases(&file, "normalize") {
        let got = normalize_destination(&defined(case.at("operation")), &defined(case.at("destination")), case.yes("allowLocalHttp"))
            .map(|destination| json!({ "key": destination.key, "label": destination.label }))
            .map_err(|error| error.message().to_owned());
        check(case, got);
    }
    for case in cases(&file, "tupleKey") {
        check(case, Ok(grant_tuple_key(case.at("tuple")).into()));
    }
    for case in cases(&file, "labels") {
        check(case, Ok(case.at("operation").as_str().and_then(operation_label).map_or(Value::Null, Value::from)));
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn keystore_matches_the_javascript() {
    let file = golden("keystore");
    for case in cases(&file, "keyFrom") {
        let input = case.text("input").unwrap_or_default();
        check(case, Ok(key_from(input.as_bytes()).map_or(Value::Null, |key| hex(key.bytes()).into())));
    }
    let key = file.text("key").unwrap_or_default();
    let bytes: Vec<u8> = (0..key.len()).step_by(2).filter_map(|at| u8::from_str_radix(&key[at..at + 2], 16).ok()).collect();
    let sealer = Sealer::new(key_from(&bytes).expect("a 32-byte key"));
    for case in cases(&file, "unwrapped") {
        let got = case.at("wrapped").as_str().and_then(|wrapped| sealer.unwrap(wrapped)).map_or(Value::Null, |text| text.expose().into());
        check(case, Ok(got));
    }
    for case in cases(&file, "wrapSizes") {
        let n = usize::try_from(case.at("n").as_u64().unwrap_or_default()).unwrap_or_default();
        let wrapped = sealer.wrap(&"y".repeat(n)).expect("wraps");
        check(case, Ok(wrapped.len().into()));
        assert_eq!(sealer.unwrap(&wrapped).map(|text| text.expose().to_owned()), Some("y".repeat(n)));
    }
    for case in cases(&file, "isKey") {
        assert_eq!(is_key(case.text("text").unwrap_or_default()), case.yes("expected"), "case {case}");
    }
}

#[test]
fn proton_matches_the_javascript() {
    let file = golden("proton");
    for case in cases(&file, "pins") {
        let got = pin_for(case.text("key").unwrap_or_default()).map_or(Value::Null, |pin| {
            let mut out = json!({ "asset": pin.asset, "sizeBytes": pin.size_bytes, "sha256": pin.sha256 });
            if let Some(files) = pin.files {
                out["files"] = Value::Object(files.into_iter().map(|(name, hash)| (name, Value::from(hash))).collect());
            }
            out
        });
        check(case, Ok(got));
    }
    for case in cases(&file, "platforms") {
        let got = unsupported_proton(case.text("platform").unwrap_or_default(), case.text("arch").unwrap_or_default(), case.yes("glibc"));
        check(case, Ok(option(got)));
    }
    for case in cases(&file, "page") {
        let output = defined(case.at("output"));
        check(case, Ok(option(output.as_str().and_then(proton_page))));
    }
    for case in cases(&file, "vaults") {
        let got = proton_vaults(case.at("result"), case.yes("verifyIdentity")).map(Value::Array).map_err(|error| error.message().to_owned());
        check(case, got);
    }
    for case in cases(&file, "archives") {
        let zip = base64_decode(case.text("zip").unwrap_or_default());
        let hashes: Option<Vec<(String, String)>> =
            case.at("hashes").as_object().map(|map| map.iter().map(|(name, hash)| (name.clone(), js_text(hash))).collect());
        let got = unzip_pass_cli(&zip, hashes.as_deref())
            .map(|files| {
                Value::Object(
                    files.into_iter().map(|(name, bytes)| (name, Value::from(bytes.iter().map(|byte| char::from(*byte)).collect::<String>()))).collect(),
                )
            })
            .map_err(|error| error.message().to_owned());
        check(case, got);
    }
}

fn js_text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn base64_decode(text: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(text).expect("the generator wrote base64")
}
