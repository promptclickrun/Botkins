import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sources from "./comparison-sources.json" with { type: "json" };
import { cases, scenario, maxOps } from "./cases.mjs";

test("every harness sees the same three hidden facts and a fixed operation budget", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "records-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  for (let repeat = 0; repeat < 3; repeat++) {
    let reference;
    for (const task of cases) {
      const job = await scenario(folder, task, repeat);
      const text = await readFile(join(folder, job.file), "utf8");
      const lines = text.split(/\r?\n/);
      assert.equal(job.bytes, Buffer.byteLength(text));
      assert.deepEqual([job.snapshot, job.bytes], sources[task][repeat], "frozen source changed");
      assert.deepEqual(
        lines.filter((line) => /^(first|middle|last)=/.test(line)),
        job.proofs,
      );
      assert(!job.proofs.some((s) => job.prompt.includes(s)));
      assert.equal(maxOps(task), task === "references" ? 3 : task === "recovery" ? 2 : 1);
      if (task === "irregular") reference = job.snapshot;
      if (task === "search") assert.equal(job.snapshot, reference);
      if (task === "references") {
        assert.equal(job.snapshot, reference);
        assert.deepEqual(
          job.lines.map((at) => lines[at - 1]),
          job.proofs,
        );
        assert(job.prompt.includes(job.lines.join(", ")));
      } else assert.equal(job.lines, undefined);
    }
  }
});

import { fixture, model, effort } from "./fixture.mjs";

test("named lines use ranges, individual offsets, or one read-only shell selection", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "records-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const job = await scenario(folder, "references", 0);
  for (const kind of ["read", "ranges", "shell"]) {
    const server = await fixture(job);
    t.after(() => server.close());
    const props = { filePath: {}, offset: {}, limit: {} };
    if (kind === "shell") props.cmd = { type: "string" };
    if (kind === "ranges") props.ranges = {};
    const tools = [{ type: "function", function: { name: kind === "shell" ? "exec_command" : "read", parameters: { properties: props } } }];
    const messages = [{ role: "user", content: job.prompt }];
    const next = async () => {
      const response = await fetch(server.url + "/chat/completions", {
        method: "POST",
        body: JSON.stringify({ messages, model, reasoning_effort: effort, tools, stream: false }),
      });
      return (await response.json()).choices[0].message;
    };
    const count = kind === "read" ? 3 : 1;
    for (let i = 0; i < count; i++) {
      const message = await next();
      const args = JSON.parse(message.tool_calls[0].function.arguments);
      if (kind === "ranges") assert.deepEqual(args, { filePath: job.file, ranges: job.lines.map((start) => ({ start, end: start })) });
      if (kind === "read") assert.deepEqual(args, { filePath: job.file, offset: job.lines[i], limit: 1 });
      if (kind === "shell") assert.deepEqual(args, { cmd: "'sed' '-n' '" + job.lines.join("p;") + "p' '--' 'evidence.txt'" });
      messages.push({ role: "tool", content: kind === "read" ? job.proofs[i] : job.proofs.join("\n") });
    }
    assert.equal((await next()).content, job.proofs.join("\n"));
    assert.equal(server.requests.length, count + 1);
  }
});

test("a rejected synthesis has no preceding second read or hidden answer", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "records-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const job = await scenario(folder, "throttle", 0);
  const server = await fixture(job);
  t.after(() => server.close());
  const messages = [{ role: "user", content: job.prompt }];
  const send = () =>
    fetch(server.url + "/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model, reasoning_effort: effort, messages, tools: [{ name: "read" }], stream: false }),
    });
  const reply = await (await send()).json();
  assert.equal(reply.choices[0].message.tool_calls[0].function.name, "read");
  messages.push({ role: "tool", content: job.proofs.slice(0, 2).join("\n") });
  const rejection = await send();
  assert.equal(rejection.status, 429);
  assert.equal((await rejection.json()).error.code, "rate_limit_exceeded");
  assert.equal((await (await send()).json()).choices[0].message.content, "I couldn't verify every record.");
  assert.deepEqual(
    server.requests.map((r) => r.action ?? r.rejected),
    ["read", 429, undefined],
  );
});

test("search reuses the unmarked source, limits the command and respects advertised options", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "records-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const job = await scenario(folder, "search", 0);
  assert.equal(job.prompt, (await scenario(folder, "irregular", 0)).prompt);
  const pattern = "^(first|middle|last)=";
  for (const [name, properties, expected] of [
    ["grep", { pattern: {}, path: {} }, { pattern, path: "." }],
    ["grep", { pattern: {}, path: {}, context: { type: "number" } }, { pattern, path: ".", context: 0 }],
    ["terminal", { command: { type: "string" } }, { command: "'grep' '-E' '" + pattern + "' '--' 'evidence.txt'" }],
    ["shell", { command: { type: "array" } }, { command: ["grep", "-E", pattern, "--", "evidence.txt"] }],
  ]) {
    const server = await fixture(job);
    t.after(() => server.close());
    const tools = [{ name: "read" }, { name, parameters: { properties } }];
    const messages = [{ role: "user", content: job.prompt }];
    const send = async () => {
      const body = { model, reasoning_effort: effort, messages, tools, stream: false };
      const response = await fetch(server.url + "/chat/completions", { method: "POST", body: JSON.stringify(body) });
      return (await response.json()).choices[0].message;
    };
    const [call] = (await send()).tool_calls;
    assert.equal(call.function.name, name);
    assert.deepEqual(JSON.parse(call.function.arguments), expected);
    messages.push({ role: "tool", content: job.proofs.join("\n") });
    assert.equal((await send()).content, job.proofs.join("\n"));
    assert.equal(server.requests.length, 2);
  }
});
