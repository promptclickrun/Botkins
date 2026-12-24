# bk-team

Who may do and see what on a Botkins computer, ported from the JavaScript host with the same fields, limits,
order and wording. State goes in and out as JSON documents (`serde_json::Value`, field order kept).

| Module | Follows |
| --- | --- |
| `roles`, `lookups`, `views`, `filter`, `authorize` | `mobile/link-host/team.mjs` |
| `space_rules`, `spaces`, `space_links`, `space_alerts`, `team_events`, `relay_key` | `spaces.mjs`, `space-links.mjs`, `space-alerts.mjs`, `team-events.mjs` |
| `task_roles`, `task_factory`, `settings_sync`, `device_policy` | the files of those names |
| `notify_targets`, `proactive_rules`, `silent_reply`, `routine_chat` | the files of those names |
| `access`, `scoped_chats`, `revocation`, `team_cut`, `isolation` | `desktop/desktop/` (`team-cut.mjs` is in `headless/`) |

The crate touches no files; the only things it starts are the container processes of `isolation`. The classes of the JavaScript become state structs that take a
host trait on each call (`SpacesHost`, `LinksHost`, `AlertsHost`, `revocation::Work`, `isolation::Models`). Their
timers are the wirer's: `SpaceLinks::sync`/`run` and `Spaces::sweep` answer when to call next.

## Tests

`node tests/generate.mjs` runs the real JavaScript modules and writes `tests/golden/*.json.gz` (about 300 KB
packed). Each Rust test replays every recorded call and compares. Scenario tests replay the JavaScript's classes
step by step on a fake host. The isolation turn tests need `node` on the search path and use `tests/fake-docker.mjs`
as `docker`. Regenerate after any change to the JavaScript; a difference is a bug here, not in the golden.
