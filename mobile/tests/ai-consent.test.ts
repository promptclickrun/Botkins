// The AI sharing choice on the phone: asked at a launch and never again, saved before it counts, and
// checked before anything leaves for a provider (src/state/aiChoice.ts, aiPermit.ts, launchGate.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { AI_OFF_ERROR, carriesToAI } from "../link-host/ai-sharing.mjs";
import { mount, phoneModule } from "./render-phone";

type Phone = { saved: string | null; active: string; platform: "ios" | "android"; writeFails: boolean; reads: number; readFails: number; hold?: Promise<void> };
const phone = (saved: string | null = null, extra: Partial<Phone> = {}): Phone => ({ saved, active: "active", platform: "ios", writeFails: false, reads: 0, readFails: 0, ...extra });
/** One start of the app: the module has no memory of the start before it, only the keychain. */
const launch = (state: Phone) => phoneModule("../src/state/aiChoice", {
  "react-native": { AppState: { get currentState() { return state.active; } } },
  "./keep": {
    keep: async (_key: string, value: string) => { await state.hold; if (state.writeFails) throw Error("full"); state.saved = value; },
    readKept: async () => { state.reads++; if (state.readFails-- > 0) throw Error("locked"); return state.saved; },
  },
}, state.platform);
const status = (policy: ReturnType<typeof launch>) => policy.useAIChoice.getState().status;
const kept = (app: string) => JSON.stringify({ v: 2, app });

for (const platform of ["ios", "android"] as const) {
  test(`${platform}: a fresh install is asked, and nothing is allowed until it answers`, async () => {
    const state = phone(null, { platform });
    const policy = launch(state);
    assert.equal(status(policy), "reading");
    await policy.loadAIChoice();
    assert.equal(status(policy), "unset", "the launch asks");
    assert.equal(await policy.authorizeAI(), false, "sending only reads the choice");
    assert.equal(status(policy), "unset", "and never makes one");
    await policy.chooseAI("allow");
    assert.equal(await policy.authorizeAI(), true);
    assert.equal(state.saved, kept("allow"));
    const next = launch(state);
    await next.loadAIChoice();
    assert.equal(status(next), "allow", "never asked again");
  });
}

test("a saved Allow or Don't allow is kept; only older approvals of single routes ask once more", async () => {
  for (const [saved, expected] of [[kept("allow"), "allow"], [kept("deny"), "deny"], [JSON.stringify([JSON.stringify(["a", "one", "chat"])]), "unset"], ["not json", "unset"]] as const) {
    const policy = launch(phone(saved));
    await policy.loadAIChoice();
    assert.equal(status(policy), expected, saved);
  }
});

test("Don't allow stops what is live, holds sending, and Allow later opens it again", async () => {
  const state = phone(kept("allow"));
  const policy = launch(state);
  await policy.loadAIChoice();
  let stopped = 0;
  policy.onWithdrawal(() => stopped++);
  await policy.chooseAI("deny");
  assert.equal(stopped, 1);
  assert.equal(await policy.authorizeAI(), false);
  assert.equal(await policy.appChoice(), "deny");
  await policy.chooseAI("allow");
  assert.equal(await policy.authorizeAI(), true);
});

test("a choice that can't be saved allows nothing, and the first launch keeps asking", async () => {
  const state = phone(null, { writeFails: true });
  const policy = launch(state);
  await policy.loadAIChoice();
  for (const choice of ["allow", "deny"]) {
    await assert.rejects(policy.chooseAI(choice));
    assert.equal(status(policy), "unset");
    assert.equal(await policy.authorizeAI(), false);
  }
  // Turning it off later counts at once, saved or not.
  const on = launch({ ...state, saved: kept("allow") });
  await on.loadAIChoice();
  await assert.rejects(on.chooseAI("deny"));
  assert.equal(await on.authorizeAI(), false);
});

test("a slow Allow can't undo a Don't allow given after it", async () => {
  let release!: () => void;
  const state = phone(kept("deny"), { hold: new Promise<void>((resolve) => { release = resolve; }) });
  const policy = launch(state);
  await policy.loadAIChoice();
  const allow = policy.chooseAI("allow");
  const deny = policy.chooseAI("deny");
  release();
  await Promise.all([allow, deny]);
  assert.equal(status(policy), "deny");
  assert.equal(state.saved, kept("deny"));
});

test("a locked keychain is never taken for a missing choice", async () => {
  // Woken in the background: still unknown, and the next foreground reads it.
  const state = phone(kept("allow"), { active: "background", readFails: 1 });
  const policy = launch(state);
  await policy.loadAIChoice();
  assert.equal(status(policy), "reading");
  assert.equal(policy.aiAllowed(), false);
  state.active = "active";
  await policy.loadAIChoice();
  assert.equal(status(policy), "allow");
  // Unreadable in front of the person: the app opens, nothing is sent and nobody is asked again.
  const broken = launch(phone(kept("allow"), { readFails: 9 }));
  await broken.loadAIChoice();
  assert.equal(status(broken), "unreadable");
  assert.equal(broken.aiAllowed(), false);
});

