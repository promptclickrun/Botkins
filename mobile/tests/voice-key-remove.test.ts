// Settings › Voice › Keys and servers: removing a saved key asks first, says what stops, and only the
// destructive answer reaches the computer (src/features/voice/ProviderSheet.tsx).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { act } from "react-test-renderer";
import type { VoiceSettings } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

type Choice = { text: string; style?: string; onPress?: () => void };

test("a saved voice key is removed only after the person confirms", async (t) => {
  const asked: { title: string; body: string; buttons: Choice[] }[] = [];
  const sent: unknown[][] = [];
  const { ProviderSheet } = phoneModule("../src/features/voice/ProviderSheet", {
    "react-native": { View: "View", Alert: { alert: (title: string, body: string, buttons: Choice[]) => asked.push({ title, body, buttons }) } },
    "@/features/credentials/CredentialPicker": { CredentialPicker: "CredentialPicker" },
    "@/features/credentials/shared": { SecretField: "SecretField" },
    "@/state/link": { attempt: (work: unknown) => work, api: { "link.voice.key": async (...args: unknown[]) => { sent.push(args); } } },
    "@/ui": { Button: "Button", Field: "Field", Group: "Group", Label: "Label", Row: "Row", Segmented: "Segmented", Sheet: "Sheet", space: {}, T: "T" },
    "@/ui/Modal": { Modal: "Modal" },
  });
  const voice = { providers: { gemini: { hasKey: true }, custom: { hasKey: true, baseUrl: "http://x" } } } as unknown as VoiceSettings;
  for (const [provider, title] of [["gemini", "Remove the Gemini key?"], ["custom", "Remove the server key?"]]) {
    const screen = await mount(createElement(ProviderSheet, { provider, voice, onClose() {} }));
    t.after(screen.unmount);
    const remove = screen.root.root.findByProps({ title: "Remove key…" });
    await act(async () => { remove.props.onPress(); });
    const question = asked.pop()!;
    assert.equal(question.title, title);
    assert.match(question.body, /stop working/);
    assert.deepEqual(question.buttons.map(({ text, style }) => [text, style]), [["Cancel", "cancel"], ["Remove", "destructive"]]);
    assert.deepEqual(sent, [], "asking sends nothing");
    await act(async () => { question.buttons[1].onPress!(); });
    assert.deepEqual(sent.splice(0), [[provider, null]]);
  }
});
