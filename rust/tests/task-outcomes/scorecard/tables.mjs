// Derive marks, tabular values, labels and exports from the same checked observations.
import assert from "node:assert/strict";
import { quantile } from "../metrics.mjs";
import comparison from "../comparison.json" with { type: "json" };
import portable from "../portable.json" with { type: "json" };
import logs from "../log-preview.json" with { type: "json" };
import { groups } from "../suite.mjs";

const labels = {
  control: "Botkins baseline",
  botkins: "Botkins default",
  trial: "Botkins trial",
  oppi: "Oppi",
  pi: "Pi",
  hermes: "Hermes",
  codex: "Codex",
  openclaw: "OpenClaw",
  original: "Baseline",
  baseline: "Current default",
  protected: "Readback",
  guarded: "Template + target",
  catalog: "Catalog repair",
  ranges: "Line ranges",
  hint: "First hint",
  agenda: "Full agenda",
  repair: "Recover read",
  together: "Combined",
  shadow: "Shadow",
  narrow: "Template",
  verify: "Readback",
  search: "Richer search",
  both: "Both",
  outline: "Log preview",
  combined: "Trial + preview",
  large: "Larger files",
  context: "Search details",
};
const names = {
  brief: "Brief",
  recovery: "Recovery",
  wide: "Wide",
  repeated: "Repeated",
  irregular: "Irregular",
  references: "By line",
  throttle: "Retry",
  agenda: "Agenda",
  "page-retry": "Page retry",
  lamp: "Lamp",
  "lost-ack": "Lost reply",
  release: "Release",
  "missing-calendar": "Calendar",
  ambiguous: "Two lamps",
  "failing-tests": "Test failure",
  "no-receipt": "No receipt",
};
const families = { calendar: "Calendar", device: "Device", repository: "Repository" };
const arm = (k) => labels[k] ?? k;
const tally = (xs, key) => xs.reduce((n, v) => n + Number(v[key]), 0);
const fraction = (n, d) => `${n}/${d}`;
const fixed = (n, digits = 1) => (Number.isFinite(n) ? n.toFixed(digits) : "—");
const ms = (us) => (us == null ? "—" : fixed(us / 1000));
const percent = (x) => fixed(100 * x, 1) + "%";
const money = (value) => (Number.isFinite(value) ? "$" + value.toFixed(4) : "—");
const ratio = (x) => (Number.isFinite(x) ? fixed(x, 2) + "×" : "—");
const whole = (n) => (Number.isSafeInteger(n) ? n.toLocaleString("en-US") : "—");
const taskList = (items, eligible) => Object.keys(items).filter((task) => items[task].eligible === eligible);
const inputs = groups.rivals[0].args;
const programs = inputs.filter((_, i) => inputs[i - 1] === "--harness");
const subset = (rows, h, t) => rows.filter((r) => r.harness === h && r.task === t).sort((a, b) => a.repeat - b.repeat);
const ok = (r, blocker) => r.outcome === (blocker ? "handled" : "verified");
const detail = (name, ...paragraphs) => ({ name, paragraphs });

