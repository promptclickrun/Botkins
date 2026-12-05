import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { performSecureUse } from "../../desktop/secure-input.mjs";
import { readPersistedWorkspaceText } from "../starter.mjs";
import { withRuntime } from "./parity-runtime.mjs";

// Match the advertised wire name (Pi/OMP may namespace it); never manufacture a call.
function offered(tools, name) {
  return tools.filter(t => t.name === name || t.name.endsWith("_" + name));
}
function call(tools, name, args = {}) {
  const found = offered(tools, name);
  assert.equal(found.length, 1, `Expected one advertised ${name}`);
  return { name: found[0].name, arguments: args };
}
function result(messages) {
  const message = messages.findLast(m => m.role === "tool");
  assert.ok(message, "No tool result reached the model");
  return typeof message.content === "string" ? message.content : message.content.map(p => p.text).join("");
}
async function scripted(ctx, prompt, steps, sendOptions, chat = ctx.chat) {
  let index = 0;
  const out = await ctx.turn(prompt, request => {
    assert.ok(index < steps.length, "Unexpected additional inference request");
    return steps[index++](request);
  }, sendOptions, chat);
  assert.equal(index, steps.length, "The harness did not finish the scripted exchange");
  return out;
}
function filesContaining(folder, needle) {
  const hits = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try {
          if (statSync(full).size > 64 * 1024 * 1024) continue;
          if (readFileSync(full).includes(needle)) hits.push(full);
        } catch {
          // Ignore transient files removed while scanning.
        }
      }
    }
  };
  walk(folder);
  return hits;
}
const done = { text: "Boundary check complete." };

export async function restrictedTurns(harness) {
  return withRuntime(harness, async ctx => {
    const memory = "Routine read marker " + randomUUID();
    ctx.ws.memory.save(ctx.bot.id, memory);
    await scripted(ctx, "Read the fixture memory in this scheduled turn.", [
      ({ tools }) => {
        for (const name of ["memory_save", "profile_write", "request_secure_input", "side_pane_list", "script_command_create"]) {
          assert.equal(offered(tools, name).length, 0, `Fresh scheduled turn advertised ${name}`);
        }
        return call(tools, "memory_read");
      },
      ({ messages }) => {
        assert.ok(result(messages).includes(memory), "Allowed read did not reach the real memory handler");
        return done;
      },
    ], { scheduleId: "parity-scheduled" });
  });
}
export async function sourceOnlyAllowlist(harness) {
  return withRuntime(harness, async ctx => {
    // No sweep => the source-only session has an empty allowlist, not the ordinary
    // inventory minus known write tools. Inspect the offer; never invoke an unexpected tool.
    const { ws, bot } = ctx;
    ws.setPreferences({ proactive: { enabled: true } });
    ws.proactive.setBot(bot.id, { enabled: true, setUp: true, people: { owner: { on: true } }, sweepHours: 0 });
    const routine = ws.proactive.routine(bot.id);
    const check = ws.proactive.wake(bot.id, "manual");
    assert.equal(check?.sweep, false);
    await scripted(ctx, "Check for a helpful suggestion.", [
      ({ tools }) => {
        assert.deepEqual(tools.map(t => t.name), [], "A no-source check advertised tools");
        return { text: '{"candidates":[]}' };
      },
    ], { proactive: true, scheduleId: routine.entry.id, proactiveCheck: check }, routine.chat);
  });
}

