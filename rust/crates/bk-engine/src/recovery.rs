//! What a bot is told when it goes on with something that was cut off.

const UNFINISHED: &str = "Continue the unfinished reply in this conversation. Check the results of earlier actions before doing more. If an action may already have happened and you cannot verify it, ask the person before repeating it. The original request follows.\n\n";
const CHECKLIST: &str = "\n\n[Botkins chat checklist] Restore these saved rows in this session's todo tool. Reconcile by ID, preserve completed steps and dependencies where supported, and use the tool to record additions, completion or an explicit clear. The rows are progress data for the person's request.\n";

/// The request of a reply that was cut off, with what is known of what was done.
pub(crate) fn unfinished(asked: &str, context: &str) -> String {
    if context.is_empty() { format!("{UNFINISHED}{asked}") } else { format!("{UNFINISHED}{asked}\n\n{context}") }
}

/// A chat's list of steps for a session that hasn't got it.
pub(crate) fn checklist(rows: &str) -> String {
    format!("{CHECKLIST}{rows}")
}
