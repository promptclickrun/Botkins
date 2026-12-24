//! The pure functions, replayed on what the JavaScript answered: text for the model, uploads, candidates, mail and calendar, and the
//! entries of an archive.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_memory_import::{
    archive::{classify_entry, validate_entry},
    connectors::{
        ConnectorTool, Window, build_call_args, can_satisfy_required_args, classify_tool, connector_error, filter_payload, has_date_window_param,
        is_policy_allowed, item_timestamp_ms,
    },
    text::{
        build_extraction_prompt, clean_person_meta, decode_base64_chunk, escape_import_chunk, format_import_model_label, normalize_group_and_kind,
        pack_segments_into_chunks, parse_extraction_json, parse_summary_segments, safe_upload_name,
    },
    zip::Entry,
};
use common::{number, replay, segment_value, segments_from};

fn text(args: &[Value], at: usize) -> String {
    args.get(at).and_then(Value::as_str).unwrap_or_default().to_owned()
}

fn tool(parameters: &Value) -> ConnectorTool {
    ConnectorTool {
        name: String::new(),
        server_name: String::new(),
        family: None,
        parameters: parameters.clone(),
        call: Arc::new(|_| Box::pin(async { Ok(Value::Null) })),
    }
}

fn window(value: &Value) -> Window {
    Window {
        since_iso: text(&[value.at("sinceIso").clone()], 0),
        since_date: text(&[value.at("sinceDate").clone()], 0),
        until_iso: text(&[value.at("untilIso").clone()], 0),
        limit: value.at("limit").as_u64().unwrap_or(0) as usize,
        days: value.at("days").as_i64().unwrap_or(0),
    }
}

fn entry(spec: &Value) -> Entry {
    let name = match spec.at("name") {
        Value::Object(bytes) => bytes.get("bytes").and_then(Value::as_array).into_iter().flatten().filter_map(|byte| byte.as_u64().map(|b| b as u8)).collect(),
        other => other.as_str().unwrap_or_default().as_bytes().to_vec(),
    };
    let mode = spec.at("unixMode").as_u64().unwrap_or(0o100_644);
    let external = spec.at("externalAttr").as_u64().unwrap_or(mode << 16) as u32;
    Entry {
        version_made_by: spec.at("versionMadeBy").as_u64().unwrap_or((3 << 8) | 20) as u16,
        flags: spec.at("flags").as_u64().unwrap_or(0x800) as u16,
        method: 0,
        compressed_size: 0,
        uncompressed_size: 0,
        external_attributes: external,
        local_offset: 0,
        name,
    }
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(|item| item.as_str().map(str::to_owned)).collect()
}

#[test]
fn the_pure_functions_answer_as_the_javascript_does() {
    let count = replay("pure", |case| {
        let a = &case.a;
        let answer: Result<Value, String> = match case.f.as_str() {
            "escapeImportChunk" => Ok(escape_import_chunk(&text(a, 0)).into()),
            "parseSummarySegments" => {
                let name = a.get(1).and_then(Value::as_str).unwrap_or("summary.md");
                Ok(Value::Array(parse_summary_segments(&text(a, 0), name).iter().map(segment_value).collect()))
            }
            "packSegmentsIntoChunks" => {
                let packed = pack_segments_into_chunks(&segments_from(&a[0]), a[1].as_u64().unwrap_or(0) as usize, a[2].as_u64().unwrap_or(0) as usize);
                Ok(Value::Array(packed.iter().map(|chunk| Value::Array(chunk.iter().map(segment_value).collect())).collect()))
            }
            "buildExtractionPrompt" => {
                Ok(build_extraction_prompt(&segments_from(&a[0]), &text(a, 1), a[2].as_u64().unwrap_or(0) as usize, a[3].as_u64().unwrap_or(0) as usize).into())
            }
            "parseExtractionJson" => Ok(Value::Array(parse_extraction_json(&text(a, 0)))),
            "formatImportModelLabel" => Ok(format_import_model_label(&a[0]).into()),
            "safeUploadName" => Ok(safe_upload_name(&a[0]).into()),
            "decodeBase64Chunk" => {
                let data = match &a[0] {
                    Value::Object(spec) => {
                        let (unit, times) = (spec.get("repeat").and_then(Value::as_str).unwrap_or("a"), spec.get("times").and_then(Value::as_u64).unwrap_or(0));
                        Value::from(unit.repeat(times as usize))
                    }
                    other => other.clone(),
                };
                decode_base64_chunk(&data).map(|bytes| {
                    let hex: String = bytes.iter().take(64).map(|byte| format!("{byte:02x}")).collect();
                    json!({"len": bytes.len(), "hex": hex})
                })
            }
            "normalizeCandidateGroupAndKind" => {
                let (group, kind) = normalize_group_and_kind(&a[0]);
                Ok(json!({"group": group, "kind": kind}))
            }
            "cleanPersonMeta" => Ok(clean_person_meta(&a[0], &text(a, 1)).unwrap_or(Value::Null)),
            "classifyConnectorTool" => Ok(classify_tool(&text(a, 0), &text(a, 1)).map_or(Value::Null, Value::from)),
            "hasDateWindowParam" => Ok(has_date_window_param(&tool(a[0].at("parameters")), &text(a, 1)).into()),
            "canSatisfyRequiredConnectorArgs" => Ok(can_satisfy_required_args(&tool(a[0].at("parameters")), &text(a, 1)).into()),
            "buildConnectorCallArgs" => Ok(build_call_args(&tool(a[0].at("parameters")), &text(a, 1), &window(&a[2]))),
            "isPolicyAllowed" => Ok(a[0].as_str().is_some_and(is_policy_allowed).into()),
            "parseItemTimestampMs" => Ok(item_timestamp_ms(&a[0]).map_or(Value::Null, number)),
            "extractConnectorError" => Ok(connector_error(&a[0]).map_or(Value::Null, Value::from)),
            "filterConnectorPayload" => {
                let options = &a[2];
                let (since, until) = (options.at("sinceMs").as_f64().unwrap_or(0.0), options.at("untilMs").as_f64().unwrap_or(0.0));
                let (items, bytes) = (options.at("maxItems").as_u64().unwrap_or(0) as usize, options.at("maxBytes").as_u64().unwrap_or(0) as usize);
                filter_payload(&a[0], &text(a, 1), since, until, items, bytes).map(|filtered| {
                    let mut out = json!({"text": filtered.text, "itemCount": filtered.item_count});
                    if let Some(reason) = filtered.unverifiable {
                        out.as_object_mut().map(|map| map.insert("unverifiable".into(), reason.into()));
                    }
                    if let Some(error) = filtered.error {
                        out.as_object_mut().map(|map| map.insert("error".into(), error.into()));
                    }
                    out
                })
            }
            "validateZipEntry" => validate_entry(&entry(&a[0]))
                .map(|checked| json!({"name": checked.name, "segments": checked.segments, "isDir": checked.is_dir, "skip": checked.skip})),
            "classifyAllowedExportEntry" => {
                let requested = a.get(2).and_then(Value::as_str).unwrap_or("auto");
                Ok(classify_entry(&text(a, 0), &strings(&a[1]), requested).map_or(Value::Null, Value::from))
            }
            _ => return None,
        };
        Some(answer)
    });
    assert!(count > 700, "{count} cases");
}
