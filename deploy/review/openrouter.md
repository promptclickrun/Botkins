# Review chat adapter

`openrouter.mjs` runs on the hosted review server with Node.js 22 or later. Create one adapter at startup and share it across requests.

```js
import { createReviewChat } from "./openrouter.mjs";

const chat = createReviewChat({ apiKey, requestBudget: 40 });

async function complete(messages, tools, signal) {
	return chat({ messages, tools, tool_choice: "auto" }, { signal });
}
```

Use a dedicated server key without linked provider keys or enforced paid plugins. OpenRouter [account settings](https://openrouter.ai/docs/guides/features/plugins) can prevent a request from disabling a plugin. Keep the key and factory options out of client requests.

## Interface

`createReviewChat({ apiKey, requestBudget = 40, fetch = globalThis.fetch })` returns `chat(body, { signal } = {}) => Promise<Response>`. A blank key or invalid budget throws at startup. Tests inject a Fetch-compatible transport.

`body` is parsed Chat Completions JSON. `messages` must be a nonempty array. Use text strings or arrays of `{ type: "text", text }` parts. Assistant messages may contain function `tool_calls` with null content. A tool result needs its `tool_call_id`.

Optional `tools` are client-defined functions. `tool_choice` accepts `auto`, `none`, `required` or a named function. The adapter ignores other top-level fields, including `model`, `provider` and `plugins`. It rejects server tools and non-text content parts with HTTP 400 and `error.type: "invalid_request_error"`.

On success, forward the HTTP 200 `text/event-stream` body without buffering. The stream preserves OpenAI text and tool deltas, in-stream errors and `[DONE]`. The host decides which demo functions to execute and submits results in a new call. The adapter never retries an open stream.

Pass the caller's `AbortSignal` as `signal`. Cancellation rejects the pending call or interrupts the open stream. Cancelling the response body also stops upstream reads.

## Routing and budget

Each call reads the public model catalog without the key. Only unique `vendor/model:free` entries with `tools` support qualify. Both [required token prices](https://openrouter.ai/docs/client-sdks/typescript/models/publicpricing) must be decimal zero strings. Every listed fee, including the optional request fee, must also be zero. Conditional prices and nonzero discounts disqualify a route.

Every completion disables web search and file parsing. [Provider selection](https://openrouter.ai/docs/guides/routing/provider-selection#max-price) requires parameter support, disables fallbacks and caps prompt, completion, request and image prices at zero. A network failure or HTTP 404, 408, 429 or 5xx before streaming permits one retry on a different eligible model.

`requestBudget` is a nonnegative integer. Each completion attempt consumes one slot, including failures, retries and cancellations after dispatch. Catalog reads do not count. Zero disables all traffic. The counter resets at midnight UTC and lives in memory per adapter. Restarts and separate workers have independent counters.

If the budget runs out, no route qualifies or the upstream request fails before streaming, the response is HTTP 503 with `error.code: "review_unavailable"`. Do not fall back to a regular provider.

Run the offline fixtures from the repository root with `node --test deploy/review/openrouter.test.mjs`.
