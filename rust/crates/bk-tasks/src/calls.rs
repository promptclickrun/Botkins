//! The calls the apps make of the Task Board, and the rules for a team member who makes them.
//!
//! Follows the "Tasks board" handlers of desktop/desktop/runtime.mjs and the member rules of desktop/desktop/device-call.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Call, Registry};
use bk_state::Docs;
use bk_team::task_roles::{TaskContext, member_can_access_task};

use crate::{
    Tasks,
    board::MoveOpts,
    cx::{Cx, truthy},
    pipeline_rules::{is_builtin, is_pipeline, normalize_stages},
    util::id_of,
};

/// An argument that may be left out: its default stands for a place with nothing, not for null.
fn given(call: &Call, at: usize) -> Option<&Value> {
    call.args.0.get(at)
}

/// The text of a note argument: nothing is "", as `note = ""` and `note ?? ""` give it.
fn note_of(call: &Call, at: usize) -> Value {
    match given(call, at) {
        None | Some(Value::Null) => Value::from(""),
        Some(note) => note.clone(),
    }
}

/// Who a call is made for: the member's id, or "owner".
fn person_of(call: &Call) -> String {
    call.caller.person.clone()
}

impl Cx<'_> {
    /// A pipeline saved as a workflow in pipeline mode: a new one, or a change to one. A built-in pipeline is saved as a copy of its own.
    fn save_pipeline(&mut self, data: &Value, by: &str) -> Result<Value> {
        if !data.is_object() {
            return Err(Error::new("Give the pipeline a name and its stages."));
        }
        let stages = normalize_stages(data.at("stages"), true)?;
        let project_id = if truthy(data.at("projectId")) {
            let found =
                self.st.docs(Docs::Projects).iter().find(|p| p.at("id") == data.at("projectId")).cloned().ok_or_else(|| Error::new("Unknown project"))?;
            found.at("id").clone()
        } else {
            Value::Null
        };
        let builtin = data.text("id").is_some_and(is_builtin);
        let mut fields = Map::new();
        if data.has("name") {
            fields.insert("name".into(), data.at("name").clone());
        }
        fields.insert("description".into(), if data.at("description").is_null() { Value::from("") } else { data.at("description").clone() });
        fields.insert("mode".into(), "pipeline".into());
        fields.insert("projectId".into(), project_id);
        fields.insert("stages".into(), Value::Array(stages));
        let links = self.me.links.clone();
        if let Some(id) = data.filled("id").filter(|_| !builtin) {
            let wf = links.pipelines.get(self.st, id)?;
            if !is_pipeline(&wf) {
                return Err(Error::new("That workflow is not a task pipeline."));
            }
            let saved = links.pipelines.update(self.st, id_of(&wf), fields, by)?;
            return Ok(Self::pipeline_view(&saved));
        }
        fields.insert("nodes".into(), Value::Array(Vec::new()));
        fields.insert("edges".into(), Value::Array(Vec::new()));
        let saved = links.pipelines.create(self.st, fields, by)?;
        Ok(Self::pipeline_view(&saved))
    }

    /// A project's own setting that its tasks may ship without the rules' approval.
    fn set_ship_bypass(&mut self, project: &Value, enabled: &Value) -> Result<Value> {
        let Some(on) = enabled.as_bool() else { return Err(Error::new("Use true or false for shipBypassRules.")) };
        let id =
            self.st.docs(Docs::Projects).iter().find(|p| p.at("id") == project).map(|p| id_of(p).to_owned()).ok_or_else(|| Error::new("Unknown project"))?;
        if let Some(held) = self.st.doc_mut(Docs::Projects, &id) {
            if on {
                held.put("shipBypassRules", true);
            } else {
                held.drop_field("shipBypassRules");
            }
        }
        Ok(Value::Bool(self.st.doc(Docs::Projects, &id).is_some_and(|p| p.truthy("shipBypassRules"))))
    }
}

impl Tasks {
    /// What a call's options say about a move, as `move` reads them.
    fn move_options(options: &Value, by: Value) -> MoveOpts {
        MoveOpts {
            by: Some(by),
            note: options.at("note").clone(),
            allow_working: options.at("allowWorking") == &Value::Bool(true),
            external_lineage: Some(options.at("externalLineage").clone()).filter(Value::is_object),
        }
    }

    async fn call_save_task(self: &Arc<Self>, call: Call) -> Result<Value> {
        let data = call.args.at(0);
        let ws = call.ws.clone();
        if let Some(member) = call.caller.member() {
            // A member's task is a proposal: it waits in Later for the owner.
            let mut input = data.as_object().cloned().unwrap_or_default();
            input.insert("status".into(), "later".into());
            let id = self.with(&ws, |cx| cx.save(&Value::Object(input), member, true, None, None))?;
            self.wake();
            return Ok(id.into());
        }
        // routerPolicy is Botkins' own (a routed job's task): the owner's app sets a model, checked against the catalog.
        let mut rest = data.as_object().cloned().unwrap_or_default();
        rest.shift_remove("routerPolicy");
        if rest.get("model").is_some_and(truthy) {
            let catalog = self.links.models.catalog(&ws).await?;
            let checked = self.links.models.validate_selection(&catalog, &rest["model"])?;
            rest.insert("model".into(), checked);
        }
        let id = self.with(&ws, |cx| cx.save(&Value::Object(rest), "person", false, None, None))?;
        self.wake();
        Ok(id.into())
    }

