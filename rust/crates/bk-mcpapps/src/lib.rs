//! MCP Apps in chat: the views a tool of an MCP server declares, shown with the tool's own result.
//!
//! Follows `desktop/desktop/mcp-apps.mjs` for what `bk-mcp` does not hold: the views (their page, policy and
//! limits), the cards in a turn, a view's own calls back into its server, and the `mcpApps.*` calls. The
//! connections, tool lists, failures and the model's calls are `bk_mcp::hub::Hub`'s.

pub mod calls;
pub mod csp;
pub mod feature;
pub mod store;
pub mod views;

pub use bk_mcp::{names::result_text, names::safe_to_repeat};
pub use bk_tools::mcp_catalog::proxy_name;
pub use csp::{ViewCsp, Visibility, view_csp, view_of, visibility_of};
pub use feature::install;
pub use views::{Options, Views};
