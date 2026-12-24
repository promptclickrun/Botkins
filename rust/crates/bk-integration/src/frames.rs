//! The pages of html blocks (`ws.frames` of desktop/frames.mjs) for the routines and panels.
//!
//! The store is the one the cards keep (`bk_cards::frames::Frames`): its files, its panel databases, its versions and its
//! records in the state. Nothing is copied here; this only answers the routines' [`Frames`] port with it.
//!
//! The port is called by whoever holds the state, and passes it on: every call here works on the records that state holds, and
//! never asks the workspace or the store for it, so no lock is taken here, nor held across an await.

use std::sync::Arc;

use bk_base::{Error, Json, Result, Value, json};
use bk_cards::frames::{CreateOptions, FrameFields, Frames as Shared, MAX_FRAME_DATA, UpdateOptions, frame_fields};
use bk_routines::outside::Frames;
use bk_state::State;

const NO_DATABASE: &str = "This panel does not have a SQLite database enabled. Publish it with sqlite: true first.";

/// The pages of html blocks, as the routines ask for them.
pub struct HostFrames {
    shared: Arc<Shared>,
}

impl HostFrames {
    /// The pages kept by `shared`, the store the cards installed (`HostFrames::new(cards.frames.clone())`).
    pub fn new(shared: Arc<Shared>) -> Self {
        Self { shared }
    }

    /// The store itself, for what the port doesn't ask (`rollback`, `page`, `chat_for`).
    pub fn shared(&self) -> &Arc<Shared> {
        &self.shared
    }

    /// The store, once the record says the frame has a database. A frame that isn't kept, or has none, makes none.
    fn database(&self, state: &State, frame: &str) -> Result<&Shared> {
        Shared::get(state, frame)?;
        if !self.shared.has_sqlite(state, frame) {
            return Err(Error::new(NO_DATABASE));
        }
        Ok(&self.shared)
    }
}

/// The page as the store keeps it, from `{ html, json }`; the checks of `frameFields` hold.
fn page_fields(page: &Value) -> Result<FrameFields> {
    let mut fields = frame_fields(page.at("html"), None)?;
    if let Some(data) = page.text("json") {
        if bk_base::js::len(data) > MAX_FRAME_DATA {
            return Err(Error::new(format!("Keep an html block's data under {} characters of JSON.", bk_base::js::grouped(MAX_FRAME_DATA as f64))));
        }
        fields.json = data.to_owned();
    }
    Ok(fields)
}

impl Frames for HostFrames {
    fn fields(&self, page: &Value) -> Result<Value> {
        let fields = frame_fields(page.at("html"), page.has("data").then(|| page.at("data")))?;
        Ok(json!({"html": fields.html, "json": fields.json}))
    }

    fn create(&self, state: &mut State, owner: &str, bot: &str, page: &Value, options: &Value) -> Result<String> {
        let fields = page_fields(page)?;
        let options = CreateOptions {
            sqlite: options.yes("sqlite"),
            versioned: options.yes("versioned"),
            title: options.text("title").map(str::to_owned),
            revision: options.whole("revision"),
        };
        self.shared.create(state, owner, Some(bot).filter(|bot| !bot.is_empty()), &fields, &options)
    }

    fn update(&self, state: &mut State, frame: &str, page: &Value, options: &Value) -> Result<()> {
        let fields = page_fields(page)?;
        let options = UpdateOptions {
            sqlite: options.yes("sqlite"),
            title: options.text("title").map(str::to_owned),
            revision: options.whole("revision"),
            previous_title: options.text("previousTitle").map(str::to_owned),
            previous_revision: options.whole("previousRevision"),
        };
        self.shared.update(state, frame, &fields, &options).map(|_| ())
    }

    fn html(&self, state: &State, frame: &str) -> String {
        self.shared.html(state, frame).unwrap_or_default()
    }

    fn data(&self, state: &State, frame: &str) -> Value {
        self.shared.data(state, frame).unwrap_or(Value::Null)
    }

    fn has_sqlite(&self, state: &State, frame: &str) -> bool {
        self.shared.has_sqlite(state, frame)
    }

    fn versions(&self, state: &State, frame: &str) -> Value {
        self.shared.versions(state, frame).unwrap_or_else(|_| json!({"hasSqlite": false, "versions": []}))
    }

    fn remove_owner(&self, state: &mut State, owner: &str, keep: &[String]) {
        self.shared.remove_owner(state, owner, keep);
    }

