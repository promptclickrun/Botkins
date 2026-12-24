//! The pure functions, replayed on what the JavaScript answered: the words of the prompt, the arguments and environment of a run, what
//! a run's output is read as, the search for secrets and every permission decision.

mod common;

use bk_base::{Json, Map, Value, json};
use bk_claude_artifacts::{
    parse::{
        extract_anchors, parse_artifact_list, parse_artifact_read_html, parse_artifact_url, parse_publish_visibility_result, parse_update_visibility_prompt,
    },
    permission::{Context, evaluate_artifact_permission_request},
    prompt::{PERMISSION_SETTINGS, build_artifact_env, build_cli_args, build_fixed_prompt, params_of, validate_artifact_url},
    secrets::{detect_outbound_secrets, detect_secrets},
    text::{FIXED_SYSTEM_PROMPT, format_bytes, is_subscription_status, model_field, sanitize_icon, sanitize_meta},
};
use common::replay;

fn string_list(value: &Value) -> Vec<&str> {
    value.as_array().map(|items| items.iter().filter_map(Value::as_str).collect()).unwrap_or_default()
}

fn words(items: &[&str]) -> Value {
    Value::Array(items.iter().map(|item| Value::from(*item)).collect())
}

/// `$CWD` and `$LINK` put in the paths of a case.
fn fill(value: &Value, cwd: &str, link: &str) -> Value {
    match value {
        Value::String(text) => Value::String(text.replace("$CWD", cwd).replace("$LINK", link)),
        Value::Array(items) => Value::Array(items.iter().map(|item| fill(item, cwd, link)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), fill(item, cwd, link))).collect()),
        other => other.clone(),
    }
}

#[test]
fn the_pure_functions_answer_as_the_javascript_did() {
    let stage = tempfile::tempdir().expect("a folder");
    let outside = tempfile::tempdir().expect("a folder");
    let cwd = stage.path().to_string_lossy().into_owned();
    std::fs::write(stage.path().join("artifact.html"), "<p>staged</p>").expect("a file");
    std::fs::write(stage.path().join("other.txt"), "x").expect("a file");
    std::fs::hard_link(stage.path().join("artifact.html"), stage.path().join("hard.html")).expect("a hard link");
    std::fs::create_dir(stage.path().join("sub")).expect("a folder");
    let link = outside.path().join("link");
    #[cfg(unix)]
    std::os::unix::fs::symlink(stage.path(), &link).expect("a symlink");
    // A junction: a folder's other name, as the link is, which takes no privilege to make.
    #[cfg(windows)]
    {
        let made = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&link).arg(stage.path()).output().expect("cmd");
        assert!(made.status.success(), "{made:?}");
    }
    let link = link.to_string_lossy().into_owned();

    let count = replay("pure", |case| {
        let at = |index: usize| case.a.get(index).cloned().unwrap_or(Value::Null);
        let text = |value: &Value| Ok(Value::from(value.as_str().unwrap_or_default()));
        Some(match case.f.as_str() {
            "sanitizeMeta" => Ok(Value::from(sanitize_meta(&at(0), at(1).as_u64().unwrap_or(120) as usize))),
            "sanitizeIcon" => Ok(Value::from(sanitize_icon(&at(0)))),
            "formatBytes" => Ok(Value::from(format_bytes(at(0).as_f64().unwrap_or(f64::NAN)))),
            "claudeArtifactModelField" => model_field(&at(0)).map(Value::from).map_err(|error| error.message().to_owned()),
            "isClaudeSubscriptionStatus" => Ok(Value::from(is_subscription_status(&at(0), at(1) == Value::Bool(true)))),
            "buildFixedPrompt" => {
                let params = at(1);
                build_fixed_prompt(at(0).as_str().unwrap_or(""), &params_of(&params)).map(Value::from).map_err(|error| error.message().to_owned())
            }
            "validateArtifactUrl" => validate_artifact_url(&at(0)).map(Value::from).map_err(|error| error.message().to_owned()),
            "buildCliArgs" => {
                Ok(words(&build_cli_args(at(0).as_str().unwrap_or(""), at(1) == Value::Bool(true)).iter().map(String::as_str).collect::<Vec<_>>()))
            }
            "permissionSettings" => text(&Value::from(PERMISSION_SETTINGS)),
            "fixedSystemPrompt" => text(&Value::from(FIXED_SYSTEM_PROMPT)),
            "buildArtifactEnv" => {
                let base = at(0)
                    .as_object()
                    .map(|map| map.iter().map(|(key, value)| (key.clone(), value.as_str().unwrap_or_default().to_owned())).collect())
                    .unwrap_or_default();
                Ok(Value::Object(build_artifact_env(&base).into_iter().map(|(key, value)| (key, Value::from(value))).collect()))
            }
            "parseArtifactUrl" => Ok(parse_artifact_url(&at(0)).map_or(Value::Null, Value::from)),
            "parseArtifactList" => Ok(Value::Array(parse_artifact_list(&string_list(&at(0)), at(1).as_str()))),
            "parseArtifactReadHtml" => Ok(parse_artifact_read_html(&string_list(&at(0)), at(1).as_str()).map_or(Value::Null, Value::from)),
            "parsePublishVisibilityResult" => Ok(Value::from(parse_publish_visibility_result(&string_list(&at(0)), at(1).as_str()))),
            "parseUpdateVisibilityPrompt" => Ok(Value::from(parse_update_visibility_prompt(&at(0)))),
            "extractAnchors" => Ok(Value::Array(extract_anchors(&at(0)).into_iter().map(Value::from).collect())),
            "detectSecrets" => {
                let (given, list) = (at(0), at(1));
                let found = detect_secrets(given.as_str().unwrap_or(""), &string_list(&list));
                Ok(json!({"hasSecret": found.has_secret, "reasons": words(&found.reasons)}))
            }
            "detectOutboundSecrets" => {
                let (given, list) = (at(0), at(1));
                let vault = string_list(&list);
                let fields: Vec<(&str, &str)> = given
                    .as_object()
                    .map(|map| map.iter().filter_map(|(key, value)| value.as_str().map(|text| (key.as_str(), text))).collect())
                    .unwrap_or_default();
                let found = detect_outbound_secrets(&fields, &vault);
                Ok(json!({"hasSecret": found.has_secret, "fields": found.fields, "reasons": words(&found.reasons)}))
            }
            "evaluateArtifactPermissionRequest" => {
                let request = fill(&at(0), &cwd, &link);
                let given = fill(&at(1), &cwd, &link);
                let context = Context {
                    operation: given.at("operation").as_str(),
                    expected_url: given.at("expectedUrl").as_str(),
                    resolved_cwd: given.at("resolvedCwd").as_str(),
                    write_count: given.at("writeCount").as_u64().unwrap_or(0) as u32,
                };
                let decision = evaluate_artifact_permission_request(&request, &context);
                let mut out = Map::new();
                out.insert("allow".into(), decision.allow.into());
                out.insert("denyMessage".into(), decision.deny_message.into());
                out.insert("isWrite".into(), decision.is_write.into());
                out.insert("visibility".into(), decision.visibility.map_or(Value::Null, Value::from));
                out.insert("refusal".into(), decision.refusal.map_or(Value::Null, Value::from));
                Ok(Value::Object(out))
            }
            _ => return None,
        })
    });
    assert!(count > 1000, "{count} cases");
}
