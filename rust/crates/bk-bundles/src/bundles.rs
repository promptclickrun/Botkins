//! The wiring: one receiver per workspace, the `migrate.*` answer for the node host, and the five `nodeConvert*` calls. Follows
//! `receiveMigration` in `node-convert.mjs` and the `nodeConvert*` calls of `runtime.mjs`.
//!
//! `install` runs once when the host starts, before the node host is opened; the node host is then given `Bundles` as its
//! `Conversions`, and told back with [`Bundles::bind`]. Nothing here runs on a timer. Work happens when a call or a peer asks,
//! and at a start for what a stop cut off.
//!
//! One computer goes on only when what the other says is on its disk: an import, the switch of its routines and a removal are
//! answered once the database there has them.

use std::{path::Path, sync::Arc};

use async_trait::async_trait;
use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, now_ms};
use bk_convert::{
    plan::{build_conversion_plan, conversion_targets, summarize_job},
    receive::{Destination, ImportRequest, Receiver},
    run::run_conversion,
    snapshot::{finish_interrupted_undo, list_conversion_snapshots, pending_undo, resume_undo, undo_conversion, undo_is_ours},
    source::{Remote, RemoteHost, Source},
};
use bk_core::{BoxFuture, Call, Feature, Registry, Workspace};
use bk_node::{host::NodeHost, ports::Conversions};
use bk_prefs::feature::PrefsFeature;
use bk_state::State;
use bk_teamwork::{
    peers::{Peer, Peers},
    remote::peer_capabilities,
};

use crate::{
    hooks::Hooks,
    import::{Sender, import_bundle},
    local::{Home, Local},
    notes::{self, DESTINATION_NOT_SAVED, NOT_SAVED, unsaved},
    readback::read_back,
    remove::{self, remove_bot},
    restore::UNFINISHED,
    routines,
    view::View,
};
use bk_convert::source::Removal;

/// The owner's other computers as a conversion reaches them.
struct PeersRemote(Arc<dyn Peers>);

#[async_trait]
impl Remote for PeersRemote {
    fn available(&self) -> bool {
        self.0.available()
    }

    async fn hosts(&self) -> Result<Vec<RemoteHost>> {
        Ok(self.0.hosts(true).await?.into_iter().map(|host| RemoteHost { server_id: host.server_id, pin: host.pin }).collect())
    }

    async fn capable_hosts(&self) -> Result<Vec<Value>> {
        Ok(peer_capabilities(self.0.as_ref(), None, None).await?.list("hosts").to_vec())
    }

    async fn call(&self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> Result<Value> {
        self.0.call(server, operation, payload, pin).await
    }
}

/// This computer as the side that takes a bot in.
pub(crate) struct Dest(Arc<Home>);

#[async_trait]
impl Destination for Dest {
    fn dir(&self) -> &Path {
        self.0.dir()
    }

    /// A workspace that is gone belongs to a host that is closing.
    fn closing(&self) -> bool {
        self.0.open().map_or(true, |local| local.ws.closing().is_cancelled())
    }

    fn import_record(&self, transfer_id: &str) -> Option<Value> {
        self.0.node().ok()?.with(|data| data.imports.get(transfer_id).cloned())
    }

    fn forget_import(&self, transfer_id: &str) {
        // A note left of an earlier import of it must not take anything back later.
        notes::drop_note(self.0.dir(), transfer_id);
        if let Ok(node) = self.0.node() {
            node.with(|data| data.imports.shift_remove(transfer_id));
            node.save();
        }
    }

    fn has_bot(&self, bot_id: &str) -> bool {
        self.0.open().is_ok_and(|local| local.ws.read().bot(bot_id).is_some())
    }

    fn read_back(&self, record: &Value) -> Result<Value> {
        let local = self.0.open()?;
        let state = local.ws.read();
        read_back(&View::new(&local.ws, &state, local.hooks.as_ref()), &local.frames(), record)
    }

    async fn remove_bot(&self, bot_id: &str) -> Result<bool> {
        match remove_bot(&self.0.open()?, bot_id, &|_| true).await {
            Ok(removal) => Ok(removal == Removal::Removed),
            Err(error) if error.message() == NOT_SAVED => Err(Error::new(DESTINATION_NOT_SAVED)),
            Err(error) => Err(error),
        }
    }

    async fn durable(&self, transfer_id: &str) -> Result<()> {
        let local = self.0.open()?;
        notes::settle(&local.ws, transfer_id).await.map_err(|error| unsaved(error, DESTINATION_NOT_SAVED))
    }

    async fn verify_peer(&self, peer: &str) -> Result<()> {
        let known = self.0.peer(peer).ok_or_else(|| Error::new("These computers must both belong to the same Botkins profile."))?;
        self.0.node()?.verify(&known).await
    }

    fn import_bundle(&self, request: ImportRequest<'_>) -> Result<Value> {
        let name = self.0.peer(request.peer).map(|peer| peer.name).unwrap_or_default();
        import_bundle(&self.0.open()?, &Sender { server_id: request.peer, name: &name }, &request)
    }

