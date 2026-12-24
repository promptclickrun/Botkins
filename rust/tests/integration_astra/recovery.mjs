// Pausable model responses for the real workspace driver. The prefix lets one chat wait
// inside a model stream while the driver sends messages to the others or stops a process.
import assert from "node:assert/strict";
import { MODEL } from "./bench/fixture.mjs";

export const line = tag => "Scenario [" + tag + "].";
const answer = tag => "Received " + tag + ".";
const command = "printf 'bk-lease-%s' ready && /bin/sleep 2";
const tagOf = message => [...JSON.stringify(message?.content ?? "").matchAll(/Scenario \[([a-z0-9-]+)\]/g)].at(-1)?.[1];

const content = row => typeof row.content === "string" ? row.content : row.content.map(part => part.text ?? "").join("");

export function scenario(path, completed) {
  const calls = new Map();
  const seen = tag => calls.get(tag) ?? [];
  const held = new Set(["slow", "steer", "queue", "harness-crash", "workspace-crash", "restart"]);
  function handle(body, response) {
    const tag = tagOf(body.messages.findLast(row => row.role === "user"));
    if (process.env.BK_TRACE) console.error("synthetic request",tag, body.messages.map(m=>m.role+":"+(tagOf(m)??"")).join(","));
    if (!tag) return false;
    assert.ok(/^(voice-digest|lease|slow|fast|steer|added|queue|waiting-\d+|withdraw|double-crash|tool-crash|harness-crash|workspace-crash|restart|after-[a-z-]+)$/.test(tag));
    const requests = seen(tag);
    assert.ok(requests.length < 3 && calls.size < 60);
    const chunk = (delta, finish = null) => response.write("data: " + JSON.stringify({
      model: MODEL, id: "turn-" + tag, object: "chat.completion.chunk", created: 1,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish && { usage: { prompt_tokens: 48, completion_tokens: 4, total_tokens: 52 } }),
    }) + "\n\n");
    const end = reason => {
      chunk({}, reason);
      response.end("data: [DONE]\n\n");
    };
    const users = body.messages.filter(row => row.role === "user").map(content);
    const last = users.at(-1);
    const retry = "Continue the unfinished reply";
    // team-turn.mjs identifies a named owner ahead of both prompts. Accept
    // that exact same line only, never arbitrary text before a recovery.
    const originalUser = users.find(text => text.includes(line(tag)) && !text.includes(retry));
    const speaker = /^\[Botkins: you are talking with [^\n]+ \(person id owner\)\.\]\n/.exec(originalUser ?? "")?.[0] ?? "";
    const request = {
      closed: false,
      originalCount: users.filter(text => text.includes(line(tag)) && !text.includes(retry)).length,
      wrapped: last.startsWith(retry) || last.startsWith(speaker + retry),
      retryOffset: last.indexOf(retry),
      ownerPrefix: /^\[Botkins: you are talking with [^\n]+ \(person id owner\)\.\]\nContinue the unfinished reply/.test(last),
      original: last.includes("The original request follows.") && last.includes(line(tag)),
      draft: last.includes("Earlier partial reply:\nReceived"),
      recorded: /Recorded tool activity:\nDone: [^\n]*(read|completed\.txt)/i.test(last),
      receipts: body.messages.filter(m => m.role === "tool" && m.tool_call_id === "call_completed" && content(m).includes(completed.contents)).length,
      queued: users.flatMap(text => [...text.matchAll(/Scenario \[(waiting-\d+)\]/g)].map(m => m[1])),
      tags: body.messages.filter(row => row.role === "user").map(tagOf).filter(Boolean),
      complete() {
        assert.ok(!response.writableEnded && !response.destroyed);
        chunk({ content: tag + "." });
        end("stop");
      },
    };
    requests.push(request);
    calls.set(tag, requests);
    response.on("close", () => { request.closed = true; });
    response.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
    if (tag === "voice-digest") {
      assert.equal(requests.length, 1);
      assert.ok(last.includes("Compile a compact spoken-context brief"));
      assert.ok(last.includes("woodland trail"));
      chunk({ role: "assistant", content: [
        "## Bot", "Robin keeps the trail notebook.", "## Person", "Jess likes taking short walks.",
        "## Active Projects", "- Map the woodland trail.", "## Preferences & Communication", "- Keep answers brief.",
        "## Standing Rules & Hard Silences", "- Leave the evening quiet.", "## Recurring Commitments", "- Walk on Saturdays.",
      ].join("\n") });
      end("stop");
      return true;
    }
    if (tag === "lease") {
      if (requests.length === 1) {
        const shell = body.tools.find(tool => tool.function.name === "shell")?.function;
        assert.ok(shell?.parameters?.properties?.command, "No native shell command");
        chunk({ role:"assistant", tool_calls:[{index:0, id:"call_lease", type:"function",
          function:{name:shell.name, arguments:JSON.stringify({command,description:"Measure the local command lease"})}}] });
        end("tool_calls");
        return true;
      }
      request.receipt = body.messages.some(m => m.role === "tool" && m.tool_call_id === "call_lease" && content(m).includes("bk-lease-ready"));
    }
    if (tag === "withdraw" || (tag === "tool-crash" && requests.length === 1)) {
      const properties = body.tools.find(tool => tool.function.name === "read")?.function.parameters.properties;
      const key = ["path","filePath"].find(name => properties?.[name]?.type === "string");
      assert.ok(key, "native read is missing");
      chunk({ role:"assistant", tool_calls:[{
        index:0, id:tag === "withdraw" ? "call_withdraw" : "call_completed", type:"function",
        function:{name:"read", arguments:JSON.stringify({[key]:tag === "withdraw" ? path : completed.path})},
      }] });
      end("tool_calls");
    } else {
      chunk({ role: "assistant", content: "Received " });
      if (tag !== "double-crash" && !(tag === "tool-crash" && requests.length === 2) &&
        (requests.length !== 1 || !held.has(tag))) request.complete();
    }
    return true;
  }
  return { handle, seen, completedPath: completed.path };
}

