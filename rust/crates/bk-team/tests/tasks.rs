//! task-roles.mjs, task-factory.mjs and settings-sync.mjs against what the JavaScript answers.

mod common;

use bk_base::{Value, json};
use bk_team::{
    settings_sync as sync, task_factory as factory,
    task_roles::{self as roles, Actor, ReviewState, TaskContext},
};
use common::{Answer, check, load};

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn actors(list: &[Actor]) -> Value {
    Value::Array(list.iter().map(Actor::to_value).collect())
}

fn actor(value: Option<Actor>) -> Value {
    value.map_or(Value::Null, |actor| actor.to_value())
}

fn review_state(state: ReviewState) -> Value {
    json!({ "outcome": state.outcome, "rule": state.rule, "reviewers": actors(&state.reviewers), "approved": actors(&state.approved), "rejected": actors(&state.rejected), "pending": actors(&state.pending) })
}

/// What the golden says of the task's surroundings: its Epic, its project, and which ids are bots.
struct Surroundings {
    epic: Option<Value>,
    project: Option<Value>,
    bots: Option<Vec<String>>,
}

impl Surroundings {
    fn of(value: Option<&Value>) -> Self {
        let held = |key: &str| value.and_then(|value| value.get(key)).cloned();
        Self {
            epic: held("epic"),
            project: held("project"),
            bots: held("bots").and_then(|bots| bots.as_array().map(|bots| bots.iter().filter_map(|id| id.as_str().map(str::to_owned)).collect())),
        }
    }

    fn with<T>(&self, then: impl FnOnce(&TaskContext) -> T) -> T {
        let is_bot = |id: &str| self.bots.as_ref().is_some_and(|bots| bots.iter().any(|bot| bot == id));
        then(&TaskContext { epic: self.epic.as_ref(), project: self.project.as_ref(), is_bot: self.bots.is_some().then_some(&is_bot) })
    }
}

fn number(value: Option<&Value>, default: f64) -> f64 {
    value.and_then(Value::as_f64).unwrap_or(default)
}

fn timing(options: Option<&Value>) -> factory::Timing {
    let options = options.cloned().unwrap_or(Value::Null);
    factory::Timing { now: number(options.get("now"), 0.0), stuck_ms: number(options.get("stuckMs"), factory::STUCK_AFTER_MS) }
}

fn list(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[][..], Vec::as_slice)
}

