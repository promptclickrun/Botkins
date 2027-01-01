# Use this computer with a remote Botkins host

The host owner decides who may enroll. The person at the computer decides what each bot may request from it. Owning the host grants no access to anyone’s computer.

1. Pair or sign in, then select a single remote computer. If the app is showing all computers together, select just the one you want.
2. Choose **Set up** in the banner or open **Settings › Computers › This computer**. Choose **Enroll** to register your desktop pairing on that host. **Enrolled** means the host recognizes the pairing. Every tool stays off until you choose to share it.
3. Review **AI sharing** here if needed. Choose a bot you can use in a private chat. Choose **Share** beside each tool you want it to have. Repeat for another bot if needed. The list under **Bots with access** shows which tools each bot may request. Choosing a bot to edit grants nothing.
4. For Calendar on macOS 14 or later, choose **Allow adding events** and respond to the system prompt. You still need to choose **Share** for each bot. This uses the existing signed-in connection and works without enabling Phone access. See **Team access** below for member requirements.
5. For screen images, input and notifications, follow the connection row if shown. Use **Open Profile** to check that both computers are linked for this connection. **Turn on Phone access** lets the host connect back to this computer. No phone or host switch is needed.
6. Botkins checks the return connection over the existing authenticated peer link. If the host can’t reach this computer directly, **Use away from home** lets you enable the encrypted relay here. Phone access and relay settings affect other paired devices and stay on until you change them in this computer’s Phone settings. Neither grants a bot any tools. If the connection is still unavailable, the sheet explains what to check. Choose **Check again** after a network or profile change.
7. Use a private chat with the chosen bot. Owner bots must have Teamwork enabled. Existing tool and model restrictions still apply. Each sensitive action needs approval on this computer.

| Tool | What to check on a Mac |
| --- | --- |
| Screen images | Screen Recording permits display details and individual screenshots. |
| Mouse and keyboard | Share screen images first. Accessibility permits the input you review locally. |
| Notifications | If an approved notification does not appear, check System Settings › Notifications. |
| Calendar | Botkins requests write-only permission. Review the bot, host, title, start and end times on this Mac before adding an event to the default calendar. Deny is the default. The bot receives only a creation status. The Mac cannot list, read, edit or delete events through this integration. |

