// Settings › Harness on the phone keeps a way to manage Pi packages installed before the Marketplace
// stopped offering them. Nothing is installed or removed on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

function setup(installed: object[] | Error, target = "host") {
  const calls: unknown[][] = [];
  const alerts: any[] = [];
  const state = { unified: true, settingsHostId: target, pairing: { serverId: "host", name: "Studio" }, link: "online" };
  const useApp = Object.assign((pick: any) => pick(state), { getState: () => state });
  const api = {
    "piPackages.list": async () => { if (installed instanceof Error) throw installed; return installed; },
    "piPackages.setEnabled": async (...args: unknown[]) => { calls.push(["enable", ...args]); },
    "piPackages.remove": async (...args: unknown[]) => { calls.push(["remove", ...args]); },
  };
  const { InstalledPi } = phoneModule("../src/features/settings/InstalledPi", {
    "react-native": { Alert: { alert: (...args: any[]) => alerts.push(args) }, View: "View" },
    "@/state/hooks": { useCan: () => true, useCapability: () => true, useOnline: () => true }, "@/state/link": { api }, "@/state/store": { useApp },
    "@/ui": { Button: "Button", Group: "Group", Label: "Label", Row: "Row", T: "T", space: {}, useOnShow: () => true },
    "@/ui/shownText": { shownText: String },
  });
  return { InstalledPi, calls, alerts };
}
const kit = { name: "pi-kit", version: "1.0.0", enabled: true };

test("an installed Pi package can be turned off, and removal asks first", async (t) => {
  const { InstalledPi, calls, alerts } = setup([kit]);
  const screen = await mount(el(InstalledPi));
  t.after(screen.unmount);
  const row = () => screen.root.root.findByType("Row").props;
  assert.equal(row().title, "pi-kit");
  await act(async () => { await row().onToggle(); });
  assert.deepEqual(calls, [["enable", "pi-kit", "1.0.0", false]]);
  let done: Promise<void>;
  await act(async () => { done = row().trailing.props.onPress(); });
  assert.equal(calls.length, 1, "nothing goes before the answer");
  const answers = alerts[0].find(Array.isArray);
  await act(async () => { answers.find((answer: any) => answer.style === "destructive").onPress(); await done; });
  assert.deepEqual(calls[1], ["remove", "pi-kit", "1.0.0"]);
});

test("nothing shows without Pi packages or for another computer, and a list that failed says so", async (t) => {
  for (const [installed, target, text] of [[[], "host", ""], [[kit], "laptop", ""], [new Error("No answer."), "host", "Couldn't load the installed Pi packages. No answer."]] as const) {
    const screen = await mount(el(setup(installed as object[], target).InstalledPi));
    t.after(screen.unmount);
    assert.equal(screen.root.root.findAllByType("Row").length, 0);
    assert.equal(screen.root.root.findAllByType("T").map((node) => node.props.children).join(""), text);
  }
});