    fn recover_rollback(&self, state: &mut State, frame: &str) {
        let _ = self.shared.recover_pending_rollback(state, frame);
    }

    fn query(&self, state: &State, frame: &str, sql: &str, params: &Value) -> Result<Value> {
        let shared = self.database(state, frame)?;
        shared.sqlite.query(frame, sql, Some(params).filter(|params| !params.is_null())).map(|found| found.to_value())
    }

    fn exec(&self, state: &State, frame: &str, sql: &str, params: &Value) -> Result<Value> {
        let shared = self.database(state, frame)?;
        shared.sqlite.exec(frame, sql, Some(params).filter(|params| !params.is_null())).map(|done| done.to_value())
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use bk_cards::frames::{MAX_FRAME_HTML, is_frame_id};
    use bk_core::{Headless, Opening, Sender, Workspace};
    use bk_routines::{
        outside::{Outside, Spaces},
        panels::{Panels, RunInfo},
    };
    use bk_state::{Chat, Docs, Options, Store};
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct Fixture {
        _dir: tempfile::TempDir,
        store: Arc<Store>,
        frames: HostFrames,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let store = Store::open(&dir.path().join("data"), Options::default()).expect("a store");
        let frames = HostFrames::new(Arc::new(Shared::new(&dir.path().join("data"))));
        Fixture { _dir: dir, store, frames }
    }

    /// The port, each call with the state its caller holds for that call alone.
    impl Fixture {
        fn folder(&self) -> &Path {
            self.frames.shared().dir()
        }

        fn record(&self, id: &str) -> Option<Value> {
            Shared::get(&self.store.read(), id).ok()
        }

        fn page(&self, html: &str, data: Option<Value>) -> Value {
            let mut page = json!({"html": html});
            if let Some(data) = data {
                page["data"] = data;
            }
            self.frames.fields(&page).expect("a checked page")
        }

        fn panel(&self, owner: &str, html: &str, data: Option<Value>, sqlite: bool) -> String {
            let page = self.page(html, data);
            self.create(owner, "bot-1", &page, &json!({"versioned": true, "sqlite": sqlite, "title": "First", "revision": 1})).expect("a frame")
        }

        fn create(&self, owner: &str, bot: &str, page: &Value, options: &Value) -> Result<String> {
            self.frames.create(&mut self.store.write(), owner, bot, page, options)
        }

        fn update(&self, frame: &str, page: &Value, options: &Value) -> Result<()> {
            self.frames.update(&mut self.store.write(), frame, page, options)
        }

        fn html(&self, frame: &str) -> String {
            self.frames.html(&self.store.read(), frame)
        }

        fn data(&self, frame: &str) -> Value {
            self.frames.data(&self.store.read(), frame)
        }

        fn has_sqlite(&self, frame: &str) -> bool {
            self.frames.has_sqlite(&self.store.read(), frame)
        }

        fn versions(&self, frame: &str) -> Value {
            self.frames.versions(&self.store.read(), frame)
        }

        fn remove_owner(&self, owner: &str, keep: &[String]) {
            self.frames.remove_owner(&mut self.store.write(), owner, keep);
        }

        fn recover_rollback(&self, frame: &str) {
            self.frames.recover_rollback(&mut self.store.write(), frame);
        }

        fn query(&self, frame: &str, sql: &str, params: &Value) -> Result<Value> {
            self.frames.query(&self.store.read(), frame, sql, params)
        }

        fn exec(&self, frame: &str, sql: &str, params: &Value) -> Result<Value> {
            self.frames.exec(&self.store.read(), frame, sql, params)
        }
    }

    #[test]
    fn a_page_is_checked_into_its_fields() {
        let host = fixture();
        let kept = host.frames.fields(&json!({"html": "<p>hi</p>", "data": {"n": [1, 2], "ok": true}})).unwrap();
        assert_eq!(kept, json!({"html": "<p>hi</p>", "json": r#"{"n":[1,2],"ok":true}"#}));
        assert_eq!(host.frames.fields(&json!({"html": "<p>hi</p>"})).unwrap()["json"], "null");
        assert_eq!(host.frames.fields(&json!({"html": "<p>hi</p>", "data": null})).unwrap()["json"], "null");
        for page in [json!({}), json!({"html": "  \n"}), json!({"html": 4})] {
            assert_eq!(host.frames.fields(&page).unwrap_err().message(), "An html block needs its page in `html`.");
        }
        let long = "x".repeat(MAX_FRAME_HTML + 1);
        assert_eq!(host.frames.fields(&json!({"html": long})).unwrap_err().message(), "Keep an html block under 300,000 characters.");
        let data = json!({"data": "y".repeat(MAX_FRAME_DATA)});
        assert_eq!(
            host.frames.fields(&json!({"html": "-", "data": data})).unwrap_err().message(),
            "Keep an html block's data under 200,000 characters of JSON."
        );
        let oversize = json!({"html": "<p/>", "json": "z".repeat(MAX_FRAME_DATA + 1)});
        assert_eq!(host.create("chat:c", "b", &oversize, &json!({})).unwrap_err().message(), "Keep an html block's data under 200,000 characters of JSON.");
        assert!(host.store.read().key("frames").is_null());
    }

    #[test]
    fn a_page_makes_a_frame_that_updates_in_place() {
        let host = fixture();
        let id = host.panel("panel:p1", "<p>one</p>", Some(json!({"count": 1})), false);
        assert!(is_frame_id(&id));
        let record = host.record(&id).expect("its record is in the state");
        assert_eq!(
            (record.text("owner"), record.text("botId"), record.whole("liveVersion"), record.whole("versionCount")),
            (Some("panel:p1"), Some("bot-1"), Some(1), Some(1))
        );
        assert_eq!(host.html(&id), "<p>one</p>");
        assert_eq!(host.data(&id), json!({"count": 1}));
        let versions = host.versions(&id);
        assert_eq!((versions.whole("liveVersion"), versions.list("versions").len(), versions.at("hasSqlite")), (Some(1), 1, &json!(false)));
        assert_eq!(versions.list("versions")[0].text("title"), Some("First"));

        let next = host.page("<p>two</p>", Some(json!({"count": 2})));
        host.update(&id, &next, &json!({"title": "Second", "revision": 2})).unwrap();
        assert_eq!((host.html(&id).as_str(), host.data(&id)), ("<p>two</p>", json!({"count": 2})));
        let versions = host.versions(&id);
        assert_eq!((versions.whole("liveVersion"), versions.list("versions").len()), (Some(2), 2));
        assert_eq!(versions.list("versions")[0].text("title"), Some("Second"));
        let record = host.record(&id).unwrap();
        assert_eq!((record.whole("liveVersion"), record.whole("versionCount")), (Some(2), Some(2)));

        // Kept html with new data only, as a block sent without its page is.
        let same = json!({"html": host.html(&id), "json": r#"{"count":3}"#});
        host.update(&id, &same, &json!({"previousTitle": "Second", "previousRevision": 2})).unwrap();
        assert_eq!((host.html(&id).as_str(), host.data(&id)), ("<p>two</p>", json!({"count": 3})));
        assert_eq!(host.versions(&id).whole("liveVersion"), Some(3));
    }

    #[test]
    fn a_frame_that_was_never_versioned_gets_its_first_version_on_update() {
        let host = fixture();
        let id = host.create("chat:c1", "bot-1", &host.page("<p>card</p>", None), &json!({})).unwrap();
        assert_eq!(host.record(&id).unwrap().whole("liveVersion"), None);
        assert_eq!(host.versions(&id).list("versions").len(), 1);
        host.update(&id, &host.page("<p>next</p>", None), &json!({"previousTitle": "Old", "previousRevision": 4, "title": "New", "revision": 5})).unwrap();
        let versions = host.versions(&id);
        let list = versions.list("versions");
        assert_eq!((list.len(), versions.whole("liveVersion")), (2, Some(2)));
        assert_eq!((list[1].text("title"), list[1].whole("revision")), (Some("Old"), Some(4)));
        assert_eq!(host.data(&id), Value::Null);
    }

    #[test]
    fn an_unknown_frame_is_refused_or_empty() {
        let host = fixture();
        let missing = "00000000-0000-0000-0000-000000000000";
        assert_eq!(host.update(missing, &host.page("<p/>", None), &json!({})).unwrap_err().message(), "This view no longer exists.");
        for id in [missing, "../escape", ""] {
            assert_eq!((host.html(id).as_str(), host.data(id), host.has_sqlite(id)), ("", Value::Null, false));
            assert_eq!(host.versions(id).list("versions").len(), 0);
            assert!(host.query(id, "select 1", &Value::Null).is_err());
            assert!(host.exec(id, "create table t (a)", &Value::Null).is_err());
        }
        assert!(!host.folder().join(format!("{missing}.db")).exists());
        host.recover_rollback(missing);
    }

    #[test]
    fn an_owner_loses_only_its_own_frames() {
        let host = fixture();
        let a1 = host.panel("panel:a", "<p>a1</p>", None, true);
        let a2 = host.panel("panel:a", "<p>a2</p>", None, false);
        let b = host.panel("panel:b", "<p>b</p>", Some(json!({"b": true})), true);
        let card = host.create("chat:a", "bot-1", &host.page("<p>c</p>", None), &json!({})).unwrap();
        assert!(host.has_sqlite(&a1));

        host.remove_owner("panel:a", std::slice::from_ref(&a2));
        assert!(host.record(&a1).is_none() && host.record(&a2).is_some());
        assert_eq!(host.html(&a1), "");
        for ext in [".html", ".json", ".db"] {
            assert!(!host.folder().join(format!("{a1}{ext}")).exists(), "{a1}{ext}");
        }
        assert!(!host.folder().join(format!("{a1}.versions")).exists());
        assert_eq!(host.html(&a2), "<p>a2</p>");

        host.remove_owner("panel:a", &[]);
        assert!(host.record(&a2).is_none());
        assert_eq!(host.html(&a2), "");
        assert_eq!((host.html(&b).as_str(), host.data(&b), host.has_sqlite(&b)), ("<p>b</p>", json!({"b": true}), true));
        assert_eq!(host.html(&card), "<p>c</p>");
        let kept: Vec<_> = Shared::all(&host.store.read()).iter().filter_map(|frame| frame.text("id").map(str::to_owned)).collect();
        assert_eq!(kept.len(), 2);
        assert!(kept.contains(&b) && kept.contains(&card));

        host.remove_owner("panel:nobody", &[]);
        host.remove_owner("panel:b", &[]);
        host.remove_owner("chat:a", &[]);
        assert!(Shared::all(&host.store.read()).is_empty());
        let left: Vec<_> = std::fs::read_dir(host.folder()).unwrap().flatten().map(|entry| entry.file_name()).collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn a_panel_database_is_made_asked_and_refused_what_is_not_allowed() {
        let host = fixture();
        let plain = host.panel("panel:p", "<p>no db</p>", None, false);
        for refused in [host.query(&plain, "select 1", &Value::Null), host.exec(&plain, "create table t (a)", &Value::Null)] {
            assert_eq!(refused.unwrap_err().message(), NO_DATABASE);
        }
        assert!(!host.folder().join(format!("{plain}.db")).exists());

        let id = host.panel("panel:q", "<p>db</p>", None, true);
        assert!(host.has_sqlite(&id) && host.folder().join(format!("{id}.db")).exists());
        host.exec(&id, "create table notes (id integer primary key, body text)", &Value::Null).unwrap();
        let done = host.exec(&id, "insert into notes (body) values (?)", &json!(["first"])).unwrap();
        assert_eq!((done.whole("changes"), done.whole("lastInsertRowid")), (Some(1), Some(1)));
        let found = host.query(&id, "select id, body from notes", &Value::Null).unwrap();
        assert_eq!(found["rows"], json!([{"id": 1, "body": "first"}]));
        assert_eq!(found["columns"], json!(["id", "body"]));

        for sql in [
            "drop table notes",
            "insert into notes (body) values ('x')",
            "attach database 'x.db' as other",
            "select 1; select 2",
            "pragma writable_schema = on",
            "",
        ] {
            assert!(host.query(&id, sql, &Value::Null).is_err(), "query: {sql}");
        }
        for sql in [
            "select * from notes",
            "attach database 'x.db' as other",
            "drop table missing_table",
            "insert into nope values (1)",
            "create table t (a); drop table t",
        ] {
            assert!(host.exec(&id, sql, &Value::Null).is_err(), "exec: {sql}");
        }
        assert!(host.exec(&id, "insert into notes (body) values (?)", &json!({"a": 1})).is_err());
        let still = host.query(&id, "select count(*) as n from notes", &Value::Null).unwrap();
        assert_eq!(still["rows"], json!([{"n": 1}]));
    }

    #[test]
    fn a_new_version_keeps_the_database_it_leaves_and_a_rollback_gives_it_back() {
        let host = fixture();
        let id = host.panel("panel:r", "<p>v1</p>", Some(json!({"v": 1})), true);
        host.exec(&id, "create table t (a integer)", &Value::Null).unwrap();
        host.exec(&id, "insert into t values (1)", &Value::Null).unwrap();
        host.update(&id, &host.page("<p>v2</p>", Some(json!({"v": 2}))), &json!({"title": "Two", "revision": 2})).unwrap();
        host.exec(&id, "insert into t values (2)", &Value::Null).unwrap();
        let versions = host.versions(&id);
        assert_eq!(versions.whole("liveVersion"), Some(2));
        let list = versions.list("versions");
        assert_eq!((list[0].yes("live"), list[1].yes("hasDbSnapshot")), (true, true));

        let rolled = host.frames.shared().rollback(&mut host.store.write(), &id, "v1").unwrap();
        assert_eq!((rolled.version, rolled.restored_db), (1, true));
        assert_eq!((host.html(&id).as_str(), host.data(&id)), ("<p>v1</p>", json!({"v": 1})));
        assert_eq!(host.query(&id, "select a from t order by a", &Value::Null).unwrap()["rows"], json!([{"a": 1}]));
        assert_eq!(host.versions(&id).whole("liveVersion"), Some(1));
        assert_eq!(host.record(&id).unwrap().whole("liveVersion"), Some(1));
        assert!(host.frames.shared().rollback(&mut host.store.write(), &id, "../v1").is_err());
        assert!(host.frames.shared().rollback(&mut host.store.write(), &id, "v9").is_err());
        assert_eq!(host.html(&id), "<p>v1</p>");
    }

    #[test]
    fn a_rollback_that_was_cut_short_is_finished_before_the_page_is_read() {
        let host = fixture();
        let id = host.panel("panel:s", "<p>v1</p>", Some(json!({"v": 1})), true);
        host.exec(&id, "create table t (a integer)", &Value::Null).unwrap();
        host.update(&id, &host.page("<p>v2</p>", Some(json!({"v": 2}))), &json!({})).unwrap();
        host.exec(&id, "insert into t values (7)", &Value::Null).unwrap();

        // What a rollback to v2's earlier generation leaves when the host stopped right after its commit point.
        let root = host.folder().join(format!("{id}.versions"));
        let stage = root.join(".rollback-stage");
        std::fs::create_dir_all(&stage).unwrap();
        std::fs::write(stage.join("index.html"), "<p>staged</p>").unwrap();
        std::fs::write(stage.join("data.json"), r#"{"v":"staged"}"#).unwrap();
        std::fs::write(root.join("rollback.pending.json"), json!({"frameId": id, "versionId": "v1", "version": 1, "hasDbSnap": false}).to_string()).unwrap();

        host.recover_rollback(&id);
        assert!(!root.join("rollback.pending.json").exists() && !stage.exists());
        assert_eq!((host.html(&id).as_str(), host.data(&id)), ("<p>staged</p>", json!({"v": "staged"})));
        assert_eq!(host.versions(&id).whole("liveVersion"), Some(1));
        assert_eq!(host.record(&id).unwrap().whole("liveVersion"), Some(1));

        // A stage with no commit never was: the page stays what it was.
        std::fs::create_dir_all(&stage).unwrap();
        std::fs::write(stage.join("index.html"), "<p>never</p>").unwrap();
        host.recover_rollback(&id);
        assert!(!stage.exists());
        assert_eq!(host.html(&id), "<p>staged</p>");

        // A journal that names another frame is thrown away without touching this one.
        std::fs::write(root.join("rollback.pending.json"), json!({"frameId": "someone-else", "versionId": "v1"}).to_string()).unwrap();
        host.recover_rollback(&id);
        assert!(!root.join("rollback.pending.json").exists());
        assert_eq!(host.html(&id), "<p>staged</p>");
    }

    #[test]
    fn one_held_state_serves_every_call_and_keeps_the_records_it_holds() {
        let host = fixture();
        let (id, other) = {
            let mut state = host.store.write();
            let page = host.page("<p>one</p>", Some(json!([1])));
            let id = host.frames.create(&mut state, "panel:z", "bot-1", &page, &json!({"versioned": true, "title": "T", "revision": 3})).unwrap();
            let other = host.frames.create(&mut state, "panel:y", "", &page, &json!({})).unwrap();
            // What the caller wrote a moment ago is read back from the state it holds, not from a copy made by the store.
            assert_eq!((host.frames.html(&state, &id).as_str(), host.frames.data(&state, &id)), ("<p>one</p>", json!([1])));
            assert_eq!(Shared::get(&state, &other).unwrap().text("botId"), None);
            host.frames.update(&mut state, &id, &host.page("<p>two</p>", None), &json!({"revision": 4})).unwrap();
            assert_eq!(Shared::get(&state, &id).unwrap().whole("liveVersion"), Some(2));
            assert_eq!(host.frames.versions(&state, &id).list("versions")[0].whole("revision"), Some(4));
            host.frames.recover_rollback(&mut state, &id);
            host.frames.remove_owner(&mut state, "panel:y", &[]);
            assert!(Shared::get(&state, &other).is_err());
            (id, other)
        };
        assert!(host.record(&other).is_none());
        assert_eq!((host.record(&id).unwrap().whole("versionCount"), host.html(&id).as_str()), (Some(2), "<p>two</p>"));
    }

    #[test]
    fn the_database_of_a_frame_is_reached_only_through_its_record() {
        let host = fixture();
        let plain = host.panel("panel:p", "<p>none</p>", None, false);
        let id = host.panel("panel:q", "<p>db</p>", None, true);
        let state = host.store.read();
        // A database file with no record to own it is no database of any frame.
        let stray = "11111111-2222-4333-8444-555555555555";
        host.frames.shared().sqlite.exec(stray, "create table t (a)", None).unwrap();
        assert!(host.folder().join(format!("{stray}.db")).exists());
        for sql in ["select 1", "create table t (a)"] {
            assert_eq!(host.frames.query(&state, stray, sql, &Value::Null).unwrap_err().message(), "This view no longer exists.");
            assert_eq!(host.frames.exec(&state, stray, sql, &Value::Null).unwrap_err().message(), "This view no longer exists.");
            assert_eq!(host.frames.query(&state, &plain, sql, &Value::Null).unwrap_err().message(), NO_DATABASE);
            assert_eq!(host.frames.exec(&state, &plain, sql, &Value::Null).unwrap_err().message(), NO_DATABASE);
        }
        assert!(!host.folder().join(format!("{plain}.db")).exists());
        assert_eq!(host.frames.exec(&state, &id, "create table t (a)", &Value::Null).unwrap().whole("changes"), Some(0));
        assert_eq!(host.frames.query(&state, &id, "select count(*) as n from t", &Value::Null).unwrap()["rows"], json!([{"n": 0}]));
    }

    /// A host with one space and the pages of `frames`: what `Panels` needs to write, and nothing else.
    struct Rig {
        frames: HostFrames,
    }

    struct Home;

    impl Spaces for Home {
        fn of(&self, _: &State, _: &Value) -> Value {
            json!({"id": "home", "sourceId": "home", "name": "Today"})
        }

        fn today(&self, _: &mut State, _: &str) -> Value {
            json!({"id": "home", "sourceId": "home", "name": "Today"})
        }

        fn can_all(&self, _: &State, _: &Value, _: &[String]) -> Option<&'static str> {
            Some("own")
        }
    }

    #[async_trait::async_trait]
    impl Outside for Rig {
        fn spaces(&self) -> &dyn Spaces {
            &Home
        }

        fn frames(&self) -> &dyn Frames {
            &self.frames
        }
    }

    fn written(panels: &Panels, ws: &Arc<Workspace>, state: &mut State, key: &str, revision: Option<i64>, blocks: Value, sqlite: bool) -> Result<Value> {
        let turn = ws.people(state).turn(&Chat::default(), &Sender::of(&json!({})));
        let mut args = json!({"key": key, "title": "Board", "blocks": blocks, "sqlite": sqlite});
        if let Some(revision) = revision {
            args["revision"] = revision.into();
        }
        panels.write(ws, state, "bot-1", "chat-1", &args, &RunInfo::default(), &turn)
    }

    #[test]
    fn a_panel_written_under_the_held_state_creates_updates_and_deletes_its_pages() {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let shared = Arc::new(Shared::new(ws.dir()));
        let panels = Panels::new(Arc::new(Rig { frames: HostFrames::new(shared.clone()) }));
        let page = |html: &str, n: i64| json!([{"type": "html", "html": html, "data": {"n": n}}, {"type": "badges", "items": [{"label": "ok"}]}]);

        // A guard is taken once, and every call under it is given it: asking the store again would panic.
        let mut state = ws.write();
        let made = written(&panels, &ws, &mut state, "board", None, page("<p>one</p>", 1), true).unwrap();
        assert_eq!(made.whole("revision"), Some(1));
        let panel = state.docs(Docs::Panels)[0].clone();
        let frame = panel.list("blocks")[0].text("frame").unwrap().to_owned();
        let panel_id = panel.text("id").unwrap().to_owned();
        let record = Shared::get(&state, &frame).unwrap();
        let owner = format!("panel:{panel_id}");
        assert_eq!(
            (record.text("owner"), record.text("botId"), record.whole("liveVersion"), record.yes("sqlite")),
            (Some(owner.as_str()), Some("bot-1"), Some(1), true)
        );
        assert_eq!((shared.html(&state, &frame).unwrap().as_str(), shared.data(&state, &frame).unwrap()), ("<p>one</p>", json!({"n": 1})));
        assert_eq!(panel.whole("frameRev"), Some(1));

        // The same key and revision update the same frame in place, and the version before is kept.
        let again = written(&panels, &ws, &mut state, "board", Some(1), page("<p>two</p>", 2), true).unwrap();
        assert_eq!(again.whole("revision"), Some(2));
        let panel = state.docs(Docs::Panels)[0].clone();
        assert_eq!(panel.list("blocks")[0].text("frame"), Some(frame.as_str()));
        assert_eq!(Shared::all(&state).len(), 1);
        let record = Shared::get(&state, &frame).unwrap();
        assert_eq!((record.whole("liveVersion"), record.whole("versionCount")), (Some(2), Some(2)));
        assert_eq!((shared.html(&state, &frame).unwrap().as_str(), shared.data(&state, &frame).unwrap()), ("<p>two</p>", json!({"n": 2})));
        let shown = panels.readable(&state, &panel, true);
        assert_eq!((shown.list("blocks")[0].whole("liveVersion"), shown.list("blocks")[0].yes("sqlite")), (Some(2), true));
        assert_eq!(shown.list("blocks")[0].at("data"), &json!({"n": 2}));

        // A write that is refused leaves the pages, and their records, as they were.
        let stale = written(&panels, &ws, &mut state, "board", Some(1), page("<p>stale</p>", 9), true).unwrap_err();
        assert_eq!(stale.message(), "Panel changed. List your panels and use the current revision.");
        let too_long = json!([{"type": "html", "html": "x".repeat(300_001)}]);
        assert!(written(&panels, &ws, &mut state, "board", Some(2), too_long, true).is_err());
        assert_eq!(shared.html(&state, &frame).unwrap(), "<p>two</p>");
        assert_eq!(Shared::get(&state, &frame).unwrap().whole("versionCount"), Some(2));

        // Dropping its html block removes the page, and a second panel's page is not touched.
        let other = written(&panels, &ws, &mut state, "other", None, page("<p>other</p>", 5), false).unwrap();
        assert_eq!(other.whole("revision"), Some(1));
        let other_frame = state.docs(Docs::Panels)[1].list("blocks")[0].text("frame").unwrap().to_owned();
        written(&panels, &ws, &mut state, "board", Some(2), json!([{"type": "badges", "items": [{"label": "ok"}]}]), false).unwrap();
        assert!(Shared::get(&state, &frame).is_err());
        assert_eq!(shared.html(&state, &frame).unwrap_err().message(), "This view no longer exists.");
        assert!(!shared.file(&frame, "html").exists() && !shared.file(&frame, "db").exists());
        assert_eq!(shared.html(&state, &other_frame).unwrap(), "<p>other</p>");

        // Deleting a panel removes its pages with it.
        let other_panel = state.docs(Docs::Panels)[1].text("id").unwrap().to_owned();
        panels.change(&mut state, &other_panel, "delete").unwrap();
        assert!(Shared::all(&state).is_empty());
        assert!(!shared.file(&other_frame, "html").exists());
        assert_eq!(state.docs(Docs::Panels).len(), 1);
        drop(state);
        let left: Vec<_> = std::fs::read_dir(shared.dir()).unwrap().flatten().map(|entry| entry.file_name()).collect();
        assert!(left.is_empty(), "{left:?}");
    }
}
