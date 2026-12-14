import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

test("Inbox reflects the phone's live list, ignores late reads, and removes the section at ring time", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  const now = Date.now();
  let changed, confirm, complete;
  const alarm = (id, ms) => ({ id, title: id, at: now + ms });
  let list = [];
  let pending;
  const cancelled = [];
  const state = { parts: {}, hostedDemo: true, pairing: { member: false } };
  const { InboxAlarms } = phoneModule("../src/features/home/InboxAlarms", {
    "react-native": { View: "View", Alert: { alert: (title, message, buttons) => { confirm = buttons; } } },
    "lucide-react-native": { AlarmClock: "AlarmClock", X: "X" },
    "@/state/useAppActive": { useAppActive: () => true },
    "@/state/store": { useApp: selector => selector(state) },
    "@/ui": { useOnShow: () => true, T: "T", Tap: "Tap", Row: "Row", IconTile: "IconTile", IconButton: "IconButton", Group: "Group", space: { sm: 8, md: 12, lg: 16 } },
    "@/features/alarms/phoneAlarms": {
      listPhoneAlarms: async () => pending ?? list,
      subscribePhoneAlarms: fn => { changed = fn; return () => { changed = undefined; }; },
      cancelPhoneAlarm: async id => { cancelled.push(id); list = list.filter(a => a.id !== id); },
    },
  });
  const screen = await mount(el(InboxAlarms));
  assert.equal(changed, undefined);
  state.hostedDemo = false;
  state.pairing.member = true;
  await act(async () => screen.root.update(el(InboxAlarms)));
  assert.equal(changed, undefined);
  state.pairing.member = false;
  await act(async () => screen.root.update(el(InboxAlarms)));
  const rows = () => screen.root.root.findAllByType("Row").map(r => r.props);
  assert.equal(screen.root.toJSON(), null);
  pending = new Promise(resolve => { complete = resolve; });
  await act(async () => changed());
  pending = undefined;
  list = [alarm("late", 5000), alarm("past", -10), alarm("first", 1000), alarm("now", 0)];
  await act(async () => changed());
  await act(async () => complete([alarm("stale", 9000)]));
  assert.deepEqual(rows().map(r => r.subtitle), ["first", "late"]);
  rows()[1].trailing.props.onPress();
  assert.deepEqual(cancelled, []);
  assert.equal(confirm[0].style, "cancel");
  await act(async () => confirm[1].onPress());
  assert.deepEqual(cancelled, ["late"]);
  assert.equal(rows().length, 1);
  await act(async () => t.mock.timers.tick(1000));
  assert.equal(screen.root.toJSON(), null);
  list = [5, 4, 3, 2].map(k => alarm(String(k), k * 1000));
  await act(async () => changed());
  assert.deepEqual(rows().map(r => r.subtitle), ["2", "3", "4"]);
  await act(async () => screen.root.root.findByType("Tap").props.onPress());
  assert.deepEqual(rows().map(r => r.subtitle), ["2", "3", "4", "5"]);
  await screen.unmount();
  assert.equal(changed, undefined);
});
