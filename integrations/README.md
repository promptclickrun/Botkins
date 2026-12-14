# Integration directory

For an external agent, choose a client that can reach the [HTTPS Inbox endpoint](../desktop/docs/external-inbox.md#connect-a-remote-client). Use manual polling if the agent cannot schedule a command. A scheduler belongs to the external platform. A platform that cannot run a client or reach HTTPS needs a separate adapter.

| Integration | Status | Evidence and limits |
| --- | --- | --- |
| [Standalone CLI](../desktop/docs/terminal.md#connect-an-external-agent) | Tested locally | Fresh offline npm install, scoped invitation, idle and paged checks, recovery, cancellation, file round trip and revocation. |
| [TypeScript](inbox/examples/poll.mts) and [Python](inbox/examples/poll.py) | Tested locally | Each installed independently, enrolled over TLS, claimed two requests and returned one final reply to each origin across restarts and lost responses. |
| [Muse migration](muse/MIGRATION.md) | Tested locally | Existing stable launcher, identity command, same-ID adoption, credential import, progress, reply and completion. No live Muse computer or scheduler. |
| [Remote MCP](../desktop/docs/external-inbox.md#streamable-http-mcp) | Tested separately | [Host transport suite](../desktop/test/external-transport.test.mjs) uses an independent MCP client. This does not certify a particular vendor. |
| Muse hosted polling, Hark Pro, other vendor schedulers | Untested | No vendor account, execution or wake behavior verified. Check terminal access, persistent private storage, network consent and scheduling first. |
| [A2A](../desktop/docs/a2a.md) | Tested separately | [Host adapter suite](../desktop/test/a2a.test.mjs) uses local peers. The polling kit disables configured peers. |
| [Stream and webhook delivery](../desktop/docs/external-inbox.md#choose-how-to-receive-events) | Tested locally | [Transport tests](../desktop/test/external-transport.test.mjs) cover replay and revocation. Outbound callbacks use fixtures. No vendor delivery guarantee. |
| [Native teamwork](../desktop/docs/external-inbox.md#chat-delivery) | Tested locally | [Workspace tests](../desktop/test/inbox-delivery.test.mjs) use a simulated model with real Inbox storage. They cover group replies, scoped knowledge reads, concurrent threads and restart recovery. |

The [legacy Muse operator host](muse/README.md) enrolls an owner device. The [Hermes profile importer](hermes/botkins-clone/README.md) creates a local bot. Neither is a scoped Inbox client.

## Reproduce the compatibility check

From the repository root, use Linux, Node.js 24.24+, npm, OpenSSL 3, Python 3.10+ with `venv`, pip 22.3+, setuptools 61+ and wheel. The host and compiler need development dependencies. Client installation and transport checks run locally without a registry, model provider or live account.

```sh
npm ci --prefix desktop --ignore-scripts
npm ci --prefix integrations/inbox/node --ignore-scripts
npm run typecheck --prefix integrations/inbox/node
node --test integrations/inbox/conformance.test.mjs
node --test desktop/test/external-transport.test.mjs desktop/test/a2a.test.mjs desktop/test/terminal-coverage.test.mjs
```

The [suite](inbox/conformance.test.mjs) builds a tarball and a wheel, installs them outside the checkout and uses fresh homes. A temporary trusted certificate fronts the real `listenExternal`, principal and SQLite Inbox services. The proxy can drop replies after commit. Bot-side requests use the host service directly. The legacy case runs the real Muse launcher against a local terminal control fixture. It does not enroll a real owner device.

**Acceptance criteria for another client:** record the client and host revisions, platform, delivery mode, command and observed results. Require scoped discovery and enrollment without credential output, denial and revocation, paginated replay after a failed consumer, two independent threads across restart, atomic pickup, one reply per origin despite a lost response, cancellation, attachment access checks and silent idle exit. Test scheduled execution on the actual platform before marking its scheduler tested.

**Results, 2026-12-14:** all 11 kit cases passed against host `18041c3f` on Linux with Node.js 24.24.0 and Python 3.14.4. Two cases verify that Python rejects awaitable callback results and delivers the skipped page exactly once on synchronous retry. **Failed:** no tested case remained failing. Expected refusals for redirects, expired leases, wrong grants and revoked credentials count as passes. **Untested** means no result, not a claim of compatibility. These are source-build results, not a release or registry listing.
