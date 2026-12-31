//! One recognizer per capturing device. No Link methods and no network in the audio path.
mod neu;
mod pack;
use anyhow::{Result, ensure};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char},
    path::Path,
    sync::{
        Mutex,
        atomic::Ordering,
        mpsc::{SyncSender, sync_channel},
    },
    time::Duration,
};
use tinyasr::{Event, Files, Models, Session, Word};

type Frame = (Vec<f32>, bool, SyncSender<Value>);
static ACTIVE: Mutex<Option<(u64, SyncSender<Frame>)>> = Mutex::new(None);

fn append(text: &mut String, words: Vec<Word>) {
    for word in words {
        if !word.join && !text.is_empty() {
            text.push(' ');
        }
        text.push_str(&word.text);
    }
}

fn start(root: &Path, lang: &str) -> Result<SyncSender<Frame>> {
    let mut models = Models::load(Files { asr: &pack::load(root, pack::model(lang)?)?, vad: &pack::load(root, pack::VAD)? }).map_err(anyhow::Error::msg)?;
    models.set_threads(2);
    let (tx, rx) = sync_channel::<Frame>(1);
    let lang = lang.to_string();
    let (ready, wait) = sync_channel(1);
    // The worker owns the model for exactly as long as its borrowing Session.
    std::thread::Builder::new().name("TinyASR".into()).spawn(move || {
        let Ok(mut session) = Session::new(&models, &lang, Default::default()) else { return };
        if ready.send(()).is_err() {
            return;
        }
        let mut committed = String::new();
        let mut partial = String::new();
        let mut samples = 0;
        while let Ok((audio, done, reply)) = rx.recv_timeout(Duration::from_secs(15)) {
            samples += audio.len();
            if samples > 16000 * 105 {
                break;
            }
            let mut events = session.push(&audio);
            if done {
                events.extend(session.finish());
            }
            let mut ended = false;
            for event in events {
                match event {
                    Event::Commit(words) => {
                        append(&mut committed, words);
                        partial.clear();
                        ended = true;
                    }
                    Event::Replace(words) => {
                        committed.clear();
                        append(&mut committed, words);
                    }
                    Event::Partial { open, tail } => {
                        partial.clear();
                        append(&mut partial, open);
                        append(&mut partial, tail);
                    }
                    Event::Eou { .. } => {}
                }
            }
            let text = if done || partial.is_empty() { committed.clone() } else { format!("{committed} {partial}").trim().to_owned() };
            if reply.send(json!({"text":text,"endpoint":ended && partial.is_empty()})).is_err() || done {
                break;
            }
        }
    })?;
    wait.recv_timeout(Duration::from_secs(10))?;
    Ok(tx)
}

fn request(root: &Path, msg: Value) -> Result<Value> {
    let op = msg["op"].as_str().unwrap_or_default();
    let lang = msg["lang"].as_str().unwrap_or("en");
    let id = msg["id"].as_u64().unwrap_or_default();
    if op == "neuInfo" {
        return Ok(neu::info(&msg));
    }
    if op == "neuProgress" {
        return Ok(json!({"received":neu::RECEIVED.load(Ordering::Relaxed)}));
    }
    if op == "abort" {
        pack::CANCEL.store(id, Ordering::Relaxed);
        return Ok(json!({}));
    }
    let mut slot = ACTIVE.lock().map_err(|_| anyhow::anyhow!("Recognizer stopped"))?;
    match op {
        "neuDownload" => {
            ensure!(slot.is_none() && root.file_name().is_some_and(|n| n == "TinyASR"));
            neu::download(root, &msg, id)?;
        }
        "install" | "remove" | "open" | "check" => {
            ensure!(slot.is_none(), "In use");
            match op {
                "remove" => pack::remove(root)?,
                "install" => pack::install(root, pack::model(lang)?, id)?,
                "open" => *slot = Some((id, start(root, lang)?)),
                _ => return Ok(json!({"installed":pack::load(root,pack::VAD).is_ok() && pack::load(root,pack::model(lang)?).is_ok()})),
            }
        }
        "cancel" => {
            if slot.as_ref().is_some_and(|(owner, _)| *owner == id) {
                *slot = None;
            }
        }
        "push" | "finish" => {
            let Some((owner, tx)) = slot.as_ref() else { anyhow::bail!("No capture") };
            ensure!(*owner == id);
            let raw = msg["pcm"].as_str().unwrap_or_default();
            ensure!(raw.len() <= 48000);
            let data = BASE64_STANDARD.decode(raw)?;
            ensure!(data.len() % 2 == 0);
            let pcm = data.as_chunks::<2>().0.iter().map(|&p| i16::from_le_bytes(p) as f32 / 32768.).collect();
            let (reply, rx) = sync_channel(1);
            let done = op == "finish";
            let sent = tx.send((pcm, done, reply)).is_ok();
            let answer = rx.recv_timeout(Duration::from_secs(15));
            if done || !sent || answer.is_err() {
                *slot = None;
            }
            return Ok(answer?);
        }
        _ => anyhow::bail!("Unknown operation"),
    }
    Ok(json!({}))
}

/// Each adapter supplies its own private data directory, never a path from JS.
pub fn call(root: &Path, input: &str) -> String {
    let result = std::panic::catch_unwind(|| -> Result<Value> {
        ensure!(input.len() < 50000);
        request(root, serde_json::from_str(input)?)
    });
    match result {
        Ok(Ok(value)) => value.to_string(),
        _ => r#"{"error":true}"#.to_owned(),
    }
}

/// # Safety
/// Both inputs must be valid NUL-terminated UTF-8 strings for the duration of this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bk_asr(root: *const c_char, msg: *const c_char) -> *mut c_char {
    let (root, msg) = unsafe { (CStr::from_ptr(root), CStr::from_ptr(msg)) };
    CString::new(call(Path::new(root.to_str().unwrap()), msg.to_str().unwrap())).unwrap().into_raw()
}
/// # Safety
/// Pass the result of bk_asr exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn bk_asr_free(ptr: *mut c_char) {
    drop(unsafe { CString::from_raw(ptr) });
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_botkins_audio_TinyAsrModule_request(
    mut env: jni::JNIEnv,
    _this: jni::objects::JObject,
    root: jni::objects::JString,
    msg: jni::objects::JString,
) -> jni::sys::jstring {
    let Ok(root) = env.get_string(&root).map(String::from) else { return std::ptr::null_mut() };
    let Ok(msg) = env.get_string(&msg).map(String::from) else { return std::ptr::null_mut() };
    env.new_string(call(Path::new(&root), &msg)).map(|v| v.into_raw()).unwrap_or(std::ptr::null_mut())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_corrupt_offline_removal_and_cancellation() {
        let root = std::env::temp_dir().join(format!("botkins-asr-test-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let run = |v: Value| serde_json::from_str::<Value>(&call(&root, &v.to_string())).unwrap();
        assert_eq!(run(json!({"op":"check"}))["installed"], false);
        assert_eq!(run(json!({"op":"open","id":5}))["error"], true);
        std::fs::write(root.join(pack::VAD), b"broken").unwrap();
        assert_eq!(run(json!({"op":"open","id":5}))["error"], true);
        run(json!({"op":"abort","id":7}));
        assert_eq!(run(json!({"op":"install","id":7}))["error"], true);
        assert_eq!(run(json!({"op":"push","id":7}))["error"], true);
        assert_eq!(run(json!({"op":"remove"})), json!({}));
        std::fs::remove_dir(root).unwrap();
    }
}
