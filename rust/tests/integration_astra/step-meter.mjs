// Runs the JavaScript's own `BotkinsSession.onStepUsage` over scenarios, for
// `crates/bk-next/tests/step_meter.rs` to compare with the Rust meter. Local only: reads one JSON
// list of scenarios on stdin, writes one JSON list of answers on stdout, opens no connection.
//
// A scenario: { spec, model, api, retention, window, started, steps: [{ tokens, hour, now }], lineAt? }.
import { BotkinsSession } from "../../../desktop/desktop/providers/botkins/default/index.mjs";
import { meterLine } from "../../../desktop/desktop/providers/botkins/capabilities/meter.capability.mjs";

let input = "";
for await (const chunk of process.stdin) input += chunk;

let clock = 0;
Date.now = () => clock;

const answers = JSON.parse(input).map((scenario) => {
  const { spec, model, api, retention, window, started, steps } = scenario;
  const session = {
    turn: { started, ...(spec && { meterSpec: spec }) },
    model,
    spec: {
      ...(retention && { cacheRetention: retention }),
      inference: { providers: [{ name: model?.source, config: { api } }] },
    },
    contextLimit: () => window ?? undefined,
  };
  const caches = [];
  for (const step of steps) {
    clock = step.now;
    caches.push(BotkinsSession.prototype.onStepUsage.call(session, step.tokens, step.hour));
  }
  // `_prevCacheRow` is the JavaScript's private carry between steps; the Rust meter keeps its own.
  const meter = session.turn.meter;
  const { _prevCacheRow, ...turn } = meter ?? {};
  const chat = { apiCost: spec?.chatApi ?? 0, priced: spec?.chatPriced !== false };
  const lines = (scenario.lineAt ?? [steps.at(-1)?.now ?? started]).map((now) =>
    spec?.on && meter ? meterLine({ turn: meter, chat, now }) : null,
  );
  return { caches, turn: meter ? turn : null, lines };
});

process.stdout.write(JSON.stringify(answers));
