//! The links of one surface as it is drawn: what each field may link to, and the warnings for the
//! ones that were blocked. Follows `createA2uiSurfaceUrls` in `a2ui.mjs`.
//!
//! A render makes one of these, resolves links in the list item it is drawing (never when the message is
//! stored), and only a committed render delivers its warnings (`flush`).

use std::sync::Arc;

use bk_base::js;
use serde_json::Value;

use crate::dynamic::{Ctx, resolve_dynamic_value};
use crate::url::{
    OpenUrlOptions, UrlContext, UrlError, UrlIssue, UrlOptions, UrlPolicy, a2ui_url_issue, apply_a2ui_url_policy, check_a2ui_open_url, report_a2ui_url_issue,
};
use crate::url_schema::{PathSegment, resolve_catalog_urls};
use crate::util::Prop;

/// The warnings of a render, in the order they were first raised, by where they were raised.
pub type Warnings = Vec<(String, UrlIssue)>;

/// Where the host hears of a blocked link.
pub type OnUrlBlocked = Arc<dyn Fn(&UrlIssue) + Send + Sync>;

/// The link checks of one surface.
pub struct SurfaceUrls {
    surface_id: String,
    policy: Option<Arc<dyn UrlPolicy>>,
    on_url_blocked: Option<OnUrlBlocked>,
    warnings: Warnings,
}

impl SurfaceUrls {
    pub fn new(surface_id: impl Into<String>, policy: Option<Arc<dyn UrlPolicy>>, on_url_blocked: Option<OnUrlBlocked>) -> Self {
        Self { surface_id: surface_id.into(), policy, on_url_blocked, warnings: Vec::new() }
    }

    fn check(&mut self, raw: &Value, context: UrlContext, comp: &Value, ctx: &Ctx, path: Value, allow_data_image: bool) -> Option<String> {
        let url = apply_a2ui_url_policy(raw, context, UrlOptions { policy: self.policy.as_deref(), allow_data_image, allow_deep_link: false });
        if url.is_none() {
            let scope = ctx.scope_path.as_ref().map_or(Value::Null, |scope| Value::String(scope.clone()));
            let key = js::stringify(&Value::Array(vec![Value::String(self.surface_id.clone()), comp.prop("id").cloned().unwrap_or(Value::Null), scope, path]));
            let issue = a2ui_url_issue(raw, context, "warning", Some(&self.surface_id));
            match self.warnings.iter_mut().find(|(held, _)| *held == key) {
                Some(entry) => entry.1 = issue,
                None => self.warnings.push((key, issue)),
            }
        }
        url
    }

    /// The link a media field holds (an image, a poster), or none when there is none or it is blocked.
    pub fn media(&mut self, comp: &Value, field: &str, model: &Value, ctx: &Ctx) -> Option<String> {
        let raw = resolve_dynamic_value(comp.prop(field), model, ctx).filter(|raw| !raw.is_null())?;
        let allow_data_image = comp.prop("component").and_then(Value::as_str) == Some("Image") || field == "posterUrl";
        self.check(&raw, UrlContext::Media, comp, ctx, Value::String(field.to_owned()), allow_data_image)
    }

    /// A component of a custom catalog with every link its schema marks checked, and the blocked ones
    /// dropped.
    pub fn properties(&mut self, comp: &Value, catalog: &Value, model: &Value, ctx: &Ctx) -> Value {
        let resolve = |value: &Value| resolve_dynamic_value(Some(value), model, ctx);
        let mut check = |raw: &str, context: &str, path: &[PathSegment]| {
            let context = UrlContext::parse(context)?;
            let path = Value::Array(path.iter().map(PathSegment::to_value).collect());
            self.check(&Value::String(raw.to_owned()), context, comp, ctx, path, false)
        };
        resolve_catalog_urls(comp, catalog, &resolve, &mut check)
    }

    /// The link a person may follow, or why not.
    pub fn navigation(&self, raw: &Value, allow_deep_link: bool) -> std::result::Result<String, UrlError> {
        check_a2ui_open_url(
            raw,
            OpenUrlOptions {
                policy: self.policy.as_deref(),
                on_url_blocked: self.on_url_blocked.as_deref().map(|callback| callback as &dyn Fn(&UrlIssue)),
                surface_id: Some(&self.surface_id),
                allow_deep_link,
            },
        )
    }

    /// Says the warnings that are new since `previous` to the host, and gives them to keep for the next render.
    pub fn flush(&self, previous: Option<&Warnings>) -> &Warnings {
        for (key, warning) in &self.warnings {
            let before = previous.and_then(|previous| previous.iter().find(|(held, _)| held == key)).map(|(_, issue)| &issue.message);
            if before != Some(&warning.message) {
                report_a2ui_url_issue(warning, self.on_url_blocked.as_deref().map(|callback| callback as &dyn Fn(&UrlIssue)));
            }
        }
        &self.warnings
    }
}
