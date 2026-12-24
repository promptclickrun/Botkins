//! Puts the areas of control calls together (the end of `controlApi`).

use std::sync::Arc;

use bk_core::Workspace;

use crate::{api::Api, terminal::Terminal};

/// Every control call. A name that two areas give is a mistake in this crate, and stops the host at once.
pub fn build(ws: &Arc<Workspace>, terminal: &Arc<dyn Terminal>) -> Api {
    let mut api = Api::default();
    crate::service::add(&mut api);
    crate::bots::add(&mut api);
    crate::botmore::add(&mut api);
    crate::chat::add(&mut api);
    crate::chatmore::add(&mut api);
    crate::chatread::add(&mut api);
    crate::projects::add(&mut api);
    crate::tasks::add(&mut api);
    crate::spaces::add(&mut api);
    crate::credentials::add(&mut api);
    crate::guarded::add(&mut api);
    crate::outside::add(&mut api);
    crate::voice::add(&mut api);
    crate::wiki::add(&mut api);
    crate::sharing::add(&mut api);
    crate::team::add(&mut api);
    crate::tools::add(&mut api);
    crate::plugins::add(&mut api);
    crate::routines::add(&mut api);
    crate::prefs::add(&mut api);
    crate::thin::add(&mut api, terminal.profile().is_some());
    crate::plugins::pass_through(&mut api, ws);
    api
}
