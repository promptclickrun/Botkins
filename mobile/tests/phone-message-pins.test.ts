import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type { ChatSummary } from "../src/link/types";
import { useApp } from "../src/state/store";
import { mount, phoneModule } from "./render-phone";

test("pins from an older computer survive a restart, stay private, and coexist with synced pins", async () => {
  let value: string | null = null;
  const load = () => phoneModule("../src/features/chat/phoneMessagePins", {
    "@/state/keep": { readKept: async () => value, keep: async (_key: string, next: string) => { value = next; } },
  }) as typeof import("../src/features/chat/phoneMessagePins");
  const pins = load();
  const source = { serverId: "mac", deviceId: "phone" };
  const key = pins.phonePinKey(source, "owner", "chat");
  const other = pins.phonePinKey(source, "member:sam", "chat");
  assert.notEqual(key, other);
  assert.notEqual(key, pins.phonePinKey({ ...source, serverId: "laptop" }, "owner", "chat"));
  assert.notEqual(key, pins.phonePinKey({ ...source, deviceId: "new-pairing" }, "owner", "chat"));
  const pin = { index: 2, time: 10, pinnedAt: 11, preview: "A particular reply" };
  const fork = { ...pin, fork: "alternative", preview: "Another reply" };
  await Promise.all([pins.setPhonePin(key, pin, true), pins.setPhonePin(key, fork, true)]);
  const reopened = load();
  await reopened.loadPhonePins();
  const saved = reopened.usePhonePins.getState().byChat[key];
  assert.deepEqual(saved, [pin, fork]);
  assert.equal(reopened.usePhonePins.getState().byChat[other], undefined);
  assert.deepEqual(reopened.visiblePins([], saved), [pin, fork]);
  assert.deepEqual(reopened.visiblePins([pin], saved), [pin, fork]);
  await reopened.setPhonePin(key, { ...pin, time: 9 }, false);
  assert.deepEqual(reopened.usePhonePins.getState().byChat[key], saved);
  await reopened.setPhonePin(key, pin, false);
  assert.deepEqual(reopened.usePhonePins.getState().byChat[key], [fork]);
});

test("pin actions use the chat's computer and local pins stay usable when the host upgrades", async (t) => {
  const local = phoneModule("../src/features/chat/phoneMessagePins", {
    "@/state/keep": { readKept: async () => null, keep: async () => {} },
  });
  const calls: unknown[][] = [];
  const { useMessagePins } = phoneModule("../src/features/chat/useMessagePins", {
    "@/state/link": { api: { "link.chats.setMessagePin": async (...args: unknown[]) => { calls.push(args); } } },
    "./phoneMessagePins": local,
  }) as typeof import("../src/features/chat/useMessagePins");
  const chat = { id: "chat", botId: "bot" } as ChatSummary;
  const pairing = { serverId: "mac", deviceId: "phone" } as NonNullable<ReturnType<typeof useApp.getState>["pairing"]>;
  useApp.setState({ pairing, pairings: [pairing], parts: { chats: [chat] } });
  let pins!: ReturnType<typeof useMessagePins>;
  function Screen() { pins = useMessagePins(); return null; }
  const screen = await mount(createElement(Screen));
  t.after(screen.unmount);
  const pin = { index: 7, time: 100, preview: "One", pinnedAt: 110 };
  await act(async () => { await pins.setPin(chat, pin, true); });
  assert.deepEqual(pins.forChat(chat), [pin]);
  assert.deepEqual(calls, []);
  const updated = { ...chat, messagePins: [] };
  useApp.setState({ parts: { chats: [updated] } });
  assert.deepEqual(pins.forChat(updated), [pin]);
  await act(async () => { await pins.setPin(updated, pin, false); });
  assert.deepEqual(pins.forChat(updated), []);
  assert.deepEqual(calls, []);
  await pins.setPin(updated, pin, true);
  assert.deepEqual(calls, [["chat", 7, true, 100, undefined]]);
  const openMenu = pins;
  await act(async () => { useApp.setState({ pairing: { ...pairing, serverId: "other" } }); });
  await assert.rejects(openMenu.setPin(updated, pin, true), /no longer/);
  assert.equal(calls.length, 1);
});
