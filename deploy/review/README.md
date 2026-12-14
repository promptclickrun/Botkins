# Hosted review demo

This service runs separately from any personal Botkins host. Each successful invitation creates a new Link identity and sample workspace. The invitation cannot pair a phone by itself. Link accepts one pairing, through `relay.botkins.app` only. The service never listens for direct Link traffic.

## Reviewer walkthrough

1. Open the invitation on a phone with no paired computer or profile. Alternatively, choose **Try a demo with a code** on Welcome and enter the 12-character code. Read the disclosure and tap **Agree and start demo**.
2. Open Mira's chat and send a sample text message. Replies stream into the chat. Chat cannot create board tasks. Tools, voice and attachments are unavailable in this demo.
3. Open **Tasks**, tap **+** (New task) and enter **Draft three launch headlines**. Choose **Mira** under **Assignee**, leave **Ready** selected and tap **Add**. Open the task in **Done** to read its result.
4. If the demo server restarts while the task is running, open it in **Later** and tap **Start now**. The server does not resend interrupted requests automatically.
5. Tap **End demo** and confirm to remove the sample workspace and return to Welcome.

## Build and test on Linux

Use Node 24.2 or later, npm and GNU coreutils. Install the mobile test dependencies from the mobile lockfile. From the repository root:

```sh
TMPDIR=$PWD/deploy/review node --test deploy/review/*.test.mjs
sh deploy/review/stage.sh /path/to/new-directory
```

The staging script creates a standalone tree with the runtime dependencies. It excludes the development host. Tests use synthetic credentials, an in-memory relay and simulated provider responses. They do not verify a live provider account.

## Deployment prerequisites

1. Check available memory, disk, port 8789 and the health of existing workloads. Reserve up to 512 MiB and half a CPU for the demo. Stop if the host cannot spare them. Use a separate service and ingress. Never reuse another application's settings or credential store.
2. Verify the approved ASC Demo account has no linked paid provider keys or enforced paid plugins. If unverified, keep the service offline. Do not change shared settings. Use a secure provisioner to supply root-only files `/etc/botkins-review/openrouter` and `/etc/botkins-review/invitation`. The second contains a random 12-character uppercase Crockford code. Never put either value in a command line, log, URL query or unit file.
3. Install the read-only staged tree at `/opt/botkins-review`. Verify the system service PATH resolves the required Node version. Install `botkins-review.service` as its own system unit. It loads systemd credentials and owns `/var/lib/botkins-review`. Run only one process per state directory. Missing credentials prevent startup.
4. Route only `https://demo.botkins.app` to `127.0.0.1:8789`. Disable body logging and caching. Keep the invitation in the URL fragment `/#c=…`. The page opens `botkins://demo?c=…`; only the app starts enrollment after disclosure. A browser may require tapping Open in Botkins.
5. Verify two independent devices, a free response, restart recovery and End demo. Recheck existing workloads. To roll back, withdraw only the demo hostname and stop the demo unit. Preserve its state directory for recovery.

## Boundaries

`POST /v1/start` accepts JSON `{code}` and returns `{workspaceId,endToken,pairingUrl}`. Invalid invitations return 403. The process allows 30 start attempts per minute (429) and four concurrent workspaces (503 when full). Relay startup failure returns 503. `POST /v1/end` requires both `workspaceId` and `endToken`; unknown or mismatched leases return 404. Pending leases expire after five minutes or a restart. Paired leases expire after 48 hours without authenticated activity. Cleanup runs every 30 seconds.

`host.mjs` limits Link calls before dispatch. `workspace.mjs` uses selected fixture operations for local state. Chat and task replies use text only. Model output cannot invoke tools. Each workspace permits two simultaneous turns, 90 mutations per minute and about 2 MB of sample state. The shared [free-model adapter](openrouter.md) also has a persistent rolling limit of eight completion attempts per minute and 40 per 24 hours, including retries. Ending a demo does not restore that allowance.