Use the permission buttons to open the normal system prompts or settings. Return to the app or choose **Check again**. Some macOS changes take effect after reopening Botkins. Revoke OS access in **System Settings › Privacy & Security**. A verified connection confirms reachability at the time of the check. It cannot verify notification delivery. Enrollment does not request Full Disk Access or grant access to Mail or Messages. See [what those apps support](#mail-and-messages).

## Stop sharing

While sharing, the banner shows the host and the bot name or count. Open **Manage** to review the list. Choose **Revoke** beside a bot to remove all its tools. Other bots keep their selections. You can also remove individual tools while paused.

The Mac menu bar shows **Sharing** while the app runs, including when its window is hidden. Choose **Pause device sharing** there or **Pause** in the app. Remove individual tools with **Stop sharing**. Stopping screen access also stops input. Changing a bot’s peer tools ends its pending jobs. Changing which bots can use Calendar cancels outstanding Calendar requests.

A dropped connection stops tool access. After reconnecting, check the selection and choose **Resume** if offered. A new team session requires fresh local choices. Switching hosts, signing out or quitting ends access. The registration can remain but sharing does not resume on launch. **Disconnect** removes the registration and keeps the original pairing. If offline, disconnect again when connected to clear the host record. Pause and disconnect cannot undo an action already delivered to macOS.

## Team access

In **Settings › Team › Members**, the owner can turn **May enroll own computers** on or off for an individual. It starts off for every role, including Admin. The member can register and disconnect their own paired desktops on this host. This grants no owner privileges. Revoking it clears that member’s desktop registrations while preserving team access.

On an enrolled Mac running macOS 14 or later, a member with permission to view and chat with the chosen bot can allow that bot to request a new event in their private chat. The request goes only to the device the member selected. The host rechecks the current role, membership, enrollment, session and private chat before the Mac saves an approved event. Removing the grant, membership or session ends access. Re-enabling the grant does not restore prior consent.

An isolated role cannot use device tools. The existing peer connection for screen images, input and notifications authenticates only computers linked through one owner profile. It cannot identify a member’s private devices or verify a member’s scope. Those tools stay unavailable to members until the transport can enforce that boundary. This limit does not apply to enrollment or Calendar. On systems without Mac Calendar support, a member can register a computer only.

Enrollment leaves the separate Node host setup alone. It does not enable commands, file access, whole-computer control, live display streaming or a service after quit. A computer already running as a Node host uses its own controls.

## Manage from a phone

On a phone paired to the same host, open **Settings › Devices › Your desktops** or **Device access**. Choose **Check again** for a fresh list. The list includes your own desktop pairings on the selected host. **Connected** means the desktop has a recent Link session. **Enrolled** means the host recognizes the registration. Neither indicates that a tool is active.

For an enrolled, connected Mac, the phone lists bots currently allowed to ask for Calendar additions. Each request still needs confirmation on that Mac. Check system permissions, screen and input readiness, notifications and other bot choices on the desktop. The phone cannot inspect or grant those permissions.

**Revoke enrollment** stops enrolled sharing, cancels outstanding requests and ends that desktop’s sessions. The desktop stays paired and can reconnect. Enroll and choose tools again there to start sharing. To withdraw a member’s enrollment permission across all their desktops, the owner can use **Settings › Team › Members** on the phone.

## Mail and Messages

| Connection | Read only | Read and interact | Background and updates |
| --- | --- | --- | --- |
| Enrolled desktop | Unavailable for both apps | Unavailable | No subscription or message forwarding |
| Mail on the Mac running the workspace | List mailboxes, search and read a selected email | Also send and mark read or unread with approval. No delete tool | Optional background reads. No new or changed mail events |
| Messages on the Mac running the workspace | List, search and read conversations through the separately installed `imsg` helper | Also request sends and supported changes with approval | Optional background reads. No new-message events |
| Paired phone with compose support | No mailbox or conversation access | Open a Mail or Messages draft in front of the person, who decides whether to send | No unattended compose or incoming events |

**On this Mac** is in **Settings › MCP servers** when working locally. Each app starts **Off**. Choose a level and confirm it on the Mac. **Check permissions** shows readiness. Mail uses Automation. Messages needs its helper and Full Disk Access, and sending can require Automation. macOS permissions alone give bots no access. Tool policy still applies and content a bot reads can go to the model. Allowing interaction keeps the normal approval for each change.

**Background reads** is a separate switch for each local app. It starts off unless you already explicitly allowed it. Permitted unattended work such as flows, upkeep or eligible Mail imports can request reads only after opt-in. This does not start a watcher. Turn the switch off to stop future reads outside chats. Choosing **Off** for an app also clears its background grant. A paired owner can stop background reads from the phone. Allow them again on the Mac. These local workspace settings are separate from the enrollment pause button and from how bots treat source content.

A phone draft uses a private attended chat, the current bot and a single authorized phone. Losing access cancels a pending request. Botkins cannot recall a draft already handed to the system composer. Separate account connections such as Gmail through Composio or an IMAP account have their own authorization. They do not grant access to an enrolled Mac’s apps.

### Design for future subscriptions

Botkins has no supported, authenticated native Mail or Messages event interface with the required per-person and per-bot scope. The standalone iMessage channel couples a raw incoming stream to sending and routes messages before enrollment could apply these limits. It remains separate. There is no enrollment option to start it.

A future connector would need all of the following before the app could offer updates.

1. Use an official provider’s authenticated, revocable event API. Offer **New mail** and **Changed mail** separately for a selected account and mailbox, or **New messages** for an explicitly selected conversation. Leave each off. Reject providers that require a bulk inbox feed or cannot limit delivery to the selected source.
2. In the foreground, show the person, host, device, account, source filter, one authorized bot and event type. Require a separate local opt-in for each subscription. Bind it to the current pairing, person, session and consent version. Neither read access nor interaction enables updates.
3. Verify provider authenticity, expiry, recipient and current permissions before accepting an event and again before delivering it to that bot’s private context. Reject stale, duplicate, out-of-order and out-of-scope deliveries. Use only a short-lived opaque event ID and event type. Omit addresses, subjects, bodies and attachments. No backfill or content archive.
4. An event grants no read or write authority. Fetching an item needs its own permitted read. Sending, changing or deleting would require a supported operation and a fresh, specific action approval.
5. Show active subscriptions and **Stop** beside each bot. Stop delivery and invalidate pending work on pause, revoke, source or role change, lost enrollment, sign-out, disconnect or app exit. Discard late events, unsubscribe at the provider and require fresh consent before restarting.
