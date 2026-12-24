//! Bots that help each other within a turn, subagents, and work that outlives the turn that started it.

pub mod active_work;
pub mod children;
pub mod dispatch;
pub mod install;
pub mod models;
pub mod peers;
pub mod port;
pub mod remote;
pub mod rows;
pub mod subagents;
pub mod teamwork;
pub mod text;

use std::{collections::HashMap, sync::Arc};

use parking_lot::Mutex;

use children::Children;
use port::Ports;
use remote::Outgoing;

/// Everything teamwork keeps while the host runs.
pub struct Hub {
    pub ports: Ports,
    pub children: Children,
    pub outgoing: Arc<Outgoing>,
    /// The subagents of each run, in the order they started.
    /// One lock for each teammate session.
    pub(crate) locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// The requests from other computers that are being answered, by id of their receipt.
    pub(crate) dispatching: Mutex<HashMap<String, Arc<dispatch::Task>>>,
    pub(crate) subs: Mutex<HashMap<String, Vec<Arc<subagents::Sub>>>>,
    glances: rows::Glances,
}

impl Hub {
    pub fn new(ports: Ports) -> Arc<Self> {
        let outgoing = Arc::new(Outgoing::new(ports.peers.clone()));
        Arc::new(Self {
            ports,
            children: Children::default(),
            outgoing,
            subs: Mutex::new(HashMap::new()),
            dispatching: Mutex::new(HashMap::new()),
            locks: Mutex::new(HashMap::new()),
            glances: rows::Glances::default(),
        })
    }
}
