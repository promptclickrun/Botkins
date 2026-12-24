//! The settings a team member has for themself: the part of their own view that a
//! `setPreferences` call changes.
//!
//! Follows the `setPreferences` branch of `memberView` in link/server.mjs. The link keeps the view
//! in `team.views` and never shows it to the app; the computer's own settings stay the owner's
//! (`setPreferences` of a member that holds any other key is refused before it gets here).

use bk_base::{Json, JsonMut, Result, Value};
use bk_team::{settings_sync, task_factory::task_filters_field};

use crate::util::{entries, plain};

/// Whether a patch asks for the realtime reactions switch, which the link tells the app of.
pub fn names_reaction_preference(patch: &Value) -> bool {
    plain(patch.at("chatDisplay")) && patch.at("chatDisplay").as_object().is_some_and(|display| display.contains_key("realtimeReactions"))
}

/// A member's view with a patch of their own preferences applied. The view is left as it was
/// when a value is refused.
pub fn member_preferences(view: &Value, patch: &Value) -> Result<Value> {
    let mut next = view.clone();
    let patch = if patch.is_null() { Value::Object(Default::default()) } else { patch.clone() };
    for (key, value) in entries(&patch) {
        match key.as_str() {
            "showRoutineChats" => next.put("showRoutineChats", value),
            "chatDisplay" => {
                next.put("chatDisplay", settings_sync::chat_display_field(Some(&value), Some(view.at("chatDisplay")).filter(|held| !held.is_null()))?)
            }
            "carouselOrder" => next.put("carouselOrder", settings_sync::carousel_order_field(Some(&value))?),
            "chatChipOrder" => next.put("chatChipOrder", settings_sync::chat_chip_order_field(Some(&value))?),
            "taskFilters" => next.put("taskFilters", task_filters_field(Some(&value))?),
            _ => {}
        }
    }
    Ok(next)
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    #[test]
    fn a_member_keeps_their_own_choices_and_nothing_else_changes() {
        let view = json!({"order": ["a"], "showRoutineChats": false});
        let next = member_preferences(&view, &json!({"showRoutineChats": true, "owner": "ignored"})).unwrap();
        assert_eq!(next, json!({"order": ["a"], "showRoutineChats": true}));
    }

    #[test]
    fn a_refused_value_changes_nothing() {
        let view = json!({"order": ["a"]});
        assert!(member_preferences(&view, &json!({"carouselOrder": "nope"})).is_err());
        assert_eq!(view, json!({"order": ["a"]}));
    }

    #[test]
    fn no_patch_is_no_change() {
        let view = json!({"order": ["a"]});
        assert_eq!(member_preferences(&view, &Value::Null).unwrap(), view);
    }

    #[test]
    fn the_reaction_switch_is_noticed_where_the_link_tells_the_app() {
        assert!(names_reaction_preference(&json!({"chatDisplay": {"realtimeReactions": false}})));
        assert!(!names_reaction_preference(&json!({"chatDisplay": {"updates": true}})));
        assert!(!names_reaction_preference(&json!({"chatDisplay": "x"})));
    }
}
