# The screen of a server, from a phone

On Linux the terminal host starts a private desktop, which a paired phone can view and control. The Docker image has one, and the installer sets one up on a server. See [Run Botkins from a terminal](../docs/terminal.md).

The files of that desktop are in `docker/desktop`: the kit's dark background with the Botkins mark, the Botkins window theme, and an application and window menu. Only a display that Botkins started itself gets them. A person's own desktop is never changed.

### Use the screen

1. Pair the phone with `botkins pair`. In Docker, that is `docker compose exec botkins botkins pair`.
2. On the phone, open **Settings › Screen** and choose **View only** or **View and control**. Confirm with the phone's biometric or passcode prompt. **Off** takes effect immediately for all paired devices. The chosen level survives restarts. A phone paired before presence-key enrollment needs to pair again to enable viewing or control.
3. To sign in to a site, ask a bot in a private owner chat to open it with `browser_open` in the built-in browser and fill it through `use_credential` or `request_secure_input` with `operation: "page_fill"`. Pick or approve the credential on your paired device when Botkins shows the destination and fields.

For a saved card in a verified hosted checkout, use `use_credential` with `page_fill` in the built-in browser. Omit `fields` and `submit`. Approve the merchant and payment processor once. This fills the card without placing an order. Explicit field mappings remain on the approved page. For purchases use `payment_request`.

After a browser script runs, Botkins automatically removes script hooks, closes other tabs on the merchant and card-frame origins and their related popups and openers, and clears service workers and Cache Storage for those origins. It reloads or replaces the checkout tab without restarting the browser. Unrelated tabs stay open. If cleanup fails, Botkins stops before filling. Check the refreshed order and total before approving.

The phone reports whether the display is available and which device last changed access.

### How consent works

The host keeps the pairing credentials and the saved screen level in `link/link.json` in its data folder. It accepts a grant only over a direct, sealed session with a paired phone. It checks a single-use, 60-second challenge signed by the presence key enrolled during pairing. The signature binds the host, phone, requested level and ticket. Desktop clients, the relay and the ordinary calls have no grant operation.

A server in the cloud may have no network that a phone can join: phones reach it only through a relay that runs on the server itself. For that case, set `relay.url` to that relay and `relay.own` to `true`. The host then keeps the presence key of a phone that paired through that relay, and accepts the same signed grant through it. The relay itself cannot make a grant, because it carries only sealed messages. On any other relay the host accepts a grant only directly. The [Azure deployment](../../deploy/azure/README.md) uses this setting.

The phone and host message shapes are documented in the [link contract](link/CONTRACT.md).

### Linux tarball updates

A systemd host can install signed updates through Settings → About or the agent update tool. Configure its fixed updater unit once using the [Linux setup instructions](linux-service/README.md). The same files ship in the Linux tarball under `resources/app/desktop/linux-service`.
