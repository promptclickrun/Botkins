import test from "node:test";
import assert from "node:assert/strict";
import { toolLine } from "../src/shared/chatActivity.ts";

const step = { name: "web_search", started: 30, status: "Running", input: JSON.stringify({ query: "pizza", domains: ["example.com", "www.example.com", "local.news"] }) };
test("only actual distinct sites count and no URL or path is sent for a logo", () => {
  assert.deepEqual(toolLine(step, ""), { label: "Searching 2 websites", marks: ["example.com", "local.news"], icon: "web" });
  assert.deepEqual(toolLine({ ...step, name: "web_fetch", input: '{"url":"https://www.example.org/path?q=abc"}' }, "").marks, ["example.org"]);
  assert.deepEqual(toolLine({ ...step, input: '{"url":"https://foo:bar@private.net/"}' }, "").marks, []);
});
test("light steps and MCP names still have readable one liners", () => {
  assert.equal(toolLine({ ...step, input: undefined, label: "pizza" }, "").label, "Searching the web for pizza");
  const image = toolLine({ ...step, name: "photos__image_search", input: '{"query":"late\\nnight"}' }, "");
  assert.deepEqual(image, { label: "Searching images for late night", marks: ["photos"], icon: "images" });
  assert.equal(toolLine({ ...step, name: "bash", input: '{"command":"npm run lint"}' }, "").label, "Running npm run lint");
  assert.equal(toolLine({ ...step, name: "bash", input: '{"command":"npm test --verbose"}' }, "").label, "Running a command");
  assert.equal(toolLine({ ...step, name: "bash", input: '{"command":"echo 42"}' }, "echo 42").label, "Running a command");
  assert.equal(toolLine({ ...step, name: "bash", input: '{"description":"Checking the tests"}' }, "echo 42").label, "Checking the tests");
  assert.equal(toolLine({ ...step, input: undefined, name: "read" }, "Read README.md").label, "Read README.md");
});
