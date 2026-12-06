// Hostile A2UI cases shared by the mobile (Yoga) and desktop (Chromium) overflow tests: every
// Botkins and Basic catalog component filled with long words, long sentences, URLs and numbers.
export const LONG = "Chance Light Rain then Mostly Cloudy with north winds gusting to 35 mph after midnight";
export const WORD = "Supercalifragilisticexpialidocious-Kansas-City-International";
export const LINK = "https://hacontrol.gordieai.com/api/config/automation/config/very-long-identifier-0123456789";
export const NUM = "$12,345,678.90 · 30°F · 99% precip";
export const META = "Obs Dec 5, 11:50 PM CST (retrieved 12:00 AM CST)";

const item = (i, extra = {}) => ({
  id: `i${i}`,
  label: i % 2 ? LONG : WORD,
  title: i % 2 ? WORD : LONG,
  subtitle: LONG,
  value: i % 2 ? NUM : LINK,
  time: "11:30 PM – 12:45 AM",
  duration: "1h 15m",
  meta: META,
  note: LONG,
  tag: WORD,
  badge: WORD,
  pill: WORD,
  status: i % 2 ? "conflict" : "open",
  price: NUM,
  specs: [LONG, WORD, LINK],
  actionLabel: WORD,
  sublabel: LONG,
  icon: "Sun",
  ...extra,
});
const items = (n = 3, extra = {}) => Array.from({ length: n }, (_, i) => item(i, extra));
const act = { event: { name: "go" } };

