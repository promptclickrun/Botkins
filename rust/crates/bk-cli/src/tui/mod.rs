//! The full-screen dashboard (`cli/tui/`): the screen is drawn from one state ([`view`]), the commands screen reads the command
//! tree ([`menu`]), keys come from the terminal ([`keys`]), and [`app`] ties them to the service.

pub mod app;
pub mod keys;
pub mod menu;
pub mod run;
pub mod state;
pub mod view;
