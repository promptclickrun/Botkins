# Use this computer with a remote Botkins host

1. Pair or sign in, then select a single remote computer. If the app is showing all computers together, select just the one you want.
2. Choose **Set up** in the banner or open **Settings › Computers › This computer**. Choose **Enroll** to register your desktop pairing on that host. **Enrolled** means the host recognizes the pairing. Every tool stays off until you choose to share it.
3. Review **AI sharing** here if needed. Choose a bot you can use in a private chat. Choose **Share** beside each tool you want it to have. Repeat for another bot if needed. The list under **Bots with access** shows which tools each bot may request. Choosing a bot to edit grants nothing.
4. For Calendar on macOS 14 or later, choose **Allow adding events** and respond to the system prompt. You still need to choose **Share** for each bot. This uses the existing signed-in connection and works without enabling Phone access. See **Team access** below for member requirements.
5. For the other tools, the owner follows the connection row in the sheet. Use **Open Profile** to sign in if the computers don’t share an owner profile. **Turn on Phone access** lets the host connect back to this computer. No phone or host switch is needed.
6. Botkins checks the return connection over the existing authenticated owner link. If the host can’t reach this computer directly, **Use away from home** lets you enable the encrypted relay here. Phone access and relay settings affect other paired devices and stay on until you change them in this computer’s Phone settings. Neither grants a bot any tools. If the connection is still unavailable, the sheet explains what to check. Choose **Check again** after a network or profile change.
7. Use a private chat with the chosen bot. Owner bots must have Teamwork enabled. Existing tool and model restrictions still apply. Each sensitive action needs approval on this computer.

| Tool | What to check on a Mac |
| --- | --- |
| Screen images | Screen Recording permits display details and individual screenshots. |
| Mouse and keyboard | Share screen images first. Accessibility permits the input you review locally. |
| Notifications | If an approved notification does not appear, check System Settings › Notifications. |
| iMessage | Requires the existing Mac channel helper `imsg`, Full Disk Access and an iMessage channel for the selected bot. The Mac asks before starting a connection that forwards new incoming messages. Each send needs separate approval and macOS may request Automation permission. |
| Calendar | Botkins requests write-only permission. Review the bot, host, title, start and end times on this Mac before adding an event to the default calendar. Deny is the default. The bot receives only a creation status. The Mac cannot list, read, edit or delete events through this integration. |

Use the permission buttons to open the normal system prompts or settings. Return to the app or choose **Check again**. Some macOS changes take effect after reopening Botkins. Revoke OS access in **System Settings › Privacy & Security**. A verified connection confirms reachability at the time of the check. It cannot verify notification delivery or Messages sign-in.

## Stop sharing

While sharing, the banner shows the host and the bot name or count. Open **Manage** to review the list. Choose **Revoke** beside a bot to remove all its tools. Other bots keep their selections. You can also remove individual tools while paused.

The Mac menu bar shows **Sharing** while the app runs, including when its window is hidden. Choose **Pause device sharing** there or **Pause** in the app. Remove individual tools with **Stop sharing**. Stopping screen access also stops input. Changing a bot’s peer tools ends its pending jobs and any approved iMessage connection. Changing which bots can use Calendar cancels outstanding Calendar requests.

A dropped connection stops tool access. After reconnecting, check the selection and choose **Resume** if offered. A new team session requires fresh local choices. Switching hosts, signing out or quitting ends access. The registration can remain but sharing does not resume on launch. **Disconnect** removes the registration and keeps the original pairing. If offline, disconnect again when connected to clear the host record. Pause and disconnect cannot undo an action already delivered to macOS.

## Team access

In **Settings › Team › Members**, the owner can turn **May enroll own computers** on or off for an individual. It starts off for every role, including Admin. The member can register and disconnect their own paired desktops on this host. This grants no owner privileges. Revoking it clears that member’s desktop registrations while preserving team access.

On an enrolled Mac running macOS 14 or later, a member with permission to view and chat with the chosen bot can allow that bot to request a new event in their private chat. The request goes only to the device the member selected. The host rechecks the current role, membership, enrollment, session and private chat before the Mac saves an approved event. Removing the grant, membership or session ends access. Re-enabling the grant does not restore prior consent.

An isolated role cannot use device tools. Screen images, input, notifications and iMessage use the existing peer connection between computers on the same owner profile. A team grant cannot authorize that connection or expose another person’s computer. On systems without Mac Calendar support, a member can register a computer only.

Enrollment leaves the separate Node host setup alone. It does not enable commands, file access, whole-computer control, live display streaming or a service after quit. A computer already running as a Node host uses its own controls.