test("the link holds every call that reaches a provider while it is off, and no other", async () => {
  const state = phone(kept("deny"));
  const policy = launch(state);
  await policy.loadAIChoice();
  const { permitAI, requireAI } = phoneModule("../src/state/aiPermit", { "./aiChoice": policy });
  for (const [method, args] of [["send", ["c", "hi"]], ["sideQuestion", ["c", "q"]], ["retry", ["r"]], ["runRoutine", ["r"]], ["link.voice.live", [{}]], ["link.voice.transcribe", [{}]], ["link.screenAssist", [{ action: "route" }]], ["respond", ["r", { value: "words" }]],
    ["saveTask", [{ title: "t", status: "ready" }]], ["saveTask", [{ id: "t", body: "new words" }]], ["moveTask", ["t", "ready"]], ["reviewTask", ["t", "changes_requested", "why"]], ["reviewTask", ["t", "approved", "a note"]], ["taskStageGate", ["t", "send_back"]], ["moveTaskStage", ["t", "build"]]] as const) {
    await assert.rejects(async () => permitAI(method, args), { message: AI_OFF_ERROR }, method);
  }
  for (const [method, args] of [["link.sync", []], ["stop", ["c"]], ["mainChat", ["b"]], ["respond", ["r", true]], ["respond", ["r", { action: "deny", value: "no" }]], ["link.screenAssist", [{ action: "cancel" }]], ["link.voice.previewLive", [{ stop: true }]], ["changeChatGoal", ["c", { action: "stop" }]], ["setPreferences", [{}]],
    ["saveTask", [{ title: "t", status: "later" }]], ["saveTask", [{ title: "t", status: "ready", assignee: { kind: "person", id: "p" } }]], ["moveTask", ["t", "done"]], ["moveTask", ["t", "archived"]], ["reviewTask", ["t", "approved", ""]], ["taskStageGate", ["t", "approve", ""]], ["moveTaskStage", ["t", "done"]]] as const) {
    assert.equal(permitAI(method, args), undefined, method);
    assert.equal(carriesToAI(method, args), false, method);
  }
  await assert.rejects(requireAI());
  await policy.chooseAI("allow");
  assert.equal(permitAI("send", ["c", "hi"]), undefined);
  await requireAI();
});

test("a link or notification before the answer waits, then opens its own item", async () => {
  const gate = phoneModule("../src/state/launchGate", {});
  assert.equal(gate.launchOpen(), true, "with no window nothing waits");
  gate.closeLaunch();
  const { redirectSystemPath } = phoneModule("../src/app/+native-intent", { "@/state/launchGate": gate, "@/features/market/recipeIntent": { recipeIntent: () => undefined }, "@/features/pair/demoIntent": { redirectSystemPath: ({ path }: { path: string }) => path } });
  // The one that started the app stays with the router, which mounts after the answer.
  assert.equal(redirectSystemPath({ path: "/chat/a", initial: true }), "/chat/a");
  let opened = "";
  const later = Promise.resolve(redirectSystemPath({ path: "/chat/b", initial: false })).then((path) => { opened = path; });
  await new Promise(setImmediate);
  assert.equal(opened, "");
  gate.openLaunch();
  await later;
  assert.equal(opened, "/chat/b");
  assert.equal(redirectSystemPath({ path: "/chat/c", initial: false }), "/chat/c");
  // The root asks before any page mounts, and a notification waits on the same gate.
  const layout = readFileSync(new URL("../src/app/_layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /\{asking && <LaunchConsent/);
  assert.match(layout, /\{ready && <KeyboardProvider>/);
  assert.match(readFileSync(new URL("../src/state/push.ts", import.meta.url), "utf8"), /whenLaunchOpen\(\)\.then\(\(\) => useApp\.getState\(\)\.pairing && go\(\)\)/);
});

test("nothing that sends, talks or shares can open the choice by itself", () => {
  for (const file of ["features/chat/ChatScreen.tsx", "features/voice/live/session.ts", "state/assist.ts", "state/aiChoice.ts", "state/aiPermit.ts"]) {
    const source = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /enableAI|chooseAI\((?!choice)|"\/ai-sharing"/, file);
  }
  assert.doesNotMatch(readFileSync(new URL("../src/state/aiChoice.ts", import.meta.url), "utf8"), /Alert/);
});

test("both answers have one size, and a failed save says so and stays", async () => {
  let fails = true;
  const chosen: string[] = [], done: string[] = [];
  const body = phoneModule("../src/features/consent/ConsentBody", {
    "lucide-react-native": new Proxy({}, { get: () => () => null }),
    "react-native": { View: "View", ActivityIndicator: "Spinner", Linking: { openURL: async () => {} }, StyleSheet: { hairlineWidth: 1 } },
    "@/features/face/tokens": { FACE_TOUCH: 44, useFaceRoles: () => ({}), useFaceType: () => ({ title: {}, label: {} }) },
    "@/state/aiChoice": { chooseAI: async (choice: string) => { if (fails) throw Error("full"); chosen.push(choice); } },
    "@/ui": { T: "T", Tap: "Tap", space: {} },
  });
  const view = await mount(el(body.ConsentButtons, { roles: {}, onDone: (choice: string) => done.push(choice) }));
  const buttons = () => view.root.root.findAllByType("Tap" as never);
  assert.deepEqual(buttons().map((b) => b.props.accessibilityLabel), ["Don’t allow", "Allow"]);
  const size = (b: { props: { style: Record<string, unknown> } }) => [b.props.style.flexGrow, b.props.style.flexBasis, b.props.style.minHeight];
  assert.deepEqual(size(buttons()[0] as never), size(buttons()[1] as never));
  await act(async () => buttons()[1].props.onPress());
  assert.equal(view.root.root.findAll((n) => n.props.accessibilityRole === "alert").length > 0, true);
  assert.deepEqual(done, []);
  fails = false;
  await act(async () => buttons()[0].props.onPress());
  assert.deepEqual([chosen, done], [["deny"], ["deny"]]);
  await view.unmount();
});
