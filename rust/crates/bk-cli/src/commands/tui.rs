//! The commands of `desktop/cli/commands/tui.mjs`.

use crate::{
    context::Context,
    output::{Result, usage},
    tree::Node,
};

/// The commands of `cli/commands/tui.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("tui", Node::leaf("Open the dashboard: the service, devices, bots, chats, routines and the log, and a way in to every command", "botkins tui", tui)
                .details("Keys: the arrows or 1 to 6 change the tab, up and down move the selection, : opens the commands screen (every area of the command line, its state, and a line to run one of its commands), ? shows every key, q quits. It needs a terminal; for a script, use the other commands with --json.")),
    ]
}

fn tui(context: &mut Context) -> Result<i32> {
    if !context.stdin.is_tty() || !context.stdout.is_tty() || context.json {
        return Err(usage("The dashboard needs a terminal. In a script, use `botkins status --json` and the other commands."));
    }
    crate::tui::run::dashboard(context)
}
