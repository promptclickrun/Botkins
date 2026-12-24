//! The golden cases of the pure functions of canvas.mjs: todos, attachments, quoted prompts and transcripts.

use bk_base::Value;
use bk_state::{Chat, Message, Run, Step};
use bk_talk::canvas as t;

use crate::common::*;

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn messages(value: &Value) -> Vec<Message> {
    list(value).iter().map(message).collect()
}

fn runs(value: &Value) -> Vec<Run> {
    list(value).iter().map(run).collect()
}

fn end(value: &Value) -> Option<usize> {
    value.as_u64().map(|end| end as usize)
}

fn cap(value: &Value) -> Option<usize> {
    value.as_u64().map(|cap| cap as usize)
}

#[test]
fn canvas() {
    replay("canvas", |f, a| match f {
        "map_todos" => ok(Value::Array(t::map_todos(&a[0]))),
        "validate_attachments" => result(t::validate_attachments(&a[0]).map(Value::Array)),
        "sdk_attachments" => ok(Value::Array(t::sdk_attachments(&a[0]))),
        "quoted_prompt" => ok(t::quoted_prompt(a[0].as_str().unwrap_or_default(), a[1].as_str())),
        "fork_transcript" => {
            let all = messages(&a[0]);
            ok(t::fork_transcript(&all, a[1].as_str().unwrap_or_default(), cap(&a[2]).unwrap_or(t::FORK_CAP)))
        }
        "main_transcript" => {
            let c: Chat = chat(&a[0]);
            ok(t::main_transcript(&c, a[1].as_str().unwrap_or_default(), end(&a[2])))
        }
        "compaction_transcript" => {
            let c: Chat = chat(&a[0]);
            let all = runs(&a[3]);
            let refs: Vec<&Run> = all.iter().collect();
            ok(t::compaction_transcript(&c, a[1].as_str().unwrap_or_default(), end(&a[2]), &refs, cap(&a[4]).unwrap_or(t::COMPACTION_CAP)))
        }
        "earlier_conversation" => ok(t::earlier_conversation(a[0].as_str().unwrap_or_default())),
        "fork_system_message" => ok(t::fork_system_message(a[0].as_str().unwrap_or_default())),
        "work_summary" => {
            let steps: Vec<Step> = list(&a[0]).iter().map(|step| bk_state::Doc::from_map(step.as_object().cloned().unwrap_or_default())).collect();
            let refs: Vec<&Step> = steps.iter().collect();
            ok(t::work_summary(&refs))
        }
        other => panic!("unknown case {other}"),
    });
}