    async fn call_move_task(self: &Arc<Self>, call: Call) -> Result<Value> {
        let ws = call.ws.clone();
        let id = call.args.at(0);
        let status = call.args.at(1).as_str().unwrap_or_default();
        let options = call.args.options(2);
        if let Some(member) = call.caller.member() {
            let task = self.with(&ws, |cx| cx.get(id))?;
            if !member_can_access_task(Some(&task), Some(member), &TaskContext::default()) {
                if task.text("status") != Some("review") || task.truthy("reviewerBotId") {
                    return Err(Error::new("This task is no longer waiting for review."));
                }
                let moved = MoveOpts { by: Some(member.into()), note: options.at("note").clone(), ..Default::default() };
                return self.move_status(task.at("id"), status, &moved).await;
            }
        }
        let person = person_of(&call);
        let by =
            if person == "owner" { Some(options.at("by")).filter(|by| !by.is_null()).cloned().unwrap_or_else(|| "person".into()) } else { Value::from(person) };
        self.move_status(id, status, &Self::move_options(options, by)).await
    }

    async fn call_interject_task(self: &Arc<Self>, call: Call) -> Result<Value> {
        let person = person_of(&call);
        let options = call.args.options(2);
        let by = json!({"kind": "person", "id": if person.is_empty() { "owner" } else { person.as_str() }});
        let kind = if truthy(options.at("kind")) { options.at("kind").clone() } else { Value::Null };
        let res = self.interject(call.args.text(0).unwrap_or_default(), call.args.at(1), &by, &kind).await?;
        let mut out = Map::new();
        out.insert("id".into(), res.at("task").at("id").clone());
        out.insert("update".into(), res.at("update").clone());
        out.insert("delivery".into(), res.at("delivery").clone());
        if truthy(res.at("deliveryNote")) {
            out.insert("deliveryNote".into(), res.at("deliveryNote").clone());
        }
        Ok(Value::Object(out))
    }
}

/// Answers the calls of the Task Board.
pub(crate) fn register(me: &Arc<Tasks>, registry: &mut Registry) {
    let tasks = me.clone();
    registry.call("saveTask", move |call| {
        let tasks = tasks.clone();
        async move { tasks.call_save_task(call).await }
    });
    let tasks = me.clone();
    registry.call("moveTask", move |call| {
        let tasks = tasks.clone();
        async move { tasks.call_move_task(call).await }
    });
    let tasks = me.clone();
    registry.call("reviewTask", move |call| {
        let tasks = tasks.clone();
        async move {
            let person = person_of(&call);
            let actor = json!({"kind": "person", "id": if person.is_empty() { "owner" } else { person.as_str() }});
            tasks.review(call.args.text(0).unwrap_or_default(), call.args.at(1), &actor, &note_of(&call, 2), None).await
        }
    });
    let tasks = me.clone();
    registry.call("interjectTask", move |call| {
        let tasks = tasks.clone();
        async move { tasks.call_interject_task(call).await }
    });
    let tasks = me.clone();
    registry.answer("taskNotes", move |call| {
        let task = tasks.with(&call.ws, |cx| cx.get(call.args.at(0)))?;
        Ok(Value::Array(tasks.links.notes.of_task(&task)))
    });
    let tasks = me.clone();
    registry.answer("taskPipelines", move |call| Ok(Value::Array(tasks.with(&call.ws, |cx| cx.list_pipelines(call.args.text(0))))));
    let tasks = me.clone();
    registry.answer("saveTaskPipeline", move |call| tasks.with(&call.ws, |cx| cx.save_pipeline(call.args.at(0), "owner")));
    let tasks = me.clone();
    registry.answer("deleteTaskPipeline", move |call| {
        tasks.with(&call.ws, |cx| cx.remove_pipeline(call.args.text(0).unwrap_or_default()))?;
        Ok(Value::Null)
    });
    let tasks = me.clone();
    registry.answer("setProjectPipeline", move |call| tasks.with(&call.ws, |cx| cx.set_project_pipeline(call.args.at(0), call.args.at(1))));
    let tasks = me.clone();
    registry.answer("setProjectShipBypassRules", move |call| tasks.with(&call.ws, |cx| cx.set_ship_bypass(call.args.at(0), call.args.at(1))));
    let tasks = me.clone();
    registry.answer("setTaskPipeline", move |call| {
        tasks.with(&call.ws, |cx| {
            let mut task = cx.get(call.args.at(0))?;
            let result = cx.set_task_pipeline(&mut task, Some(call.args.at(1)).filter(|p| truthy(p)), &"person".into());
            cx.put(&task);
            result.map(|()| task.at("id").clone())
        })
    });
    let tasks = me.clone();
    registry.answer("moveTaskStage", move |call| {
        let by = if person_of(call) == "owner" { Value::from("person") } else { Value::from(person_of(call)) };
        let note = js::string(&note_of(call, 2));
        tasks.with(&call.ws, |cx| {
            let mut task = cx.get(call.args.at(0))?;
            let result = cx.move_to_stage(&mut task, call.args.at(1), &by, &note);
            cx.put(&task);
            result.map(|()| task.at("id").clone())
        })
    });
    let tasks = me.clone();
    registry.call("taskStageGate", move |call| {
        let tasks = tasks.clone();
        async move {
            let person = person_of(&call);
            let actor = json!({"kind": "person", "id": if person.is_empty() { "owner" } else { person.as_str() }});
            let task = tasks.decide(call.args.text(0).unwrap_or_default(), call.args.text(1).unwrap_or_default(), &actor, &note_of(&call, 2), None).await?;
            Ok(task.at("id").clone())
        }
    });
    let tasks = me.clone();
    registry.call("startTask", move |call| {
        let tasks = tasks.clone();
        async move {
            tasks.start_now(call.args.text(0).unwrap_or_default()).await?;
            Ok(Value::Null)
        }
    });
    let tasks = me.clone();
    registry.answer("deleteTask", move |call| {
        tasks.with(&call.ws, |cx| cx.remove_task(call.args.at(0)))?;
        Ok(Value::Null)
    });
}