    fn activate_routines(&self, transfer_id: &str, now: i64) -> Result<u64> {
        self.switch_routines(
            transfer_id,
            |state, bot| routines::activate(state, bot, now),
            |record| {
                record.put("status", "committed");
                record.put("routinesActivated", true);
                record.put("activatedAt", now);
            },
        )
    }

    fn disable_routines(&self, transfer_id: &str) -> Result<u64> {
        self.switch_routines(transfer_id, routines::deactivate, |record| {
            record.put("status", "rolled_back");
            record.put("routinesActivated", false);
        })
    }
}

impl Dest {
    /// Turns the routines of an imported bot on or off and notes it in the record of the transfer, saved in one change: the
    /// database never has a part of it.
    fn switch_routines(&self, transfer_id: &str, switch: impl FnOnce(&mut State, &str) -> u64, note: impl FnOnce(&mut Value)) -> Result<u64> {
        let record = self.import_record(transfer_id).ok_or_else(|| Error::new("Unknown migration transfer."))?;
        let (local, node) = (self.0.open()?, self.0.node()?);
        let switched = {
            let mut state = local.ws.write();
            let switched = switch(&mut state, record.text("targetBotId").unwrap_or_default());
            node.with(|data| {
                if let Some(held) = data.imports.get_mut(transfer_id) {
                    note(held);
                }
            });
            node.save_into(&mut state);
            switched
        };
        local.ws.mark("nodeHost");
        Ok(switched)
    }
}

/// What the node host and the apps reach conversions through.
pub struct Bundles {
    home: Arc<Home>,
    receiver: Arc<Receiver<Dest>>,
    remote: Arc<PeersRemote>,
    /// Held while a conversion runs, so a second one is refused and not mixed into the first.
    running: Arc<tokio::sync::Mutex<()>>,
}

impl Bundles {
    /// Tells where the node host is, once it is open.
    pub fn bind(&self, node: &Arc<NodeHost>) {
        self.home.bind(node);
    }

    /// This computer as a conversion reads it, for as long as the caller keeps it.
    pub fn local(&self) -> Result<Local> {
        self.home.open()
    }

    /// Waits until no conversion or undo is at work here, what a start goes on with included.
    pub async fn idle(&self) {
        let _turn = self.running.lock().await;
    }

    /// Brings to its end what a stop cut off and what this computer can finish by itself: the removals of bots that moved,
    /// and an undo that has nothing left to ask of another computer. It comes before anything else of the host: nobody has
    /// written to a bot that is leaving, or in a workspace that the backup is about to replace, and no routine runs here as
    /// well as where its bot is now.
    pub async fn settle(&self) {
        let Ok(local) = self.local() else { return };
        let Ok(_turn) = self.running.try_lock() else { return };
        if pending_undo(local.dir()).is_none() {
            remove::finish_pending(&local).await;
        } else if undo_is_ours(local.dir()) {
            self.go_on_with_undo(&local).await;
        }
    }

    /// Goes on with an undo that still has to ask other computers.
    async fn recover(&self) {
        let Ok(local) = self.local() else { return };
        self.go_on_with_undo(&local).await;
        self.announce();
    }

    async fn go_on_with_undo(&self, local: &Local) {
        let Some(snapshot_id) = pending_undo(local.dir()) else { return };
        let remote: &dyn Remote = self.remote.as_ref();
        // Without the person asking, it waits for a computer that cannot be reached and does not go on without it.
        if let Err(error) = resume_undo(local, Some(remote), true).await {
            tracing::error!("Conversion undo: {}", error.message());
            if let Ok(node) = self.home.node() {
                node.with(|data| {
                    for job in data.jobs.iter_mut().filter(|job| job.text("snapshotId") == Some(snapshot_id.as_str())) {
                        job.put("error", format!("{UNFINISHED}: {}", error.message()));
                        job.put("updatedAt", now_ms());
                    }
                });
                node.save();
            }
        }
    }

    fn listening(&self) -> bool {
        self.home.node().ok().and_then(|node| node.adapters().link.clone()).is_some_and(|link| link.listening())
    }

    fn announce(&self) {
        if let Some(link) = self.home.node().ok().and_then(|node| node.adapters().link.clone()) {
            link.announce();
        }
    }

    /// What a plan or a run was given, with this computer's suggested name when it names none. A name that was given,
    /// even an empty one, is left for the plan to judge.
    fn named(local: &Local, given: &Value) -> Value {
        let mut input = if given.is_object() { given.clone() } else { json!({}) };
        if input.get("nodeName").is_none() {
            input.put("nodeName", local.suggested_name());
        }
        input
    }

    /// The node host as the apps see it, with whether the Link listens.
    fn shown(&self, view: &Value) -> Value {
        let mut view = view.clone();
        view.put("listening", self.listening());
        view
    }

    async fn targets(&self) -> Result<Vec<Value>> {
        if !self.remote.available() {
            return Ok(Vec::new());
        }
        Ok(conversion_targets(&self.remote.capable_hosts().await?))
    }
}

impl Conversions for Bundles {
    fn snapshots(&self) -> Vec<Value> {
        list_conversion_snapshots(self.home.dir())
    }

