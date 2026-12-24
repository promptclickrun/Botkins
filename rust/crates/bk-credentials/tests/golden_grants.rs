//! `CredentialGrants` and `RecipientGrants` against what the JavaScript did with the same steps
//! (`tests/scenario-grants.mjs`), including the exact text of the files they write.

mod common;

use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

use bk_base::{Json, Value, json};
use bk_credentials::{
    grants::{CredentialGrants, GrantsOptions},
    recipients::RecipientGrants,
};
use common::{Ids, cases, golden, grant_id};

fn grants(dir: &Path, options: &Value, clock: &Arc<AtomicI64>) -> CredentialGrants {
    let mut opts = GrantsOptions { dir: Some(dir.to_path_buf()), ..GrantsOptions::default() };
    let tick = clock.clone();
    opts.now = Arc::new(move || tick.load(Ordering::SeqCst));
    if let Some(window) = options.at("rateWindowMs").as_i64() {
        opts.rate_window_ms = window;
    }
    if let Some(max) = options.at("maxUsesPerWindow").as_u64() {
        opts.max_uses_per_window = usize::try_from(max).unwrap_or(usize::MAX);
    }
    if let Some(max) = options.at("maxFailuresPerWindow").as_u64() {
        opts.max_failures_per_window = usize::try_from(max).unwrap_or(usize::MAX);
    }
    CredentialGrants::new(opts)
}

fn dump(file: &Path) -> Value {
    std::fs::read_to_string(file).map_or(Value::Null, Value::from)
}

fn credential_step(grants: &mut CredentialGrants, step: &Value, file: &Path, clock: &AtomicI64) -> Result<Value, String> {
    let fail = |error: bk_base::Error| error.message().to_owned();
    Ok(match step.text("op").unwrap_or_default() {
        "set" => grants.set_grant(step.at("input")).map_err(fail)?.unwrap_or(Value::Null),
        "check" => grants.check(step.at("input")).map_err(fail)?,
        "lookup" => grants.lookup(step.at("input")).map_err(fail)?.unwrap_or(Value::Null),
        "hasPrior" => grants.has_prior_exec_grant_with_different_hash(step.at("input")).map_err(fail)?.into(),
        "touch" => {
            grants.touch_grant(step.text("id").unwrap_or_default()).map_err(fail)?;
            Value::Null
        }
        "revoke" => grants.revoke(step.text("id")).map_err(fail)?.into(),
        "revokeFor" => grants.revoke_for_credential(step.text("id").unwrap_or_default()).map_err(fail)?.into(),
        "list" => Value::Array(grants.list_grants(step.at("filter")).map_err(fail)?),
        "recordAudit" => grants.record_audit(step.at("input"), None).map_err(fail)?,
        "audit" => Value::Array(grants.list_audit(step.at("options"))),
        "rate" => grants.check_rate_limit(step.at("botId")),
        "rateFail" => {
            grants.record_rate_failure(step.at("botId"));
            Value::Null
        }
        "prune" => grants.prune_expired().map_err(fail)?.into(),
        "setMany" => {
            for i in 0..step.at("count").as_u64().unwrap_or_default() {
                let mut input = step.at("input").clone();
                input["credentialId"] = format!("cred-{i}").into();
                grants.set_grant(&input).map_err(fail)?;
            }
            grants.list_grants(&json!({})).map_err(fail)?.len().into()
        }
        "auditMany" => {
            for i in 0..step.at("count").as_u64().unwrap_or_default() {
                grants.record_audit(&json!({ "botId": "bot-1", "outcome": format!("o{i}") }), None).map_err(fail)?;
            }
            grants.list_audit(&json!({ "limit": 100_000 })).len().into()
        }
        "clock" => {
            clock.store(step.at("now").as_i64().unwrap_or_default(), Ordering::SeqCst);
            Value::Null
        }
        "file" => {
            std::fs::write(file, step.text("text").unwrap_or_default()).expect("writes");
            Value::Null
        }
        "dump" => dump(file),
        other => panic!("unknown step {other}"),
    })
}