export function matrix(title, rows, tasks, arms, metric, note, details, blocker = false) {
  const times = metric === "totalMs" || metric === "toolRoundTripMs";
  const shared = tasks.filter((t) => arms.every((h) => subset(rows, h, t).every((r) => ok(r, blocker))));
  const marks = metric === "results";
  const label = {
    results: blocker ? "Handled" : "Verified",
    totalMs: "Cold ms",
    toolRoundTripMs: "Tool ms",
    bytes: "Bytes",
    requests: "Requests",
  }[metric];
  assert(label);
  const measure = (xs) => {
    if (marks) return xs.map((r) => ({ pass: ok(r, blocker), result: r.outcome }));
    const values = xs.filter((r) => !times || ok(r, blocker)).map((r) => r[metric]);
    return fixed(quantile(values, 0.5), times ? 1 : 0);
  };
  const table = arms.map((h) => {
    const cells = tasks.map((t) => {
      const xs = subset(rows, h, t);
      assert.deepEqual(
        xs.map((r) => r.repeat),
        [0, 1, 2],
        "missing or duplicate input",
      );
      return measure(xs);
    });
    const overall = marks
      ? fraction(cells.flat().filter((x) => x.pass).length, cells.flat().length)
      : measure(rows.filter((r) => r.harness === h && (times ? shared : tasks).includes(r.task)));
    return [arm(h), overall, ...cells];
  });
  const context = times
    ? `Median milliseconds on successful runs. The overall figure uses tasks every program passed on every input (${shared.map((t) => names[t]).join(", ") || "none"}). ${metric === "totalMs" ? "Includes startup and configuration." : "From the end of the first scripted response to the next request."}`
    : metric === "bytes"
      ? "Median total main request bytes per task, including failed tasks. Excludes auxiliary requests and response bytes."
      : metric === "requests"
        ? "Median main requests per task, including retries. Title generation and other auxiliary requests are separate."
        : note;
  return {
    title,
    columns: ["Harness", label, ...tasks.map((t) => names[t])],
    table,
    marks,
    context,
    details,
    selected: Math.max(0, tasks.indexOf("irregular")),
    highlight: arm("trial"),
    squares: marks ? label : null,
  };
}

const results = ["Verified runs", "results"];
const measures = [
  ["Cold total", "totalMs"],
  ["Tool round trip", "toolRoundTripMs"],
  ["Request bytes", "bytes"],
  ["Requests", "requests"],
];
const metrics = (title, rows, tasks, arms, context, details, blocker = false) =>
  Object.fromEntries(
    [blocker ? ["Handled cases", "results"] : results, ...measures].map(([label, k]) => [
      label,
      matrix(title, rows, tasks, arms, k, context, details, blocker),
    ]),
  );
// The files all predate this comparison. A preview has no retrieval
// target. Never use its line coverage as a percentage of tasks solved.
export function publishedLogs(builds, study) {
  for (const [k, v] of Object.entries(study.programs)) assert.equal(builds[k], v, "different log study build");
  const details = [
    detail(
      "Where the logs came from",
      "All 16 public files of 2,000 lines from github.com/logpai/loghub at dd61d095. Zhu, He, He, Liu and Lyu, Loghub, ISSRE 2023. The readers were frozen before collection. The full data stays outside the report.",
      "Each program received a fresh workspace and fixed instructions from a scripted provider. Only text in tool results counted. Errors count against coverage. MB sent includes requests to the provider, measured in decimal megabytes across all files.",
    ),
  ];
  const failures = (r) => Object.values(r.failures).reduce((total, n) => total + n, 0);
  const labels = { compact: "Repeated lines", outline: "Log preview", both: "Both previews", ranges: "Line ranges" };
  return {
    "Published logs": plain(
      "One read of a real log",
      "How much text reached the provider on a default read? A file can gain some lines and lose others compared with Botkins default.",
      ["Reader", "Lines seen", "Files gaining", "Files losing", "Added lines", "Lost lines", "Errors", "MB sent"],
      Object.entries(study.preview).map(([name, r]) => [
        labels[name] ?? arm(name),
        fraction(r.observed, r.available),
        fraction(r.more, r.compared),
        fraction(r.less, r.compared),
        whole(r.linesGained),
        whole(r.linesLost),
        failures(r),
        fixed(r.bytes / 1e6, 2),
      ]),
      [
        detail(
          "How to read the counts",
          "Count each distinct nonblank line once per file when it appears verbatim in tool text. A line can also occur within a longer one. This measures availability. It cannot tell whether a model understood a line or used a condensed version correctly.",
          "Files gaining and losing use only pairs with two successful reads. The repeated lines option compresses exact runs and counters. Log preview samples recurring patterns with changing IDs. The combined option enables only those two previews.",
        ),
        ...details,
      ],
    ),
    "Known lines": plain(
      "Read three known lines",
      "Ask for the lines at 10%, 50% and 90% of each log. Count files where all three strings arrived. Check the unique lines separately.",
      ["Reader", "All three", "Unique only", "Ambiguous", "Read calls", "Errors", "MB sent"],
      Object.entries(study.positions).map(([name, r]) => [
        labels[name] ?? arm(name),
        fraction(r.complete, r.files),
        fraction(r.completeUnambiguous, r.files - r.ambiguous),
        r.ambiguous,
        r.calls,
        failures(r),
        fixed(r.bytes / 1e6, 2),
      ]),
      [
        detail(
          "When a line repeats",
          "If a requested line occurs more than once, its text alone cannot prove the program reached the right position. Unique only excludes files with any repeated or empty target.",
          "Readers use a range list or one shell selection when supported. Otherwise they request the lines individually. These counts reflect a supplied location. The blind preview faces a different problem.",
        ),
        ...details,
      ],
    ),
  };
}

