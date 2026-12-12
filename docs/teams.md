# Teams in Botkins

A team shares one computer. The owner approves a person into a group, the group supplies a role, and the role sets the upper limit on what that person can do. A chat invitation, project selection or space grant determines which records that limit applies to. An owner device has full authority. Admin mode only changes which conversations and spaces the owner sees by default.

## What the evaluation found

| Before | Change in this release | Why a team needs it |
| --- | --- | --- |
| Talking to a bot bundled together starting, sharing, controlling and deleting conversations. The chat list and history had different requirements. | Chat reading, sending, starting, sharing, controlling runs, editing, deleting, exporting, uploading and voice have separate checks. | A reviewer can follow a discussion without interrupting an agent or inviting more people. |
| The same Today grants covered spaces, scheduled routines and workflows. Running and approving workflows were coupled. | Spaces, routines and workflows have independent scopes. Workflow approval is separate from execution. | A release reviewer can decide a pending step without launching a new run. |
| Projects, tasks, attached files and wiki pages lacked member workflows. | Owners select projects per role. Checklists, files, proposals and reviews are separate grants. The wiki has its own workspace-wide opt-in. | A contributor can propose work, and a reviewer can return it with a named note. Dispatch stays with the owner. |
| An invite alone did little to explain effective access or the consequences of changing a role. | Owners see role and invitation previews, affected groups and member counts. Members see their own access. | People can tell who can join, what history will be shared and who must respond next. |
| Agent tools, suggestions, lists, live updates and direct requests used different subsets of the sharing rules. | Shared decisions cover selected projects, visible bots, workflow references, conversation participants and the people behind an agent turn. | Removing a grant also changes what a connected client sees and what the agent can offer on subsequent turns. |

## Permission reference

In **Settings → Team → Roles**, create or edit a role. Read the access preview, choose permissions, then select projects and agents. Under **Groups**, assign that role to a group. Review the group before approving a join request. Members open **Settings → Team → Your access** to see their rights.

The first action in each row is required for every other action in that row. Saving a role adds it. Turning off that first switch clears the row. Clearing project access also makes dependent task permissions ineffective. Selecting an agent never shares its past conversations by itself.

| Area | Actions | What else must be true |
| --- | --- | --- |
| Agents | `view chat create manage delete` | A role sees all agents or an explicit list. Sending and answering ordinary questions require `agents.chat` and `chats.view`. Global model defaults, integration grants and host tool policies stay with the owner. |
| Chats | `view create invite control manage delete export upload voice` | Each participant needs every bot in the chat. Reading and export can be granted without sending. Starting and forking use `create`. Stopping, retrying and managing the queue use `control`. Only the starter or owner changes participants or shared chat settings. An invitee can leave. |
| Spaces | `today.view use create manage delete` | The existing per-space membership and editing rules also apply. A space grant does not share its linked private chats. |
| Routines | `view use create manage delete` | The member needs the bot and chat. On a host that records routine ownership, the maker runs, copies, edits and deletes their own routines. Script configuration remains with the owner. |
| Workflows | `view use approve create manage delete` | The role must cover referenced bots and chats. Run and retry use `use`, approval uses `approve`, and pause, resume and cancel use `manage`. Credentials, channel destinations, import and webhook secrets have additional owner restrictions. |
| Projects | `view contribute deleteTodo files` | Only listed project IDs are shared. View includes the description and checklist. Contributors add, edit, check and reorder items. Removing items and reading explicitly attached files have distinct grants. Folder browsing, repository changes, jobs and attaching or detaching files stay with the owner. |
| Tasks | `view create review` | Requires project view and a selected project. Assigned, reviewing and orchestrating bots must be visible. Proposals enter Later. A human reviewer can approve or return a result to Later with a note. Starting, reassigning and deleting work stay with the owner. |
| Wiki | `view manage` | View covers the **entire wiki**, including pages about projects outside the role. Editing existing pages uses a revision check. Creating, moving, deleting, exporting and restoring pages stay with the owner. |
| Skills | `read use create manage delete` | Reading a skill and letting an agent use it are distinct. Script command configuration stays with the owner. |
| Tools | `mcp.view use create manage delete` | Agent use and server administration are distinct. Treat configuration rights as high trust. |
| Plugins | `view use install manage uninstall` | Installation can run code on the host. Grant it only to trusted operators. |
| Settings | `view manage` | Only supported display preferences are editable. Personal choices such as pinned items and read state remain individual. |

The owner alone manages membership, groups, roles, pairing, machine access, accounts, sign-in, credentials, payment controls, channel connections, devices, screen control, browser and simulator administration, app updates and host maintenance. A member can manage their own profile picture, notifications and connection. The built-in Admin role is still a member role.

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

The host advertises `team-permissions-v2`. A legacy role with agent chat inherits the previous bundle of chat actions. A viewer inherits reading and export. Routines and workflows inherit the previous Today grants, including approval for workflow users. Existing roles get no new project, task or wiki access. Explicit empty lists survive reloads. When an older editor omits a new scope on an existing role, the host keeps the saved value. Update both halves of a split host together so the workspace understands project selections. Review inherited Guest and Collaborator grants before inviting more people. The default Guest starts with no bots selected. Selecting a bot enables its broad chat grants. The default Admin on a new team includes wiki editing and all project switches, with no projects initially selected.

The release policy in [team.mjs](../mobile/link-host/team.mjs) classifies 438 names, including all 311 registered remote methods plus link operations. Unknown member calls default to owner-only. Method rules are the first check. The host also checks the requested action, object, participants and allowed fields. The [shared role definitions](../desktop/src/shared/teamRoles.ts) expose 56 actions in 12 scopes. The [link tests](../mobile/tests/teams.test.ts) check coverage and the [permission tests](../mobile/tests/team-grants.test.ts) compare both clients with the host. [Multi-client tests](../mobile/tests/team-people.test.ts) cover live changes. [Workspace tests](../desktop/test/team-desktop.test.mjs) cover identity and agent actions. [Terminal tests](../desktop/test/terminal-team.test.mjs) exercise role changes through a running service.

## Remaining limits and next priorities

1. **Separate trust domains.** Botkins agents can run with the computer user's filesystem and process privileges. App permissions govern Botkins operations. They do not isolate an agent's operating system, external services or shared memory. Use a separate host for untrusted collaborators. A stronger boundary would give each project an isolated runtime and scoped service identity.
2. **Make sharing narrower.** A person currently has one group. Chat access includes earlier history, workflow access includes eligible workflow definitions and runs, and wiki access spans the workspace. Add per-resource grants, expiring invitations to individual resources and an option to share only messages from the time of joining.
3. **Make handoffs easier to follow.** Add a shared review inbox with named assignees, notification preferences and an activity log of role changes, invitations and decisions. Task history already records the reviewer. It is not a complete team audit log.
4. **Define in-flight behavior.** Withdrawal removes future app access and refreshes connected views. It cannot recall previously delivered content or automatically undo work already started. Add a review of running jobs and pending background work when removing a member or reducing their role.
