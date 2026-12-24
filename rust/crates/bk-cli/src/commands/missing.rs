//! The commands that have no code in this build yet. Each keeps its help and its place in `help --json`, and fails with "is
//! not in this build yet" when it is run. The test below keeps this list the same as the tree, so a command that is written
//! is taken off it in the same change.

/// The words of each command still to write, in the order of the tree.
pub const MISSING: &[&str] = &[];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::Node;

    fn pending(commands: &[(&'static str, Node)], path: &[&str], out: &mut Vec<String>) {
        for (name, node) in commands {
            let mut here = path.to_vec();
            here.push(name);
            if node.pending {
                out.push(here.join(" "));
            }
            pending(&node.commands, &here, out);
        }
    }

    #[test]
    fn the_table_names_every_command_still_missing() {
        let mut found = Vec::new();
        pending(&crate::commands::tree(), &[], &mut found);
        assert_eq!(found, MISSING, "the commands with no code and the table of them differ");
    }
}