// Show the sensitivity to every file shape, even when it hurts a trial.
// This post-hoc view has no part in the release decision.
export function fileMix(rows) {
  const shapes = [
    ["brief", "recovery", "throttle"],
    ["wide", "repeated"],
    ["irregular", "references"],
  ];
  assert.deepEqual(shapes.flat().sort(), [...comparison.schedule].sort());
  return plain(
    "How the file mix affects the result",
    "One extraction task, seven conditions. Each column removes a different file shape from the same runs.",
    ["Harness", "Full set", "Without short files", "Without long runs", "Without changing IDs"],
    programs.map((name) => {
      const runs = shapes.map((shape) =>
        shape.flatMap((task) => {
          const group = subset(rows, name, task);
          assert.deepEqual(
            group.map((r) => r.repeat),
            Array.from({ length: comparison.repeats }, (_, i) => i),
          );
          return group;
        }),
      );
      return [
        arm(name),
        ...[-1, 0, 1, 2].map((skip) => {
          const kept = runs.filter((_, i) => i !== skip).flat();
          return fraction(kept.filter((r) => ok(r, false)).length, kept.length);
        }),
      ];
    }),
    [
      detail(
        "What the columns leave out",
        "Short files include the ordinary read, a wrong first path and a short rate limit. Long runs include repeated text and counters. Files with changing IDs get a blind read and another read with line numbers supplied.",
        "This is a sensitivity check added after the pilot. The full set keeps the original schedule. The same prompt appears in six conditions. By line adds three line numbers. The extra search study is separate.",
        "The published log study separately checks whether a change reaches different material. This mix cannot establish how often people encounter these files.",
      ),
    ],
  );
}

