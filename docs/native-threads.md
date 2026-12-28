# Code Mode and specialist threads

## Work from the main chat

Enable Teamwork in Settings. Choose which bots may help and give each one the project access it needs. In a private chat, ask your primary bot to hand a specific part of the task to a named specialist. You can keep chatting while it works. Open the worker from the chat to see the request, steps and reply. Use the Agents list to pick between threads. A message there goes to the selected worker. A live worker can accept a correction while working. Otherwise the message waits for a follow-up turn in that thread.

The terminal exposes the same work.

```sh
botkins workers list --chat CHAT_ID
botkins workers show THREAD_ID
botkins workers message THREAD_ID "Use the revised budget in the project folder"
botkins workers stop JOB_ID
```

The thread ID follows the conversation. Each follow-up starts a new job unless the worker takes the message live. To stop one job, use that job's ID. A stopped job leaves the thread and its history available subject to access checks.

## Resolve requests from the main chat

Stay in the chat that started the work. A specialist can ask you a question or request approval there. Each card shows its specialist and thread. Open the card to answer, approve or deny. You can also use the card in that worker’s thread. Both places show the same request. Answering in either place removes it from both and resumes the waiting job. Other requests stay open, even when they came from the same bot. Sending an ordinary chat message does not answer a pending card.

The primary agent gets a reminder while a worker needs you. The agent can point you to the card. It cannot make the decision for you. The request and your answer stay out of the reminder. The worker can still use the answer in the work it returns. Private entry, grouped requests and forms retain their full in-app review. Use the required device when a card asks for one.

At a terminal, use the request ID, which identifies one decision rather than a whole chat, job or thread.

```sh
botkins chats pending --chat CHAT_ID
botkins chats answer QUESTION_REQUEST_ID
botkins chats approve PERMISSION_REQUEST_ID
```

A question stays with its waiting specialist until you answer, dismiss or stop the work. Reconnecting to the running host reopens outstanding requests. A host crash can interrupt a worker. An interrupted job cannot turn its old approval into permission for a new job. In a channel that cannot authenticate an approval, open the request in Botkins.

## What an agent sees

When the conversation can receive callbacks, its named-agent tool is `delegate_teammate`. A start defaults to a new independent thread. A local specialist has its own model, instructions, tools, memory and thread history. The caller sends only the brief and retains its own chat transcript. Include the facts and the expected output in the brief.

| Action | Arguments |
| --- | --- |
| Start | `{"teammate":"Rowan","message":"Check the dates in the project plan"}` |
| Start and wait | `{"teammate":"Rowan","message":"Check the dates in the project plan","wait":true}` |
| Wait | `{"action":"wait","job_id":"…"}`, or no `job_id` for every pending job in the chat |
| Inspect | `{"action":"inspect","job_id":"…"}` |
| Continue | `{"action":"continue","thread_id":"…","message":"Check the second milestone too"}` |
| Cancel | `{"action":"cancel","job_id":"…"}` |

A successful local start returns a `thread_id`, `job_id`, teammate and status after the host saves the job. The caller can keep working or finish its turn. Inspect can show `needs_input` while an approval is outstanding. Direct the person to the request in the originating chat or specialist thread. There is no need to poll. Completion, failure and cancellation use the existing child-work queue. An idle caller gets a follow-up turn. A busy caller receives it after its active turn. The host checks the original identity, chat, fork, audience, project, authorization and policy before sharing work. A revoked or changed scope can make the thread unavailable.

A start never holds the caller unless it sets `wait`. That is for a person who asks the bot to wait for a teammate. A wait returns the reply in the same turn. It ends after four minutes or as soon as the person writes in the chat, and the job goes on. To wait for several teammates, start each one and then use one `wait` without a `job_id`. A result that the caller reads by waiting, by inspecting or by sending the same request again leaves the queue, so it does not start another turn. The `subagent_*` tools know only subagents. Given a teammate's job, they answer with the call to use.

Use `session` only to select an initial scope. Omit it or choose `fresh` for separate threads, including simultaneous requests to the same bot. An explicit `chat`, `task`, `epic` or `project` can reuse a permitted session. Continue uses the thread ID and resolves the specialist on the host. A restart can deliver a pending result. A job interrupted before completion is reported as failed instead of automatically running its actions again.

Some callers have no independent follow-up turn. Task executions, scheduled jobs, workflows and other ineligible contexts retain the synchronous `ask_teammate` contract with the existing wait and late-result handling. A bot on another paired computer can receive a one-shot job. Start a new request to ask it more. External inbox agents keep their request ID and reply channel.

## Code Mode

Use the Code Mode switch in Settings or run `botkins preferences set codeMode on`. It is off by default. The native loop offers `execute` beside the file and shell tools (`read`, `list`, `glob`, `grep`, `edit`, `write` and `shell`), as far as the bot may use them. The bot is told to use one `execute` program for two or more calls or to filter a large result, and a direct call when that call is the whole step. Every other tool works only inside `execute`. A direct call to one is refused: nothing runs, no approval is asked, the model is told to use `execute` and the turn goes on. The choice between the two is an instruction. Both ways have the same permission checks. A plain text reply can still go straight to the person. Plan and sources-only turns keep their restricted tool sets. External agent runtimes manage their own tool choices.

Inside a program, use `search('keyword').items` for signatures. Call allowed tools through `tools`, including `tools.read`, `tools.shell` and `tools.botkins_delegate_teammate`. For deferred tools, discover them with `tools.botkins_tool_search` and check arguments with `tools.botkins_tool_get`. Then call one by its name, such as `tools.botkins_session_search`, or run up to ten at once with `tools.botkins_tool_call`. Both go through the same checks as a call outside Code Mode. Verify the result of each call before reducing it. Each entry of a batch has `ok` and a decoded `result`.

The next program of the same turn finds the last program's whole return value in `previous`, so it can reduce that and need not call the tools again. A returned value over 16 KiB reaches the model with long texts and lists shortened. Every row stays as long as it fits, and each cut says how much there is. A program that fails returns the error with the last 4 KiB it printed through `console`, and `previous.calls` holds the calls that finished with their results. Up to 2 MiB is kept, in memory only, and it goes when the turn ends.

```js
const job = await tools.botkins_delegate_teammate({
  teammate: "Rowan", message: "Check the dates in the project plan"
})
return { thread: job.thread_id, job: job.job_id, status: job.status }
```

The existing QuickJS limits apply per program. These include 128 MB of memory, 32 calls including searches, up to four parallel verified reads and 16 KiB of returned data. The program has no direct filesystem or network access. Underlying actions retain permission checks, approval cards, hooks, redaction and activity records. The model gets the returned value. Keep the fields needed for future questions. Local-only reductions can be replayed from verified history under the same policy. Intermediate rows and external results cannot be restored as trusted local reads. Configured compaction still controls history reduction.

A recovered native run verifies saved local command and edit receipts against the original turn and current scope. A repeat can use the stored result even if the model changes the call ID. Where a prior effect is uncertain, further mutations are blocked for that recovery. Check the work before giving a new instruction. This guard cannot provide exactly-once execution at an external service.
