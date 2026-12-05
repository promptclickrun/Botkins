# Tool reliability requirements for the in-process harness

A tool invocation owns a wait, not the work it starts. Keep child execution and delivery in the workspace. Do not create a harness-specific queue.

- A healthy IPC request must survive 320 seconds of quiet. Do not inherit HTTP or SDK inactivity deadlines. A caller may stop waiting without cancelling the work. Human approvals have no automatic deadline.
- Botkins tool keys are bare inside the workspace. Keep a reversible mapping to the names the model sees. Search results, references, prompt examples and dispatch must agree. Apply a transport namespace once. Short names must not bypass a disabled tool or a turn restriction.
- Start a child once, record its chat, fork, parent run and authority, then return its ID or wait briefly. An expired wait is a pending result. Never abort a child just because the turn or the IPC connection closed.
- Use workspace child delivery for late replies. Queue them behind work in the same chat. Treat the result as data. Hide the new turn unless the bot replies. Support `[SILENT]` and normal reply notifications. Retain unattended and member restrictions.
- Persist completed results until delivery. Recover work when possible. If a child cannot resume, report interruption instead of inventing an answer. Activity must keep the child under its parent and offer an independent stop.
- Within one parent run, identical teammate requests share the first request's state. Return its pending status, answer or failure. Do not spend another ask or tell the caller it already received an answer.

Acceptance checks: real-clock IPC wait, parent ending before the child, transport disconnect, busy chat, workspace restart, child-only stop, restricted follow-up tools and exact search-to-call name round trips.