export async function toolRemoval(harness) {
  return withRuntime(harness, async ctx => {
    const list = ({ tools }) => call(tools, "side_pane_list");
    await scripted(ctx, "List the fixture chat's side panes.", [list, ({ messages }) => {
      assert.ok(Array.isArray(JSON.parse(result(messages)).panels));
      return done;
    }]);
    let calls = 0, stale = false;
    await ctx.turn("Read the fixture memory in a scheduled turn on the same chat.", ({ tools, messages }) => {
      switch (++calls) {
        case 1:
          // Cached declarations may remain visible; their old handler must not remain live.
          stale = offered(tools, "side_pane_list").length > 0;
          return stale ? list({ tools }) : call(tools, "memory_read");
        case 2:
          if (stale) {
            assert.match(result(messages), /side_pane_list isn't available in this turn/i);
            return call(tools, "memory_read");
          }
          break;
        case 3: assert.ok(stale); break;
        default: assert.fail("Unexpected inference after the scheduled reply");
      }
      assert.ok(Object.hasOwn(JSON.parse(result(messages)), "memory"));
      return done;
    }, { scheduleId: "parity-scheduled" });
    assert.equal(calls, stale ? 3 : 2);
  });
}

export async function harnessSwitch(harness, next = { copilot: "pi", pi: "omp", omp: "copilot", botkins: "pi" }[harness]) {
  assert.notEqual(next, harness, "Switch needs two different real harnesses");
  return withRuntime(harness, async ctx => {
    const first = "First reply " + randomUUID(), second = "Second reply " + randomUUID();
    await scripted(ctx, "Begin the handoff.", [() => ({ text: first })]);
    assert.equal(ctx.chat.sessionProvider, harness);
    ctx.ws.setPreferences({ harness: next });
    await scripted(ctx, "Continue after the handoff.", [({ tools, messages }) => {
      assert.ok(JSON.stringify(messages).includes(first), "Destination did not receive the original reply");
      return call(tools, "memory_read");
    }, ({ messages }) => {
      assert.ok(Object.hasOwn(JSON.parse(result(messages)), "memory"));
      return { text: second };
    }]);
    assert.equal(ctx.chat.sessionProvider, next);
    ctx.ws.setPreferences({ harness });
    await scripted(ctx, "Resume the original harness.", [({ messages }) => {
      assert.ok(JSON.stringify(messages).includes(second), "Original harness missed the intervening reply");
      return done;
    }]);
    assert.equal(ctx.chat.sessionProvider, harness);
    assert.ok(ctx.chat.sessions[harness] && ctx.chat.sessions[next]);
  }, { additionalHarnesses: [next] });
}

// Keep callback failures in the test, not in an unhandled EventEmitter promise.
async function answering(ctx, kind, answer, run) {
  const { ws, chat } = ctx;
  const controller = new AbortController();
  const pending = [];
  let failure;
  const onRequest = view => {
    if (view.chatId !== chat.id) return;
    const first = pending.length === 0;
    pending.push(Promise.resolve().then(async () => {
      assert.ok(first, "The handler raised another card");
      assert.equal(view.kind, kind);
      await answer(view, controller.signal);
    }).catch(error => {
      failure ??= error;
      if (ws.interactions.snapshot().some(entry => entry.id === view.id)) ws.interactions.respond(view.id, { action: "cancel" }, false);
    }));
  };
  ws.events.on("request", onRequest);
  try {
    await run();
  } finally {
    ws.events.off("request", onRequest);
    controller.abort();
    await Promise.all(pending);
    if (failure && failure.name !== "AbortError") throw failure;
  }
  assert.equal(pending.length, 1, `Missing ${kind} card`);
}

export async function approval(harness) {
  return withRuntime(harness, async ctx => {
    const title = "Parity approval fixture", routines = () => ctx.ws.panels.routines.list(ctx.bot.id);
    const before = routines().length;
    await answering(ctx, "permission", view => {
      assert.ok(view.review && view.title.includes(title));
      assert.equal(routines().length, before, "Routine was saved before approval");
      ctx.ws.interactions.respond(view.id, { action: "deny" });
    }, () => scripted(ctx, "Prepare the synthetic routine proposal for review.", [
      ({ tools }) => call(tools, "routine_create", {
        name: title, cadence: "daily", time: "12:00", timezone: "UTC", script: "# Fixture only; never executed.", notify: false,
      }),
      ({ messages }) => {
        assert.match(result(messages), /person declined/i);
        return done;
      },
    ]));
    assert.equal(routines().length, before, "A denied routine was saved");
    assert.ok(ctx.chat.messages.some(m => m.answer?.kind === "permission" && m.text === "Deny"));
  });
}

export async function longSecureInput(harness) {
  return withRuntime(harness, async ctx => {
    const { ws, chat, dataDir, home } = ctx;
    const value = "synthetic-parity-" + randomUUID();
    const plan = { title: "Parity secure form", operation: "https_form", url: "https://parity.invalid/form",
      fields: [{ key: "fixture", label: "Fixture value", kind: "password" }] };
    const clean = (text, where) => assert.ok(!text.includes(value), `Synthetic field leaked into ${where}`);
    const original = ws.secureInputs.use;
    let submitted = 0, grant;
    // Replace only the destination transport. The real tool validates and spends the handle.
    ws.secureInputs.use = (p, values, adapters) => performSecureUse(p, values, { ...adapters, fetch: async (url, init) => {
      assert.equal(url, plan.url);
      assert.equal(init.method, "POST");
      assert.ok(init.body.get("fixture") === value, "Destination did not receive the synthetic value");
      submitted++;
      return new Response(null, { status: 204 });
    } });
    try {
      await answering(ctx, "secure", async (view, signal) => {
        assert.equal(view.title, plan.title);
        assert.deepEqual(view.fields.map(f => f.key), ["fixture"]);
        await delay(65_000, undefined, { signal }); // Beyond the ordinary 60s MCP request timeout.
        assert.ok(ws.interactions.snapshot().some(v => v.id === view.id), "Card closed during the wait");
        assert.equal(submitted, 0);
        ws.interactions.respond(view.id, { action: "accept", content: { fixture: value } });
      }, () => scripted(ctx, "Use the synthetic secure form.", [
        ({ tools }) => call(tools, "request_secure_input", plan),
        ({ tools, messages }) => {
          const text = result(messages);
          clean(text, "grant");
          grant = JSON.parse(text);
          assert.deepEqual(Object.keys(grant), ["handles"]);
          assert.deepEqual(Object.keys(grant.handles), ["fixture"]);
          assert.match(grant.handles.fixture, /^[0-9a-f-]{36}$/i);
          return call(tools, "use_secure_input", grant);
        },
        ({ tools, messages }) => {
          clean(result(messages), "submission result");
          assert.deepEqual(JSON.parse(result(messages)), { applied: true });
          return call(tools, "use_secure_input", grant);
        },
        ({ messages }) => {
          assert.match(result(messages), /expired|unavailable|used/i);
          return done;
        },
      ].map(step => req => {
        clean(JSON.stringify(req.body), "model request");
        return step(req);
      })));
      assert.equal(submitted, 1, "One approval must cause exactly one submission");
      assert.ok(chat.messages.some(m => m.answer?.kind === "secure" && m.text === plan.title + " · Provided Fixture value"));
      clean(JSON.stringify(ws.snapshot()), "public workspace snapshot");
      ws.flushSave();
      clean(readPersistedWorkspaceText(dataDir), "persisted workspace");
      assert.deepEqual(filesContaining(dataDir, value), [], "Synthetic field leaked into workspace data files");
      assert.deepEqual(filesContaining(home, value), [], "Synthetic field leaked into harness home files");
    } finally {
      ws.secureInputs.use = original;
    }
  });
}

export const boundaryCases = { restrictedTurns, sourceOnlyAllowlist, toolRemoval, harnessSwitch, approval, longSecureInput };
