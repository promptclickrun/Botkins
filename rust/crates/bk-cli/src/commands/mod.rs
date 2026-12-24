//! Every command, one module for each file of `desktop/cli/commands/`, and the tree they make together
//! (`cli/commands/index.mjs`).
//!
//! A command that has no code in this build yet is built with `Node::pending`: it keeps its help and its place in
//! `help --json`, and when it is run it fails with "is not in this build yet". [`missing::MISSING`] names them.
//! To write one, replace `Node::pending(summary, usage)` with `Node::leaf(summary, usage, function)`.

use crate::tree::Node;

mod apps;
mod bots;
mod channels;
mod chats;
mod credentials;
mod doctor;
mod external;
mod feedback;
mod github;
mod hooks;
mod hosts;
mod identity;
mod images;
mod install;
mod learning;
mod link;
mod marketplace;
pub mod missing;
mod node;
mod payments;
mod people;
mod permissions;
mod plugins;
mod prefs;
mod profile;
mod projects;
mod proton_pass;
mod routines;
mod service;
mod settings;
mod sharing;
mod simulators;
mod spaces;
mod system;
mod team;
mod telemetry;
mod tools;
mod tui;
mod voice;
mod wiki;
mod workspace;
mod workspace_store;

type Commands = Vec<(&'static str, Node)>;

/// `{ ...target, ...items }`: a name that is there keeps its place and takes the new command.
fn spread(target: &mut Commands, items: Commands) {
    for (name, node) in items {
        match target.iter_mut().find(|(held, _)| *held == name) {
            Some(slot) => slot.1 = node,
            None => target.push((name, node)),
        }
    }
}

/// The tree of every command, in the order `help` lists them.
pub fn tree() -> Commands {
    let mut all = Commands::new();
    for part in [
        service::commands(),
        tui::commands(),
        install::commands(),
        link::commands(),
        workspace::commands(),
        tools::commands(),
        settings::commands(),
        profile::commands(),
        node::commands(),
        hosts::commands(),
        feedback::commands(),
        telemetry::commands(),
        learning::commands(),
        identity::commands(),
        marketplace::commands(),
        workspace_store::commands(),
    ] {
        spread(&mut all, part);
    }
    // What one bot has of the tools and skills is said under the bot: `botkins bots tools <bot>`.
    if let Some((_, bots)) = all.iter_mut().find(|(name, _)| *name == "bots") {
        spread(&mut bots.commands, tools::bot_tools());
    }
    // Plugins: to install, update and switch one on is to look at it first.
    if let Some((_, plugins)) = all.iter_mut().find(|(name, _)| *name == "plugins") {
        spread(&mut plugins.commands, plugins::plugin_commands());
    }
    // The rest of the workspace, one file for each area. A group that is there already gets the new commands.
    for area in [
        bots::commands(),
        chats::commands(),
        routines::commands(),
        hooks::commands(),
        projects::commands(),
        wiki::commands(),
        people::commands(),
        prefs::commands(),
        credentials::commands(),
        voice::commands(),
        images::commands(),
        spaces::commands(),
        sharing::commands(),
        team::commands(),
        apps::commands(),
        channels::commands(),
        github::commands(),
        payments::commands(),
        simulators::commands(),
        permissions::commands(),
    ] {
        for (word, group) in area {
            match all.iter_mut().find(|(held, _)| *held == word) {
                None => all.push((word, group)),
                Some((_, held)) => {
                    for (name, command) in group.commands {
                        if held.commands.iter().any(|(known, _)| *known == name) {
                            unreachable!("two commands have the name {word} {name}");
                        }
                        held.commands.push((name, command));
                    }
                }
            }
        }
    }
    all
}