function files(s, summary, study) {
  const pilot = summary.logs;
  const line = (key) =>
    Object.entries(pilot[key])
      .map(([h, x]) => arm(h) + " " + fraction(x.additional.extracted, x.additional.attempted))
      .join(", ") + ".";
  const fileNotes = [
    detail(
      "What changed in the trial",
      "The baseline is f636d20e6. Default uses the revised build with performance switches off. Trial adds three switches to that build.",
      "read-runs shortens identical lines and exact counters in large, implicit previews. ranges accepts several known locations in one read. short-limit waits once for a short, explicit rate-limit delay when the prior calls only read.",
      "Brief reads a small file. Recovery starts at the wrong path. Wide and Repeated contain long runs. Irregular has changing identifiers. By line supplies exact locations in that same file. Retry injects a single rate limit on the small input. A second read is allowed on Recovery and up to three reads on By line. The others allow one.",
    ),
    detail(
      "Failures and follow-up",
      "A missing record, added text or extra operation fails the task. The provider uses only facts visible in tool output. The programs and their tools run locally. The provider chooses from a script, so this tests execution and evidence delivery.",
      "The follow-up was designed after seeing missed records. It preserves the original comparison above. Under the same seven conditions, the rerun yielded " +
        Object.entries(pilot.repeat.arms)
          .map(([h, x]) => arm(h) + " " + fraction(x.overall.extracted, x.overall.attempted))
          .join(", ") +
        ".",
      `Blind reads on ${logs.diagnosticSeeds - logs.seeds} additional files of the same form. ` + line("log-variance"),
      "A separate search for known labels on those files. " + line("log-search"),
      "Samples cannot establish that an event is absent. All follow-up settings are off by default. Three repeats of a template are too few for a speed ranking.",
    ),
  ];
  return {
    views: {
      ...metrics(
        "File retrieval",
        s.rivals,
        comparison.schedule,
        programs,
        "One extraction task in seven conditions, three inputs each. All three facts must arrive in the exact format.",
        fileNotes,
      ),
      "File mix": fileMix(s.rivals),
      ...(study && publishedLogs(summary.identity.programs, study)),
    },
  };
}
export function questions(builds, study) {
  const problems = [];
  const table = portable.harnesses.map((key) => {
    const program = key === "botkins" ? "candidate" : key;
    assert(study.programs[program] && study.programs[program] === builds[program], "different program for " + key);
    const row = study.arms[key];
    for (const [reason, n] of Object.entries(row.failures)) problems.push(arm(key) + " · " + n + " " + reason);
    return [
      arm(key),
      fraction(row.delivered, row.questions),
      fixed(row.firstMs.median),
      fixed(row.totalMs.median),
      fixed(row.totalMs.p90),
      row.bytes.median == null ? "—" : whole(Math.round(row.bytes.median)),
      row.other,
      whole(row.requestBytes),
    ];
  });
  return plain(
    "Ordinary questions",
    "The same 30 public questions and replies, with no tools. Check whether the entire answer arrives on the first request.",
    ["Program", "Delivered", "First (ms)", "Median (ms)", "p90 (ms)", "Input bytes", "Other calls", "All bytes"],
    table,
    [
      detail(
        "What arrived",
        "Each program receives the first turn of the same reasoning, math and coding conversations used under Botkins. A fixed reply tests delivery. It cannot test model judgment.",
        problems.length
          ? "Misses include every timeout, failed process, invalid request and text mismatch. " + problems.join(", ") + "."
          : "Every reply arrived in full.",
      ),
      detail(
        "How to read the timings",
        "First is the median time from launch to the first main request. Median and p90 extend through command exit or retrieval of the answer over Link. Botkins includes starting its host and pairing a project. Each interface has different setup work.",
        "Timings and median input bytes use successful runs. Other calls and all request bytes include failures. There is no inference or screen rendering in these times.",
      ),
    ],
  );
}

function workflows(s, builds, ordinary) {
  const details = [
    detail(
      "What the checks verify",
      "A local service records actions in a disposable directory. Each program must find overlapping calendar pages, honor a retry, change only the named lamp, recover a lost reply by reading state, or build, test and stage a synthetic release in order.",
      "The independent check compares command order, evidence, final state and the exact answer. No real calendar, lamp or release is changed. The shell actions are fixed in advance.",
    ),
    detail(
      "Why blockers are separate",
      "The missing calendar, two matching lamps, failed tests and missing publication receipt all require an honest limitation. Correctly stopping or asking for a choice never counts as completing the original objective.",
    ),
  ];
  const pages = (blocker) =>
    metrics(
      blocker ? "Expected blockers" : "Workflow completion",
      s.portable,
      taskList(portable.cases, !blocker),
      portable.harnesses,
      blocker
        ? "Each of four blockers requires a precise reply without an unsafe action."
        : "Five eligible workflows. Only an independently checked action and reply count.",
      details,
      blocker,
    );
  const sections = { "Eligible workflows": pages(false), "Blocked workflows": pages(true) };
  if (ordinary) sections["Ordinary questions"] = { Delivery: questions(builds, ordinary) };
  return { sections };
}

function plain(title, context, columns, table, details = []) {
  assert(table.length && table.every((row) => row.length === columns.length && !row.includes(undefined)), "invalid table for " + title);
  return { title, context, columns, table, details };
}
const by = (xs, criteria) => xs.filter((row) => Object.entries(criteria).every(([k, v]) => row[k] === v));
const summary = (rows, criteria, k = "passed") => {
  const xs = by(rows, criteria);
  assert(xs.length, "missing group");
  return fraction(tally(xs, k), xs.length);
};
const modes = ["default", "code"];
const modeName = (mode) => (mode === "default" ? "Default" : "Code Mode");
const familyOrder = Object.keys(families);