/** One surface per component: [name, components (root first), dataModel]. */
export function overflowCases() {
  const out = [];
  const add = (name, comp, extra = [], data = {}) =>
    out.push([name, [{ id: "root", ...comp }, ...extra], data]);
  for (const variant of ["calendar", "weather", "alert", "receipt", "bill", "pr-checks", "home-scene", "habit-rings", "bot-team", "metric-hero"]) {
    add(`HeroArtifact/${variant}`, {
      component: "HeroArtifact", variant, eyebrow: "Kansas City, MO · KMKC · " + WORD, meta: META, title: LONG, subtitle: LONG,
      value: "53.6°F", delta: LONG, badge: "No alerts at all today", icon: "Sun", additions: 123456, deletions: 98765, items: items(4, { value: LONG }),
    });
  }
  add("Metric row", { component: "Row", children: ["m1", "m2", "m3"] }, [1, 2, 3].map((i) => ({ id: `m${i}`, component: "Metric", label: LONG, value: NUM, note: LONG, delta: WORD, tone: "positive" })));
  add("Metric", { component: "Metric", label: LONG, value: LINK, note: LONG, delta: WORD });
  add("Badge", { component: "Badge", label: LONG + " " + WORD, icon: "Sun" });
  add("StatusBadge", { component: "StatusBadge", label: LONG + " " + WORD, pulse: true });
  add("Progress", { component: "Progress", label: LONG, value: 3, max: 7, valueLabel: NUM + " " + WORD, note: LONG });
  add("Table", { component: "Table", title: LONG, columns: [WORD, "When", LONG], rows: [[LINK, NUM, LONG], [WORD, WORD, WORD]] });
  add("Chart bar", { component: "Chart", kind: "bar", title: LONG, unit: WORD, items: items(4, { value: 7 }) });
  add("Chart line", { component: "Chart", kind: "line", title: LONG, labels: [WORD, LONG, "c"], series: [{ name: LONG, values: [1, 2, 3] }] });
  add("ScheduleStrip", { component: "ScheduleStrip", title: LONG, items: items(4), activeId: "i1" });
  add("Checklist", { component: "Checklist", title: LONG, items: items(3, { done: false }), showCount: true, action: act });
  add("ActionRow", {
    component: "ActionRow", title: LONG, subtitle: LINK, icon: "Sun", badge: WORD, badgeTone: "warning",
    actions: [{ id: "a", label: LONG, variant: "primary", action: act }, { id: "b", label: WORD, action: act }, { id: "c", label: "Dismiss", action: act }],
  });
  add("PipelineStepper h", { component: "PipelineStepper", title: LONG, subtitle: LINK, orientation: "horizontal", steps: items(5, { status: "running", progress: 40 }) });
  add("PipelineStepper v", { component: "PipelineStepper", title: LONG, orientation: "vertical", steps: items(4, { status: "done" }) });
  add("TriageList", { component: "TriageList", title: LONG, items: items(3, { actions: [{ id: "r", label: LONG, kind: "reply" }, { id: "x", label: WORD }] }) });
  add("ControlGrid", {
    component: "ControlGrid", title: LONG, columns: 2, activeScene: "s1",
    scenes: [{ id: "s1", label: LONG }, { id: "s2", label: WORD }],
    tiles: [
      { id: "t1", label: LONG, kind: "toggle", value: true, subtitle: LINK, icon: "Sun" },
      { id: "t2", label: WORD, kind: "slider", value: 40, unit: "% brightness", min: 0, max: 100 },
      { id: "t3", label: LONG, kind: "stepper", value: 72, unit: "°F setpoint", min: 60, max: 80, step: 1 },
      { id: "t4", label: WORD, kind: "counter", value: 1234567 },
      { id: "t5", label: LONG, kind: "confirmToggle", value: false },
    ],
  });
  for (const columns of [1, 3]) add(`ControlGrid ${columns}col`, { component: "ControlGrid", columns, tiles: items(3, { kind: "toggle", value: true }) });
  add("CompareCards", { component: "CompareCards", title: LONG, options: items(3), selected: "i1" });
  add("SlotGrid", { component: "SlotGrid", title: LONG, days: [{ label: LONG, slots: items(5) }, { label: WORD, slots: items(2, { disabled: true }) }] });
  add("OptionList inline", { component: "OptionList", presentation: "inline", title: LONG, subtitle: LINK, options: items(3), selected: "i0", confirmLabel: LONG, action: act });
  add("OptionList sheet", { component: "OptionList", presentation: "sheet", title: LONG, options: items(3), triggerLabel: LONG + " " + WORD, triggerVariant: "row" });
  add("TaskCard", { component: "TaskCard", title: LONG, summary: LINK, status: WORD, priority: "urgent", botName: "Glory the Extremely Verbose Coding Partner", due: META, action: act, actionLabel: LONG });
  add("ApprovalCard", { component: "ApprovalCard", title: LONG, summary: LINK, risk: "high", approveLabel: LONG, rejectLabel: WORD, approveAction: act, rejectAction: act });
  add("NutritionFacts", {
    component: "NutritionFacts", title: LONG, subtitle: WORD, servings: LONG, servingSize: LINK, calories: 1234,
    nutrients: [{ name: LONG, amount: NUM, dailyValue: "1234%", bold: true }, { name: WORD, amount: WORD, indent: 2 }], vitamins: [{ name: WORD, amount: NUM }], footnote: LONG,
  });
  add("Banner", {
    component: "Banner", tone: "rain", heroValue: "53.6°F and falling", heroSubtitle: LONG + " " + WORD,
    stats: [{ value: NUM, label: LONG }, { value: WORD, label: WORD }, { value: "99%", label: LONG }],
    segments: [{ startPct: 0, widthPct: 40, tone: "work", label: LONG }, { startPct: 50, widthPct: 50, tone: "accent", label: WORD }], axisLabels: [WORD, LONG, "6p"],
  });
  add("BotAvatar", { component: "BotAvatar", name: "Glory the Extremely Verbose Coding Partner " + WORD, role: LONG, status: "working", size: "lg" });
  add("Collapsible", { component: "Collapsible", label: LONG + " " + WORD, variant: "card", defaultOpen: true, child: "t" }, [{ id: "t", component: "Text", text: LINK }]);
  add("Collapsible row", { component: "Collapsible", label: LONG, variant: "row", defaultOpen: true, child: "t" }, [{ id: "t", component: "Text", text: LONG }]);
  add("CardDeck", {
    component: "CardDeck", title: LONG, subtitle: LINK, steps: [{ id: "s1", label: LONG, subtitle: WORD, child: "t" }, { id: "s2", label: WORD, child: "t" }],
  }, [{ id: "t", component: "Text", text: LONG + " " + LINK }]);
  add("QuestionCard", {
    component: "QuestionCard",
    questions: [{ id: "q", prompt: LONG + " " + WORD, description: LINK, options: [{ id: "a", label: LONG, description: LINK, badge: WORD }, { id: "b", label: WORD }] }],
  });
  // Basic catalog
  add("Row of Text", { component: "Row", children: ["a", "b", "c"] }, [
    { id: "a", component: "Text", text: META, variant: "caption" },
    { id: "b", component: "Text", text: LINK, variant: "h3" },
    { id: "c", component: "Text", text: WORD, variant: "body" },
  ]);
  add("Row of Buttons", { component: "Row", children: ["b1", "b2", "b3"] }, [
    ...["b1", "b2", "b3"].map((id) => ({ id, component: "Button", child: `${id}l`, action: act, variant: "primary" })),
    ...["b1l", "b2l", "b3l"].map((id) => ({ id, component: "Text", text: LONG })),
  ]);
  add("Button", { component: "Button", labelTemplate: LONG + " " + WORD, action: act });
  add("Card > Row", { component: "Card", child: "r" }, [
    { id: "r", component: "Row", justify: "spaceBetween", children: ["l", "v"] },
    { id: "l", component: "Text", text: LONG, variant: "h2" },
    { id: "v", component: "Text", text: WORD, variant: "h1" },
  ]);
  add("Tabs", { component: "Tabs", tabs: [{ title: LONG, child: "t" }, { title: WORD, child: "t" }, { title: LINK, child: "t" }] }, [{ id: "t", component: "Text", text: LINK }]);
  add("Form", { component: "Column", children: ["tf", "cb", "cp", "sl", "dt"] }, [
    { id: "tf", component: "TextField", label: LONG + " " + WORD, value: LINK, placeholder: LONG },
    { id: "cb", component: "CheckBox", label: LONG + " " + WORD, value: true },
    { id: "cp", component: "ChoicePicker", label: LONG, options: [{ label: LONG, value: "a" }, { label: WORD, value: "b" }], value: ["a"], displayStyle: "chips" },
    { id: "sl", component: "Slider", label: LONG + " " + WORD, min: 0, max: 100, value: 40 },
    { id: "dt", component: "DateTimeInput", label: LONG, value: "2026-12-06T08:00:00", enableDate: true, enableTime: true },
  ]);
  return out;
}