fn run(name: &str, a: &[Value]) -> Answer {
    let arg = |index: usize| a.get(index);
    let strict = |index: usize| arg(index).and_then(|options| options.get("strict")).and_then(Value::as_bool).unwrap_or(false);
    let label = |index: usize, default: &'static str| arg(index).and_then(|options| options.get("label")).and_then(Value::as_str).unwrap_or(default).to_owned();
    let flags = |task: Option<&Value>, surroundings: &Surroundings| -> String {
        ["owner", "m_avery", "m_blake", "m_casey", "m_drew", "m_eli", "person", "", "\u{0}undefined"]
            .iter()
            .map(|person| {
                let named = if *person == "\u{0}undefined" { None } else { Some(*person) };
                let or_owner = named.unwrap_or("owner");
                let flag = |value: bool| if value { '1' } else { '0' };
                surroundings.with(|context| {
                    let reason = factory::wait_reason(task, or_owner, context);
                    format!(
                        "{}{}{}{}{}{}{}",
                        flag(roles::is_assigned_to_person(task, named)),
                        flag(roles::is_orchestrator_person(task, named)),
                        flag(roles::is_reviewer_person(task, named, context)),
                        flag(roles::member_can_access_task(task, named, context)),
                        flag(roles::member_can_interject_task(task, named, context)),
                        flag(roles::task_needs_specific_person(task, or_owner, context)),
                        match reason {
                            Some("review") => 'r',
                            Some("approval") => 'a',
                            Some("bring_in") => 'b',
                            Some("assigned") => 's',
                            Some("blocked") => 'k',
                            _ => '-',
                        }
                    )
                })
            })
            .collect::<Vec<_>>()
            .join(" ")
    };
    match name {
        "normalizeActor" => roles::normalize_actor(arg(0), strict(1), &label(1, "actor")).map(|found| Some(actor(found))).map_err(|error| error.to_string()),
        "actorKey" => some(roles::actor_key(arg(0)).into()),
        "sameActor" => some(roles::same_actor(arg(0), arg(1)).into()),
        "normalizeActorList" => {
            let max = arg(1).and_then(|options| options.get("max")).and_then(Value::as_u64).map_or(20, |max| max as usize);
            roles::normalize_actor_list(arg(0), strict(1), max, &label(1, "reviewers"))
                .map(|found| found.map(|list| actors(&list)))
                .map_err(|error| error.to_string())
        }
        "defaultPersonId" => {
            let options = arg(1).cloned().unwrap_or(Value::Null);
            some(roles::default_person_id(arg(0), options.get("epic"), options.get("project")).into())
        }
        "taskAssignee" => some(actor(roles::task_assignee(arg(0)))),
        "taskOrchestrator" => some(actor(roles::task_orchestrator(arg(0)))),
        "taskReviewers" => some(Surroundings::of(arg(1)).with(|context| actors(&roles::task_reviewers(arg(0), context)))),
        "taskReviewRule" => some(roles::task_review_rule(arg(0)).into()),
        "evaluateReviewState" => some(Surroundings::of(arg(1)).with(|context| review_state(roles::evaluate_review_state(arg(0), context)))),
        "isAssignedToPerson" => some(roles::is_assigned_to_person(arg(0), arg(1).and_then(Value::as_str)).into()),
        "isReviewerPerson" => some(Surroundings::of(arg(2)).with(|context| roles::is_reviewer_person(arg(0), arg(1).and_then(Value::as_str), context)).into()),
        "isOrchestratorPerson" => some(roles::is_orchestrator_person(arg(0), arg(1).and_then(Value::as_str)).into()),
        "memberCanAccessTask" => {
            some(Surroundings::of(arg(2)).with(|context| roles::member_can_access_task(arg(0), arg(1).and_then(Value::as_str), context)).into())
        }
        "memberCanInterjectTask" => {
            some(Surroundings::of(arg(2)).with(|context| roles::member_can_interject_task(arg(0), arg(1).and_then(Value::as_str), context)).into())
        }
        "taskNeedsSpecificPerson" => some(
            Surroundings::of(arg(2))
                .with(|context| roles::task_needs_specific_person(arg(0), arg(1).and_then(Value::as_str).unwrap_or("owner"), context))
                .into(),
        ),
        "taskShortKey" => some(roles::task_short_key(arg(0)).into()),
        "personFlags" => some(flags(arg(0), &Surroundings::of(arg(1))).into()),
        "builtinTaskFilters" => some(factory::builtin_task_filters()),
        "doneAt" => some(factory::done_at(arg(0)).map_or(Value::Null, bk_base::json::number)),
        "currentVisit" => some(factory::current_visit(arg(0)).cloned().unwrap_or(Value::Null)),
        "stuckOf" => some(factory::stuck_of(arg(0), timing(arg(1))).unwrap_or(Value::Null)),
        "factoryStats" => {
            let options = arg(1).cloned().unwrap_or(Value::Null);
            let stages = list(options.get("stageOrder")).to_vec();
            let stats = factory::StatsOptions {
                timing: timing(arg(1)),
                cycle_window_ms: number(options.get("cycleWindowMs"), factory::CYCLE_WINDOW_MS),
                throughput_window_ms: number(options.get("throughputWindowMs"), factory::THROUGHPUT_WINDOW_MS),
                stage_order: &stages,
            };
            some(factory::factory_stats(list(arg(0)), &stats))
        }
        "cleanTaskFilter" => some(factory::clean_task_filter(arg(0))),
        "cleanSavedFilters" => some(Value::Array(factory::clean_saved_filters(arg(0)))),
        "taskFiltersField" => factory::task_filters_field(arg(0)).map(|list| Some(Value::Array(list))).map_err(|error| error.to_string()),
        "matchesTaskFilter" => {
            let options = arg(2).cloned().unwrap_or(Value::Null);
            let reviewers: Option<Vec<Actor>> = options
                .get("reviewers")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(|value| roles::normalize_actor(Some(value), false, "actor").ok().flatten()).collect());
            let reviewers_of = |_: &Value| reviewers.clone().unwrap_or_default();
            let context = factory::FilterContext {
                me: options.get("me").and_then(Value::as_str).unwrap_or("owner"),
                timing: timing(arg(2)),
                reviewers_of: reviewers.is_some().then_some(&reviewers_of),
            };
            some(factory::matches_task_filter(arg(0), arg(1).unwrap_or(&Value::Null), &context).into())
        }
        "inboxWaits" => {
            let people: Vec<String> = list(arg(1)).iter().filter_map(|person| person.as_str().map(str::to_owned)).collect();
            let people: Vec<&str> = people.iter().map(String::as_str).collect();
            let surroundings = Surroundings::of(arg(2));
            let waits = if arg(2).and_then(|options| options.get("bots")).is_some() {
                let is_bot = |id: &str| surroundings.bots.as_ref().is_some_and(|bots| bots.iter().any(|bot| bot == id));
                let opts_for = |_: &Value| TaskContext { epic: surroundings.epic.as_ref(), project: surroundings.project.as_ref(), is_bot: Some(&is_bot) };
                factory::inbox_waits(list(arg(0)), &people, Some(&opts_for))
            } else {
                factory::inbox_waits(list(arg(0)), &people, None)
            };
            some(Value::Array(
                waits.into_iter().map(|wait| json!({ "key": wait.key, "taskId": wait.task_id, "person": wait.person, "reason": wait.reason })).collect(),
            ))
        }
        "waitTitle" => some(factory::wait_title(arg(0).and_then(Value::as_str).unwrap_or("\u{0}")).into()),
        "requiresAvatarCapability" => some(sync::requires_avatar_capability(arg(0).and_then(Value::as_str).unwrap_or(""), list(arg(1))).into()),
        "requiresComputerUseModelCapability" => {
            some(sync::requires_computer_use_model_capability(arg(0).and_then(Value::as_str).unwrap_or(""), list(arg(1))).into())
        }
        "isComputerUseSettingsCall" => some(sync::is_computer_use_settings_call(arg(0).and_then(Value::as_str).unwrap_or(""), list(arg(1))).into()),
        "defaultChatDisplay" => some(Value::Object(sync::default_chat_display())),
        "chatDisplayField" => sync::chat_display_field(arg(0), arg(1)).map(Some).map_err(|error| error.to_string()),
        "cleanChatDisplay" => Ok(sync::clean_chat_display(arg(0)).or(Some(Value::Null))),
        "carouselOrderField" => sync::carousel_order_field(arg(0)).map(|list| Some(Value::Array(list))).map_err(|error| error.to_string()),
        "cleanCarouselOrder" => some(Value::Array(sync::clean_carousel_order(arg(0)))),
        "usageViewsField" => sync::usage_views_field(arg(0)).map(|list| Some(Value::Array(list))).map_err(|error| error.to_string()),
        "chatChipOrderField" => sync::chat_chip_order_field(arg(0)).map(|list| Some(Value::Array(list))).map_err(|error| error.to_string()),
        "cleanChatChipOrder" => some(Value::Array(sync::clean_chat_chip_order(arg(0)))),
        "canonicalBotRef" => {
            some(sync::canonical_bot_ref(arg(0).and_then(Value::as_str).filter(|id| !id.is_empty()), arg(1).and_then(Value::as_str).unwrap_or("")).into())
        }
        "applyCanonicalCarouselOrder" => {
            let saved = list(arg(1));
            let ref_of = |item: &Value| {
                let mut refs = vec![item["id"].as_str().unwrap_or_default().to_owned()];
                if let Some(extra) = item.get("ref").and_then(Value::as_str) {
                    refs.push(extra.to_owned());
                }
                refs
            };
            let kept = if arg(1).is_some_and(Value::is_array) {
                sync::apply_canonical_carousel_order(list(arg(0)).to_vec(), saved, ref_of, arg(2).and_then(Value::as_bool).unwrap_or(false))
            } else {
                list(arg(0)).to_vec()
            };
            some(Value::Array(kept))
        }
        "sidebarToMobileMenu" => some(sync::sidebar_to_mobile_menu(arg(0), arg(1)).unwrap_or(Value::Null)),
        "mobileMenuToSidebar" => some(sync::mobile_menu_to_sidebar(arg(0), arg(1))),
        "desktopTextSizeToMobile" => some(sync::desktop_text_size_to_mobile(arg(0)).into()),
        "mobileTextSizeToDesktop" => some(sync::mobile_text_size_to_desktop(arg(0)).into()),
        "hostAppearanceToMobilePrefs" => some(sync::host_appearance_to_mobile_prefs(arg(0)).unwrap_or(Value::Null)),
        "mobilePrefsToHostAppearance" => some(sync::mobile_prefs_to_host_appearance(arg(0), arg(1)).unwrap_or(Value::Null)),
        "isFaceId" => some(sync::is_face_id(arg(0)).into()),
        "missingDownloadedFaceIds" => {
            let installed: Vec<String> = list(arg(1)).iter().filter_map(|id| id.as_str().map(str::to_owned)).collect();
            let has = |id: &str| arg(1).is_some_and(Value::is_array) && installed.iter().any(|held| held == id);
            some(Value::Array(sync::missing_downloaded_face_ids(arg(0), &has).into_iter().map(Value::from).collect()))
        }
        other => panic!("no function named {other}"),
    }
}

#[test]
fn task_and_settings_goldens() {
    check(&load("tasks.json"), run);
}