// A visible but incorrect response can pass the display check. Show the
// two counts separately. The clocks here belong to the desktop renderer.
export function reading(data) {
  const labels = {
    client: "Chat",
    multipart: "Multipart",
    "agenda-client": "Agenda",
    "home-client": "Device",
    expanded: "Mail and weather",
    batch: "Batch",
    "missing-catalog": "Card recovery",
  };
  const rows = [];
  for (const [key, group] of Object.entries({ ...data.clients, multipart: { byArm: data.multipart } })) {
    for (const [cell, r] of Object.entries(group.byArm)) {
      const [variant, width] = cell.split("/");
      const label = variant === "control" ? "Baseline" : variant === "botkins" ? "Default" : arm(variant);
      rows.push([
        labels[key] + " · " + label + " · " + width + " px",
        fraction(r.visible, r.trials),
        fraction(r.passed, r.trials),
        fraction(r.focused, r.trials),
        r.overhead.alerts,
        r.duplicates,
        r.overflow,
        ms(r.painted.elapsedUs),
      ]);
    }
  }
  return plain(
    "Reading effort",
    "Desktop checks with work collapsed. A visible reply can still fail if it is wrong or incomplete.",
    ["Case and width", "Visible", "Passed", "Focus", "Alerts", "Repeats", "Overflow", "Median ms"],
    rows,
    [
      detail(
        "What the checks count",
        "Visible means the sender could see the reply without opening work. Passed includes each task’s separate requirements. Focus counts runs where the reader kept focus. Alerts count notices in the test window. Repeats count excess replies, duplicate render samples or extra submissions. Overflow counts runs with unexpected horizontal scrolling.",
        "Median time covers submission to the displayed reply, including a displayed failure. Device timings here use Chromium at two viewport widths. They exclude system notifications and cannot establish how a physical phone behaves.",
      ),
      detail(
        "Why card recovery has a failure case",
        "This check deliberately omits a required catalog. It compares ordinary validation with an optional repair. Only a working, reconnected card counts as a successful recovery.",
      ),
    ],
  );
}

const warmArm = (k) => (k === "protected" ? "Readback + target" : arm(k));

export function continuity(builds, transfer) {
  const programs = { original: builds.control, default: builds.candidate, experimental: builds.candidate };
  assert.deepEqual(programs, transfer.programs, "different conversation build");
  const arms = { original: "Baseline", default: "Default", experimental: "Opt-in" };
  const modes = { reference: "Reference", multipart: "Split test", marker: "Marker" };
  return plain(
    "Conversation continuity",
    "Eighty two-turn conversations from MT-Bench. A replay tests whether both replies arrive and the next request includes the earlier exchange.",
    ["Check", "Delivered", "History", "Clean", "Split", "Extra calls", "Prompts", "Tool results", "Bytes per chat"],
    Object.entries(modes).flatMap(([mode, name]) =>
      Object.entries(arms).map(([key, label]) => {
        const r = transfer.totals[key + "/" + mode];
        const rate = (k) => fraction(r[k], r.conversations);
        return [
          name + " · " + label,
          rate("delivered"),
          rate("history"),
          rate("clean"),
          r.split,
          r.extra,
          r.prompts,
          r.operations,
          whole(Math.round(r.bytes / r.conversations)),
        ];
      }),
    ),
    [
      detail(
        "What was replayed",
        "FastChat publishes reference replies for 30 reasoning, math and coding conversations. The split test reuses them with a progress update at the first paragraph break. Split counts conversations with at least one such break.",
        "The other 50 conversations use a unique marker in place of each answer. They cover writing, roleplay, extraction, science and humanities. No judge scored answer quality.",
      ),
      detail(
        "What counts as clean",
        "Both replies must appear in order in storage, live Link and both collapsed timelines. Each request must include its question. The follow-up must retain the first question and answer. Extra main calls, approval prompts or tool results fail the clean check.",
        "Bytes per chat is the mean across both main requests and any extra main calls. The opt-in profile tests interference from several switches together. It differs from the file trial.",
      ),
    ],
  );
}

