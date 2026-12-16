import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { mount, phoneModule } from "./render-phone";

for (const platform of ["ios", "android"] as const) {
  test(`${platform}: live model drafts are local, preserve case and clear with an empty string`, async () => {
    const patches: unknown[] = [];
    let host = "first";
    let synced = true;
    const state = () => ({ synced });
    const { liveModelRow } = phoneModule("../src/features/voice/settings/LiveModelField.tsx", {
      "@/ui": { Field: "Field", space: { md: 12, lg: 16 } },
      "../phone/hooks": { useHost: () => ({ id: host }) },
      "../state": { resolveVoiceHost: () => host },
      "@/state/store": { useApp: Object.assign((select: (s: ReturnType<typeof state>) => boolean) => select(state()), { getState: state }) },
      "@/state/link": {
        api: { "link.voice.set": async (patch: unknown) => patches.push(patch) },
        attempt: (work: Promise<unknown>) => work.catch(() => undefined),
      },
    }, platform);
    for (const provider of [null, "elevenlabs", "codex"]) assert.equal(liveModelRow({ provider }), null);
    const render = (props = {}) => liveModelRow({ provider: "azure", model: "old", ...props });
    const { root, unmount } = await mount(render());
    const field = () => root.root.findByType("Field" as any).props;
    const end = (text: string) => act(async () => field().onEndEditing({ nativeEvent: { text } }));
    try {
      assert.equal(field().label, "Deployment name");
      assert.equal(field().submitBehavior, "blurAndSubmit");
      assert.equal(field().autoCapitalize, "none");
      assert.equal(field().autoCorrect, false);
      await act(async () => field().onChangeText("Voice-Prod.1"));
      await act(async () => root.update(render({ example: "new-hint" })));
      assert.equal(field().value, "Voice-Prod.1");
      assert.deepEqual(patches, []);
      await end("Voice-Prod.1");
      await act(async () => root.update(render({ model: "Voice-Prod.1" })));
      await end("Voice-Prod.1");
      await end("");
      assert.deepEqual(patches, [{ live: { model: "Voice-Prod.1" } }, { live: { model: "" } }]);
      await act(async () => root.update(render({ provider: "openai" })));
      assert.equal(field().label, "Model");
      assert.match(field().hint, /blank for the default/);
      await act(async () => field().onChangeText("unsaved"));
      const late = field().onEndEditing;
      host = "second";
      await act(async () => root.update(render({ provider: "openai" })));
      await act(async () => late({ nativeEvent: { text: "unsaved" } }));
      assert.equal(field().value, "old");
      synced = false;
      await act(async () => root.update(render({ provider: "openai" })));
      assert.equal(field().editable, false);
      await end("stale");
      synced = true;
      await act(async () => root.update(render({ provider: "gemini", model: "bot-model", placeholder: "Same as Settings", onSave: async () => { throw new Error("Offline"); } })));
      await end("wrong");
      assert.equal(field().value, "bot-model");
      assert.equal(field().placeholder, "Same as Settings");
      assert.match(field().hint, /blank to use Settings/);
      assert.equal(patches.length, 2);
    } finally {
      await unmount();
    }
  });
}