#[test]
fn credential_grants_match_the_javascript() {
    let file = golden("grant_scenarios");
    for scenario in cases(&file, "grants") {
        let name = scenario.text("name").unwrap_or_default();
        let root = tempfile::tempdir().expect("a temporary folder");
        let path = root.path().join("credential-grants.json");
        let clock = Arc::new(AtomicI64::new(1_700_000_000_000));
        let options = scenario.at("options");
        let mut open = grants(root.path(), options, &clock);
        let mut ids = Ids::new(grant_id);
        let results = scenario.at("results").as_array().expect("results");
        assert_eq!(results.len(), scenario.at("steps").as_array().map_or(0, Vec::len));
        for (index, (raw, want)) in scenario.at("steps").as_array().expect("steps").iter().zip(results).enumerate() {
            let step = ids.real(raw);
            if step.text("op") == Some("reopen") {
                open = grants(root.path(), options, &clock);
                continue;
            }
            let got = match credential_step(&mut open, &step, &path, &clock) {
                Ok(value) => json!({ "value": ids.out(&value) }),
                Err(error) => json!({ "error": error }),
            };
            let want = if want.at("error").is_null() { json!({ "value": want.at("value").clone() }) } else { json!({ "error": want.at("error").clone() }) };
            assert_eq!(got, want, "scenario {name:?}, step {index}: {raw}");
        }
    }
}

fn recipient_step(grants: &mut RecipientGrants, step: &Value, file: &Path, clock: &AtomicI64) -> Result<Value, String> {
    let fail = |error: bk_base::Error| error.message().to_owned();
    Ok(match step.text("op").unwrap_or_default() {
        "set" => grants.set(step.at("input")).map_err(fail)?.to_value(),
        "find" => grants.find(step.at("input")).map_or(Value::Null, |grant| grant.to_value()),
        "checkAll" => match grants.check_all(step.at("input")) {
            Some(found) => json!({ "allowed": true, "grants": found.iter().map(|grant| grant.to_value()).collect::<Vec<_>>() }),
            None => json!({ "allowed": false, "grants": [] }),
        },
        "markUsed" => {
            grants.mark_used(step.text("id").unwrap_or_default(), step.at("info")).map_err(fail)?;
            Value::Null
        }
        "recordAudit" => {
            grants.record_audit(step.at("input")).map_err(fail)?;
            Value::Null
        }
        "revoke" => grants.revoke(step.at("id")).map_err(fail)?.into(),
        "revokeForBot" => grants.revoke_for_bot(step.at("botId")).map_err(fail)?.into(),
        "list" => Value::Array(grants.list(step.at("filter")).iter().map(|grant| grant.to_value()).collect()),
        "audit" => Value::Array(grants.audit(step.at("filter")).iter().map(|entry| entry.to_value()).collect()),
        "isCorrupt" => grants.is_corrupt().into(),
        "setMany" => {
            for i in 0..step.at("count").as_u64().unwrap_or_default() {
                grants.set(&json!({ "botId": "b", "channel": "email", "connector": "gmail", "recipient": format!("u{i}@example.com") })).map_err(fail)?;
            }
            grants.list(&json!({})).len().into()
        }
        "clock" => {
            clock.store(step.at("now").as_i64().unwrap_or_default(), Ordering::SeqCst);
            Value::Null
        }
        "file" => {
            std::fs::write(file, step.text("text").unwrap_or_default()).expect("writes");
            Value::Null
        }
        "dump" => dump(file),
        other => panic!("unknown step {other}"),
    })
}

fn recipients(dir: &Path, clock: &Arc<AtomicI64>) -> RecipientGrants {
    let tick = clock.clone();
    RecipientGrants::new(Some(dir), Some(Arc::new(move || tick.load(Ordering::SeqCst))), None)
}

#[test]
fn recipient_grants_match_the_javascript() {
    let file = golden("recipient_scenarios");
    for scenario in cases(&file, "recipients") {
        let name = scenario.text("name").unwrap_or_default();
        let root = tempfile::tempdir().expect("a temporary folder");
        let path = root.path().join("recipient-grants.json");
        let clock = Arc::new(AtomicI64::new(1_700_000_000_000));
        let mut open = recipients(root.path(), &clock);
        let mut ids = Ids::new(grant_id);
        let results = scenario.at("results").as_array().expect("results");
        assert_eq!(results.len(), scenario.at("steps").as_array().map_or(0, Vec::len));
        for (index, (raw, want)) in scenario.at("steps").as_array().expect("steps").iter().zip(results).enumerate() {
            let step = ids.real(raw);
            if step.text("op") == Some("reopen") {
                open = recipients(root.path(), &clock);
                continue;
            }
            let got = match recipient_step(&mut open, &step, &path, &clock) {
                Ok(value) => json!({ "value": ids.out(&value) }),
                Err(error) => json!({ "error": error }),
            };
            let want = if want.at("error").is_null() { json!({ "value": want.at("value").clone() }) } else { json!({ "error": want.at("error").clone() }) };
            assert_eq!(got, want, "scenario {name:?}, step {index}: {raw}");
        }
    }
}
