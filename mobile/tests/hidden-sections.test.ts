import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { create } from "zustand";
import { scopeId } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";

const section = { id: "support", name: "Support" };
const alone = (serverId: string, member?: string) => ({
  pairing: { serverId, member: member !== undefined }, unified: false,
  parts: { sections: [section], meta: { serverId, you: member ? { kind: "member", memberId: member } : undefined } },
});

function phone() {
  let stored = "";
  const useApp = create(() => ({ ...alone("studio"), unifiedHosts: [] as { id: string; included: boolean; member?: boolean; memberId?: string }[] }));
  const change = (next: Partial<ReturnType<typeof useApp.getState>>) => act(async () => useApp.setState(next));
  async function open() {
    const prefs = phoneModule("../src/state/prefs", {
      "@/state/keep": { readKept: async () => stored, keep: async (_key: string, json: string) => { stored = json; } },
    }) as typeof import("../src/state/prefs");
    await prefs.loadPrefs();
    const { useHiddenSections } = phoneModule("../src/features/bots/useHiddenSections", {
      "@/state/prefs": prefs, "@/state/store": { useApp },
    }) as typeof import("../src/features/bots/useHiddenSections");
    let menu!: ReturnType<typeof useHiddenSections>;
    function Screen() { menu = useHiddenSections(); return null; }
    const screen = await mount(createElement(Screen));
    return {
      ...screen, prefs, hidden: () => [...menu.hidden], menu: () => menu,
      toggle: (id = section.id) => act(async () => menu.toggle(id)),
    };
  }
  return { open, change, saved: () => stored };
}

test("hiding and showing a section survive a restart without storing its name or changing bot flags", async t => {
  const device = phone();
  const first = await device.open();
  assert.deepEqual(first.hidden(), []);
  await first.toggle();
  assert.deepEqual(first.hidden(), [section.id]);
  assert.doesNotMatch(device.saved(), /support|studio/i);
  await first.unmount();

  const next = await device.open();
  const [key] = next.prefs.usePrefs.getState().hiddenBotSections;
  assert.deepEqual(next.prefs.readPrefs({ hiddenBotSections: [key, false, "bad", key] }).hiddenBotSections, [key]);
  assert.deepEqual(next.hidden(), [section.id]);
  await device.change({ parts: { ...alone("studio").parts, sections: [{ ...section, name: "Help" }] } });
  assert.deepEqual(next.hidden(), [section.id]);
  await next.toggle();
  await next.unmount();
  const restored = await device.open();
  t.after(restored.unmount);
  assert.deepEqual(restored.hidden(), []);
});

test("a section belongs to its own viewer and computer even after switching unified mode or opening a stale menu", async t => {
  const device = phone();
  const page = await device.open();
  t.after(page.unmount);
  await page.toggle();
  const stale = page.menu();
  await device.change(alone("studio", ""));
  assert.deepEqual(page.hidden(), [], "pending member identity never uses the owner's options");
  await page.toggle();
  await device.change(alone("studio", "sam"));
  await act(async () => stale.toggle(section.id));
  assert.deepEqual(page.hidden(), []);
  await page.toggle();
  await device.change(alone("laptop", "sam"));
  assert.deepEqual(page.hidden(), []);

  const id = scopeId("studio", section.id);
  const laptop = { id: "laptop", included: true, member: true, memberId: "sam" };
  const studio = { id: "studio", included: true, member: true };
  await device.change({ unified: true, unifiedHosts: [laptop, studio],
    parts: { ...alone("laptop", "sam").parts, sections: [section, { ...section, id }] } });
  assert.deepEqual(page.hidden(), [], "merged meta cannot supply a missing identity");
  await device.change({ unifiedHosts: [laptop, { ...studio, memberId: "sam" }] });
  assert.deepEqual(page.hidden(), [id]);
  await page.toggle(id);
  await page.toggle("unknown");
  await device.change(alone("studio", "sam"));
  assert.deepEqual(page.hidden(), []);
  await device.change(alone("studio"));
  assert.deepEqual(page.hidden(), [section.id], "the original owner still has the original choice");
  assert.equal(page.prefs.usePrefs.getState().hiddenBotSections.length, 1);
});