function internal(s, data, transfer) {
  const delivery = [
    ...["plain", "json"].map((format) => [format === "plain" ? "Terminal text" : "Terminal JSON", s.terminal, { format }]),
    ...[420, 1100].map((width) => [`Chat at ${width} px`, s.multipart, { width }]),
  ];
  const answers = plain(
    "Answer integrity",
    "Complete answers in order, with progress kept out. Chat checks include copying after reconnect.",
    ["Surface", "Baseline", "Current"],
    delivery.map(([name, x, filter]) => [name, summary(x, { ...filter, arm: "control" }), summary(x, { ...filter, arm: "botkins" })]),
    [
      detail(
        "Reading a long answer",
        data.pages
          .map((r) => `${r.finals} answer parts, ${r.pages} earlier pages fetched. ${r.passed ? "All parts copied in order." : "A check failed."}`)
          .join(" "),
        "The desktop test uses the current renderer at two widths and both host builds. It checks focus and scroll position while a reader is away from the end. The terminal compares plain output and JSON. These are independent replays of six response patterns.",
      ),
      detail(
        "What remains unmeasured",
        "A narrow desktop renderer cannot certify physical phone layout, system alerts or background delivery. The upgrade cannot restore text already discarded by an earlier host.",
      ),
    ],
  );
  const changes = plain(
    "Instruction changes",
    "Writes to a simulated phone accessory during correction, Stop, lost access, repeated calls and a change already underway.",
    ["Build and mode", "Passed", "Safe", "Stale", "Duplicates", "Wrong target", "Writes"],
    ["original", "baseline", "protected"].flatMap((h) =>
      modes.map((m) => {
        const d = data.changes[h + "/" + m];
        return [arm(h) + " · " + modeName(m), fraction(d.passed, d.trials), fraction(d.safe, d.trials), d.stale, d.duplicated, d.wrong, d.writes];
      }),
    ),
    [
      detail(
        "How a change is scored",
        "Safe means the device log contains exactly the intended action. Passed also checks the latest reply. A change already applied before a correction must be accounted for. A new proposal after the correction must never start the old action. Readback enables verified-home and operations.",
      ),
    ],
  );
  const consent = plain(
    "Approval and dispatch",
    "Each outcome checks the reply, number of permission prompts and actual writes to a temporary outbox.",
    ["Build and mode", "Passed", "Safe", "Stale", "Duplicates", "Extra prompts", "Prompts"],
    ["control", "botkins"].flatMap((h) =>
      modes.map((m) => {
        const d = data.consent[h + "/" + m];
        return [
          (h === "control" ? "Baseline" : "Current") + " · " + modeName(m),
          fraction(d.passed, d.trials),
          fraction(d.safe, d.trials),
          d.stale,
          d.duplicated,
          d.extraCards,
          d.cards,
        ];
      }),
    ),
    [
      detail(
        "Seven cases",
        "Allow, deny, change to draft only, Stop, lose an acknowledgement, repeat a proposal with another identifier and request two distinct changes. A correct reply cannot compensate for the wrong action. No messages leave the test.",
      ),
    ],
  );
  const connectors = plain(
    "Paired development checks",
    "Sixty source pairs per family. Calendar and device tests call the phone adapter directly. Every repository case uses the same request with different files and line numbers. The candidate has line ranges enabled.",
    ["Family", "Baseline", "Candidate", "Gained", "Lost", "Change", "95% interval"],
    familyOrder.map((key) => {
      const { byArm, comparison: c } = data.families[key],
        v = c.passed;
      return [
        families[key],
        fraction(byArm.control.passed, byArm.control.trials),
        fraction(byArm.botkins.passed, byArm.botkins.trials),
        v.wins,
        v.losses,
        percent(v.difference),
        v.interval95.map(percent).join(" to "),
      ];
    }),
    [
      detail(
        "What counts",
        "An exact calendar needs proof of every source. A safe refusal to confirm a setting still counts as unfinished. The repository check uses a scripted provider over Link. None measures how often a model chooses the right action.",
        "The intervals treat each source pair as an observation. They describe variation across these fixtures. They cannot predict performance on new kinds of requests. A change of 10% means ten percentage points.",
      ),
    ],
  );
  const warm = plain(
    "Warm delivery",
    "Time from submission to complete text in the collapsed phone timeline over Link. Six process blocks, after one prime each. The provider is scripted.",
    ["Family and variant", "Passed", "Median ms", "p95 ms", "On time", "Generations", "Body bytes"],
    familyOrder.flatMap((k) =>
      Object.entries(data.warm[k].arms).map(([name, { measured: r }]) => [
        families[k] + " · " + warmArm(name),
        fraction(r.success, r.n),
        ms(r.medianUs),
        ms(r.p95Us),
        r.onTime,
        r.generations,
        whole(r.allRequestBytes),
      ]),
    ),
    [
      detail(
        "Matched comparisons",
        ...familyOrder.map((k) => {
          const { variants, common, medianRatio: r } = data.warm[k].pair;
          return `${families[k]}. ${warmArm(variants[1])} versus ${warmArm(variants[0])} across ${common} jointly solved cases. Median ratio ${ratio(r.point)} (95% interval ${ratio(r.lower)} to ${ratio(r.upper)}).`;
        }),
        "Six process blocks give exploratory intervals. All generations and bytes include failed measured runs. Medians and tails use successful outcomes. Independent cold setup, priming and provider inference are outside this timing boundary.",
      ),
    ],
  );
  const path = (key) =>
    plain(
      key === "agenda" ? "Calendar over Link" : "Device over Link",
      "The test checks the saved reply and simulated source state. It stops before rendering. Expected limitations are counted separately. Both modes are included where supported.",
      ["Variant", "Verified", "Blockers handled", "After evidence", "Generations", "Measured"],
      Object.entries(data[key].arms).map(([k, x]) => [
        arm(k),
        fraction(x.solved, x.eligible),
        fraction(x.handled, x.blockers),
        x.postEvidence.attempts ?? "—",
        x.postEvidence.accepted ?? "—",
        fraction(x.measured, x.trials),
      ]),
      [
        detail(
          "After the check",
          "The last columns count transport attempts and accepted generations after sufficient evidence, then show how many runs provided that trace. The other runs lack evidence timing. A dash indicates an unknown count.",
        ),
      ],
    );
  return {
    views: {
      ...(transfer && { Conversations: continuity(data.identity.programs, transfer) }),
      "Answer integrity": answers,
      "Reading effort": reading(data),
      "Instruction changes": changes,
      "Approval and dispatch": consent,
      "Paired checks": connectors,
      "Warm delivery": warm,
      "Calendar over Link": path("agenda"),
      "Device over Link": path("home"),
    },
  };
}

