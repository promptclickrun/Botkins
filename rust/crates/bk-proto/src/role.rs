//! Who is on the other end of a connection.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Workspace,
    Link,
    Harness,
    Tools,
    Cli,
    /// The desktop app around the host: its window, dialogs, notifications and the screen.
    Shell,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Workspace => "workspace",
            Role::Link => "link",
            Role::Harness => "harness",
            Role::Tools => "tools",
            Role::Cli => "cli",
            Role::Shell => "shell",
        }
    }

    pub fn parse(text: &str) -> Option<Role> {
        Some(match text {
            "workspace" => Role::Workspace,
            "link" => Role::Link,
            "harness" => Role::Harness,
            "tools" => Role::Tools,
            "cli" => Role::Cli,
            "shell" => Role::Shell,
            _ => return None,
        })
    }
}

/// The first request on every connection to the workspace.
pub const HELLO: &str = "hello";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Hello {
    pub role: Role,
    pub pid: u32,
    pub version: String,
    /// A random secret of this boot, handed to each child by the supervisor in `BOTKINS_BOOT`.
    /// A connection that does not know it is refused (the socket's folder is private as well).
    pub boot: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HelloReply {
    /// New on every start of the workspace. A phone that holds parts of another epoch gets a full set.
    pub epoch: String,
    pub version: String,
    pub data_dir: String,
    pub protocol: u32,
}

/// A request the workspace sends to the link and the harness just before it stops on purpose, so
/// they end quietly when its connection closes. A role answers `true`. Without it, a closed
/// connection means the workspace crashed and the role ends with an error (it is started again).
pub const HOST_STOPPING: &str = "host.stopping";
