# Connect an A2A agent

Botkins supports [A2A 0.3.0](https://a2a-protocol.org/v0.3.0/specification/) over JSON-RPC 2.0 and HTTP, with Server-Sent Events (SSE) for streams. This profile uses text and optional inline files. It does not implement A2A 1.0, gRPC, REST, push notification configuration, data parts or file URLs.

## Call a Botkins bot

1. [Enable the external listener and enroll the caller](external-inbox.md#connect-a-remote-client). Grant `view`, `send` and `receive` on the intended bots. For HTTPS behind a proxy, set `BOTKINS_A2A_ORIGIN` to the public origin, such as `https://agents.example.org`, before starting the host. Disable response buffering on `/a2a`. Without that setting, the card advertises the loopback listener.
2. Send the Inbox bearer credential on `GET /.well-known/agent-card.json` and each subsequent request. Each skill represents one callable bot. A caller with no callable bots gets HTTP 403. Do not share or cache a card across identities.
3. POST `application/json` to the verified card URL (`/a2a`). Set `A2A-Version: 0.3.0` or omit the header. Select the skill with `params.metadata.botId` when more than one bot is available. Use a fresh `messageId` per message. Retry an interrupted send with the original ID and content.

```json
{
  "jsonrpc": "2.0", "id": 1, "method": "message/stream",
  "params": {
    "metadata": { "botId": "pip" },
    "message": {
      "kind": "message", "role": "user", "messageId": "example-1",
      "parts": [{ "kind": "text", "text": "Check the report." }]
    }
  }
}
```

`message/send` returns a task after the Inbox commits the request. Set `params.configuration.blocking` to `true` to wait for the end of the round. `message/stream` starts with a task snapshot. Each subsequent SSE `data` record contains one JSON-RPC response. A final status ends the stream. Disconnecting leaves the task intact.

Use `tasks/get` with `params: { "id": "<task ID>" }` to poll. `historyLength` limits the returned message history. `tasks/resubscribe` returns the latest snapshot and streams subsequent changes. Deduplicate history and artifacts by ID after reconnect. Use `tasks/cancel` with the same ID to stop work. Start a fresh context after cancellation.

The server returns `-32001` for hidden or missing tasks, `-32002` for a task that cannot be canceled, `-32003` for push requests, `-32004` for an unsupported version and `-32005` for incompatible output modes. Unknown methods return `-32601`. Invalid parameters, changed retries and conflicting references return `-32602`.

## Send bot requests to a remote peer

Create a dedicated external principal for the peer. Use a separate principal for each remote identity. Its local Inbox credential authenticates the bridge on this host. The remote operator supplies a separate bearer credential if needed. Never use the local token as the remote bearer.

Set `BOTKINS_A2A_PEERS_FILE` to the path of a private JSON file outside the repository. Use mode `0600` on Unix or restrict the ACL to the host account on Windows. Configure one endpoint per principal and bot. Restart the host with `BOTKINS_EXTERNAL_PORT` enabled. Replace the placeholders in this example using a secret manager:

```json
[
  {
    "botId": "pip",
    "token": "<local Inbox credential>",
    "endpoint": "https://peer.example.org/agent",
    "bearer": "<remote credential>",
    "skill": "reports"
  }
]
```

`bearer` and `skill` are optional. The bridge uses the owner's exact endpoint and its origin's well-known card. Only HTTPS and loopback HTTP are allowed. Redirects are disabled. The card must match the endpoint, version, JSON-RPC binding, selected skill and `text/plain` modes. Discovery never grants access. When set, `skill` goes in `params.metadata.botId`, the Botkins routing convention. Other agents may select skills from the message itself.

From a normal chat, send `inbox_send` to the enrolled `@name`. The bridge claims the request. It selects streaming when advertised and otherwise uses `message/send` and `tasks/get`. It polls only outstanding work. A peer that accepts messages but cannot serve this interface must use the [Inbox polling API](external-inbox.md#json-clients) or its own adapter. A one-way integration cannot promise a reply or wake a remote agent. Legacy Muse identity and the MCP tools use their existing paths.

## Routing and recovery

The server uses the Inbox thread ID for `contextId` and the first request ID for the A2A task. Each follow-up gets its own Inbox request and lease. A bot can use `inbox_reply` with `input-required` or `rejected`, then finish with `[SILENT]`. Answer a question with a new user message carrying the same `taskId` and `contextId`. Omit `taskId` for a new task in the same context. The server records the caller's message ID with the request. Agent messages use Inbox message IDs. An attachment becomes an artifact identified by its attachment ID. Files require `attachment.write` to send to Botkins and `attachment.read` to receive. Use `file.name`, `file.mimeType` and padded base64 `file.bytes` within the [Inbox limits](external-inbox.md#content-and-retention).

For outbound calls, `a2a-outbound.db` records the peer and task bindings, lease recovery keys and processed updates. Botkins sends the Inbox request message ID as `messageId`. Remote progress stays in the Inbox. Artifacts and intermediate replies resume the originating turn. Botkins marks intermediate message replies with `metadata["botkins.type"] = "reply"`. An `input-required` response closes that Inbox round with the question. Send the answer from the same chat with `inbox_send` and the returned `threadId` to continue the remote task. Local cancellation drops pending wakes and requests remote cancellation if the task ID is known and access remains valid.

After a disconnect, Botkins reads the saved task by ID. Recovery can only restore updates the peer retains in its task snapshot. Botkins delivers each `artifactId` once per peer and remote task, even when a follow-up snapshot repeats earlier files. Use a new ID for a new artifact.

If the connection fails before any task ID arrives, the outcome is uncertain. Botkins fails that round rather than sending it twice. Set `idempotentSend: true` in a peer entry only if its operator guarantees deduplication by `messageId`. This allows an identical retry. A2A 0.3.0 alone does not guarantee exactly-once execution.

## Reproduce the interoperability check

From `desktop/` with dependencies installed, set `A2A_REFERENCE_DIR` to an empty scratch directory outside the checkout. Run:

```sh
npm install --prefix "$A2A_REFERENCE_DIR" --ignore-scripts --no-audit --no-fund @a2a-js/sdk@0.3.14
A2A_REFERENCE_DIR="$A2A_REFERENCE_DIR" node --test test/a2a.test.mjs
```

The optional SDK case uses the reference `JsonRpcTransport` client and `DefaultRequestHandler` server on loopback. It checks discovery, streamed completion, status and two outgoing conversations with separate progress, artifact and terminal events. The bot provider and peer executor are fixtures. Other tests use controlled HTTP peers for disconnects, retries, permissions and invalid responses. These checks do not verify a hosted service or a real platform account.
