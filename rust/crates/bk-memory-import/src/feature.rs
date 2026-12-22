//! The local file picker and the six `botMemoryImport*` handlers of `runtime.mjs`.
//!
//! What a call's arguments may hold is checked before it gets here (`memoryImportArgs` in `link/methods.mjs`, ported by `bk-methods`);
//! the importer checks again what it depends on. Only the owner imports: a member's call is refused.

use std::sync::Arc;

use bk_base::{Error, Result, Value, json};
use bk_core::{BoxFuture, Call, Feature, Registry, Workspace};
use bk_memory::Remembers;
use bk_upkeep::runner::Upkeep;

use crate::importer::{Importer, Options};

fn owner_only(call: &Call) -> Result<()> {
    if call.caller.is_owner() { Ok(()) } else { Err(Error::new("Only the owner can do that.")) }
}

/// Local paths never cross the Link. Other computers send chunks through the
/// remote dialog, and the archive reader checks the file again when opening it.
async fn pick_zip(call: Call) -> Result<Value> {
    owner_only(&call)?;
    if !call.caller.is_local() {
        return Err(Error::new("Choose the ZIP file on this computer."));
    }
    let options = json!({
        "title": "Choose an AI data export ZIP",
        "properties": ["openFile"],
        "filters": [{"name":"ZIP archive", "extensions":["zip"]}]
    });
    let paths = tokio::select! {
        biased;
        _ = call.cancel.cancelled() => return Ok(Value::Null),
        _ = call.ws.closing().cancelled() => return Ok(Value::Null),
        answer = async { call.ws.host.choose_open(options).await } => answer?,
    };
    let Some(path) = paths.and_then(|paths| paths.into_iter().next()) else { return Ok(Value::Null) };
    // Even metadata can block on a mounted volume.
    let stat = tokio::task::spawn_blocking(move || std::fs::symlink_metadata(&path).map(|meta| (path, meta))).await;
    let Ok(Ok((path, meta))) = stat else { return Err(Error::new("Could not read that ZIP file.")) };
    if !meta.is_file() {
        return Err(Error::new("Choose a regular .zip file."));
    }
    if meta.len() == 0 {
        return Err(Error::new("That ZIP file is empty."));
    }
    if meta.len() > crate::limits::MAX_ZIP_BYTES {
        return Err(Error::new("That ZIP file is too big to import (100 MiB at most)."));
    }
    if call.cancel.is_cancelled() || call.ws.closing().is_cancelled() {
        return Ok(Value::Null);
    }
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else { return Err(Error::new("Could not read that ZIP file.")) };
    let Some(chosen) = path.to_str() else { return Err(Error::new("Could not read that ZIP file.")) };
    Ok(json!({"path":chosen, "name":name, "size":meta.len()}))
}

/// Puts the import in the host: its calls, and the clean-up when the host stops. Staged archives that an earlier run left are removed now.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, memory: Arc<Remembers>, upkeep: Arc<Upkeep>, options: Options) -> Arc<Importer> {
    let importer = Importer::new(ws, memory, upkeep, options);
    ws.add_feature(importer.clone());
    registry.call("pickMemoryImportZip", pick_zip);

    let me = importer.clone();
    registry.call("botMemoryImportConnectors", move |call| {
        let me = me.clone();
        async move {
            owner_only(&call)?;
            me.connectors_status(call.args.text(0)).await
        }
    });
    let me = importer.clone();
    registry.work("botMemoryImportUploadChunk", move |call| {
        owner_only(call)?;
        me.upload_chunk(call.args.text(0), call.args.at(1))
    });
    let me = importer.clone();
    registry.call("botMemoryImportParse", move |call| {
        let me = me.clone();
        async move {
            owner_only(&call)?;
            // A path on this computer is for the window of this computer; a phone gives an upload.
            me.parse(call.args.text(0), call.args.at(1), call.caller.is_local()).await
        }
    });
    let me = importer.clone();
    registry.work("botMemoryImportStatus", move |call| {
        owner_only(call)?;
        me.status(call.args.text(0), call.args.at(1))
    });
    let me = importer.clone();
    registry.work("botMemoryImportConfirm", move |call| {
        owner_only(call)?;
        me.confirm(call.args.text(0), call.args.at(1), call.args.at(2))
    });
    let me = importer.clone();
    registry.work("botMemoryImportCancel", move |call| {
        owner_only(call)?;
        me.cancel(call.args.text(0), call.args.at(1))
    });
    importer
}

impl Feature for Importer {
    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        let me = self.me.upgrade();
        Box::pin(async move {
            if let Some(me) = me {
                me.close().await;
            }
        })
    }
}
