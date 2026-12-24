//! The skills of this computer: the shared ones Botkins keeps, the folders it reads, each bot's own (bundled, learned and from a marketplace),
//! and the script commands.
//!
//! This is the skills half of `desktop/desktop/integrations.mjs`; the tool servers are `bk-mcp`. [`install`] puts the [`SkillKeeper`] in the
//! workspace as the `Integrations` that `bk-plugins` asks for and as the `Skills` that `bk-learning` asks for. What `bk-prefs` asks about a bot's
//! skills (`initialize_bots`, writing, copying and deleting them) is a method of the keeper of the same name.

mod catalog;
mod disk;
mod feature;
mod keeper;
mod links;
mod private;
mod scripts;
mod shared;
mod sheet;

pub use disk::{is_plugin, is_skill_name, skill_file, skills_in};
pub use feature::install;
pub use keeper::{Alone, COMMAND_SKILL, Neighbours, Options, SkillKeeper, default_bundled_places, script_text, skills_state};