    fn summarize_job(&self, job: &Value) -> Value {
        summarize_job(job)
    }

    fn receive_migration(&self, peer: &Peer, operation: &str, payload: Value) -> BoxFuture<Result<Value>> {
        self.home.remember_peer(peer);
        let receiver = self.receiver.clone();
        let (server, operation) = (peer.server_id.clone(), operation.to_owned());
        Box::pin(async move { receiver.receive(&server, &operation, &payload).await })
    }
}

/// Goes on, when the host starts, with what [`Bundles::settle`] could not finish without another computer.
struct Recovery(Arc<Bundles>);

impl Feature for Recovery {
    fn start(&self, _ws: &Arc<Workspace>) {
        let me = self.0.clone();
        if pending_undo(me.home.dir()).is_none() {
            return;
        }
        // Taken before anyone can ask, so no conversion or undo starts beside this.
        let Ok(turn) = me.running.clone().try_lock_owned() else { return };
        tokio::spawn(async move {
            let _turn = turn;
            me.recover().await;
        });
    }
}

/// Puts conversions in the workspace and the registry. Once, when the host starts, before the node host is opened.
///
/// Calls: `nodeConvertInspect`, `nodeConvertPlan`, `nodeConvertRun`, `nodeConvertStatus` and `nodeConvertUndo`. The folders
/// that a stop left halfway, by an undo or an import, are put in order first. The rest of what it cut off is for
/// [`Bundles::settle`], before the features start, and what needs another computer goes on when they do. Give the result to the node host as `Adapters::conversions`, then call [`Bundles::bind`] with the node host.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, peers: Arc<dyn Peers>, hooks: Arc<dyn Hooks>, prefs: Arc<PrefsFeature>) -> Arc<Bundles> {
    if let Err(error) = finish_interrupted_undo(ws.dir()) {
        tracing::error!("Conversion undo: {}", error.message());
    }
    notes::recover_imports(ws);
    notes::clear_scratch(ws.dir());
    remove::recover(ws.dir());
    let home = Home::new(ws, hooks, prefs);
    let bundles = Arc::new(Bundles {
        home: home.clone(),
        receiver: Arc::new(Receiver::new(Dest(home))),
        remote: Arc::new(PeersRemote(peers)),
        running: Arc::new(tokio::sync::Mutex::new(())),
    });

    ws.add_feature(Arc::new(Recovery(bundles.clone())));

    let me = bundles.clone();
    registry.call("nodeConvertInspect", move |_call: Call| {
        let me = me.clone();
        async move {
            let local = me.local()?;
            let mut out = local.inventory().as_object().cloned().unwrap_or_default();
            out.insert("targets".into(), Value::Array(me.targets().await?));
            out.insert("nodeHost".into(), me.shown(&local.node_host_view()));
            out.insert("suggestedName".into(), json!(local.suggested_name()));
            Ok(Value::Object(out))
        }
    });

    let me = bundles.clone();
    registry.call("nodeConvertPlan", move |call: Call| {
        let me = me.clone();
        async move {
            let targets = me.targets().await?;
            let local = me.local()?;
            build_conversion_plan(&local.inventory(), &local.node_name(), local.dir(), &Bundles::named(&local, call.args.at(0)), &targets)
        }
    });

    let me = bundles.clone();
    registry.call("nodeConvertRun", move |call: Call| {
        let me = me.clone();
        async move {
            let Ok(_turn) = me.running.try_lock() else { return Err(Error::new("A conversion is already running.")) };
            let local = me.local()?;
            if pending_undo(local.dir()).is_some() {
                return Err(Error::new("An undo did not finish. Run Undo again first."));
            }
            let input = Bundles::named(&local, call.args.at(0));
            let progress = |_: Value| me.announce();
            let remote: &dyn Remote = me.remote.as_ref();
            let mut result = run_conversion(&local, Some(remote), &input, Some(&progress)).await?;
            let shown = me.shown(result.at("nodeHost"));
            result.put("nodeHost", shown);
            Ok(result)
        }
    });

    let me = bundles.clone();
    registry.answer("nodeConvertStatus", move |_| {
        let local = me.local()?;
        let mut out: Map = local.node_host_view().as_object().cloned().unwrap_or_default();
        out.insert("listening".into(), me.listening().into());
        let jobs = local.node().map(|node| node.with(|data| data.jobs.iter().map(summarize_job).collect::<Vec<_>>())).unwrap_or_default();
        out.insert("jobs".into(), Value::Array(jobs));
        Ok(Value::Object(out))
    });

    let me = bundles.clone();
    registry.call("nodeConvertUndo", move |call: Call| {
        let me = me.clone();
        async move {
            let Ok(_turn) = me.running.try_lock() else { return Err(Error::new("A conversion is already running.")) };
            let given = call.args.at(0);
            let id = if given.is_string() { given.as_str() } else { given.text("snapshotId") };
            let remote: &dyn Remote = me.remote.as_ref();
            let mut result = undo_conversion(&me.local()?, Some(remote), id).await?;
            me.announce();
            let shown = me.shown(result.at("nodeHost"));
            result.put("nodeHost", shown);
            Ok(result)
        }
    });

    bundles
}