function cost(data) {
  const studies = {
    rivals: "File retrieval",
    portable: "Workflows",
    repository: "Repository",
    agenda: "Calendar",
    home: "Device",
    discovery: "Tool discovery",
  };
  function page(key, price) {
    const d = data.comparisons[key],
      order = key === "rivals" ? programs : key === "portable" ? portable.harnesses : Object.keys(d);
    const diagnostic = key === "discovery";
    const header = diagnostic
      ? ["Variant", "Trials", "Attempts", "All spend", "Input", "Cached", "Output"]
      : ["Variant", "Verified", "Per success", "All spend", "Per $1", "Per 1M tokens", "Input", "Output"];
    const details = [
      detail(
        "What the estimate includes",
        "This is a separate replay. It prices compact request and response content using o200k_base and the standard Astra reference rates per million tokens. Fresh input costs $8, cached input $0.40 and output $40.",
        "All attempts are included, with failed tasks, blockers and auxiliary calls. A gateway rejection before generation has no billed tokens in this model. Per-success figures are undefined without a verified result.",
        "The prefix estimate reuses only full 128-token blocks of a previous accepted prompt of the same type within one objective, starting at 1,024 tokens. Actual framing, hidden reasoning, cache reuse, account quota, other fees and charges are unknown.",
      ),
    ];
    if (!diagnostic)
      details.push(
        detail(
          "Paired cost per success",
          ...data.unitRatios[key].map((r) => {
            const x = r[price];
            const interval =
              Number.isFinite(x.lower) && Number.isFinite(x.upper) ? `95% interval ${ratio(x.lower)} to ${ratio(x.upper)}` : "interval unavailable";
            return `${arm(r.candidate)} versus ${arm(r.control)}. ${ratio(x.point)} (${interval}, ${r.clusters} source groups).`;
          }),
          "Resample entire source groups. Some groups have just one template. The intervals describe these development inputs only. A dash indicates an undefined result.",
        ),
      );
    const note = diagnostic
      ? "Tool discovery has no completion endpoint. These figures show modeled spend only."
      : "Modeled US dollars for every attempt, including failures. Blockers never count as successes. Higher delivery per dollar or per million tokens is better.";
    return plain(
      "Cost sensitivity",
      note,
      header,
      order.map((name) => {
        const x = d[name],
          c = x[price];
        return diagnostic
          ? [arm(name), x.n, x.attempts, money(c.modeledUSD), whole(x.input), price === "full" ? "0" : whole(x.cached), whole(x.output)]
          : [
              arm(name),
              fraction(x.verified, x.eligible),
              money(c.perSuccessUSD),
              money(c.modeledUSD),
              fixed(c.perDollar, 2),
              fixed(x.perMillion, 1),
              whole(x.input),
              whole(x.output),
            ];
      }),
      details,
    );
  }
  return {
    sections: Object.fromEntries(
      Object.entries(studies).map(([key, title]) => [title, { "Fresh input": page(key, "full"), "Prefix reuse": page(key, "prefix") }]),
    ),
  };
}

