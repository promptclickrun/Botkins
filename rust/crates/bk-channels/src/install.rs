//! Puts channels in the host: the calls of the Settings › Channels page, the `channels` field the
//! apps show, and the part of a bot's instructions that tells it where a chat comes from.
//!
//! Follows the `channel…` handlers of desktop/desktop/runtime.mjs. Every one is for the owner only
//! (the Link table says so too); a member who gets here anyway is refused in plain words.

use std::sync::Arc;

use bk_base::{Error, Result, Value};
use bk_core::{Call, Registry, Workspace};

use crate::manager::{ChannelManager, Ports};

const OWNER_ONLY: &str = "Only the owner can do that.";

fn owner(call: &Call) -> Result<()> {
    if call.caller.is_owner() { Ok(()) } else { Err(Error::new(OWNER_ONLY)) }
}

/// `id ?? null`: the first place, or nothing.
fn reference(call: &Call, at: usize) -> Value {
    call.args.at(at).clone()
}

/// Makes the manager of this workspace and registers everything it answers and shows.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, ports: Ports) -> Arc<ChannelManager> {
    let manager = ChannelManager::new(ws, ports);

    registry.show("channels", &["channels"], {
        let manager = manager.clone();
        move |_, state| manager.list_in(state)
    });
    registry.says("channel", {
        let manager = manager.clone();
        move |prompting| manager.system_instructions(prompting.state, prompting.chat)
    });

    registry.answer("channelsList", {
        let manager = manager.clone();
        move |call| {
            owner(call)?;
            Ok(manager.list_in(&call.ws.read()))
        }
    });
    registry.call("channelRemoteBots", {
        let manager = manager.clone();
        move |call| {
            let manager = manager.clone();
            async move {
                owner(&call)?;
                Ok(Value::Array(manager.remote_bots().await))
            }
        }
    });
    registry.call("channelAdd", {
        let manager = manager.clone();
        move |call| {
            let manager = manager.clone();
            async move {
                owner(&call)?;
                let input = if call.args.at(0).is_null() { Value::Object(Default::default()) } else { call.args.at(0).clone() };
                manager.add(&call.ws, &input).await
            }
        }
    });
    registry.call("channelUpdate", {
        let manager = manager.clone();
        move |call| {
            let manager = manager.clone();
            async move {
                owner(&call)?;
                let patch = if call.args.at(1).is_null() { Value::Object(Default::default()) } else { call.args.at(1).clone() };
                manager.update(&call.ws, call.args.at(0), &patch).await
            }
        }
    });
    registry.call("channelRemove", {
        let manager = manager.clone();
        move |call| {
            let manager = manager.clone();
            async move {
                owner(&call)?;
                manager.remove(&call.ws, call.args.at(0)).await
            }
        }
    });
    registry.call("channelBind", {
        let manager = manager.clone();
        move |call| {
            let manager = manager.clone();
            async move {
                owner(&call)?;
                manager.bind(&call.ws, call.args.at(0), call.args.at(1), call.args.at(2)).await
            }
        }
    });
    registry.answer("channelSetPolicy", {
        let manager = manager.clone();
        move |call| {
            owner(call)?;
            let patch = if call.args.at(1).is_null() { Value::Object(Default::default()) } else { call.args.at(1).clone() };
            manager.set_policy(&call.ws, call.args.at(0), &patch)
        }
    });
    registry.call("channelPause", {
        let manager = manager.clone();
        move |call| {
            let manager = manager.clone();
            async move {
                owner(&call)?;
                manager.pause(&call.ws, call.args.at(0)).await
            }
        }
    });
    registry.call("channelResume", {
        let manager = manager.clone();
        move |call| {
            let manager = manager.clone();
            async move {
                owner(&call)?;
                manager.resume(&call.ws, call.args.at(0)).await
            }
        }
    });
    registry.answer("channelPairList", {
        let manager = manager.clone();
        move |call| {
            owner(call)?;
            Ok(Value::Array(manager.pair_list(&call.ws, &reference(call, 0))))
        }
    });
    registry.call("channelPairApprove", {
        let manager = manager.clone();
        move |call| {
            let manager = manager.clone();
            async move {
                owner(&call)?;
                manager.pair_approve(&call.ws, call.args.at(0), call.args.at(1)).await
            }
        }
    });
    registry.answer("channelPairDeny", {
        let manager = manager.clone();
        move |call| {
            owner(call)?;
            manager.pair_deny(&call.ws, call.args.at(0), call.args.at(1))
        }
    });
    registry.call("channelTest", {
        let manager = manager.clone();
        move |call| {
            let manager = manager.clone();
            async move {
                owner(&call)?;
                manager.test(&call.ws, call.args.at(0)).await
            }
        }
    });
    registry.answer("channelLogs", {
        let manager = manager.clone();
        move |call| {
            owner(call)?;
            let options = if call.args.at(1).is_null() { Value::Object(Default::default()) } else { call.args.at(1).clone() };
            manager.logs(&call.ws, call.args.at(0), &options)
        }
    });
    registry.answer("channelNotifyDestinations", {
        let manager = manager.clone();
        move |call| {
            owner(call)?;
            let wanted = call.args.at(0).as_str().filter(|id| !id.is_empty()).map(|id| Value::String(id.to_owned())).unwrap_or(Value::Null);
            Ok(Value::Array(manager.notify_destinations(&call.ws, &wanted)))
        }
    });

    ws.put_channels(manager.clone());
    ws.add_feature(manager.clone());
    manager
}
