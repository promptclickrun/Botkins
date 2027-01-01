# Enroll this computer with a remote Botkins host

The host owner decides who may enroll. The person at the desktop decides which bots may ask to add Calendar events. **Enrollment alone gives bots no access.** On systems without Calendar support, you can register your desktop and revoke its enrollment.

## Set up Calendar requests

1. Pair or sign in and select one remote computer. Choose **Set up** in the banner or open **Settings › Computers › This computer**.
2. Choose **Enroll** to register this desktop pairing with the selected host.
3. On macOS 14 or later, choose **Review AI sharing** if prompted. Choose **Allow adding events** and answer the write-only Calendar permission prompt on this Mac. If you previously declined, choose **Open Calendar settings**, then return to Botkins and choose **Check again**.
4. Choose an eligible bot, then **Allow requests**. Repeat for each bot you want under **Bots allowed to ask**. Selecting a bot alone grants nothing.
5. In a private chat, ask the bot to add an event. Review the host, bot, title and times on your Mac. Choose **Add event** to save it to the default calendar. **Deny** is the default.

Each event needs a new local confirmation. The bot receives only creation status. This integration cannot list, read, edit or delete events. Enrollment provides no remote desktop control, screenshots, input, notification delivery, commands or file access. Existing Node host settings stay unchanged.

## Pause or revoke

While requests are enabled, the banner names the host and bot or shows the bot count. Open **Manage** and choose **Revoke** beside a bot to stop its access. Other bots keep their permissions. Changing the bot list cancels pending requests.

The Mac menu bar shows **Calendar** even when the app window is hidden. Choose **Pause Calendar requests** there or **Pause** in the app. Use **Resume** to allow requests again during the same session. To withdraw OS access, open **System Settings › Privacy & Security › Calendars**.

Losing the session, switching hosts, signing out or quitting stops requests. Choose bots again locally after reconnecting. **Disconnect** removes the enrollment and keeps the pairing. If offline, repeat the disconnect once connected to clear the host record. Stopping requests cannot undo an event already saved.

## Team access

In **Settings › Team › Members**, the owner can turn **May enroll own computers** on or off for an individual. It starts off for every role, including Admin. The member can register and disconnect only their own desktops. The grant gives no owner privileges. Revoking it clears the member’s registrations and preserves their team access.

Members need permission to view and chat with the selected bot. Isolated roles cannot use Calendar requests. For the owner, eligible bots must have Teamwork enabled. The host checks the current role, membership, enrollment, session, bot and private chat before the Mac saves an approved event. Restoring a grant does not restore prior consent.

## Manage from a phone

On a phone paired to the same host, open **Settings › Devices › Your desktops** or **Device access**. Choose **Check again** to refresh your own desktop pairings. **Connected** indicates a recent session. **Enrolled** indicates registration. Neither means Calendar requests are enabled.

For a connected, enrolled Mac, the phone shows which bots may ask to add events. Choose bots, check system permissions and approve each addition on the Mac.

**Revoke enrollment** stops requests and ends the desktop’s sessions. It stays paired and can reconnect. Enroll and choose bots again on the desktop to allow new requests. The host owner can also withdraw a member’s enrollment permission in **Settings › Team › Members** on the phone.

## Mail and Messages

| Connection | Read only | Read and interact | Background and updates |
| --- | --- | --- | --- |
| Enrolled desktop | Unavailable for both apps | Unavailable | No subscription or message forwarding |
| Mail on the Mac running the workspace | List mailboxes, search and read a selected email | Also send and mark read or unread with approval. No delete tool | Optional background reads. No new or changed mail events |
| Messages on the Mac running the workspace | List, search and read conversations through the separately installed `imsg` helper | Also request sends and supported changes with approval | Optional background reads. No new-message events |
| Paired phone with compose support | No mailbox or conversation access | Open a Mail or Messages draft in front of the person, who decides whether to send | No unattended compose or incoming events |

**On this Mac** is in **Settings › MCP servers** when working locally. Each app starts **Off**. Choose a level and confirm it on the Mac. **Check permissions** shows readiness. Mail uses Automation. Messages needs its helper and Full Disk Access, and sending can require Automation. macOS permissions alone give bots no access. Tool policy still applies and content a bot reads can go to the model. Allowing interaction keeps the normal approval for each change.

**Background reads** is a separate switch for each local app. It starts off unless you already explicitly allowed it. Permitted unattended work such as flows, upkeep or eligible Mail imports can request reads only after opt-in. This does not start a watcher. Turn the switch off to stop future reads outside chats. Choosing **Off** for an app also clears its background grant. A paired owner can stop background reads from the phone. Allow them again on the Mac. Pausing Calendar requests leaves these local workspace settings unchanged.

A phone draft uses a private attended chat, the current bot and a single authorized phone. Losing access cancels a pending request. Botkins cannot recall a draft already handed to the system composer. Separate account connections such as Gmail through Composio or an IMAP account have their own authorization. They do not grant access to an enrolled Mac’s apps.

### Design for future subscriptions

Botkins has no supported, authenticated native Mail or Messages event interface with the required per-person and per-bot scope. The standalone iMessage channel couples a raw incoming stream to sending and routes messages before enrollment could apply these limits. It remains separate. There is no enrollment option to start it.

A future connector would need all of the following before the app could offer updates.

1. Use an official provider’s authenticated, revocable event API. Offer **New mail** and **Changed mail** separately for a selected account and mailbox, or **New messages** for an explicitly selected conversation. Leave each off. Reject providers that require a bulk inbox feed or cannot limit delivery to the selected source.
2. In the foreground, show the person, host, device, account, source filter, one authorized bot and event type. Require a separate local opt-in for each subscription. Bind it to the current pairing, person, session and consent version. Neither read access nor interaction enables updates.
3. Verify provider authenticity, expiry, recipient and current permissions before accepting an event and again before delivering it to that bot’s private context. Reject stale, duplicate, out-of-order and out-of-scope deliveries. Use only a short-lived opaque event ID and event type. Omit addresses, subjects, bodies and attachments. No backfill or content archive.
4. An event grants no read or write authority. Fetching an item needs its own permitted read. Sending, changing or deleting would require a supported operation and a fresh, specific action approval.
5. Show active subscriptions and **Stop** beside each bot. Stop delivery and invalidate pending work on pause, revoke, source or role change, lost enrollment, sign-out, disconnect or app exit. Discard late events, unsubscribe at the provider and require fresh consent before restarting.
