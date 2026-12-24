//! Who makes a call, and what they give with it.

use std::sync::Arc;

use bk_base::{Error, Json, Result, Value};
use tokio_util::sync::CancellationToken;

use crate::Workspace;

/// The computer's owner, where a person is named by an id.
pub const OWNER: &str = "owner";

/// The device a call came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Device {
    pub id: String,
    /// "phone", "computer", "watch", "gadget" or "browser".
    pub kind: String,
}

/// Who makes a call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Caller {
    /// [`OWNER`], or a team member's id.
    pub person: String,
    /// The paired device, or nothing for this computer's own window and command line.
    pub device: Option<Device>,
}

impl Caller {
    /// The owner at this computer.
    pub fn local() -> Self {
        Self { person: OWNER.into(), device: None }
    }

    pub fn is_owner(&self) -> bool {
        self.person == OWNER
    }

    pub fn is_local(&self) -> bool {
        self.device.is_none()
    }

    /// The member's id, or nothing for the owner.
    pub fn member(&self) -> Option<&str> {
        (!self.is_owner()).then_some(self.person.as_str())
    }
}

/// One call to the host.
#[derive(Clone)]
pub struct Call {
    pub ws: Arc<Workspace>,
    pub method: Arc<str>,
    pub args: Args,
    pub caller: Caller,
    /// Ends when nobody waits for the answer any more.
    pub cancel: CancellationToken,
}

/// What was given with a call, by place. A place with nothing reads as null.
#[derive(Clone, Debug, Default)]
pub struct Args(pub Vec<Value>);

static NULL: Value = Value::Null;

impl Args {
    pub fn at(&self, index: usize) -> &Value {
        self.0.get(index).unwrap_or(&NULL)
    }

    pub fn text(&self, index: usize) -> Option<&str> {
        self.at(index).as_str()
    }

    /// Text as `String(value)` gives it, for the calls that take anything there.
    pub fn string(&self, index: usize) -> String {
        match self.0.get(index) {
            Some(value) => bk_base::js::string(value),
            None => "undefined".into(),
        }
    }

    /// Text that has to be there, else the refusal.
    pub fn need(&self, index: usize, refusal: &str) -> Result<&str> {
        self.text(index).filter(|text| !text.is_empty()).ok_or_else(|| Error::new(refusal))
    }

    pub fn whole(&self, index: usize) -> Option<i64> {
        bk_base::json::whole(self.at(index))
    }

    /// The options object given there, or an empty one.
    pub fn options(&self, index: usize) -> &Value {
        static NONE: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| Value::Object(bk_base::Map::new()));
        Some(self.at(index)).filter(|value| value.is_object()).unwrap_or(&NONE)
    }

    /// A field of the options there, when it is text.
    pub fn option_text(&self, index: usize, key: &str) -> Option<&str> {
        self.at(index).text(key)
    }
}

impl From<Vec<Value>> for Args {
    fn from(values: Vec<Value>) -> Self {
        Self(values)
    }
}
