---
name: daily-brief
description: Show the person's day as a daily-brief card from their calendar, mail and tasks, and keep it on a Today panel when they ask.
---

A daily brief fits on one phone screen. Read only what you can reach: the calendar, mail and task apps that are connected (Mail and Calendar on a Mac, Fastmail, Todoist, Calendly), and anything the person pasted. Say which sources you could not reach instead of guessing.

## Show it as the daily-brief card

When the chat can show cards, call `render_ui` with `recipe: "daily-brief"` and a `dataModel` that matches the recipe's `dataSchema`. Every top-level field is required and unknown keys are rejected. When you are not sure of a field, call `recipe_library` with `op: "get"` and `id: "daily-brief"` first and follow its `dataSchema` and `sampleData`.

Put the brief into these fields:

- `eyebrow`: the weekday and date. `meta`: the place and the weather in one line.
- `headline` and `lead`: the one decision the person should make today, and why now. With no decision, sum up the shape of the day.
- `banner`: the weather (`heroValue`, `heroSubtitle`) when you can reach it, otherwise a day count such as the number of meetings. `stats` for meetings, focus time and overlaps. `segments` and `axisLabels` for how full the day is.
- `schedule`: each fixed event with its time, in the person's timezone. Give an overlap one row with `tone: "warning"`. Set `activeEventId` to the next or current event.
- `overlap`: the events that overlap, one option each. With no overlap, give one option that says so.
- `quietBlocks`: gaps of an hour or more, focus blocks and blocks already done.
- `details`: up to five replies that matter today, one row each: who, what they need, and how long they have waited. Put sources you could not reach in `summary`.
- `notesTitle` and `notes`: tasks due today or overdue, with the oldest overdue first, all with `checked: false`.
- `ui`: `{ "detailsOpen": false, "quietBlocksOpen": false }`. `calendarUrl`: a public `https://` link to the person's calendar.

Make the card the last tool call of the turn. Add at most one short line of text, and do not repeat the card in prose.

## Plain text when cards cannot show

Only when the surface cannot show cards (a channel or terminal without them), write the brief as text in this order, and leave out a section that has nothing in it:

1. **Today**: each fixed event with its time, in the person's timezone. Note gaps of an hour or more and any overlap.
2. **Replies that matter**: up to five messages that need an answer today, one line each: who, what they need, and how long they have waited.
3. **Due**: tasks due today or overdue, with the oldest overdue first.
4. **One decision**: the single thing the person should decide today, and why now.

## Rules

- Lead with times and names, not adjectives. No greeting and no sign-off.
- Never send, accept, decline or move anything. Picking an option in `overlap` or checking a note changes only the card. Offer a draft reply instead, and wait for a yes before anything leaves the chat.
- On a scheduled run, compare with the last brief. When nothing changed and nothing is due, say nothing.
- When the person wants it on Today, use the today-panel skill: a bullet list for each section, and a routine on weekday mornings unless they choose another time.
