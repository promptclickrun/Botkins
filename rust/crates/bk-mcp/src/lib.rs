//! The MCP servers a bot has: the person's list, their sign-in, a client for them, and the tools a turn gets.

mod calendar;
pub mod client;
pub mod credentials;
mod dispatch;
pub mod feature;
pub mod hooks;
pub mod hub;
pub mod integrations;
pub mod names;
pub mod oauth;
pub mod oauth_clients;
pub mod phone;
mod sends;
pub mod servers;
pub mod show_view;
pub mod spans;
pub mod tasks;
pub mod upstream;
