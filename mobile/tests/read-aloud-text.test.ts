// What Read aloud says for a bot's message (src/features/chat/readAloudText.ts): a card-only reply
// says its cards' words, and a reply with words of its own adds its approval cards, never other cards.
import assert from "node:assert/strict";
import test from "node:test";
import type { A2uiSurface, Message } from "../src/link/types";
import { approvalCardLines, readAloudText } from "../src/features/chat/readAloudText";
import { speakable } from "../src/features/voice/speakable";

const CATALOG = "https://botkins.app/a2ui/catalog/v1.json";
const surface = (components: Record<string, unknown>[], dataModel: Record<string, unknown> = {}): A2uiSurface =>
  ({ surfaceId: "s" + components.length, version: "1.0", catalogId: CATALOG, components, dataModel }) as unknown as A2uiSurface;
const approval = (more: Record<string, unknown> = {}) => ({ id: "appr", component: "ApprovalCard", title: "Ship relay v2", summary: "Deploy relay v2 to prod. Rolls back automatically on 5xx spike.", ...more });
const message = (more: Partial<Message>): Message => ({ role: "assistant", text: "", ...more }) as Message;

test("a card-only reply reads the card words the computer gave it, summary included", () => {
  const text = "Relay deploy\nNeeds your OK\nShip relay v2 — Deploy relay v2 to prod. Rolls back automatically on 5xx spike.";
  const spoken = readAloudText(message({ text, textFromCards: true, a2uiSurfaces: [surface([approval()])] }));
  assert.equal(spoken, text, "not read twice");
  assert.match(speakable(spoken), /Deploy relay v2 to prod\. Rolls back automatically on 5xx spike\./);
});

test("a reply with words of its own adds its approval cards after them", () => {
  const spoken = readAloudText(message({ text: "Ready to ship.", a2uiSurfaces: [surface([{ id: "root", component: "Card", child: "appr" }, approval()])] }));
  assert.equal(spoken, "Ready to ship.\n\nApproval: Ship relay v2. Deploy relay v2 to prod. Rolls back automatically on 5xx spike.");
});

test("other cards stay quiet", () => {
  const status = surface([{ id: "root", component: "Text", text: "All green" }, { id: "m", component: "Metric", label: "CI", value: "passing" }]);
  assert.equal(readAloudText(message({ text: "Done.", a2uiSurfaces: [status] })), "Done.");
});

test("bound titles and summaries, a missing summary, and deleted surfaces", () => {
  const bound = surface([approval({ title: { "@path": "/t" }, summary: { "@path": "/s" } })], { t: "Merge PR 42", s: "CI is green" });
  assert.deepEqual(approvalCardLines([bound]), ["Approval: Merge PR 42. CI is green."]);
  assert.deepEqual(approvalCardLines([surface([approval({ summary: undefined })])]), ["Approval: Ship relay v2."]);
  const gone = { ...surface([approval()]), deleted: true } as A2uiSurface;
  assert.deepEqual(approvalCardLines([gone]), []);
  assert.equal(readAloudText(message({ text: "", a2uiSurfaces: [gone] })), "");
});

test("a reply with only an approval card and no text still has something to read", () => {
  assert.equal(readAloudText(message({ text: "", a2uiSurfaces: [surface([approval({ summary: "" })])] })), "Approval: Ship relay v2.");
});
