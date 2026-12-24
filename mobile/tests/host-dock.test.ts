// The dock on the computer's page ("dock-v1"): the same choices as the computer's own Settings, sent to
// that computer alone, shown as asked while it answers and as it says afterwards.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { DOCK_PLACES, DOCK_STYLES, dockWhere } from "../../desktop/src/shared/dock";
import { mount, phoneModule } from "./render-phone";

const contract = JSON.parse(readFileSync(new URL("../../contracts/dock-v1.json", import.meta.url), "utf8"));
const base = contract.default;
const views: Record<string, any> = {};
const view = (dock: object | undefined, { capabilities = ["dock-v1"], platform = "darwin", you = { kind: "owner" }, link = "online" }: Record<string, unknown> = {}) =>
  ({ link, parts: { settings: { background: {}, ...(dock && { dock }) }, meta: { capabilities, platform, you } } });

function load(calls: unknown[][], answer: () => Promise<unknown> = async () => {}) {
  const ui = new Proxy({}, { get: (_t, name: string) => (name === "useTheme" ? () => ({ colors: {} }) : name === "space" ? { xs: 1, sm: 2, md: 3 } : name) });
  return phoneModule("../src/features/settings/HostDock", {
    "lucide-react-native": new Proxy({}, { get: () => "Icon" }),
    "react-native": { View: "View" },
    "@/ui": ui,
    "@/state/link": { callHost: (...args: unknown[]) => (calls.push(args), answer()), attempt: (work: Promise<unknown>) => work.catch(() => {}) },
    "./shared": { ChoiceRow: "ChoiceRow" },
    "./useFleet": { useHostView: (id: string) => views[id] },
  });
}
async function page(id: string, calls: unknown[][] = [], answer?: () => Promise<unknown>) {
  const { HostDock } = load(calls, answer);
  const mounted = await mount(el(HostDock, { serverId: id, name: "Studio" }));
  const all = (type: string) => mounted.root.root.findAll((node) => (node.type as unknown) === type);
  return {
    ...mounted,
    again: () => act(async () => mounted.root.update(el(HostDock, { serverId: id, name: "Studio" }))),
    toggle: () => all("Row").find((row) => row.props.title === "Show the dock"),
    styles: () => all("Segmented")[0],
    places: () => all("ChoiceRow"),
    text: () => all("T").map((node) => [node.props.children].flat().join("")).join("\n"),
  };
}

test("the choices are the ones the computer accepts, in its order and words", () => {
  assert.deepEqual(DOCK_STYLES.map((one) => one.value), contract.styles);
  assert.deepEqual(DOCK_PLACES.map((one) => one.value), contract.places);
  assert.ok(!DOCK_PLACES.some((one) => /bottom$/i.test(one.value) || /center/i.test(one.label)));
  assert.deepEqual([dockWhere(base), dockWhere({ ...base, enabled: true }), dockWhere({ ...base, enabled: true, spot: { x: 0.2, y: 0.4 } }), dockWhere({ ...base, enabled: true, style: "roster", place: "bottom-left" })],
    ["Off", "Droplet · Top", "Droplet · Where you put it", "Roster · Bottom left"]);
});

test("a server, Linux, a member and a terminal host on a Mac show nothing; an older app says to update", async (t) => {
  views.linux = view(base, { platform: "linux", capabilities: [] });
  views.member = view(base, { you: { kind: "member", memberId: "m" } });
  views.terminal = view(base, { capabilities: [] });
  for (const id of ["linux", "member", "terminal"]) {
    const shown = await page(id);
    t.after(shown.unmount);
    assert.equal(shown.root.toJSON(), null, id);
  }
  views.old = view(undefined, { capabilities: [] });
  const old = await page("old");
  t.after(old.unmount);
  assert.match(old.text(), /^Update Studio to set up its dock from here\.$/);
  assert.equal(old.toggle(), undefined);
});

test("off, only the switch is there; on, its style and place are chosen on that computer", async (t) => {
  views.a = view(base);
  const calls: unknown[][] = [];
  const shown = await page("a", calls);
  t.after(shown.unmount);
  assert.deepEqual([shown.toggle()!.props.toggled, shown.styles(), shown.places().length], [false, undefined, 0]);
  await act(async () => shown.toggle()!.props.onToggle(true));
  views.a = view({ ...base, enabled: true });
  await shown.again();
  assert.deepEqual(shown.places().map((row) => [row.props.title, row.props.selected]), [["Top", true], ["Left side", false], ["Right side", false], ["Bottom left", false], ["Bottom right", false]]);
  await act(async () => shown.styles()!.props.onChange("composer"));
  await act(async () => shown.styles()!.props.onChange("droplet"));
  await act(async () => shown.places()[3].props.onPress());
  assert.deepEqual(calls, [
    ["a", "setPreferences", { dock: { enabled: true } }],
    ["a", "setPreferences", { dock: { style: "composer" } }],
    ["a", "setPreferences", { dock: { place: "bottom-left", along: 0.5, spot: null } }],
  ]);
});

test("a droplet put somewhere by hand has no place ticked, and choosing one takes it back", async (t) => {
  views.b = view({ ...base, enabled: true, spot: { x: 0.3, y: 0.6 } });
  const calls: unknown[][] = [];
  const shown = await page("b", calls);
  t.after(shown.unmount);
  assert.ok(shown.places().every((row) => !row.props.selected));
  assert.match(shown.text(), /The droplet is where you put it on Studio\. On the computer: drag the droplet to any spot on the screen\. Choosing a place moves it back\./);
  await act(async () => shown.places()[0].props.onPress());
  assert.deepEqual(calls[0][2], { dock: { place: "top", along: 0.5, spot: null } });
});

test("a choice shows at once, and goes back when the computer refuses it or is away", async (t) => {
  views.c = view({ ...base, enabled: true });
  let refuse: (error: Error) => void = () => {};
  const shown = await page("c", [], () => new Promise((_ok, no) => (refuse = no)));
  t.after(shown.unmount);
  await act(async () => void shown.styles()!.props.onChange("roster"));
  assert.equal(shown.styles()!.props.value, "roster");
  await act(async () => refuse(new Error("Not now.")));
  assert.equal(shown.styles()!.props.value, "droplet");
  views.d = view({ ...base, enabled: true }, { link: "offline" });
  const calls: unknown[][] = [];
  const away = await page("d", calls);
  t.after(away.unmount);
  assert.equal(away.toggle()!.props.disabled, true);
  await act(async () => away.places()[2].props.onPress());
  assert.deepEqual(calls, []);
});
