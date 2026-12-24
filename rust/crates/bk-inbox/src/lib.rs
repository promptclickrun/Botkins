//! Agents outside this computer that the person let in, and the Inbox that holds what they ask.
//!
//! Follows the `external-agents/*` and `external-inbox/*` modules of the JavaScript host, with
//! `external-agents-ipc.mjs`, `external-work.mjs`, `inbox-actions.mjs` and `inbox-todos.mjs`.

pub mod a2a;
pub mod a2a_client;
pub mod a2a_peer;
pub mod api;
pub mod bindings;
pub mod blobs;
pub mod contract;
pub mod delivery;
pub mod fault;
pub mod hooks;
pub mod identity;
pub mod install;
pub mod ipc;
pub mod mcp;
pub mod net;
pub mod notifications;
pub mod policy;
pub mod principals;
pub mod reply;
pub mod routes;
pub mod schema;
pub mod service;
pub mod store;
pub mod todos;
pub mod tools;
pub mod transport;
pub mod util;
pub mod webhook_delivery;
pub mod webhooks;
pub mod work;
