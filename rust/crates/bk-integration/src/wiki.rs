//! The workspace features that answer the wiki's lookups and keep its pasted files.

use std::{path::Path, sync::Arc};

use bk_base::{Error, Result, Value};
use bk_core::{BoxFuture, Workspace};
use bk_linkextras::{Route, Uploads};
use bk_plans::Plans;
use bk_state::{Bot, Chat, State};
use bk_teamwork::Hub;
use bk_wiki::{
    Feature,
    exports::ProviderLimits,
    mentions::{Alone, Outside},
    pasted::{Uploads as PasteUploads, WINDOW_UPLOADS},
};

/// Uses the Link upload store for window pastes, and the workspace's teamwork and provider plans.
/// Outside-agent wiki reads stay denied until the host supplies Inbox authorization.
pub fn install(wiki: &Feature, teamwork: &Arc<Hub>, uploads: &Arc<Uploads>, plans: &Arc<Plans>) {
    connect(wiki, teamwork, plans);
    connect_uploads(wiki, uploads);
}

pub fn connect(wiki: &Feature, teamwork: &Arc<Hub>, plans: &Arc<Plans>) {
    wiki.set_outside(Arc::new(MentionOutside(teamwork.clone())));
    wiki.set_limits(Arc::new(Limits(plans.clone())));
    wiki.set_usage_layout(Arc::new(bk_models::usage_layout::UsageDocument));
    wiki.set_wiki_layout(Arc::new(bk_wiki::WikiDocument));
}

/// Only the Inbox's own authorization for this request and page can grant access.
pub struct InboxReads(pub Arc<dyn bk_tasks::links::ExternalWork>);

impl bk_wiki::wiki::tools::ReadsAllowed for InboxReads {
    fn allows(&self, _: &Arc<Workspace>, state: &State, run: &bk_state::Run, action: &str, path: &str) -> bool {
        let Some(reference) = run.extra.get("inbox").filter(|value| value.is_object()) else { return false };
        self.0.check_read_tool(state, &run.chat_id, &bk_base::json!({"inbox": reference}), action, path, None)
    }
}

pub fn connect_uploads(wiki: &Feature, uploads: &Arc<Uploads>) {
    wiki.set_uploads(Arc::new(WindowUploads(uploads.clone())));
}

struct MentionOutside(Arc<Hub>);

impl Outside for MentionOutside {
    fn member_file(&self, ws: &Workspace, state: &State, member: &str, real: &Path) -> bool {
        Alone.member_file(ws, state, member, real)
    }

    fn external_names(&self, ws: &Workspace, state: &State, chat: &Chat, bots: &[Bot]) -> Vec<String> {
        self.0.external_names(ws, state, chat, bots)
    }

    // The Task Board counts an epic's child tasks for the "@" list and for what a mention says.
    fn epic_progress(&self, _: &Workspace, state: &State, epic: &Value) -> Option<Value> {
        Some(bk_tasks::cx::epic_progress_in(state, epic))
    }
}

struct WindowUploads(Arc<Uploads>);

impl PasteUploads for WindowUploads {
    fn put(&self, device: &str, request: Value) -> BoxFuture<Result<Value>> {
        let window = device == WINDOW_UPLOADS;
        let uploads = self.0.clone();
        Box::pin(async move {
            if !window {
                return Err(Error::new("That file can't be attached."));
            }
            // Pasting uses standard parts, not the large-file route for direct Link connections.
            uploads.put(WINDOW_UPLOADS, &request, Route::Relay).await
        })
    }
}

struct Limits(Arc<Plans>);

