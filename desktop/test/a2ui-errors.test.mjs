// render_ui must be usable by any model, so a rejected call has to say everything that is wrong
// and how to fix it in one answer, and the tool description has to name every real field.
import test from "node:test";
import assert from "node:assert/strict";
import {
  A2UI_BASIC_COMPONENTS,
  A2UI_BOTKINS_CATALOG_ID,
  A2UI_BOTKINS_COMPONENTS,
  A2UI_COMPONENT_FIELDS,
  A2UI_COMPONENT_PROPS,
  A2uiValidationError,
  applyA2uiMessages,
  validateA2uiMessages,
} from "../desktop/link/a2ui.mjs";
import { a2uiTools } from "../desktop/a2ui-host.mjs";

const rejection = (fn) => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected the call to be rejected");
};

test("the schedule card Gordie sent comes back with all five problems and their fixes in one error", () => {
  const err = rejection(() =>
    applyA2uiMessages([], [
      {
        version: "1.0",
        createSurface: {
          surfaceId: "tomorrow",
          catalogId: A2UI_BOTKINS_CATALOG_ID,
          theme: { primaryColor: "#7c3aed" },
          components: [
            { id: "root", type: "Column", children: ["strip"] },
            { id: "title", component: "Text", text: "Tomorrow" },
            { id: "strip", component: "ScheduleStrip", emptyText: "Nothing scheduled", items: "9:00 Standup" },
          ],
        },
      },
      { version: "1.0", updateDataModel: { surfaceId: "tomorrow", op: "replace", path: "/events", value: [] } },
    ]),
  );
  assert.ok(err instanceof A2uiValidationError);
  assert.equal(err.problems.length, 5);
  assert.match(err.message, /^5 problems\. Fix all of them/);
  const [theme, type, unknown, items, op] = err.problems;
  assert.match(theme, /messages\[0\] .*must not include "theme"\. Remove it/);
  assert.match(type, /components\[0\]\.component .*Rename "type" to "component": \{"id": "root", "component": "Column"/);
  assert.match(unknown, /components\[2\] \(ScheduleStrip\) has unknown property "emptyText"\. ScheduleStrip fields: items: \[\{id, time, title/);
  assert.match(items, /components\[2\]\.items must be an array, or a binding like \{"@path": "\/items"\}, not a string\./);
  assert.match(op, /messages\[1\] .*not JSON Patch: drop "op"/);
});

test("a Botkins component on a surface without the Botkins catalog says which catalogId to set", () => {
  const err = rejection(() =>
    validateA2uiMessages([
      { version: "1.0", createSurface: { surfaceId: "s", components: [{ id: "root", component: "Checklist", items: [] }] } },
    ]),
  );
  assert.match(err.message, new RegExp(`Set "catalogId": "${A2UI_BOTKINS_CATALOG_ID.replaceAll(".", "\\.")}" on createSurface`));
  assert.match(err.message, /Checklist fields: items: \[\{id, label, done\?/);
});

test("every broken link in a surface tree is reported together", () => {
  const err = rejection(() =>
    applyA2uiMessages([], [
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s",
          components: [{ id: "root", component: "Column", children: ["a", "b"] }],
        },
      },
    ]),
  );
  assert.equal(err.problems.length, 2);
  assert.match(err.problems[0], /missing children "a"\. Add a component with "id": "a"/);
  assert.match(err.problems[1], /missing children "b"/);
});

test("the field table names exactly the properties the validator accepts, and render_ui carries it", () => {
  // Unknown properties are rejected, so every listed top-level field must be accepted and every
  // accepted one listed; otherwise the description would teach a field that fails or hide one that works.
  const common = new Set(["id", "component", "@catalogId", "@accessibility", "@metadata", "weight"]);
  const topLevelNames = (fields) => {
    let depth = 0;
    let part = "";
    const parts = [];
    for (const ch of fields) {
      if ("[{(".includes(ch)) depth++;
      if ("]})".includes(ch)) depth--;
      if (ch === "," && depth === 0) {
        parts.push(part);
        part = "";
      } else part += ch;
    }
    parts.push(part);
    // "a: x (or b: y with c: z)" names a, b and c.
    return parts.flatMap((p) => [...p.matchAll(/(?:^|\(or |with )\s*([@\w]+)\??(?=:|$|\s|\))/g)].map((m) => m[1]));
  };
  const tools = a2uiTools({ state: { bots: [], chats: [], runs: [] } }, { id: "b" }, { id: "c", messages: [] }, { a2uiSurfaces: [] }, null);
  const description = tools.find((t) => t.name === "render_ui").description;
  assert.match(description, /UAX #31.*item_1/);

  for (const type of [...A2UI_BASIC_COMPONENTS, ...A2UI_BOTKINS_COMPONENTS]) {
    assert.ok(Object.hasOwn(A2UI_COMPONENT_FIELDS, type), `${type} has no entry in A2UI_COMPONENT_FIELDS`);
    assert.ok(description.includes(`- ${type}: `), `render_ui description does not list ${type}`);
    const listed = topLevelNames(A2UI_COMPONENT_FIELDS[type]).sort();
    const accepted = [...A2UI_COMPONENT_PROPS[type]].filter((name) => !common.has(name)).sort();
    assert.deepEqual(listed, accepted, `${type}: A2UI_COMPONENT_FIELDS and the validator disagree`);
  }
});

test("every bad field of one component is reported, and a broken component never passes", () => {
  const err = rejection(() =>
    validateA2uiMessages([
      { version: "1.0", createSurface: { surfaceId: "s", components: [{ id: "root", component: "TextField", label: 5, value: true, variant: "huge" }] } },
    ]),
  );
  assert.equal(err.problems.length, 3);
  assert.match(err.problems[0], /\.label must be a string/);
  assert.match(err.problems[1], /\.value must be a string/);
  assert.match(err.problems[2], /invalid variant "huge"/);
  // A check the stand-in cannot satisfy is said once, not repeated.
  const pair = rejection(() =>
    validateA2uiMessages([{ version: "1.0", createSurface: { surfaceId: "s", components: [{ id: "root", component: "Slider", min: 5, max: 2, value: 1 }] } }]),
  );
  assert.equal(pair.problems.length, 1);
});

test("envelope problems and component problems come back together", () => {
  const err = rejection(() =>
    validateA2uiMessages([
      { version: "1.0", createSurface: { surfaceId: "s", theme: {}, catalogId: 7, sendDataModel: "yes", components: [{ id: "root", component: "Text" }] } },
    ]),
  );
  assert.equal(err.problems.length, 4);
  assert.match(err.problems[1], /catalogId must be a string/);
  assert.match(err.problems[2], /sendDataModel must be true or false/);
  assert.match(err.problems[3], /\(Text\) requires "text"/);
});

test("a huge broken payload gets a short answer that states each field list once", () => {
  const components = [{ id: "root", component: "Column", children: ["c0"] }];
  for (let i = 0; i < 140; i++) components.push({ id: `c${i}`, component: "ScheduleStrip", items: "x", emptyText: "y".repeat(300) });
  const err = rejection(() =>
    validateA2uiMessages([{ version: "1.0", createSurface: { surfaceId: "s", catalogId: A2UI_BOTKINS_CATALOG_ID, components } }]),
  );
  assert.equal(err.problems.length, 280);
  assert.ok(err.message.length < 8000, `error is ${err.message.length} chars`);
  assert.equal(err.message.match(/ScheduleStrip fields: items/g)?.length, 1);
  assert.match(err.message, /…and 240 more/);
});
