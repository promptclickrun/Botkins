# Configure Shop for a Botkins distribution

Buyers select **Connect Shop** in Wallet and approve on Shop's site. They do not register an app, install a CLI, or supply keys. Desktop and terminal builds share the public Botkins registration. Wallet shows the connection option only when the Botkins exchange reports readiness.

## Register the application

1. Register your own application in the [Shop Dev Dashboard](https://shop.dev/docs/authentication#application-clients). Confirm that Shop enabled `personal_agent` for `https://mcp.shop.com` without a trailing slash. Standard OAuth registration alone does not grant that access.
2. Deploy the first-party HTTPS service described below. Keep the client secret and every Shop refresh token on that service. Register its exact `<exchangeUrl>/callback` address with Shop. This callback also works when the owner opens the link on a paired phone.
3. Configure the app's approved operations on the service. Check [checkout eligibility](https://shop.dev/docs/checkout#complete-a-checkout) and [spend permissions](https://shop.dev/docs/spend-permissions) separately. Tool discovery alone does not establish approval.

## Supply the public configuration

For a desktop distribution, include this top-level field in the packaged `package.json` before signing. Replace the example values with your registration and service base URL.

```json
{
	"botkinsShop": {
		"clientId": "YOUR_REGISTERED_APPLICATION_ID",
		"exchangeUrl": "https://auth.example.org/shop/v1"
	}
}
```

For an alternate distribution, override both `BOTKINS_SHOP_CLIENT_ID` and `BOTKINS_SHOP_EXCHANGE_URL` in the host process environment. Restart the host. The terminal package copies only the public client ID and exchange URL from the Shop settings.

`new ShopClient(ws, { clientId, exchangeUrl })` takes precedence over the environment, then the package. Each source supplies both fields. The client never combines a partial override with another source. Use a trusted HTTPS base URL without credentials, query, or fragment. Never accept this configuration from a chat, a merchant, or a Wallet action.

Missing or invalid configuration, the Shop CLI's prototype client ID, or a locked vault disables connection. Disconnect before changing the registration. The client will not submit a saved session to another service or client ID.

## First-party service contract

These routes belong to your service, **not** Shop. All paths are relative to `exchangeUrl`. Use JSON for POST bodies. Do not redirect the host, log request bodies or authorization headers, or cache responses. Redact the callback query in server and proxy logs. Use `Cache-Control: no-store` and `Referrer-Policy: no-referrer` on the callback page.

1. `POST /start` receives `client_id`, `redirect_uri`, `response_type=code`, `scope=openid personal_agent`, `resource=https://mcp.shop.com`, `state`, `code_challenge`, and `code_challenge_method=S256`. Check the fixed fields against your registration. Bind the unique state and challenge to a new session for at most 10 minutes. Return HTTP 200 with `{"session":"<opaque handle>"}`. Generate at least 32 random bytes and encode them as unpadded base64url. The host accepts 32 to 512 characters.
2. Botkins opens `https://accounts.shop.app/oauth/authorize` with those parameters. `GET /callback` must verify the saved state and issuer `https://accounts.shop.app`, accept one answer, and retain the code or denial for that session only. Show the buyer a return-to-Wallet message. Never return a credential to the browser. Expire abandoned flows and rate-limit starts and exchanges.
3. `POST /exchange` receives `state` and `code_verifier`. Require `Authorization: Bearer <session>` here and on `/refresh` and `/revoke`. Check the session, state, and S256 challenge. Return HTTP 202 while waiting, 403 on denial, or 410 on expiry. On approval, exchange the code once at `https://accounts.shop.app/oauth/token` with the exact redirect URI and verifier. Follow [Shop's server-side sign-in instructions](https://shop.dev/docs/sign-in#in-your-own-code) for client authentication, refresh, and revocation. Bind the resulting grant to the same session. Never redeem a code twice.
4. `POST /refresh` receives `{}`. Use the session's stored refresh token at Shop's token endpoint. Serialize refreshes per grant and save rotated tokens before replying. Return 401 or 410 for an invalid or expired session. Use a 5xx response for temporary failures, not 401, 403, or 410. Those three statuses clear local authorization.
5. `POST /revoke` receives `{}`. Invalidate the session, cancel any pending callback, and revoke its refresh token at `https://accounts.shop.app/oauth/revoke`. Revocation must win over a concurrent exchange or refresh. Return 204 on confirmation. The host clears local access even if remote revocation fails and reports that failure to the owner.

On success, `/exchange` and `/refresh` return HTTP 200 with this shape. Include the original `state` on `/exchange`. Omit it on `/refresh`. Supply the effective scope and the remaining access-token lifetime in seconds. Do not include the client secret, ID token, or refresh token.

```json
{
	"state": "<original state>",
	"access_token": "<Shop access token>",
	"token_type": "Bearer",
	"expires_in": 3600,
	"scope": "openid personal_agent",
	"capabilities": ["complete_checkout", "create_spend_permission"]
}
```

`capabilities` is the service's allowlist for this registration, not an OAuth scope. Omit operations the app cannot use. Missing capabilities enable neither operation. Only allow `complete_checkout` for an app authorized to attempt checkout. Shop makes the final decision for each merchant and spend permission.

Both flags require authenticated `tools/list` results with `create_checkout`, `get_checkout`, and `complete_checkout`. `canPay` also requires `complete_checkout` in the service allowlist. `canGrant` requires `get_account` and `create_spend_permission` in the tool list and `create_spend_permission` in the allowlist. Neither flag proves the buyer authorized an order.

## Host behavior

Keep one `ShopClient` per workspace, behind the owner-only `shop-wallet-v1` handlers. `connect()` returns only `approvalUrl`. `status()` checks for completion when the owner returns or refreshes Wallet. It confirms sign-in with `get_account`. No background sign-in loop runs. The vault stores the service session under `shop-wallet-session`. The Shop access token stays in memory. After restart or near expiry, callers share one refresh.

`call(name, args, { signal })` sends the Shop bearer only to `https://mcp.shop.com/` using [Shop's stateless MCP protocol](https://shop.dev/docs/quickstart). It returns `structuredContent` directly, including minor-unit amounts. Keep account information, checkout IDs, and instruments inside the host. Do not expose the raw client as a bot or Link tool.

The client never replays a tool call. After an uncertain completion, [read the checkout](https://shop.dev/docs/checkout#if-the-outcome-is-unclear) instead of submitting again. Only a completed checkout with a matching order confirms the purchase.

Run `node --test test/shop-client.test.mjs` in `desktop/` for an offline check with a disposable vault and simulated endpoints.
