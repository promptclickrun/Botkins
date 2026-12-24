//! Puts the views in the host: the `mcpApps.*` calls, and the clean-up when chats go.
//!
//! Follows `mcpAppHandlers` of `desktop/desktop/mcp-apps.mjs` and the table of `desktop/desktop/runtime.mjs` that spreads
//! it. The person is the call's own caller; an argument names one only for this computer's own window.

use std::sync::Arc;

use bk_base::Json;
use bk_core::{Call, Feature, Registry, Workspace};
use bk_mcp::hub::Hub;
use bk_state::State;

use crate::{
    calls::CallOptions,
    views::{Options, Views},
};

/// Who a call is for: the caller, and for this computer's own window the person it names at `place`.
fn person(call: &Call, place: usize) -> String {
    let named = call.args.text(place).map(bk_base::js::trim).filter(|name| !name.is_empty());
    if call.caller.is_local() { named.unwrap_or(bk_core::OWNER).to_owned() } else { call.caller.person.clone() }
}

impl Feature for Views {
    fn chats_go(&self, _ws: &Arc<Workspace>, state: &mut State, chats: &[String]) {
        self.remove_chats(state, chats);
    }
}

/// Puts the views in the host. Called once, when it starts, after the servers are.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, hub: Arc<Hub>, options: Options) -> Arc<Views> {
    let views = Views::new(ws.clone(), hub, options);
    ws.add_feature(views.clone());
    ws.services.put(views.clone());
    let me = views.clone();
    registry.work("mcpApps.view", move |call| {
        let html = call.args.options(2).yes("html");
        me.view(call.args.text(0), call.args.text(1), html, &person(call, 3))
    });
    let me = views.clone();
    registry.call("mcpApps.callTool", move |call| {
        let me = me.clone();
        async move {
            let options = call.args.options(4);
            let approval_id = options.text("approvalId").map(bk_base::js::trim).unwrap_or("");
            let caller = person(&call, 5);
            let how = CallOptions { approved: options.yes("approved"), approval_id, caller: &caller };
            me.call_tool(call.args.text(0), call.args.text(1), call.args.at(2), call.args.0.get(3), how).await
        }
    });
    let me = views.clone();
    registry.call("mcpApps.readResource", move |call| {
        let me = me.clone();
        async move { me.read_resource(call.args.text(0), call.args.text(1), call.args.at(2), &person(&call, 3)).await }
    });
    views
}