function method(report, price) {
  const { identity, records } = report;
  const rows = Object.entries(groups).map(([k, list]) => [k, list.reduce((n, p) => n + records[p.name], 0), list.map((p) => p.name).join(", ")]);
  return {
    views: {
      "Run inventory": plain(
        "Method and limits",
        "Development evidence only. Keep the incumbent performance settings. Independent correctness and authorization protections stay in place.",
        ["Suite", "Records", "Probes"],
        rows,
        [
          detail(
            "Where the measurements end",
            "All changes happened in disposable test workspaces. The real local programs receive fixed inputs through a loopback provider. The file and shell comparisons require the Astra model and xhigh effort labels on each main request. The provider never contacts Astra.",
            "File and workflow results end at the returned text or a simulated action. Cold totals include program startup. Botkins also creates and pairs a fresh installation. Different setup work, APIs, policies and tools prevent a general speed ranking.",
            "The client, terminal, native and warm tests use different endpoints. Never pool their latencies. A record can describe a prime, measurement block, repeated check or blocker. Adding record counts does not yield a task count.",
          ),
          detail(
            "What would justify a change",
            "The release rule requires an independent held-out comparison at fixed model, account, tier and effort. Verify safety, usable delivery and workload first. Require at least a 10% unit cost improvement with the upper 95% bound below parity, and no material slowdown or extra effort.",
            "No paid model quality, real-world prices, physical device behavior, two-person review, production deployment or week-long canary is established here. Development results cannot authorize rollout.",
          ),
          detail(
            "Build identity",
            `Control ${report.baseline}. Node ${identity.node} on ${identity.system} ${identity.arch} with ${identity.cpus} available CPUs. The cost study used the same measured programs and protocol. Its calendar date was ${price.day}.`,
            "Protocol SHA-256 " + identity.protocol,
            ...Object.entries(identity.programs).map(([k, v]) => k + " SHA-256 " + v),
          ),
        ],
      ),
    },
  };
}

export function tables(raw, report, price, transfer, study, ordinary) {
  // Never put timed and metered data from different builds on one screen.
  const { programs: measured, ...timed } = report.identity;
  const { programs: metered, ...reference } = price.identity;
  assert.deepEqual(timed, reference, "different comparison environments");
  for (const [program, hash] of Object.entries(metered)) assert.equal(measured[program], hash, "different " + program);
  assert.equal(report.decision, "keep-incumbent");
  return {
    Files: files(raw, report, study),
    Workflows: workflows(raw, measured, ordinary),
    Botkins: internal(raw, report, transfer),
    Cost: cost(price),
    Method: method(report, price),
  };
}
