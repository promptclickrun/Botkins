# Teams in Botkins

A team shares one computer. The owner approves a person into a group, the group supplies a role, and the role sets the upper limit on what that person can do. A chat invitation, project selection or space grant determines which records that limit applies to. An owner device has full authority. Admin mode only changes which conversations and spaces the owner sees by default.

## What the evaluation found

| Before | Change in this release | Why a team needs it |
| --- | --- | --- |
| Talking to a bot bundled together starting, sharing, controlling and deleting conversations. The chat list and history had different requirements. | Chat reading, sending, starting, sharing, controlling runs, editing, deleting, exporting, uploading and voice have separate checks. | A reviewer can follow a discussion without interrupting an agent or inviting more people. |
| The same Today grants covered spaces, scheduled routines and workflows. Running and approving workflows were coupled. | Spaces, routines and workflows have independent scopes. Workflow approval is separate from execution. | A release reviewer can decide a pending step without launching a new run. |
| Projects, tasks, attached files and wiki pages lacked member workflows. | Owners select projects per role. Checklists, files, proposals and reviews are separate grants. Owners choose individual wiki pages and workflows or explicitly include all eligible items. | A contributor can propose work, and a reviewer can return it with a named note. Dispatch stays with the owner. |
| An invite alone did little to explain effective access or the consequences of changing a role. | Owners see role and invitation previews, affected groups and member counts. Members see their own access. | People can tell who can join, what history will be shared and who must respond next. |
| Agent tools, suggestions, lists, live updates and direct requests used different subsets of the sharing rules. | Shared decisions cover selected projects, visible bots, workflow references, conversation participants and the people behind an agent turn. | Removing a grant also changes what a connected client sees and what the agent can offer on subsequent turns. |

## Permission reference

In **Settings → Team → Roles**, create or edit a role. Read the access preview, choose permissions, then select projects, agents, wiki pages and workflows. Under **Groups**, assign that role to a group. Review the group before approving a join request. Members open **Settings → Team → Your access** to see their rights.

The first action in each row is required for every other action in that row. Saving a role adds it. Turning off that first switch clears the row. Clearing project access also makes dependent task permissions ineffective. Selecting an agent never shares its past conversations by itself.

| Area | Actions | What else must be true |
| --- | --- | --- |
| Agents | `view chat create manage delete` | A role sees all agents or an explicit list. Sending and answering ordinary questions require `agents.chat` and `chats.view`. Global model defaults, integration grants and host tool policies stay with the owner. |
| Chats | `view create invite control manage delete export upload voice` | Each participant needs every bot in the chat. Reading and export can be granted without sending. Starting and forking use `create`. Stopping, retrying and managing the queue use `control`. Only the starter or owner changes participants or shared chat settings. An invitee can leave. |
| Spaces | `today.view use create manage delete` | The existing per-space membership and editing rules also apply. A space grant does not share its linked private chats. |
| Routines | `view use create manage delete` | The member needs the bot and chat. On a host that records routine ownership, the maker runs, copies, edits and deletes their own routines. Script configuration remains with the owner. |
| Workflows | `view use approve create manage delete` | Select workflows by ID or choose all eligible workflows. The role must also cover referenced bots and chats. Creation requires the all-workflows setting. Run and retry use `use`, approval uses `approve`, and pause, resume and cancel use `manage`. Credentials, channel destinations, import and webhook secrets have additional owner restrictions. |
| Projects | `view contribute deleteTodo files` | Only listed project IDs are shared. View includes the description and checklist. Contributors add, edit, check and reorder items. Removing items and reading explicitly attached files have distinct grants. Folder browsing, repository changes, jobs and attaching or detaching files stay with the owner. |
| Tasks | `view create review` | Requires project view and a selected project. Assigned, reviewing and orchestrating bots must be visible. Proposals enter Later. A human reviewer can approve or return a result to Later with a note. Starting, reassigning and deleting work stay with the owner. |
| Wiki | `view manage` | Owners choose page paths. Choosing **All pages** also shares future pages and pages about unselected projects. Editing existing pages uses a revision check. Creating, moving, deleting, exporting and restoring pages stay with the owner. |
| Skills | `read use create manage delete` | Reading a skill and letting an agent use it are distinct. Script command configuration stays with the owner. |
| Tools | `mcp.view use create manage delete` | Agent use and server administration are distinct. Treat configuration rights as high trust. |
| Plugins | `view use install manage uninstall` | Installation can run code on the host. Grant it only to trusted operators. |
| Settings | `view manage` | Only supported display preferences are editable. Personal choices such as pinned items and read state remain individual. |

The owner alone manages membership, groups, roles, pairing, machine access, shared app accounts, credentials, payment controls, channel connections, devices, screen control, browser and simulator administration, app updates and host maintenance. A member can manage their own profile picture, notifications and connection. The built-in Admin role is still a member role.

## Your own app accounts

In **Apps**, each app lists its accounts together. Members with **Tools → Use** can add their own accounts. The owner can choose **Just me** or **For everyone**.

