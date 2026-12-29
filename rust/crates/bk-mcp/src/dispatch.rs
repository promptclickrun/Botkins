//! Keep the approval attached to the verified operation through connection,
//! task setup and an unsent transport retry. Only the actual tools/call
//! counts as an attempted change. No permission or lock is held over remote work.
use bk_base::{Error, Value};
use bk_core::{Answer, Instruction, operations::Pending};

use crate::{names::Fault, upstream::Alive};

struct Dispatch {
    instruction: Instruction,
    changes: Vec<Pending>,
}

tokio::task_local! {
    static ACTIVE: Dispatch;
}

pub(crate) fn changing() -> bool {
    ACTIVE.try_with(|_| ()).is_ok()
}

/// One verified write. A dropped future keeps only the reservations that
/// could already have reached the server.
pub(crate) async fn run(
    instruction: Instruction,
    changes: Vec<Pending>,
    tracking: Option<&dyn crate::upstream::Tracking>,
    work: impl Future<Output = Result<Value, Fault>>,
) -> Result<Value, Fault> {
    let mut scoped = std::pin::pin!(ACTIVE.scope(Dispatch { instruction, changes }, work));
    let result = scoped.as_mut().await?;
    // A remote handle only acknowledges submission. Keep the barrier
    // unsettled. The task manager owns reconciliation and final delivery.
    if tracking.is_some_and(|job| job.detached()) {
        return Ok(result);
    }
    let reply = Ok(Answer::Json(result));
    if let Some(dispatch) = scoped.as_mut().take_value() {
        for pending in dispatch.changes {
            pending.finish(&reply);
        }
    }
    let Ok(Answer::Json(result)) = reply else { unreachable!() };
    Ok(result)
}

/// After the last await in the upstream, serialize the first poll that
/// queues the RPC with steering. A connection change cannot downgrade a
/// persisted task receipt to an untracked write.
pub(crate) async fn issue(alive: &Alive, send: impl Future<Output = Result<Value, Fault>>) -> Result<Value, Fault> {
    let Ok(instruction) = ACTIVE.try_with(|d| d.instruction.clone()) else { return send.await };
    instruction
        .dispatch(|| {
            alive().map_err(|error| Error::new(error.to_string()))?;
            ACTIVE.with(|dispatch| {
                if dispatch.changes.is_empty() {
                    return Err(Error::new("The server can no longer track this change. Check its status first."));
                }
                for change in &dispatch.changes {
                    change.attempt();
                }
                Ok(send)
            })
        })
        .await
        .map_err(|error| Fault::Plain(error.to_string()))?
}
