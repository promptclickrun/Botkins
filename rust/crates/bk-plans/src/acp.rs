//! The programs that speak the Agent Client Protocol (https://agentclientprotocol.com) and are model
//! providers: each keeps its own sign-in, models and sessions. `ACP_AGENTS` of
//! `providers/acp/agents.mjs`. `bk-acp` runs them.

/// One of the programs.
pub struct AcpProgram {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub command: &'static str,
    /// What makes the program speak the protocol on its standard input and output.
    pub args: &'static [&'static str],
    /// The command that signs in, when the program has one.
    pub sign_in: Option<&'static str>,
    /// The program keeps its sign-in under `XDG_DATA_HOME`: a member's own folder for data would lose it.
    pub data_home_holds_sign_in: bool,
}

pub const ACP_PROGRAMS: [AcpProgram; 4] = [
    AcpProgram {
        id: "grok",
        name: "Grok",
        description: "Your xAI plan, through the Grok CLI.",
        command: "grok",
        args: &["agent", "stdio"],
        sign_in: Some("grok login"),
        data_home_holds_sign_in: false,
    },
    AcpProgram {
        id: "kiro",
        name: "Kiro",
        description: "Your Kiro plan, through the Kiro CLI.",
        command: "kiro-cli",
        args: &["acp", "--agent-engine=v3", "--auth-method=cli"],
        sign_in: Some("kiro-cli login"),
        data_home_holds_sign_in: cfg!(target_os = "linux"),
    },
    AcpProgram {
        id: "antigravity",
        name: "Antigravity",
        description: "Your Google account, through the Antigravity CLI.",
        command: "agy",
        args: &["acp"],
        sign_in: None,
        data_home_holds_sign_in: false,
    },
    AcpProgram {
        id: "fx",
        name: "fx",
        description: "Your fx plan, through the fx CLI.",
        command: "fx",
        args: &["acp"],
        sign_in: Some("fx login"),
        data_home_holds_sign_in: false,
    },
];

/// The program of a provider, if it is one of these.
pub fn program(provider: &str) -> Option<&'static AcpProgram> {
    ACP_PROGRAMS.iter().find(|program| program.id == provider)
}

/// The program that is started under this name, if it is one of these.
pub fn by_command(command: &str) -> Option<&'static AcpProgram> {
    ACP_PROGRAMS.iter().find(|program| program.command == command)
}
