//! Widget reads and recipe buttons use the same tool policy and workflow store as chat.
use std::sync::{Arc, Weak};

use bk_base::{Error, Result, Value, json};
use bk_core::{Tool, Workspace};
use bk_recipes::{
    drafts::{ManualWorkflow, manual_recipe_workflow},
    widget::home::Support,
    workflow::RecipeWorkflows,
};
use bk_state::{Docs, State};
use bk_workflows::{Manual, Workflows};

pub struct WidgetTools;
impl Support for WidgetTools {
    fn is_verified_read_only(&self, tool: &Tool) -> bool {
        bk_tools::scope::is_tool_verified_read_only(Some(&tool.name), Some(&bk_tools::view::view(tool)), None)
    }
}

pub struct Buttons(Weak<Workflows>);

impl Buttons {
    pub fn new(workflows: &Arc<Workflows>) -> Arc<Self> {
        Arc::new(Self(Arc::downgrade(workflows)))
    }
}

fn check_choice(wanted: &ManualWorkflow, stored: &Value) -> Result<()> {
    if manual_recipe_workflow(stored).as_ref() != Some(wanted) {
        return Err(Error::new("The workflow changed. Review the recipe again."));
    }
    Ok(())
}

impl RecipeWorkflows for Buttons {
    fn get<'a>(&self, state: &'a State, id: &str) -> Option<&'a Value> {
        state.doc(Docs::Workflows, id)
    }
    fn list(&self, _ws: &Arc<Workspace>) -> Vec<Value> {
        self.0.upgrade().and_then(|workflows| workflows.list().ok()).unwrap_or_default()
    }
    fn run_manual(&self, ws: &Arc<Workspace>, wanted: &ManualWorkflow) -> Result<()> {
        let flows = self.0.upgrade().filter(|_| !ws.is_closing()).ok_or_else(|| Error::new("Workflows are not available."))?;
        let manual = Manual { trigger_node_id: Some(wanted.trigger_node_id.clone()), inputs: json!({}), triggered_by: None };
        flows.run_manual_checked(&wanted.id, &manual, None, |stored| check_choice(wanted, stored)).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_changed_or_paused_workflow_cannot_inherit_a_recipe_button_approval() {
        let row = json!({"id":"workflow-123456789012","name":"Receipt","enabled":true,"updatedAt":31,
            "nodes":[{"id":"begin","kind":"trigger","triggerKind":"manual","config":{"inputs":[]}}]});
        let approved = manual_recipe_workflow(&row).expect("eligible manual workflow");
        check_choice(&approved, &row).unwrap();
        let mut changed = row.clone();
        changed["updatedAt"] = json!(32);
        assert!(check_choice(&approved, &changed).is_err());
        let mut paused = row.clone();
        paused["enabled"] = json!(false);
        assert!(check_choice(&approved, &paused).is_err());
        let mut other = row.clone();
        other["nodes"][0]["id"] = json!("other");
        assert!(check_choice(&approved, &other).is_err());
        let mut required = row;
        required["nodes"][0]["config"]["inputs"] = json!([{"name":"amount","required":true}]);
        assert!(check_choice(&approved, &required).is_err());
    }
}
