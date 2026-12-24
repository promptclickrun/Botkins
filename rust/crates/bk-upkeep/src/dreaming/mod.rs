//! Dreaming: at night a bot puts its memory in order, writes what it learned about working with the
//! person, and closes the repairs that are done (`dreaming.mjs`).

mod build;
mod days;
mod files;
mod pass;
pub mod validate;

pub use bk_memory::synthesis::{apply_whole_context_cap, read_synthesis_markdown, render_synthesis_context, trim_synthesis_body, wrap_synthesis};
pub use build::{build_alignment_state, build_dream_markdown, build_synthesis_markdown, dream_prompt, read_alignment_state};
pub use days::{DayActivity, DayChat, DayMessage, dream_rel_path, local_date_string, previous_date_string};
pub use pass::Dream;
pub use validate::*;
