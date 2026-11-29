import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement, useContext } from "react";
import { messageTimestampFormatter } from "../src/state/time";
import { mount, phoneModule } from "./render-phone";

const local = (year: number, month: number, day: number, hour: number, minute: number) =>
  new Date(year, month - 1, day, hour, minute).getTime();

test("message timestamps show a 12-hour clock and label earlier local calendar dates", () => {
  const format = messageTimestampFormatter(local(2026, 11, 29, 13, 0), "en-US-u-hc-h23");
  const label = (time: number) => format(time).replace(/\s/g, " ");
  assert.equal(label(local(2026, 11, 29, 0, 5)), "12:05 AM");
  assert.equal(label(local(2026, 11, 29, 12, 7)), "12:07 PM");
  assert.equal(label(local(2026, 11, 28, 23, 59)), "Yesterday, 11:59 PM");
  assert.equal(label(local(2026, 11, 27, 17, 4)), "Nov 27, 5:04 PM");
  assert.equal(label(local(2025, 11, 27, 17, 4)), "Nov 27, 2025, 5:04 PM");
});

test("yesterday crosses a year boundary and follows the calendar across clock changes", () => {
  for (const [today, yesterday] of [
    [[2027, 1, 1], [2026, 12, 31]],
    [[2026, 3, 9], [2026, 3, 8]],
    [[2026, 11, 2], [2026, 11, 1]],
  ] as const) {
    const format = messageTimestampFormatter(local(...today, 23, 58), "en-US");
    assert.equal(format(local(...yesterday, 0, 1)).replace(/\s/g, " "), "Yesterday, 12:01 AM");
  }
});

test("an open transcript updates at midnight and catches up after returning from the background", async (t) => {
  const sent = local(2026, 11, 27, 23, 59);
  const { MessageDates, MessageTimestamp } = phoneModule("../src/features/chat/MessageDates", {
    "@/state/time": { messageTimestampFormatter: (now: number) => messageTimestampFormatter(now, "en-US") },
  }) as typeof import("../src/features/chat/MessageDates");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: sent });
  function BubbleTime() {
    return createElement("text", null, useContext(MessageTimestamp)(sent));
  }
  const transcript = (active: boolean) => createElement(MessageDates, { active, children: createElement(BubbleTime) });
  const { root, unmount } = await mount(transcript(true));
  t.after(unmount);
  const label = () => root.root.findByType("text").children.join("").replace(/\s/g, " ");
  assert.equal(label(), "11:59 PM");
  await act(async () => t.mock.timers.tick(60_000));
  assert.equal(label(), "Yesterday, 11:59 PM");
  await act(async () => root.update(transcript(false)));
  await act(async () => t.mock.timers.tick(24 * 60 * 60_000));
  await act(async () => root.update(transcript(true)));
  assert.equal(label(), "Nov 27, 11:59 PM");
});
