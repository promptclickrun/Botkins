# Set up the Shop exchange for a Botkins distribution

Run this service on the distributor's infrastructure. Buyers only select **Connect Shop** in Wallet. The service implements the [desktop exchange contract](../../desktop/docs/shop-client.md#first-party-service-contract). It never calls checkout or handles orders.

## Try it offline

Use Node.js 24.24 or later. Run these commands from the repository root. No package install, Shop account, registration, or environment settings are needed.

```sh
node --test integrations/shop-exchange/exchange.test.mjs
node --test integrations/shop-exchange/wallet.test.mjs
```

The first suite runs the service on loopback with temporary SQLite storage and a simulated Shop authorization server. The second uses the desktop Wallet, a disposable vault, and simulated Shop OAuth and MCP responses. Both close their listeners after the tests.

To check the server types with the desktop development dependencies installed, run:

```sh
desktop/node_modules/.bin/tsc --strict --noEmit --module nodenext --target es2023 \
	--allowImportingTsExtensions --erasableSyntaxOnly --types node \
	--typeRoots desktop/node_modules/@types integrations/shop-exchange/server.mts
```

## Configure one distributor registration

1. Use a [registered Shop application](https://shop.dev/docs/authentication#application-clients) with `personal_agent` enabled for `https://mcp.shop.com`. The Shop CLI registration does not work here.
2. Choose a first-party HTTPS base reachable from both the phone and the desktop. For `https://auth.example.org/shop/v1`, register exactly `https://auth.example.org/shop/v1/callback` with Shop. Use the [authorization code flow with S256](https://shop.dev/docs/sign-in#in-your-own-code). The service uses `client_secret_post` at Shop's token and revocation endpoints.
3. Give the service account a private directory outside the checkout for SQLite. Use one process per database. SQLite takes an exclusive lock because the process coordinates refreshes and disconnects in memory.
4. Set the following variables in the service environment. Inject secrets through the distributor's secret manager. Never put them in command arguments, source files, or app packages.

| Variable | Value |
| --- | --- |
| `BOTKINS_SHOP_CLIENT_ID` | Registered application ID. |
| `BOTKINS_SHOP_EXCHANGE_URL` | Public HTTPS base, including any path prefix. No credentials, query, or fragment. |
| `SHOP_CLIENT_SECRET` | Private secret for this Shop registration. Server only. |
| `SHOP_STORE_KEY` | Separate random 32-byte key encoded as unpadded base64url. Keep the same key across restarts. Back it up separately from the database. |
| `SHOP_DATABASE` | Absolute path to the SQLite file in the private directory. The service creates the file. |
| `SHOP_CAPABILITIES` | Optional comma-separated list. Set only the operations Shop approved for this app: `complete_checkout` and `create_spend_permission`. Empty enables neither. |
| `PORT` | Local HTTP port. Defaults to `8787`. |

Give the [desktop or terminal host](../../desktop/docs/shop-client.md#supply-the-public-configuration) **only** the client ID and public base. Disconnect existing sessions before changing that pair or replacing the storage key.

## Run behind HTTPS

Start the service from the repository root with its environment already set:

```sh
node integrations/shop-exchange/server.mts
```

The listener binds to `127.0.0.1`. Terminate TLS at a trusted local proxy. Preserve the base path, the callback query, and the `Authorization` header. Forward `GET /callback` and `POST /start`, `/exchange`, `/refresh`, and `/revoke` relative to the base. Disable caching, redirects, and automatic retries. Exclude query strings, headers, and bodies from logs and traces, including proxy error logs.

Limit traffic by source at the proxy. Per minute, the process permits 60 starts and 600 requests each for callback, exchange, and refresh. Each session gets 30 exchange and refresh requests combined. HTTP 429 asks the caller to wait 60 seconds. Disconnect remains available.

## Check a phone return

The desktop keeps the session handle and PKCE verifier. Shop returns the phone browser to the HTTPS callback with `iss=https://accounts.shop.app`, `state`, and either `code` or `error`. The browser sees only a message to return to Wallet. No shared cookie, phone loopback listener, or deep link is required.

Return to Wallet on the same paired computer within ten minutes. The original desktop checks `/exchange` with its handle, state, and verifier. HTTP 202 means the callback has not arrived. A denial returns 403. An expired or consumed sign-in returns 410. Start a new sign-in rather than retrying a consumed code. Wallet verifies the account before saving the handle.

SQLite stores hashes of the session handle and state. AES-256-GCM protects pending codes and refresh tokens. The service does not persist access tokens or ID tokens. A service restart preserves the binding. Restarting the desktop during sign-in loses its in-memory verifier and requires a new sign-in.

On disconnect, the service blocks the session before calling Shop. If it cannot confirm revocation, check the connection in Shop. A local disconnect alone does not confirm remote revocation.
