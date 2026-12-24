//! Sending a file in parts (`upload.ts`).
//!
//! Only the part that has not been acknowledged is kept in memory, even while waiting for a new path.
//! Over the relay a file is cut to 25 MiB at most; a larger one needs a direct or peer connection.

use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::error::Failure;
use crate::peer::LinkTransport;
use crate::relay::{Direction, Way, next_transfer_chunk_bytes, transfer_yield_ms};
use crate::wire::BoxFut;

/// The most a relay carries as one file.
pub const RELAY_FILE_BYTES: u64 = 25 * 1024 * 1024;

/// What is sent: a file the caller can read from anywhere.
#[async_trait]
pub trait UploadSource: Send + Sync {
    fn name(&self) -> &str;
    fn size(&self) -> u64;
    /// An id the computer keeps the partial file under, stable for the whole transfer.
    fn upload_id(&self) -> &str;
    /// `count` bytes from `offset`. Fewer is an error unless it is the end.
    async fn read(&self, offset: u64, count: usize) -> Result<Vec<u8>, String>;
    /// The bytes as the text the call carries (base64).
    fn encode(&self, bytes: &[u8]) -> String;
    /// When cancelled, the transfer stops.
    fn cancel(&self) -> Option<&CancellationToken> {
        None
    }
    fn on_progress(&self, _fraction: f64) {}
    fn on_paused(&self, _paused: bool) {}
}

/// Waits `ms`, or until `cancel`.
pub async fn pause_transfer(ms: u64, cancel: Option<&CancellationToken>) {
    match cancel {
        Some(token) => tokio::select! {
            () = tokio::time::sleep(Duration::from_millis(ms)) => {}
            () = token.cancelled() => {}
        },
        None => tokio::time::sleep(Duration::from_millis(ms)).await,
    }
}

fn check(cancel: Option<&CancellationToken>) -> Result<(), Failure> {
    if cancel.is_some_and(CancellationToken::is_cancelled) { Err(Failure::Cancelled) } else { Ok(()) }
}

fn number(value: &Value, key: &str) -> Option<u64> {
    value.get(key).and_then(Value::as_u64)
}

/// Sends the file part by part through `send`, which makes the `link.upload` call.
pub async fn stream_upload(
    source: &dyn UploadSource,
    transport: &(dyn Fn() -> Option<LinkTransport> + Send + Sync),
    pressure: &(dyn Fn() -> f64 + Send + Sync),
    send: &(dyn Fn(Value) -> BoxFut<'static, Result<Value, Failure>> + Send + Sync),
) -> Result<Value, Failure> {
    let (size, name) = (source.size(), source.name().to_owned());
    if size == 0 {
        return Err(Failure::transport(format!("\"{name}\" is empty or its size is unavailable.")));
    }
    let cancel = source.cancel();
    let large = size > RELAY_FILE_BYTES;
    let mut offset: u64 = 0;
    let mut previous: Option<Value> = None;
    let mut current: Option<usize> = None;
    let mut rtt_ms: Option<f64> = None;
    loop {
        let way = if transport() == Some(LinkTransport::Relay) { Way::Relay } else { Way::Direct };
        let level = if way == Way::Relay { pressure() } else { 0.0 };
        let delay = transfer_yield_ms(way, rtt_ms.unwrap_or(0.0), level);
        if delay > 0 {
            pause_transfer(delay, cancel).await;
        }
        check(cancel)?;
        let chunk = next_transfer_chunk_bytes(current, way, Direction::Upload, rtt_ms, level, None);
        current = Some(chunk);
        let count = (chunk as u64).min(size - offset) as usize;
        let bytes = source.read(offset, count).await.map_err(Failure::Transport)?;
        check(cancel)?;
        if bytes.is_empty() || bytes.len() > count {
            return Err(Failure::transport(format!("\"{name}\" changed while uploading. Attach it again.")));
        }
        let last = offset + bytes.len() as u64 == size;
        let data = source.encode(&bytes);
        let started = Instant::now();
        let mut part = Map::new();
        match &previous {
            Some(held) => {
                part.insert("id".into(), held.get("id").cloned().unwrap_or(Value::Null));
                if held.get("acceptsOffset").is_some_and(|accepts| accepts.as_bool() == Some(true) || accepts.as_f64().is_some_and(|n| n != 0.0)) {
                    part.insert("offset".into(), json!(offset));
                }
            }
            None => {
                part.insert("uploadId".into(), json!(source.upload_id()));
            }
        }
        if large {
            part.insert("totalBytes".into(), json!(size));
        }
        part.insert("name".into(), json!(name));
        part.insert("data".into(), json!(data));
        part.insert("last".into(), json!(last));
        let result = send(Value::Object(part)).await?;
        check(cancel)?;
        offset += bytes.len() as u64;
        let truthy = |key: &str| result.get(key).is_some_and(|value| !value.is_null() && value.as_bool() != Some(false) && value.as_str() != Some(""));
        let confirmed = number(&result, "size") == Some(offset) && if last { truthy("path") } else { truthy("id") && (!large || truthy("acceptsOffset")) };
        if !confirmed {
            return Err(Failure::transport(format!("The computer didn't confirm the upload of \"{name}\". Attach it again.")));
        }
        source.on_progress(offset as f64 / size as f64);
        if last {
            return Ok(result);
        }
        previous = Some(result);
        rtt_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
    }
}
