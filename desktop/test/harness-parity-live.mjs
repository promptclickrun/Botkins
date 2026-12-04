import assert from "node:assert/strict";
import test from "node:test";
import { requireHarnessBinary, withRuntime } from "./fixtures/parity-runtime.mjs";
import { boundaryCases } from "./fixtures/parity-boundaries.mjs";

const harness = process.argv[2];
assert.ok(["copilot", "pi", "omp", "botkins"].includes(harness), "Specify one required lane: copilot, pi, omp or botkins");

// Inspect the declarations at the model endpoint, not the registry used to build them.
function offered(tools, name) {
  const matches = tools.filter((t) => t.name === name || t.name.endsWith("_" + name));
  assert.equal(matches.length, 1, `expected one model-visible declaration for ${name}, saw ${matches.length}`);
  const [tool] = matches;
  assert.ok(tool.description?.trim(), `missing description for ${tool.name}`);
  assert.equal(tool.parameters?.type, "object", `${tool.name} parameters`);
  return tool;
}

function result(messages) {
  const last = messages.findLast((m) => m.role === "tool");
  assert.ok(last, "the runtime must return a tool result to the model");
  return typeof last.content === "string" ? last.content : JSON.stringify(last.content);
}

test(`${harness}: required runtime binary is available`, async () => {
  const binary = await requireHarnessBinary(harness);
  assert.ok(binary, `missing runtime binary for ${harness}`);
});

test(`${harness}: discover and dispatch wiki and teammate tools, cold and prewarmed`, async () => {
  await withRuntime(harness, async ({ ws, chat, turn }) => {
    const provider = ws.providers.require(harness);
    const sessionId = chat.sessionId ?? chat.id;
    const live = () => harness === "copilot" ? provider.pool.get(sessionId)?.sdk : harness === "botkins" ? provider.live.get(sessionId)?.agentSession : provider.live.get(sessionId)?.rpc;
    for (const phase of ["cold", "warm"]) {
      let prewarmed;
      if (phase === "warm") {
        await provider.releaseSession(sessionId);
        await ws.prewarm(chat.id);
        prewarmed = live();
        assert.ok(prewarmed, "prewarm must establish a real session before sending");
      }
      const path = `notes/parity-${phase}.md`;
      ws.wiki.write(path, `# Test greenhouse\n\nThe seed tray label is ${phase}-copper-basil.\n`);
      let step = 0, helpers = 0;
      await turn(`Check the ${phase} greenhouse.`, ({ tools, messages }) => {
        if (JSON.stringify(messages.findLast((m) => m.role === "user")?.content).includes(`parity-helper-${phase}`)) {
          helpers++;
          offered(tools, "wiki_search");
          for (const forbidden of ["ask_teammate", "request_secure_input"]) {
            assert.ok(!tools.some((t) => t.name === forbidden || t.name.endsWith("_" + forbidden)), `helper unexpectedly offered ${forbidden}`);
          }
          return { text: `Scout counted ${phase} seedlings.` };
        }
        const search = offered(tools, "wiki_search");
        const read = offered(tools, "wiki_read");
        const ask = offered(tools, "ask_teammate");
        assert.equal(search.parameters.properties?.query?.type, "string");
        assert.ok(search.parameters.required?.includes("query"));
        assert.equal(read.parameters.properties?.path?.type, "string");
        assert.equal(ask.parameters.properties?.teammate?.type, "string");
        switch (++step) {
          case 1: return { name: search.name, arguments: { query: `${phase}-copper-basil` } };
          case 2:
            assert.ok(result(messages).includes(path), "wiki search did not discover the seeded page");
            return { name: read.name, arguments: { path } };
          case 3:
            assert.ok(result(messages).includes(`The seed tray label is ${phase}-copper-basil`), "wiki handler did not return the seeded content");
            return { name: read.name, arguments: { path: `notes/missing-${phase}.md` } };
          case 4:
            assert.match(result(messages), /no wiki page/i, "missing-page handler error was lost");
            return { name: ask.name, arguments: { teammate: "Scout", message: `parity-helper-${phase}` } };
          case 5:
            assert.ok(result(messages).includes(`Scout counted ${phase} seedlings.`), "delegation result was lost");
            return { text: `${phase} greenhouse complete` };
          default: assert.fail("unexpected extra request from the parent chat");
        }
      });
      assert.equal(step, 5, `${phase}: incomplete model/tool exchange`);
      assert.equal(helpers, 1, `${phase}: expected one real helper turn`);
      assert.equal(chat.messages.at(-1).text, `${phase} greenhouse complete`);
      if (prewarmed) assert.ok(live() === prewarmed, "warm turn replaced the prewarmed runtime session");
    }
  });
});

test(`${harness}: nested enum and const survive as typed schema on the wire`, async () => {
  await withRuntime(harness, async ({ turn }) => {
    let checked = false;
    await turn("Check the card schema.", ({ tools }) => {
      const card = offered(tools, "render_card");
      const items = card.parameters.properties?.blocks?.items;
      const badges = (items?.anyOf ?? items?.oneOf)?.find((variant) => {
        const tag = variant.properties?.type;
        return tag?.const === "badges" || tag?.enum?.includes("badges");
      });

      assert.ok(badges, "lost the nested badges variant");
      assert.equal(badges.properties.type.type, "string", "nested badges discriminator needs a type");
      const tone = badges.properties.items.items.properties.tone;
      assert.equal(tone.type, "string");
      assert.ok(tone.enum.includes("positive") && tone.enum.includes("negative"), "lost nested badge tone choices");
      checked = true;
      return { text: "checked" };
    });
    assert.ok(checked, "model request never received");
  });
});

for (const [name, run] of Object.entries(boundaryCases)) {
  test(`${harness}: ${name}`, () => run(harness));
}
