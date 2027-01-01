# Use this computer with a remote Botkins host

1. Pair or sign in, then select a single remote computer. If the app is showing all computers together, select just the one you want.
2. Choose **Set up** in the banner or open **Settings › Computers › This computer**. Choose **Enroll** to register your desktop pairing on that host. **Enrolled** means the host recognizes the pairing. Every tool stays off until you choose to share it.
3. For owner sharing, follow the connection row in the sheet. Review **AI sharing** here if needed. Use **Open Profile** to sign in if the computers don’t share an owner profile. **Turn on Phone access** lets the host connect back to this computer. No phone or host switch is needed.
4. Botkins checks the return connection over the existing authenticated owner link. If the host can’t reach this computer directly, **Use away from home** lets you enable the encrypted relay here. Phone access and relay settings affect other paired devices and stay on until you change them in this computer’s Phone settings. Neither grants a bot any tools. If the connection is still unavailable, the sheet explains what to check. Choose **Check again** after a network or profile change.
5. When the connection is verified, choose **one** visible owner bot with Teamwork enabled. Choose **Share** beside each tool you want to allow. Use a private owner chat with that bot. Existing tool and model restrictions still apply. Each sensitive action needs approval on this computer.

| Tool | What to check on a Mac |
| --- | --- |
| Screen images | Screen Recording permits display details and individual screenshots. |
| Mouse and keyboard | Share screen images first. Accessibility permits the input you review locally. |
| Notifications | If an approved notification does not appear, check System Settings › Notifications. |
| iMessage | Requires the existing Mac channel helper `imsg`, Full Disk Access and an iMessage channel for the selected bot. The Mac asks before starting a connection that forwards new incoming messages. Each send needs separate approval and macOS may request Automation permission. |
| Calendar | Available through the existing phone integration. There is no desktop Calendar adapter. |

Use the permission buttons to open the normal system prompts or settings. Return to the app or choose **Check again**. Some macOS changes take effect after reopening Botkins. Revoke OS access in **System Settings › Privacy & Security**. A verified connection confirms reachability at the time of the check. It cannot verify notification delivery or Messages sign-in.

## Stop sharing

While sharing, the banner names the host and bot. To change bots, open **Manage**, select another bot and confirm **Stop sharing and switch**. This clears every previous tool grant, even while paused. Choose each tool again for the new bot. The Mac menu bar shows **Sharing** while the app runs, including when its window is hidden. Choose **Pause device sharing** there or **Pause** in the app. Remove individual tools with **Stop sharing**. Stopping screen access also stops input. Changing tools ends pending requests and any approved iMessage connection.

A dropped connection stops tool access. After reconnecting, check the selection and choose **Resume** or select tools again. Switching hosts, signing out or quitting ends access. The registration can remain but sharing does not resume on launch. **Disconnect** removes the registration and keeps the original pairing. If offline, disconnect again when connected to clear the host record. Pause and disconnect cannot undo an action already delivered to macOS.

## Team access

In **Settings › Team › Members**, the owner can turn **May enroll own computers** on or off for an individual. It starts off for every role, including Admin. The member can register and disconnect their own paired desktops on this host. This grants no owner privileges. Revoking it clears that member’s desktop registrations while preserving team access. Team enrollment is registration only. The existing peer transport accepts tools between computers of the same owner. A member cannot use this grant to access other devices or share tools with a team bot.

Enrollment leaves the separate Node host setup alone. It does not enable commands, file access, whole-computer control, live display streaming or a service after quit. A computer already running as a Node host uses its own controls.