export async function recovery(host, script, openChat, until) {
  const { call, view } = host;
  const send = (chat, tag, delivery) => call("send", chat, line(tag), delivery ? { delivery } : {});
  const waitFor = async (chat, tag, probe, last = 12) => until(tag, async () => {
    const snapshot = await view(chat, last);
    return probe(snapshot) ? snapshot : false;
  }).catch(async error => {
    const s = await view(chat);
    console.error("Observed", tag, s.run?.status, s.messages.map(m => [m.role, tagOf({ content:m.text }),
      m.role === "assistant" ? m.text?.match(/Received\s*[a-z-]*\.?/g) : null]), "queue", s.queued?.[chat]?.length);
    throw error;
  });
  const elapsed = tag => script.seen(tag).length;
  const started = async (chat, tag) => {
    await send(chat, tag);
    const shown = await waitFor(chat, tag + " partial text",
      s => s.run && elapsed(tag) === 1 && s.streams?.[chat]?.trim() === "Received");
    return { request:script.seen(tag)[0], run:shown.run.id };
  };
  const idle = async (chat, tag) => waitFor(chat, tag + " answer",
    s => !s.run && s.messages.some(m => m.role === "assistant" && m.text?.endsWith(answer(tag))));
  const finished = async (chat, tag) => {
    const s = await idle(chat, tag);
    assert.equal(s.messages.filter(m => m.role === "assistant" && m.text?.endsWith(answer(tag))).length, 1);
    assert.equal(s.messages.filter(m => m.role === "user" && m.text === line(tag)).length, 1);
    return s;
  };
  const one = await openChat("One");
  const two = await openChat("Two");
  const slow = await started(one, "slow");
  await send(two, "fast");
  await finished(two, "fast");
  assert.equal((await view(one)).run.id, slow.run);
  assert.deepEqual(script.seen("fast")[0].tags, ["fast"]);
  slow.request.complete();
  await finished(one, "slow");
  assert.equal((await view(one, 0)).messages.length, 0);
  assert.equal((await view(one, 1)).messages.length, 1);
  console.log("Passed cross-chat progress and bounded transcript tail");

  const leased = await openChat("Command");
  await send(leased, "lease");
  let approved = false;
  const job = await until("the live command lease", async () => {
    const s = await view(leased);
    const ask = s.requests?.find(r => r.chatId === leased);
    if (ask && !approved) {
      assert.equal(ask.kind, "permission");
      assert.ok(!ask.group && ask.id && ask.label === "Shell command");
      assert.ok([command,command.replace(" && ", "\n")].includes(ask.preview), "Expected the fixed fixture command");
      approved = true;
      await call("respond", ask.id, {action:"approve"});
    }
    const row = (await call("hostResources")).jobs.find(j => !j.ended);
    if (!row && !s.run && elapsed("lease")) throw new Error("The command ended without a visible lease");
    return row;
  });
  assert.ok(job.run && job.tool && !("token" in job));
  await finished(leased, "lease");
  assert.equal(elapsed("lease"), 2);
  assert.ok(script.seen("lease")[1].receipt);
  await until("closed command lease", async () => (await call("hostResources")).jobs.some(j => j.id === job.id && j.ended));
  console.log("Passed one supervised command, its receipt and lease cleanup");

  await send(two, "withdraw");
  const shown = await waitFor(two, "read approval", s => s.requests?.some(r => r.chatId === two));
  const ask = shown.requests.find(r => r.chatId === two);
  assert.equal(ask.kind, "permission");
  await call("stop", two);
  await waitFor(two, "withdrawn card", s => !s.run && !s.requests?.some(r => r.chatId === two));
  assert.equal(elapsed("withdraw"), 1);
  console.log("Passed stop during pending tool approval");

  const active = await started(one, "steer");
  await send(one, "added", "steer");
  const steered = await waitFor(one, "message added to active reply", s => s.messages.some(m => m.text === line("added")));
  assert.equal(steered.messages.find(m => m.text === line("added")).steeredRunId, active.run);
  if (process.env.BK_TRACE) console.error("admitted",active.request.closed,elapsed("added"),steered.run?.status);
  if (!active.request.closed && !elapsed("added")) active.request.complete();
  await finished(one, "added");
  console.log("Passed steering into a live turn");

  const queue = await started(one, "queue");
  const waiting = Array.from({length:20}, (_, i) => "waiting-" + (i+1));
  for (const tag of waiting) await send(one, tag, "queue");
  assert.deepEqual((await view(one)).queued[one].map(m => m.text), waiting.map(line));
  await assert.rejects(send(one, "waiting-21", "queue"), /20 messages/);
  queue.request.complete();
  const drained = await waitFor(one, "twenty queued messages", s => !s.run && !s.queued?.[one] &&
    s.messages.some(m => m.text === line("waiting-20")), 100);
  assert.deepEqual(drained.messages.filter(m => m.role === "user" && m.text.startsWith("Scenario [waiting-")).map(m => m.text), waiting.map(line));
  assert.ok(drained.messages.at(-1).role === "assistant");
  assert.deepEqual(script.seen("waiting-20").at(-1)?.queued, waiting);
  console.log("Passed twenty waiting messages, overflow refusal and ordered delivery");

  const killHarness = () => host.replaced("harness", host.killRole("harness"));
  function retried(tag, attempts = 2) {
    const requests = script.seen(tag);
    assert.equal(requests.length, attempts);
    const retry = requests.at(-1);
    if (process.env.BK_TRACE) console.error("retry", tag, retry.originalCount, retry.wrapped, retry.original, retry.draft, retry.recorded, retry.receipts, retry.retryOffset, retry.ownerPrefix);
    assert.equal(requests[0].wrapped, false);
    assert.equal(retry.originalCount, 1, "The original should stay once in the session");
    assert.ok(retry.wrapped && retry.original, "A retry needs the unfinished-reply instruction and the original");
    return retry;
  }
  const lost = await started(two, "harness-crash");
  await killHarness();
  await finished(two, "harness-crash");
  assert.ok(retried("harness-crash").draft, "The last streamed words must reach recovery");
  await until("completed retry", () => host.settled(lost.run, "Completed"));
  assert.ok(lost.request.closed);
  console.log("Passed one automatic retry with the partial draft");

  const twice = await started(two, "double-crash");
  await killHarness();
  await until("second attempt", () => elapsed("double-crash") === 2);
  retried("double-crash");
  await killHarness();
  await until("failed retry", () => host.settled(twice.run, "Needs you", "failed"));
  await send(two, "after-harness");
  await finished(two, "after-harness");
  assert.equal(elapsed("double-crash"), 2);
  console.log("Passed second harness loss, no third attempt and successful next turn");

  await send(two, "tool-crash");
  const pending = await waitFor(two, "read before crash", s => s.requests?.some(r => r.chatId === two));
  const [read] = pending.requests.filter(r => r.chatId === two);
  assert.ok(!read.group && read.id && read.kind === "permission" && read.remember === "reads of this path");
  assert.ok([script.completedPath, "completed.txt"].includes(read.label) && read.label === read.preview);
  assert.equal(elapsed("tool-crash"), 1);
  await call("respond", read.id, { action: "approve" });
  await waitFor(two, "receipt before crash", s => elapsed("tool-crash") === 2 && s.streams?.[two]?.trim() === "Received");
  assert.equal(script.seen("tool-crash")[1].receipts, 1);
  await killHarness();
  await finished(two, "tool-crash");
  assert.ok(retried("tool-crash", 3).recorded, "Recovery must name the completed read");
  await until("single persisted read", () => host.settled(pending.run.id, "Completed", undefined, 1));
  console.log("Passed recovery after an approved read without repeating it");

  const interrupted = await started(two, "workspace-crash");
  // Wait until the actual recovery marker has reached the store before killing the process.
  await until("durable in-flight run", () => host.saved(interrupted.run));
  const workspace = host.killRole("workspace");
  await host.replaced("workspace",workspace);
  await finished(two,"workspace-crash");
  retried("workspace-crash");
  await until("workspace retry saved", () => host.settled(interrupted.run, "Completed"));
  console.log("Passed workspace loss with one persisted reply");

  const stopped = await started(two, "restart");
  await until("durable restart marker", () => host.saved(stopped.run));
  await host.stop();
  await host.start();
  await finished(two, "restart");
  retried("restart");
  await until("restart retry saved", () => host.settled(stopped.run, "Completed"));
  console.log("Passed supervised restart with one persisted reply");
  assert.equal(elapsed("double-crash"), 2);
}
