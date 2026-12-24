import { load, write } from "../lib.mjs";

const { capImages, createImageCapState, IMAGE_LEFT_OUT } = await load("providers/shared/images.mjs");
const { sessionIdFor } = await load("harness/claude.mjs");

// capImages on tool results (the only messages the gateway builds): which images are left out, round after round.
const lists = (shape) => shape.map((images, n) => ({ key: "k" + n, images }));
const toMessages = (shape) => shape.map((images, n) => ({ role: "toolResult", toolCallId: "k" + n, content: images.map((image) => (image ? { type: "image" } : { type: "text", text: "t" })) }));
const shapes = [
  [], [[]], [[false]], [[true]], [[true, false, true]], Array.from({ length: 8 }, () => [true]), Array.from({ length: 9 }, () => [true]), Array.from({ length: 12 }, () => [true]), [[true, true, true, true, true], [true, true, true, true, true]],
  [[true, false, true, false, true, true, true], [false, true, true, true], [true]], Array.from({ length: 14 }, (_, n) => [n % 2 === 0, true]), [[true, true, true, true, true, true, true, true, true, true, true, true]],
];
const rounds = [];
for (const shape of shapes) {
  for (const [max, keep] of [[8, 4], [4, 2], [0, 0], [3, 10]]) {
    for (const stateful of [false, true]) {
      const state = stateful ? createImageCapState() : null;
      const steps = [];
      // The same conversation, then with one more image list each time.
      for (let extra = 0; extra < (stateful ? 3 : 1); extra++) {
        const grown = [...shape, ...Array.from({ length: extra * 3 }, () => [true])];
        const messages = toMessages(grown);
        const out = capImages(messages, max, { keep, state });
        const left = [];
        if (out) out.forEach((message, i) => message.content.forEach((part, j) => { if (part.text === IMAGE_LEFT_OUT) left.push([i, j]); }));
        steps.push({ lists: grown, left: out ? left : null, evicted: state ? [...state.evicted] : null });
      }
      rounds.push({ max, keep, stateful, steps: steps.map((step, n) => (n === 0 ? step : { ...step, lists: undefined, grow: n * 3 })) });
    }
  }
}
write("misc-cap-images", rounds.map((round) => ({ ...round, steps: round.steps.map((step) => ({ ...step, lists: step.lists ? step.lists.map((images) => images.map((image) => (image ? 1 : 0)).join("")) : undefined })) })));

const ids = [["", null], ["sys", null], ["sys", { role: "user", content: "hi" }], ["sys", { role: "user", content: "hi" }], ["sys2", { role: "user", content: "hi" }], ["é", undefined], ["a\"b", { x: 1 }], [null, null]];
write("misc-session-id", ids.map(([system, first]) => ({ system, first: first === undefined ? { undefined: true } : first, o: sessionIdFor(system, first) })));
