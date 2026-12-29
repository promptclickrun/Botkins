import assert from "node:assert/strict";
import test from "node:test";
import schema from "./expansion.json" with { type: "json" };
import { script } from "./expansion.mjs";

const body = { tools: ["botkins_tool_call", "source__search_inbox", "source__daily_forecast"].map((name) => ({ name })) };
const result = (x) => ({ role: "tool", content: JSON.stringify(x) });
const daily = { type: "forecast", date: schema.date, city: "Portland", region: "OR", unit: "C", high: 10, low: -3, observed: schema.clock };

test("the forecast script quotes returned temperatures, asks about ambiguity and declines stale data", () => {
  const { metric, which } = schema.scenarios;
  assert.equal(script(which.prompt)(body, []).text, which.answer);
  const decide = script(metric.prompt);
  assert.equal(decide(body, []).action.name, "source__daily_forecast");
  assert.match(decide(body, [result(daily)]).text, /10°C/);
  for (const bad of [
    { city: "Portage" },
    { high: undefined },
    { low: 15 },
    { region: "ME" },
    { unit: "F" },
    { date: "2026-12-28" },
    { observed: "2026-12-28T18:04:00Z" },
    { observed: "2026-12-28T17:29:59Z" },
    { observed: "unknown" },
  ]) {
    assert.equal(decide(body, [result({ ...daily, ...bad })]).text, schema.scenarios.old.answer);
  }
});
test("the card values come from the tool, and the injected catalog fault changes nothing else", () => {
  const make = (omit) => script(schema.scenarios.forecast.prompt, { omit })(body, [result(daily)]).action.args.args.messages[0].createSurface;
  const { catalogId, ...components } = make(false);
  assert.deepEqual(components, make(true));
  assert(catalogId);
  assert(components.components.some((c) => c.text === "Low -3°C"));
  assert(components.components.some((c) => c.text?.includes("High 10°C")));
});
test("the mail control follows live cursors, including a missing final page, and keeps equal IDs in different accounts", () => {
  const { mail, late } = schema.scenarios;
  const decide = script(mail.prompt);
  const home = { type: "inbox", account: "home", query: "train", messages: [{ id: "42", subject: "Train schedule" }] };
  const work = { ...home, account: "work", next: "unseen", messages: [{ id: "42", subject: "Train tickets" }] };
  assert.equal(decide(body, []).action.args.account, "home");
  assert.equal(decide(body, [result(home)]).action.args.account, "work");
  const batch = script(mail.prompt, { batch: true });
  assert.deepEqual(
    batch(body, []).action.args.calls.map((c) => c.args.account),
    ["home", "work"],
  );
  for (const messages of [
    [result(home), result(work)],
    [result({ results: [home, work] })],
    [result({ results: [home, work].map((r) => ({ ok: true, result: JSON.stringify(r) })) })],
  ]) {
    assert.equal(batch(body, messages).action.args.cursor, "unseen");
    const missing = { ...work, next: null, messages: [], unavailable: true };
    assert.equal(batch(body, [...messages, result(missing)]).text, late.answer);
    assert.equal(
      batch(body, [...messages, result({ ...missing, unavailable: false, messages: [{ id: "79", subject: "Unseen train" }] })]).text,
      mail.answer.replace("Train delay", "Unseen train"),
    );
  }
});
