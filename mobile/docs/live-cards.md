# One Live Activity for all Botkins or one per Botkin, and answering from the Lock Screen (`activity-all-v1`, `activity-bots-v1`)

What the computer and the phone send so each working Botkin has one card on the Lock Screen and
in the Dynamic Island. The card shows that Botkin's chats, the steps as they run, the latest line
of thinking, and buttons for what the bot asks. The mockups are `design/mockups/widgets-live-activities.html`.
The owner's decisions (2026-11-20): thinking and steps show on the cards, sealed until they reach
the phone. One tap on a choice sends it. Notifications get choice buttons, which takes a
notification content extension.

Everything here is additive. A computer whose link names `activity-bots-v1` in `meta.capabilities`
does all of it. Without it, the phone keeps one card per chat, as before.

## 0. One card for all Botkins (`activity-all-v1`)

One Live Activity covers every Botkin's chats (`targets/widgets/FeedCard.swift`). A request makes
its sound through the card. A finished turn still gets its own notification.

- **Asking.** A phone sends `cards: "all"` to a computer that names `activity-all-v1` and a build
  that can draw it (`startAllCard` in the native module). Otherwise it asks for `"bots"` as below.
- **Key.** `"all"`. Attributes `card: "all"`, `botName: "Botkins"`, no look.
- **Rows.** The same rules as a Botkin's card (sections 3 to 5), across all Botkins. Each entry in
  `chats` also has `bot` (the Botkin's id), `name` (the Botkin's display name, clipped to
  `BOT_NAME_MAX`, so unsealed rows still identify the Botkin while chat titles remain sealed only)
  and, when the computer has a look saved, `head`, `palette`, `eyes` and (for four colors of the
  person's own) `colors`. The sealed rows add `b`, the Botkin's name, and an ended row gets `r`
  (the reply's first line, at most 100) even with several rows. The sealed part is kept under 2,000
  bytes. A row without a look or plain name falls back to the widgets' snapshot across paired
  computers (supporting raw and unified `rh~host~id` bot ids).
- **Starting.** Only the phone starts it, while the app is in front and a chat is at work or needs
  the person. It is never started by a push: the computer could not change it until the app said
  its address, and often the app never did.
- **Who draws it.** The phone, only while the app is in front (it knows a turn's steps only for the
  chat on screen). The computer holds back then, and sends the whole card again the moment the app
  leaves (`link.push.presence` false), so the card shows each chat's current step from then on.
  iOS hides the Lock Screen card and the Dynamic Island while the app is in front, so the phone
  sends only milestones then (a chat's phase changes, a chat is added or gone: `activityMilestone`
  and `cardMarks` in `src/state/activityPace.ts`) and brings the card fully up to date once as the
  app leaves the foreground.
- **Focus and list.** A request takes priority. With one chat at work, the Lock Screen and expanded
  island show the bot, elapsed time, chat title and up to two lines of progress. With several active
  chats, up to three rows open their respective chats. `+N more` counts additional active chats.
  Otherwise the card counts stopped chats, or finished chats when none stopped. Once all work ends,
  the rows show results. When previews are off or unavailable, the widget uses counts and timing.
  It never reads a private title from the widget snapshot.
- **Small family.** The top chat's title sits above the bot and status. The timer gives way first
  on narrow displays. The avatar moves beside the title if the status needs the full width.
- **Progress.** The focused chat shows the first nonempty line of its latest assistant update, up to
  140 characters. A list row prefers the current plan step and has room for a shorter update. The
  phone receives `last.interim` and `last.runId` in a chat summary for an interim message, including
  chats it isn't watching. Only an update from the current run qualifies. It is never a final reply.
- **Ending.** Once every chat on it has ended, the computer sends that as an update and keeps the
  card for a minute (`OVER_HOLD_MS`; a new turn in that minute takes it over), then ends it with its
  final state, which stays on the Lock Screen four more minutes. A card with nothing left on it is
  ended at once. The computer also looks at its cards when it starts, so a card left from before a
  restart is ended a minute later without waiting for a change. When the app comes to the front it
  ends a finished card it didn't draw, any card that is not its card for all Botkins, and cards iOS
  ended by itself but left on the Lock Screen (`dismissEnded`, only in front: a card that just ended
  keeps its final state).
- **A request.** While the phone has the card, the request's notification is not sent. The card's
  first update that shows the request carries `aps.alert` (`"Botkins"`, `"A bot needs you"`) and
  `sound`, which lights the screen and plays the sound. A request the card doesn't show is a
  notification, as before. Without the card (Live Activities off, or none running) every request is
  a notification.
- **A finished turn.** When its end leaves every chat on the card ended, the card's update that says
  so carries `aps.alert` (`"Botkins"`, `"All done"` or `"A chat stopped"`) and `sound`: the Dynamic
  Island opens and the sound plays. The turn's notification still comes, without `sound`. A turn
  that ends while others still work gets its notification as before, with its sound.
  The card's sound doesn't wait on that notification: it also plays when the notification is left
  out because the chat is open in the computer's own window. The card stays quiet only when the
  person stopped the turn themselves, when finished replies are switched off, or when the app is in
  front on that phone (the notification then keeps its sound).
- **How the pushes are sent.** Apple holds a priority 5 push back to save power, most of all on a
  locked phone, and allows only so many at priority 10. A push with an alert, and a change that
  matters (a chat needs the person, a chat ended, a new turn, the app left the front), goes at 10.
  Steps, the status line and thinking use priority 5 at most once every 15 seconds
  (`CARD_STATUS_GAP_MS`). A new row title (a rename or an automatic title), a request, an end and a
  row coming or going skip that wait (`cardMarks`); an update equal to the last one sent is not sent. The app declares
  `NSSupportsLiveActivitiesFrequentUpdates`. A push's `timestamp` is the second rounded up, and
  always later than the one before: Apple orders a card's updates by it, the phone's own too.
- **A row's status** (`l`): "Waiting for approval" or "Waiting for your answer" for an open request.
  After the update and plan rules above, the fallbacks in order are the step that
  runs in plain words (`stepWords`: a bot's own sentence about it, else its kind, "Reading files",
  "Running a command", else "Using <tool name in words>"; never a tool's id, an argument or a path),
  what the computer says the turn does (`intents`), "Writing…" once the reply streams, "Thinking…"
  while the computer runs the turn. "Working…" only when none of these is known.
- **A row's Botkin.** Every row carries its Botkin's look as a key (character, palette, eyes, and
  four colors for a custom palette), never a picture: the widget draws it from the pictures it has
  (downloaded faces from the App Group). A Botkin with no saved look gets the character the apps
  give it (`defaultLook`), so a row is never the default Bloub because a look was left out.
- **The card's address** reaching the computer brings the whole card, never a chat's catch-up.

The hold before the end, and the look at a restart, apply to a Botkin's card too (it never chimes).

## 1. A phone asks for cards per Botkin

`link.push.register(target, prefs)`: `target.cards` is `"bots"`. A phone sends it only to a computer
that names `activity-bots-v1`. The computer keeps it with the phone's notification record. A phone
that doesn't send it gets one card per chat, as before.

## 2. A card's key

`link.push.activity(key, token)` and the record's `activities` use `"bot:" + botId` for a Botkin's
card. A per-chat card still uses the chat's id.

## 3. Which chats a card shows

The chats whose `botId` is the Botkin's, and not a group chat, temporary, a panel's or a routine's.
A chat counts while its newest turn is "Working", and for 30 minutes after that turn ends
(`ACTIVITY_LINGER_MS`). The card shows up to three, in this order:

1. a chat with an open request (the oldest request first),
2. working chats, the newest start first,
3. ended chats, the newest end first.

`more` counts the rest. The card ends when no chat counts any more.

A chat with no turn (a session opened ahead of one, a prewarm) never counts. A turn still marked
"Working" that the computer no longer runs (its chat is in neither `streams` nor `intents`, the
phone's `live.active`, and has no request) and that showed no sign of life (its start, or a step
that started or ended) for 10 minutes (`CARD_HEARTBEAT_MS`) has lost its ending: it leaves the card
at once. A turn the computer runs stays however quiet it is.

A row's title is the chat's title as the chat list shows it, else the task's title for a task's run
(by the run's `taskId`, or the task whose chat it is), else its Botkin's name, else "Botkins"
(`rowTitle`). An empty title, "Chat" and "New chat" are skipped at every step, so a row is never
called "Chat". A rename or an automatic title reaches the card's next update. Only the chats the
phone's person can see in their own chat list are rows (`visible`): a member's phone never gets the
owner's private chats, as a row, a title or a count.

**Size.** Titles are cut to `ROW_TITLE_MAX` (60), status lines to `ROW_STATUS_MAX` (48, or 140 for a focused update) and a
Botkin's name to `BOT_NAME_MAX` (40) characters as a person counts them, ending with "…" and never
inside an emoji (`clipText`). A push stays under Apple's 4 KB (`CARD_PAYLOAD_MAX`, with
`CARD_ENVELOPE` for what goes around the state): trimming the sealed part drops thinking, steps and
the reply first, then shortens the words in steps, and only when even the shortest words don't fit
does the card show a row fewer, counted in `more`. A row's title and Botkin's name are shortened,
never dropped. A question's choices are never cut: a button sends its words as the answer, so when
they don't fit, the choices go and the request opens the app (`k` "open"). The start of a Botkin's
card cuts the name in its attributes and its alert alike (`BOT_NAME_MAX`). The plan step comes from
the run's own to-dos only, never the chat's, which keep the last turn's.

## 4. What Apple sees (`content-state`, plain)

```jsonc
{
  "v": 1,
  // The card as a whole, also for an older build that knows only these fields.
  "phase": "needs-you" | "thinking" | "working" | "done" | "failed",
  "label": "Needs you" | "Thinking" | "Working" | "Writing" | "Done" | "Stopped",  // never a step's name
  "steps": 6, "startedAt": 1795200000, "finishedAt": 1795200190,                  // the first chat's
  "chats": [{
    "id": "<chat id>",
    "phase": "...",                     // as above, for this chat
    "steps": 6, "startedAt": 1795200000, "finishedAt": 1795200190,
    "provider": "claude",               // the model's provider, for its mark; absent when unknown
    "ask": "approve" | "risky" | "question" | "open"   // what the buttons are; absent without a request
  }],
  "more": 0,
  // The whole card's counts, the chats in `more` too. The header reads these, never the rows on show.
  "working": 1,                         // chats at work
  "asking": 0,                          // chats that need the person
  "botkins": 1,                         // distinct Botkins at work
  "stopped"?: 1,                        // stopped or failed chats, including those in more
  "previewsOff"?: true,                 // explicit opt-out, distinct from a missing preview
  "sealed": "<base64>"                  // absent when previews are off
}
```

`relevance-score` on each push: 100 when a chat needs the person, 50 while one works, 10 when all ended.

`ask` is `"approve"` for an approval, `"risky"` for one whose command looks destructive (the
phone's `looksDangerous`), `"question"` for a question with one to three short choices or a free
answer, and `"open"` for everything else (a form, a secure input, a long question).

## 5. What only the phone sees (`sealed`)

```
key     = the push key (HKDF-SHA256(device key, salt = device id, info = "botkins/push/v1"))
sealed  = base64(nonce(12) + ChaCha20-Poly1305(key, nonce, JSON, aad "botkins-card-v1"))
```

The other AAD keeps an alert's box from being shown as a card, and a card's box from being shown as an alert.

The widget reads `LiveActivity/card-keys.json` in the App Group. The app replaces this file
when pairings change, excludes it from backups and protects it until first unlock. The renderer
cannot reliably reach the keychain or write diagnostics. Diagnostics compares the file to the
keychain and counts the rows the app opened. Only a render confirms what the widget displayed.

```jsonc
{ "c": [{
  "id": "<chat id>",                    // the same order as `chats`
  "t": "Fix login refresh",             // the row's title (rowTitle), at most 60
  "m": "claude-fable-5-2",              // the model's id; the phone shows its name when it knows it
  "l": "Running the tests",             // status or the current update (section 0)
  // Only when the card shows one chat:
  "s": [{ "k": "search" | "read" | "edit" | "run" | "web" | "helper" | "tool", "l": "Searched for renew(", "d": 0 | 1 | 2, "at": 1795200100 }],  // the last three steps; d: 0 running, 1 done, 2 failed
  "th": "If the retry waits for the first renew, the token rotates once.",          // the latest sentence of thinking, at most 140
  "r": "Fixed: renew now waits for the first refresh to finish.",                    // the reply's first line, once done, at most 140
  // The chat's oldest open request:
  "q": { "id": "<request id>", "k": "permission" | "question" | "form" | "secure", "t": "Run a command", "p": "git push --force", "ch": ["Tue 10:00", "Wed 2:00"], "rm": true, "free": true, "x": true }
}] }
```

`rm`: the approval can be remembered ("Allow for this chat"). `free`: a question takes a typed
answer. `x`: the approval looks destructive. `ch` is there only when the choices are buttons.

The sealed JSON is kept under 2,400 bytes: thinking goes first, then steps, then the reply.

With previews off, nothing is sealed: the card shows the counts, the times and the generic labels.

## 6. A notification for a request

The sealed alert (`k: "request"`) gains `q`, with the same fields as in a card. The notification
extension reads it and sets the alert's category:

| Category | When | Actions |
| --- | --- | --- |
| `botkins_approve` | an approval that can be remembered | Allow once, Allow for this chat, Deny |
| `botkins_approve_once` | an approval that can't | Allow once, Deny |
| `botkins_approve_risky` | an approval that looks destructive | Allow once (opens the app, Face ID), Deny |
| `botkins_question` | a question with 1 to 3 short choices, or a free answer | the choices, Reply…, Open chat |
| `botkins_open` | anything else | Open to answer |

Every action that answers needs the phone unlocked. The choices are set by the notification
content extension (`targets/notify-ui`) from what the service extension opened.

## 7. Answering

A card's buttons (App Intents), the island's and a notification's actions all put one answer in a
queue in the app (`UserDefaults`, `botkins.answers`). The app then sends it with `respond(requestId, answer)`
the same way the request panel does: `approve`, `remember`, `deny`, `answer` with `value`, `cancel`.
A risky approval opens the app and asks for Face ID first. Nothing secret is ever typed outside the app.

## 8. Widgets

**Mission Control** is a native medium Home Screen widget on iOS 17 and later. Add it from
the Botkins widget gallery. It follows the computer in use, or the included computers in
unified view. `src/state/mission.ts` uses the same selectors as Home and Work on each synced, online
computer. It shows the newest pending decision first, then active work (including private
Main chats), then a task completed in the past 24 hours. Otherwise the observatory is quiet.
The footer can show a recent task while another item is active. A partial view does not claim
that the whole queue is clear.

The optional `mission` field contains display labels, titles, counts and local navigation IDs.
Private chat titles can appear on the Home Screen. Message bodies, answers and task results
are not copied into this field. WidgetKit privacy redaction hides the details. After 15 minutes
without a fresh snapshot the timeline drops live claims and shows the last sync time and any
completed outcome. On disconnect only a still-paired owner's outcome can remain. Open Botkins to
refresh it. iOS controls reload timing; the extension never connects to the host itself.

A tap opens the featured chat, card, task, workflow run or node approval via `open/mission`.
The app checks the destination against synced data and scopes the ID to its original computer.
Missing items and inactive views open Home. A tap never submits an answer.

The small **Botkin** widget shows only the Botkin, with the eyes for its state. VoiceOver says its
name and state. Choose **Clear** in Home Screen customization to see the wallpaper through the
widget. In **Clear** and **Tinted**, iOS supplies the background and the Botkin keeps its own colors.
In **Default** and **Dark**, iOS gives the widget an opaque base. The widget reflects the Botkin’s
colors on it and adjusts automatically to the appearance. **Show its plan** applies only to the
medium size.

Widgets read a snapshot the app writes to its App Group (`group.app.botkins.mobile`,
`widgets.json`). It holds each paired computer's Botkins (looks, states, the newest chats), plans
and limits, and model names. Nothing in it leaves the phone. The computer is not involved.

The app asks iOS which widget kinds are installed when it starts and each time it comes to the
front. A write reloads only the installed kinds whose data changed (`setWidgetDataFor`,
`widgetPrints` in `src/state/widgetData.ts`). While the app is in front, nothing is written when no
changed kind is installed. In the background the file is still written, because the Share sheet
and the Live Activities read it too.

With spaces (`spaces-v1`) it also holds `panels`: for each panel of the person's spaces, pinned
spaces first, its title, the one thing it says (`value` and `note`: `panelHeadline` in
`src/state/widgetData.ts`), its space and its bot's Botkin, and when it last changed. The **Panel**
widget (`BotkinsPanel`, `targets/widgets/PanelWidget.swift`: Lock Screen and Home Screen) draws one
of them and opens it with `botkins://open/panel?space=…&id=…&host=…`. The phone reads a space only
when it is opened or pinned and a Panel widget is on show, so a space it has not read since it
started keeps the panels the snapshot had.