In your private chat, your own account takes precedence over the shared one. Remove your account to use the shared one again. In a shared chat, bots can use only shared accounts that their permissions allow. Inviting someone gives them access to earlier messages, so check the chat history before you invite them.

Other members can't see your personal accounts in the list. The owner can see account names and status and remove accounts, but can't see saved keys. When a member leaves, Botkins removes their app accounts and saved credentials.

In a member's private chat, supported commands and app programs use a separate home folder (`<data>/people/<hash>/home`). The model's sign-in and chat history stay on the host. A separate home folder keeps settings apart, but it doesn't restrict file access. Bots still run as the same operating system user. Coverage differs by harness:

- **Claude:** only Bash commands run with the member's home.
- **ACP agents (Grok, Kiro, Antigravity and others):** only the XDG folders are the member's. `HOME` and `USERPROFILE` stay the computer's so the agent finds its sign-in. On Linux, Kiro also keeps the computer's `XDG_DATA_HOME`, where its sign-in lives. A command that writes to `~` directly still writes to the computer's home.
- **Copilot:** Botkins refuses a member's shell command if a plugin hook asks for approval because the command would lose the member's home folder.

**Himalaya Mail** uses IMAP to read mail and SMTP to send it. Botkins downloads a pinned [Himalaya](https://github.com/pimalaya/himalaya) release on first use, checks its checksum and stores the password in the vault. The account starts read-only. Enable **Organize** to let bots flag, move, file or delete messages. To enable organizing without sending from the terminal, use `botkins tools mail fastmail me@example.com --organize`.

**Send** is separate. With Send off, even **Approve all** cannot send mail. With Send on, bots follow your approval settings and instructions about when to ask. In an eligible private chat, a saved approval for one recipient applies only to that bot and sending account. Adding someone to Cc or Bcc who isn’t covered requires a new decision unless your settings already allow the send.

When approval is needed, the owner reviews the sending account, To, Cc and Bcc recipients, and the full message in the app. Members cannot use the owner's **Approve all** setting or saved approvals. Bots can prepare drafts without sending. Automatic vacation replies are not supported.

## Working together

- **Review a chat.** Give the reviewer Agents → View and Chats → View for the relevant bots, then invite them in Chat options. The invite includes earlier messages. A private approval shows a waiting indicator. Only the owner sees and answers that request.
- **Hand work to a bot.** Give a contributor Projects → View and Tasks → Propose tasks on one project. The contributor can suggest a visible bot. The owner starts the task. A reviewer with Tasks → Review results can approve or return it with a note. Sharing the project does not enroll anyone in a task chat.
- **Bring context into a conversation.** The mention picker includes shared projects, eligible tasks and wiki pages when their grants and the participating bots permit them. Botkins checks the selection again when sending. Anything the writer includes in a shared chat becomes visible to its readers.
- **Delegate to an agent.** Botkins considers the starter, current writer and other contributors to the turn. A helper must be visible to all of them. Built-in agent tools can read permitted tasks and workflows, work on the selected project's checklist, edit existing wiki text and manage the member's own routines within the corresponding permissions. People initiate proposals and reviews, change workflows and decide approvals in the app.

### Suggested starting roles

Create a separate role for each pattern you need. Start with all actions cleared, then apply the grants below. These are examples for an owner to configure.

| Role | Grants | Resource selection |
| --- | --- | --- |
| Observer | `agents.view`, `chats.view` | Select the chat’s bots and invite the person. Export stays off. |
| Chat participant | Observer grants plus `agents.chat` | Invite the person to existing chats. Add `chats.create` if they should start their own. |
| Project contributor | `projects.view`, `projects.contribute`, `tasks.view`, `tasks.create` | Select projects. Add `agents.view` and select bots to propose work for them or see assigned work. |
| Human reviewer | `projects.view`, `tasks.view`, `tasks.review`, `agents.view` | Select projects and all relevant bots. Invite the reviewer separately if they need chat history. |
| Workflow approver | `workflows.view`, `workflows.approve` | Include the bot and chat access required by referenced steps. Run and retry stay off. |

An owner who wants independent review should give proposal and review rights to separate groups. A single role can hold both permissions. Botkins does not require a second person to review a proposal.

### Terminal example

This example assumes a bot named Pip and a project named Launch. It creates a role for a person who will read invited chats and review Launch tasks.

```sh
botkins team roles save --name Reviewer --allow agents.view --bot Pip \
  --allow chats.view --allow projects.view --project Launch \
  --allow tasks.review
botkins team roles list Reviewer
botkins team groups save --name Reviewers --role Reviewer
```

Repeat `--project` to replace the selection with multiple projects. Use `--no-projects` to clear it. A project or bot can be specified by ID. The terminal asks for confirmation before widening access. See the [terminal guide](../desktop/docs/terminal.md).

## Migration and verification

The host advertises `team-permissions-v2` and `team-controls-v1`. A legacy role with agent chat inherits the previous bundle of chat actions. A viewer inherits reading and export. Routines and workflows inherit the previous Today grants, including approval for workflow users. Existing roles get no new project, task or wiki access. Explicit empty lists survive reloads. When an older editor omits a new scope on an existing role, the host keeps the saved value. Update both halves of a split host together before relying on resource limits or isolated chats. Review inherited Guest and Collaborator grants before inviting more people. The default Guest starts with no bots selected. Selecting a bot enables its broad chat grants. The default Admin on a new team includes wiki editing and all project switches, with no projects initially selected.

The release policy in [team.mjs](../mobile/link-host/team.mjs) classifies 562 names, including all 422 registered remote methods plus link operations. Unknown member calls default to owner-only. Method rules are the first check. The host also checks the requested action, object, participants and allowed fields. The [shared role definitions](../desktop/src/shared/teamRoles.ts) expose 56 actions in 12 scopes. The [link tests](../mobile/tests/teams.test.ts) check coverage and the [permission tests](../mobile/tests/team-grants.test.ts) compare both clients with the host. [Multi-client tests](../mobile/tests/team-people.test.ts) cover live changes. [Workspace tests](../desktop/test/team-desktop.test.mjs) cover identity and agent actions. [Terminal tests](../desktop/test/terminal-team.test.mjs) exercise role changes through a running service.

## Sharing individual pages and workflows

Under **Roles**, turn on Wiki or Workflows → View. New roles in the editors and terminal start with no pages or workflows selected. Existing roles keep their previous reach until you choose a narrower list. Select the pages or workflows to share, or explicitly choose all. A page grant follows its exact path. After a rename, review the selection before reusing the old path. A workflow selection follows the workflow ID across edits and includes its eligible runs. Page text, links written into that text, workflow definitions and run output can contain information about other resources. Review their contents before sharing.

```sh
botkins team roles save Reviewer --allow wiki.view --page plans/launch.md \
  --allow workflows.approve --workflow "$WORKFLOW_ID"
botkins team audit
```

Repeat a selection flag to replace a list. Use `--no-pages` and `--no-workflows` to clear it. Widening a selection or switching from isolated to standard requires confirmation. The role must still have the corresponding action.

## Isolated text chats

Use **Isolated chats** for someone who should talk to an agent without giving that conversation access to host tools. On the machine running the workspace, install Docker, make its CLI available to Botkins and fetch the pinned multi-platform image once.

```sh
docker pull node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
botkins team roles save --name Visitor --isolated --bot Pip --allow agents.chat --allow chats.create
```

Choose a bot with an enabled OpenAI API, OpenRouter or Azure Foundry model that supports chat completions. Each turn runs a fresh, non-root, read-only container with resource limits, no network and no host mounts. The host sends recent conversation text to the configured model and keeps the provider credentials. Model billing and data retention still apply. Missing Docker, image or model support stops the turn. A split deployment must provide a suitable runner on the workspace side. Avoid giving a shared container control of the host Docker socket.

Saving an isolated role clears incompatible actions. It supports single-bot text conversations without uploads, slash commands, mentions, tools, automations or shared provider sessions. You can separately grant access to selected project work, wiki editing or read-only workflows in the app. A conversation stays isolated after an isolated turn, including forks. Standard agent sessions can still use the privileges of the local computer user. Review the trust level of everyone sharing their input, including reusable wiki text and project content.

## Review and accountability

On desktop, a bot's **Main** chat lists eligible project reviews and pending workflow decisions. The phone's **Work** list shows them too. Project reviewers can approve a result or send it back with a note. A named reviewer, a bot review or a stage gate keeps its own decision rules. A workflow approver can decide the pending step without launch permission. Reviewers share a single decision state, so an earlier answer takes effect for everyone.

The owner can search **Settings → Team → Activity** or run `botkins team audit --json`. The phone shows recent entries. The host keeps the newest 500 events locally, including role and membership changes, chat participants, selected collaboration actions, denied actions and review outcomes. Entries use actor names, times and limited identifiers. Message bodies, file contents, invitation codes, credentials and review notes stay out of the log. This is a rolling operational history. It does not attest to external service changes or provide an immutable ledger.

## Changing access during work

A narrower role or a switch of runtime invalidates work already prepared for the affected person. The host removes affected queue entries before stopping active turns, pauses schedules that lose the required access, and cancels attributable workflow runs including those waiting for approval. Removing a chat participant also withdraws their queued input. A rename or a broader role leaves authorized work alone. Check the activity list and run history, then explicitly re-enable a paused schedule if appropriate.

Cancellation is best effort. Previously delivered messages and files, completed actions, owner-started jobs and external side effects remain. Runs created before initiator tracking may have no member attribution. For untrusted work requiring shell access, separate the entire workspace and its service credentials. The isolated runner intentionally supports text conversations only.

The [runtime tests](../desktop/test/team-controls.test.mjs) cover cancellation, role changes and runtime selection. With the image installed, run `BOTKINS_TEST_TEAM_DOCKER=1 node --test test/team-controls.test.mjs` from `desktop` to include a real container turn using a local model stub.
