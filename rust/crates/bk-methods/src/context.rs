//! What the link itself knows of a call and its caller, which a device cannot say for itself.

use bk_base::Value;

use crate::access::A;

/// A phone's own uploads: a message or a task attaches only files this device uploaded itself.
pub trait Uploads: Send + Sync {
    /// The real path of an upload of this device that `path` names, or nothing.
    fn own_file(&self, device_id: Option<&str>, path: A) -> Option<String>;
}

/// What the link knows of a call: the device, who is calling, and the app's state when a call needs it.
///
/// Who a message is from is never the device's to say as it likes: `principal` and `device_kind` are what
/// the link itself knows of the caller. An unnamed caller cannot send as an agent.
#[derive(Default)]
pub struct Context<'a> {
    /// The paired device the call came on.
    pub device_id: Option<&'a str>,
    /// Where that device's uploads are kept.
    pub uploads: Option<&'a dyn Uploads>,
    /// The app's state with the team beside it: `{ bots, tasks, team, ... }`. It is built only when a call reads it.
    pub state: Option<&'a (dyn Fn() -> Value + Sync)>,
    /// `{ kind: "owner" }` or `{ kind: "member", memberId, name, ... }`.
    pub principal: Option<&'a Value>,
    /// "phone", "desktop", "gadget" or "browser".
    pub device_kind: Option<&'a str>,
    /// The call comes from a gadget.
    pub gadget: bool,
    /// The call comes from a browser extension.
    pub browser: bool,
    /// The device an owner's answer to a request resumes on (`respond`).
    pub resume_device: Option<&'a str>,
}

impl Context<'_> {
    /// The state, when the call has one.
    pub fn state(&self) -> Option<Value> {
        self.state.map(|state| state())
    }
}

/// The principal's own kind: "owner", "member" or nothing.
pub fn kind_of<'a>(principal: A<'a>) -> Option<&'a str> {
    crate::access::g(principal, "kind").and_then(Value::as_str)
}
