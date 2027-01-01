# Use this computer with a remote Botkins host

1. Pair or sign in, then select a single remote computer. If the app is showing all computers together, select just the one you want.
2. Choose **Set up** in the banner or **Settings › Computers › This computer › Manage**. Choose **Enroll**. This marks just your desktop pairing on that host. You can stop here with every tool off.
3. For owner tool sharing, both computers need the same signed-in owner profile and a working Link route back to this computer. On the Mac, select the local computer to turn on **Settings › Phone › Phone access**, then return to the remote host. Check **Settings › Device access › AI sharing**. For a hosted server outside your network, its existing connection to the Mac must work through a reachable address or an already configured relay.
4. Choose one of your bots with Teamwork enabled. Check the permissions below and choose **Share** beside each tool you want to allow. Use a private owner chat with that bot. Existing tool and model restrictions still apply. Each sensitive action needs approval on this computer.

| Tool | What to check on a Mac |
| --- | --- |
| Screen images | Screen Recording permits display details and individual screenshots. |
| Mouse and keyboard | Share screen images first. Accessibility permits the input you review locally. |
| Notifications | If an approved notification does not appear, check System Settings › Notifications. |
| iMessage | Requires the existing Mac channel helper `imsg`, Full Disk Access and an iMessage channel for the selected bot. The Mac asks before starting a connection that forwards new incoming messages. Each send needs separate approval and macOS may request Automation permission. |
| Calendar | Available through the existing phone integration. There is no desktop Calendar adapter. |

Use the permission buttons to open the normal system prompts or settings. Return to the app or choose **Check again**. Some macOS changes take effect after reopening Botkins. Revoke OS access in **System Settings › Privacy & Security**. A permission check cannot verify notification delivery, Messages sign-in, or end-to-end network reachability.

## Stop sharing

The banner names the host and bot. The Mac menu bar shows **Sharing** while the app runs, including when its window is hidden. Choose **Pause device sharing** there or **Pause** in the app. Remove individual tools with **Stop sharing**. Stopping screen access also stops input. Changing tools ends pending requests and any approved iMessage connection.

A dropped connection stops tool access. After reconnecting, check the selection and choose **Resume** or select tools again. Switching hosts, signing out or quitting ends access. The registration can remain but sharing does not resume on launch. **Disconnect** removes the registration and keeps the original pairing. If offline, disconnect again when connected to clear the host record. Pause and disconnect cannot undo an action already delivered to macOS.

## Team access

In **Settings › Team › Members**, the owner can turn **May enroll own computers** on or off for an individual. It starts off for every role. Revoking it clears that member’s desktop registrations while preserving team access. Team enrollment is registration only. The existing peer transport accepts tools between computers of the same owner. A member cannot use this grant to access other devices or share tools with a team bot.

Enrollment leaves the separate Node host setup alone. It does not enable commands, file access, whole-computer control, live display streaming or a service after quit. A computer already running as a Node host uses its own controls.