impl ProviderLimits for Limits {
    fn list(&self) -> BoxFuture<std::result::Result<Vec<Value>, String>> {
        let plans = self.0.clone();
        Box::pin(async move { Ok(plans.usage_list(false).await) })
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use bk_base::{Json, json};
    use bk_cards::artifacts::{Ctx, Record};
    use bk_core::{Args, Begin, Call, Caller, Headless, Opening, Registry, Turn, Use};
    use bk_linkextras::UploadsOptions;
    use bk_models::usage_export::{ExportLayout, HtmlParts};
    use bk_plans::{Config, cli::Machine};
    use bk_state::Run;
    use bk_teamwork::port::{Outside as TeamworkOutside, Ports, Principal};

    use super::*;

    struct Fixture {
        ws: Arc<Workspace>,
        registry: Registry,
        wiki: Arc<Feature>,
        uploads: Arc<Uploads>,
        plans: Arc<Plans>,
        _dir: tempfile::TempDir,
    }

    impl Fixture {
        fn new() -> anyhow::Result<Self> {
            let dir = tempfile::tempdir()?;
            let ws = Workspace::open(Opening {
                dir: dir.path().into(),
                version: "test".into(),
                host: Arc::new(Headless::default()),
                scrub: None,
                closing: Default::default(),
            })?;
            let mut registry = Registry::default();
            let wiki = bk_wiki::install(&ws, &mut registry);
            let uploads = Uploads::open(UploadsOptions::new(dir.path()));
            let mut config = Config::new(dir.path().into(), "test");
            config.only = vec!["openai-api".into()];
            config.update_auto_check = false;
            config.machine = Machine {
                env: Default::default(),
                home: dir.path().to_string_lossy().into_owned(),
                platform: bk_core::platform().into(),
                system_dirs: Some(Vec::new()),
                login: Some(Default::default()),
            };
            let plans = bk_plans::install_with(&ws, &mut registry, config)?;
            Ok(Self { ws, registry, wiki, uploads, plans, _dir: dir })
        }

        fn install(&self, teamwork: &Arc<Hub>) {
            install(&self.wiki, teamwork, &self.uploads, &self.plans);
        }

        async fn call(&self, method: &'static str, request: Value) -> Result<Value> {
            self.registry
                .dispatch(Call { ws: self.ws.clone(), method: method.into(), args: Args(vec![request]), caller: Caller::local(), cancel: Default::default() })
                .expect("registered call")
                .await
        }
    }

    struct Directory;

    impl TeamworkOutside for Directory {
        fn enabled(&self) -> bool {
            true
        }

        fn principals(&self) -> Vec<Principal> {
            [("allowed", "Writer"), ("denied", "Reader")].into_iter().map(|(id, name)| Principal { id: id.into(), name: name.into() }).collect()
        }

        fn can_request(&self, _state: &State, principal: &str, bot: &str, chat: &str) -> bool {
            (principal, bot, chat) == ("allowed", "pip", "private")
        }
    }

    #[tokio::test]
    async fn mentions_use_teamwork_and_only_allow_artifacts_from_the_members_chats() -> anyhow::Result<()> {
        let mut f = Fixture::new()?;
        let cards = bk_cards::install(&f.ws, &mut f.registry)?;
        let teamwork = Hub::new(Ports { outside: Arc::new(Directory), ..Ports::default() });
        f.install(&teamwork);
        f.ws.set_team(json!({"chats": {"shared": ["member"]}}));
        {
            let mut state = f.ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            for id in ["private", "shared"] {
                state.push_chat(Chat { id: id.into(), bot_id: "pip".into(), ..Chat::default() });
            }
        }
        let candidates = |chat, member| f.wiki.mentions().candidates(&f.ws, Some(chat), "pip", member);
        assert_eq!(candidates("private", None)?["externalNames"], json!(["Writer"]));
        assert!(candidates("shared", None)?.get("externalNames").is_none());
        assert!(candidates("shared", Some("member"))?.get("externalNames").is_none());

        let files = f.ws.dir().join("files/pip");
        fs::create_dir_all(&files)?;
        let outside = MentionOutside(teamwork);
        let state = f.ws.read();
        let cx = Ctx { ws: &f.ws, state: &state };
        for (chat, expected) in [("private", false), ("shared", true)] {
            let path = files.join(format!("{chat}.txt"));
            fs::write(&path, "artifact")?;
            let real = bk_base::os::realpath(&path)?;
            assert!(
                cards
                    .artifacts
                    .record(
                        &cx,
                        &real.to_string_lossy(),
                        &Record { bot_id: "pip".into(), chat_id: Some(chat.into()), source: "upload".into(), ..Record::default() }
                    )
                    .is_some()
            );
            assert_eq!(outside.member_file(&f.ws, &state, "member", &real), expected);
        }
        Ok(())
    }

    #[tokio::test]
    async fn pasted_file_uses_link_store_for_both_parts_without_sharing_it_with_other_devices() -> anyhow::Result<()> {
        let f = Fixture::new()?;
        f.install(&Hub::new(Ports::default()));
        let saved = f
            .call(
                "savePastedFile",
                json!({
                    "name": "note.html", "type": "text/html", "path": "ignored",
                    "bytes": "YWFh".repeat(1024 * 1024),
                }),
            )
            .await?;
        let path = saved.text("path").expect("attachment path");
        let real = bk_base::os::realpath(path)?;
        assert!(real.starts_with(bk_base::os::realpath(f.uploads.folder(WINDOW_UPLOADS)?)?));
        assert_eq!(saved.text("name"), Some("note.html.bin"));
        assert_eq!(fs::read(path)?, vec![b'a'; 3 * 1024 * 1024]);
        assert_eq!(f.uploads.own_file(WINDOW_UPLOADS, path).as_deref(), real.to_str());
        assert_eq!(f.uploads.own_file("other-device", path), None);
        assert!(f.call("savePastedFile", json!({"bytes": []})).await.unwrap_err().message().contains("empty"));
        Ok(())
    }

    struct Csv;

    impl ExportLayout for Csv {
        fn check_request(&self, request: &Value) -> std::result::Result<Value, String> {
            Ok(request.clone())
        }

        fn name(&self, _: &Value) -> String {
            "limits.csv".into()
        }

        fn tab_csv(&self, _: &Value, _: &str, limits: &[Value]) -> String {
            limits.iter().filter_map(|row| row.text("provider")).collect::<Vec<_>>().join("\n")
        }

        fn html(&self, _: &HtmlParts<'_>) -> String {
            unreachable!("CSV only")
        }

        fn width(&self, _: &Value) -> u32 {
            unreachable!("CSV only")
        }
    }

    #[tokio::test]
    async fn the_usage_export_lists_a_connected_plan_only_while_enabled() -> anyhow::Result<()> {
        let f = Fixture::new()?;
        f.install(&Hub::new(Ports::default()));
        f.wiki.set_usage_layout(Arc::new(Csv));
        f.plans
            .providers()
            .require("openai-api")?
            .configure(&json!({"baseUrl": "http://127.0.0.1:8080/v1", "api": "completions"}))
            .expect("a configurable provider")?;
        let request = json!({"days": 7, "scope": "view", "tab": "limits", "format": "csv"});
        f.ws.write().settings_mut()["providers"]["openai-api"] = json!({"enabled": true});
        assert_eq!(f.call("usageExportHere", request.clone()).await?, json!({"name": "limits.csv", "text": "openai-api"}));
        f.ws.write().settings_mut()["providers"]["openai-api"] = json!({"enabled": false});
        assert_eq!(f.call("usageExportHere", request).await?, json!({"name": "limits.csv", "text": ""}));
        Ok(())
    }

    #[tokio::test]
    async fn an_inbox_turn_cannot_read_wiki_pages_without_inbox_authorization() -> anyhow::Result<()> {
        let f = Fixture::new()?;
        f.install(&Hub::new(Ports::default()));
        f.wiki.wiki().write("topics/topic.md", Some("# Topic\n\nA wiki page."), &Default::default())?;
        {
            let mut state = f.ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            state.push_chat(Chat { id: "inbox".into(), bot_id: "pip".into(), ..Chat::default() });
            let mut run = Run { id: "run".into(), chat_id: "inbox".into(), bot_id: Some("pip".into()), status: "Working".into(), ..Run::default() };
            run.extra.insert("inbox".into(), json!({"requestId": "request"}));
            state.add_run(run);
        }
        let turn = Turn::new(&f.ws, Begin { chat_id: "inbox".into(), run_id: "run".into(), bot_id: "pip".into(), ..Begin::default() });
        assert!(f.ws.active.begin(&mut f.ws.write(), &turn));
        let read = f.registry.tool_sources().iter().flat_map(|source| source.tools(&f.ws, &turn)).find(|tool| tool.name == "wiki_read").expect("wiki reader");
        let asked =
            read.run(Use { ws: f.ws.clone(), turn, call_id: "read".into(), args: json!({"path": "topics/topic.md"}), cancel: Default::default() }).await;
        assert!(asked.unwrap_err().message().contains("can't use the wiki page"));
        Ok(())
    }
}
