// What a card still asks of a person: surfaces built to reach each branch of the decision rules, and
// the small functions under them.
import { host, rec, share, fuzz } from "./lib.mjs";

const BASIC = host.A2UI_BASIC_CATALOG_ID;
const BOTKINS = host.A2UI_BOTKINS_CATALOG_ID;
const ev = (name, context) => ({ event: { name, ...(context ? { context } : {}) } });
const txt = (id, text) => ({ id, component: "Text", text });
const btn = (id, name, label = id, extra = {}) => [{ id, component: "Button", child: `${id}_t`, action: ev(name), ...extra }, txt(`${id}_t`, label)];
const col = (...children) => ({ id: "root", component: "Column", children });
const surf = (components, extra = {}) => ({ surfaceId: "s1", version: "1.0", catalogId: BOTKINS, components, dataModel: {}, ...extra });
const question = (id, prompt, labels, extra = {}) => ({ id, prompt, options: labels.map((label, i) => ({ id: `o${i}`, label })), ...extra });
const qcard = (extra = {}) => ({ id: "q", component: "QuestionCard", questions: [question("q1", "Which?", ["A", "B"]), question("q2", "Pace?", ["Fast", "Slow"], { allowCustom: true })], ...extra });
const ack = (extra = {}) => ({ id: "q", component: "QuestionCard", questions: [question("q1", "FYI", ["Got it"])], ...extra });

export async function run() {
  const surfaces = {
    button_approve: surf([col("a", "b"), ...btn("a", "approve", "Approve"), ...btn("b", "reject", "Reject")]),
    button_submit: surf([col("t", "go"), { id: "t", component: "TextField", label: "Name", value: { "@path": "/name" } }, ...btn("go", "submit", "Send")]),
    button_utility: surf([col("a", "b", "c", "d", "e"), ...btn("a", "open_page", "Open"), ...btn("b", "copy_link"), ...btn("c", "x", "Got it"), ...btn("d", "ack_thing", "Hmm"), ...btn("e", "mark_read")]),
    button_destructive: surf([col("a"), ...btn("a", "delete_all", "Delete")]),
    button_confirm: surf([col("a"), ...btn("a", "go", "Go", { confirm: { prompt: "Sure?" } })]),
    button_dispatch: surf([col("a"), ...btn("a", "dispatch", "Ask")], { dispatch: { prompt: "do it" } }),
    button_dispatch_none: surf([col("a"), ...btn("a", "dispatch", "Ask")]),
    button_dispatch_ctx: surf([col("a"), { id: "a", component: "Button", child: "a_t", action: ev("dispatch", { prompt: "from context" }) }, txt("a_t", "Ask")]),
    button_noop: surf([col("a", "b", "c", "d"), ...btn("a", "noop"), ...btn("b", "dismiss"), ...btn("c", "open_frame"), ...btn("d", "goal_letter_mark_read")]),
    button_payment: surf([col("a"), ...btn("a", "payment_pay", "Pay")]),
    button_confirmlike: surf([col("a", "b"), ...btn("a", "confirm", "Confirm"), ...btn("b", "other", "Other")]),
    button_pref: surf([col("c", "a", "b"), { id: "c", component: "CheckBox", label: "Opt", value: { "@path": "/o" } }, ...btn("a", "save", "Save"), ...btn("b", "other", "Other")]),
    button_slider: surf([col("c", "a"), { id: "c", component: "Slider", label: "Vol", value: { "@path": "/v" }, min: 0, max: 10 }, ...btn("a", "apply", "Apply")]),
    button_label_template: surf([col("a"), { id: "a", component: "Button", labelTemplate: "Open {{name}}", action: ev("open_item") }]),
    button_label_template_ack: surf([col("a"), { id: "a", component: "Button", labelTemplate: "Got it", action: ev("something") }]),
    button_noaction: surf([col("a"), { id: "a", component: "Button", child: "t" }, txt("t", "x")]),
    button_ack_text: surf([col("a", "b", "c"), ...btn("a", "reply", "OK"), ...btn("b", "reply2", "Thanks!"), ...btn("c", "reply3", "👍")]),
    workflow_resume: surf([col("a"), ...btn("a", "anything", "Do")], { workflow: { onAction: "resume" } }),
    workflow_trigger: surf([col("a"), ...btn("a", "anything", "Do")], { workflow: { onAction: "trigger" } }),
    workflow_other: surf([col("a"), ...btn("a", "anything", "Do")], { workflow: { onAction: "none" } }),
    members: surf([col("a"), ...btn("a", "approve", "Approve")], { allowMembers: true }),
    members_dispatch: surf([col("a"), ...btn("a", "dispatch", "Ask")], { allowMembers: true, dispatch: { prompt: "p" } }),
    deleted: surf([col("a"), ...btn("a", "approve")], { deleted: true }),
    state_closed: surf([col("a"), ...btn("a", "approve")], { state: "closed" }),
    state_open: surf([col("a"), ...btn("a", "approve")], { state: "open" }),
    plan_draft: surf([col("a", "b", "c"), ...btn("a", "plan_accept", "Accept"), ...btn("b", "plan_change", "Change"), ...btn("c", "other", "Other")], { hostPlan: { status: "draft" } }),
    plan_done: surf([col("a"), ...btn("a", "plan_accept", "Accept")], { hostPlan: { status: "accepted" } }),
    checkout: surf([col("payment_wallet", "payment_review", "x"), ...btn("payment_wallet", "payment_wallet", "Wallet"), ...btn("payment_review", "payment_review", "Review"), ...btn("x", "other")], { surfaceId: "payment_approval_1" }),
    checkout_off: surf([col("payment_wallet"), ...btn("payment_wallet", "payment_wallet", "Wallet")], { surfaceId: "payment_approval_2", hostPayment: false }),
    checkout_mismatch: surf([col("payment_wallet"), ...btn("payment_wallet", "something_else", "Wallet")], { surfaceId: "payment_approval_3" }),
    approval_card: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "Deploy?", approveAction: ev("approve"), rejectAction: ev("reject") }]),
    approval_acted_a: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "Deploy?", approveAction: ev("approve"), rejectAction: ev("reject") }], { acted: { "s1:ap:approve:approve:0": { at: 1 } } }),
    approval_acted_r: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "Deploy?", approveAction: ev("approve"), rejectAction: ev("reject") }], { acted: { "s1:ap:reject:reject:0": { at: 1 } } }),
    approval_status: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "Deploy?", status: "approved", approveAction: ev("approve"), rejectAction: ev("reject") }]),
    approval_bound: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "Deploy?", status: { "@path": "/st" }, approveAction: ev("approve"), rejectAction: ev("reject") }], { acted: { "s1:ap:approve:approve:0": 1 }, dataModel: { st: "pending" } }),
    approval_noaction: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "Deploy?" }]),
    approval_dismiss: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "x", approveAction: ev("dismiss"), rejectAction: ev("noop") }]),
    approval_payment: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "x", approveAction: ev("payment_ok"), rejectAction: ev("reject") }]),
    approval_dispatch: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "x", approveAction: ev("dispatch"), rejectAction: ev("reject") }]),
    approval_dispatch_p: surf([col("ap"), { id: "ap", component: "ApprovalCard", title: "x", approveAction: ev("Dispatch", { prompt: "p" }), rejectAction: ev("reject") }]),
    actionrow: surf([col("r"), { id: "r", component: "ActionRow", title: "Keep?", actions: [{ id: "keep", label: "Keep", action: ev("keep") }, { id: "drop", label: "Drop", action: ev("dismiss"), nextStatus: "dismissed" }] }]),
    actionrow_acted: surf([col("r"), { id: "r", component: "ActionRow", title: "Keep?", actions: [{ id: "keep", label: "Keep", action: ev("keep") }, { id: "drop", label: "Drop", action: ev("dismiss") }] }], { acted: { "s1:r:keep:keep:0": 1 } }),
    actionrow_acted_next: surf([col("r"), { id: "r", component: "ActionRow", title: "Keep?", actions: [{ id: "keep", label: "Keep", action: ev("keep"), nextStatus: "kept" }] }], { acted: { "s1:r:keep:keep:0": 1 } }),
    actionrow_acted_dismiss: surf([col("r"), { id: "r", component: "ActionRow", title: "Keep?", actions: [{ label: "Drop", action: ev("dismiss") }] }], { acted: { "s1:r:0:dismiss:0": 1 } }),
    actionrow_bound: surf([col("r"), { id: "r", component: "ActionRow", title: "Keep?", status: { "@path": "/st" }, actions: [{ id: "keep", label: "Keep", action: ev("keep") }] }], { acted: { "s1:r:keep:keep:0": 1 } }),
    actionrow_saved: surf([col("r"), { id: "r", component: "ActionRow", title: "Keep?", actions: [{ id: "keep", label: "Keep", action: ev("keep") }] }], { dataModel: { _botkinsAnswers: { [`k${JSON.stringify(["r", ""]).replaceAll("~", "~0").replaceAll("/", "~1")}`]: { status: "confirmed" } } } }),
    actionrow_status: surf([col("r"), { id: "r", component: "ActionRow", title: "Keep?", status: "confirmed", actions: [{ id: "keep", label: "Keep", action: ev("keep") }] }]),
    actionrow_utility: surf([col("r"), { id: "r", component: "ActionRow", title: "Keep?", actions: [{ id: "a", label: "Open", action: ev("open_x") }, { id: "b", label: "OK", action: ev("zzz") }, null, { id: "c", labelTemplate: "Got it", action: ev("yyy") }, { id: "d", label: "Delete", action: ev("delete_it") }] }]),
    actionrow_destructive: surf([col("r"), { id: "r", component: "ActionRow", title: "Keep?", actions: [{ id: "d", label: "Delete", action: ev("do_it") }] }]),
    question: surf([col("q"), qcard()]),
    question_ack: surf([col("q"), ack()]),
    question_ack_custom: surf([col("q"), { id: "q", component: "QuestionCard", questions: [question("q1", "FYI", ["OK"], { allowCustom: true })] }]),
    question_ack_workflow: surf([col("q"), ack()], { workflow: { onAction: "resume" } }),
    question_ack_dispatch: surf([col("q"), ack()], { dispatch: { prompt: "p" } }),
    question_ack_confirm: surf([col("q"), ack({ confirm: { prompt: "sure" } })]),
    question_ack_approve: surf([col("q"), ack({ submitAction: ev("approve_it") })]),
    question_ack_dispatch_event: surf([col("q"), ack({ submitAction: ev("dispatch") })]),
    question_ack_destructive: surf([col("q"), ack({ submitAction: ev("delete_x") })]),
    question_ack_multi: surf([col("q"), { id: "q", component: "QuestionCard", questions: [question("q1", "FYI", ["Got it", "Thanks"]), question("q2", "FYI", ["Noted."])] }]),
    question_ack_nonack: surf([col("q"), { id: "q", component: "QuestionCard", questions: [question("q1", "FYI", ["Got it", "Tell me more"])] }]),
    question_ack_empty: surf([col("q"), { id: "q", component: "QuestionCard", questions: [] }]),
    question_ack_bound: surf([col("q"), { id: "q", component: "QuestionCard", questions: { "@path": "/qs" } }], { dataModel: { qs: [question("q1", "FYI", ["Understood"])] } }),
    question_invisible: surf([col("q"), { id: "q", component: "QuestionCard", questions: [{ id: "q1", prompt: "", options: [{ id: "a", label: "A" }] }, { id: "q2", prompt: "P", options: [{ id: "a", label: "" }] }] }]),
    question_notarray: surf([col("q"), { id: "q", component: "QuestionCard", questions: "x" }]),
    question_submitted: surf([col("q"), qcard()], { acted: { "s1:q:question_card.submit:0": { answers: { q1: { optionId: " o1 " }, q2: { customText: "Hi" }, __proto__: { x: 1 }, bad: 5, q3: { optionId: " " } } } } }),
    question_submitted_alt: surf([col("q"), qcard({ submitAction: ev("go") })], { acted: { "s1:q:submit:go:0": { answers: { q1: { optionId: "o1" } } } } }),
    question_dismissed: surf([col("q"), qcard({ dismissAction: ev("dismiss_it") })], { acted: { "s1:q:dismiss_it:0": 1 } }),
    question_status_data: surf([col("q"), qcard({ status: { "@path": "/st" } })], { dataModel: { st: " Dismissed " } }),
    question_answers_data: surf([col("q"), qcard({ answersPath: "/ans", activeIndex: { "@path": "/step" } })], { dataModel: { ans: { q1: { optionId: "o0" }, q2: { customText: "x" }, c: 5 }, step: 1.7 } }),
    question_answers_scoped: surf([col("q"), qcard({ answersPath: "ans" })], { dataModel: { ans: { q1: { optionId: "o0" } } } }),
    question_in_list: surf([{ id: "root", component: "List", children: { componentId: "q", path: "/items" } }, qcard({ id: "q" })], { dataModel: { items: [{}, {}] } }),
    cardDeck: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1" }, { id: "s2", label: "Two", child: "c2", status: "done" }], completeAction: ev("finish"), completedPath: "/done" }, ...btn("c1", "approve", "Approve"), ...btn("c2", "approve2", "Approve 2")]),
    cardDeck_done: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1" }], completeAction: ev("finish"), completedPath: "/done" }, ...btn("c1", "approve", "Approve")], { dataModel: { done: { s1: true } } }),
    cardDeck_done_list: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1" }], completeAction: ev("finish"), completedPath: "/done" }, ...btn("c1", "approve", "Approve")], { dataModel: { done: ["s1"] } }),
    cardDeck_done_text: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1" }], completeAction: ev("finish"), completedPath: "/done" }, ...btn("c1", "approve", "Approve")], { dataModel: { done: { s1: " Skipped " } } }),
    cardDeck_done_optional: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1" }], completeAction: ev("dismiss"), completedPath: "/done" }, ...btn("c1", "approve", "Approve")], { dataModel: { done: { s1: true } } }),
    cardDeck_done_label: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1" }], completeAction: ev("zzz"), completeActionLabel: "Open it", completedPath: "/done" }, ...btn("c1", "approve", "Approve")], { dataModel: { done: { s1: true } } }),
    cardDeck_done_confirm: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1" }], completeAction: ev("open_x"), confirm: { prompt: "sure" }, completedPath: "/done" }, ...btn("c1", "approve", "Approve")], { dataModel: { done: { s1: true } } }),
    cardDeck_bound: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1", status: { "@path": "/st" } }], completeAction: ev("finish") }, ...btn("c1", "approve", "Approve")], { dataModel: { st: "done" } }),
    cardDeck_bound_pending: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1", status: { "@path": "/st" } }], completeAction: ev("finish"), completedPath: "/done" }, ...btn("c1", "approve", "Approve")], { dataModel: { st: "pending", done: { s1: true } } }),
    cardDeck_empty: surf([col("d"), { id: "d", component: "CardDeck", steps: [], completeAction: ev("finish") }]),
    cardDeck_acted: surf([col("d"), { id: "d", component: "CardDeck", steps: [{ id: "s1", label: "One", child: "c1" }], completeAction: ev("finish"), completedPath: "/done" }, ...btn("c1", "approve", "Approve")], { dataModel: { done: { s1: true } }, acted: { "s1:d:complete:finish:0": 1 } }),
    modal: surf([col("m"), { id: "m", component: "Modal", trigger: "mt", content: "mc" }, ...btn("mt", "open_modal", "Open"), ...btn("mc", "approve", "Approve")]),
    optionList_sheet: surf([col("o"), { id: "o", component: "OptionList", presentation: "sheet", options: [{ id: "a", title: "A" }], trigger: "t" }, ...btn("t", "approve", "Go")]),
    tabs: surf([{ id: "root", component: "Tabs", tabs: [{ title: "T1", child: "a" }, { title: "T2", child: "b" }] }, ...btn("a", "approve"), ...btn("b", "reject")]),
    list_items: surf([{ id: "root", component: "List", children: { componentId: "row", path: "/items" } }, { id: "row", component: "Column", children: ["b"] }, ...btn("b", "approve", "Approve")], { dataModel: { items: [1, 2, 3] } }),
    list_items_acted: surf([{ id: "root", component: "List", children: { componentId: "row", path: "/items" } }, { id: "row", component: "Column", children: ["b"] }, ...btn("b", "approve", "Approve")], { dataModel: { items: [1, 2, 3] }, acted: { "s1:b:approve:1": 1 } }),
    list_items_rel: surf([{ id: "root", component: "Card", child: "l" }, { id: "l", component: "List", children: { componentId: "b", path: "items" } }, ...btn("b", "approve", "Approve")], { dataModel: { items: [1, 2] } }),
    list_many: surf([{ id: "root", component: "List", children: { componentId: "b", path: "/items" } }, ...btn("b", "approve", "Approve")], { dataModel: { items: Array.from({ length: 60 }, (_, i) => i) } }),
    list_notarray: surf([{ id: "root", component: "List", children: { componentId: "b", path: "/items" } }, ...btn("b", "approve", "Approve")], { dataModel: { items: "x" } }),
    deep: surf([{ id: "root", component: "Card", child: "n1" }, ...Array.from({ length: 30 }, (_, i) => ({ id: `n${i + 1}`, component: "Card", child: `n${i + 2}` })), ...btn("n31", "approve")]),
    cycle: surf([{ id: "root", component: "Card", child: "root" }]),
    missing_child: surf([{ id: "root", component: "Card", child: "ghost" }]),
    fallback_unsupported: surf([col("a", "b"), ...btn("a", "approve", "Approve"), { id: "b", component: "FutureThing", x: 1 }], { catalogId: "https://future.example/c.json" }),
    fallback_unsupported_basic: surf([col("a", "b"), ...btn("a", "approve", "Approve"), { id: "b", component: "FutureThing", x: 1 }], { catalogId: BASIC }),
    fallback_link: surf([col("a"), { id: "a", component: "Button", child: "a_t", action: { functionCall: { "@call": "openUrl", args: { url: "https://example.com" } } } }, txt("a_t", "Visit"), { id: "z", component: "Zed" }], { catalogId: "https://future.example/c.json" }),
    no_catalog: surf([col("a"), ...btn("a", "approve", "Approve")], { catalogId: undefined }),
    basic_catalog: surf([col("a", "b"), ...btn("a", "approve", "Approve"), { id: "b", component: "TextField", label: "L", value: { "@path": "/x" } }], { catalogId: BASIC }),
    multi_scope: surf([{ id: "root", component: "Column", children: ["a", "l"] }, ...btn("a", "approve", "Approve"), { id: "l", component: "List", children: { componentId: "rb", path: "/items" } }, ...btn("rb", "submit_it", "Send")], { dataModel: { items: [1, 2] } }),
    form_buttons: surf([col("f", "a", "b"), { id: "f", component: "DateTimeInput", value: { "@path": "/d" } }, ...btn("a", "whatever", "Whatever"), ...btn("b", "reject", "Reject")]),
    nested_children: surf([{ id: "root", component: "Row", children: ["a"] }, { id: "a", component: "Card", child: "b" }, ...btn("b", "approve")]),
    nonobject_components: { surfaceId: "s1", components: [null, { id: "root", component: "Card", child: "x" }, 5], dataModel: {} },
    no_components: { surfaceId: "s1", dataModel: {} },
    data_override: surf([col("a"), ...btn("a", "approve", "Approve")], { dataModel: { x: 1 } }),
    approval_two: surf([col("a1", "a2"), { id: "a1", component: "ApprovalCard", title: "One", approveAction: ev("approve") }, { id: "a2", component: "ApprovalCard", title: "Two", approveAction: ev("approve") }]),
    approval_two_buttons: surf([col("a", "b"), ...btn("a", "approve", "Approve"), ...btn("b", "deny", "Deny")]),
    approval_plain_cased: surf([col("a"), ...btn("a", "Approve.now", "Go")]),
    approval_dashed: surf([col("a"), ...btn("a", "reject-this", "Go")]),
    answer_event: surf([col("a", "b", "c"), ...btn("a", "choose:one", "One"), ...btn("b", "yes", "Yes"), ...btn("c", "respond", "Respond")]),
  };
  for (const [name, surface] of Object.entries(surfaces)) {
    const ref = share(`dec:${name}`, surface);
    await rec("decisions", "surfacePending", [ref], (s) => host.pendingA2uiDecisions(s));
    await rec("decisions", "bundle", [ref], bundle);
    await rec("decisions", "summary", [ref], (s) => host.summarizeA2uiSurface(s));
  }
  for (const dm of [{}, { x: 1, items: [1] }, { done: { s1: true } }, { st: "done", done: { s1: true } }, { ans: { q1: { optionId: "o0" } } }, { _botkinsAnswers: {} }, { qs: [] }, null, "x", 5]) {
    for (const name of ["question_answers_data", "cardDeck", "actionrow_saved", "list_items", "button_label_template"]) {
      await rec("decisions", "pendingData", [share(`dec:${name}`, surfaces[name]), dm], (s, d) => host.pendingA2uiDecisions(s, d));
    }
  }
  for (const name of ["button_approve", "approval_card", "question", "cardDeck", "actionrow"]) {
    await fuzz("decisions", "surfacePending", `dec:${name}`, surfaces[name], (s) => host.pendingA2uiDecisions(s), { perField: 2, perShape: 5, depth: 4 });
  }

  // ── the small functions ──
  const comps = [
    { id: "t", component: "TextField", label: "L", value: { "@path": "/name" } }, { id: "t", component: "TextField", value: "init" }, { id: "t", component: "TextField" }, { id: "t", component: "ChoicePicker", selected: "a" }, { id: "t", component: "ChoicePicker", selectedId: "b" }, { id: "t", component: "ChoicePicker", selected: { "@path": "/sel" } }, { id: "t", component: "ChoicePicker", selected: "a", selectedId: "b" }, { id: "q", component: "QuestionCard", answersPath: "/ans" }, { id: "q", component: "QuestionCard", answersPath: "ans" }, { id: "q", component: "QuestionCard" }, { id: "x".repeat(200), component: "QuestionCard" }, { id: "a~b/c", component: "QuestionCard" }, { id: "😀".repeat(100), component: "QuestionCard" }, { id: "r", component: "ActionRow", status: "pending" }, { id: "r", component: "ActionRow", status: { "@path": "/st" } }, { id: "r", component: "ActionRow", status: 5 },
  ];
  const ctxs = [{}, { scopePath: "/items/0", itemIndex: 0 }, { scopePath: "/items/1/", itemIndex: 1 }, { scopePath: "/items/2" }, { itemIndex: 3 }];
  const data = { name: "Ada", sel: "z", ans: { q1: { optionId: "o1" } }, st: "pending", items: [{ name: "n0" }], _botkinsAnswers: {} };
  const dataSaved = { ...data, _botkinsAnswers: { [`k${JSON.stringify(["t", ""]).replaceAll("~", "~0").replaceAll("/", "~1")}`]: { selected: "saved", value: "v" } } };
  for (const comp of comps) {
    for (const ctx of ctxs) {
      for (const field of ["value", "selected", "answers", "activeIndex", "status"]) await rec("decisions", "answerField", [comp, field, data, ctx], (c, f, d, x) => host.a2uiAnswerField(c, f, d, x));
      await rec("decisions", "answerField", [comp, "selected", dataSaved, ctx], (c, f, d, x) => host.a2uiAnswerField(c, f, d, x));
    }
  }
  const acted = { "s1:src:go:0": { a: 1 }, "s1:src:go:2": { a: 2 }, "s1:src:go": { a: 3 }, "s1:src:no_index": { a: 4 } };
  const actions = [ev("go"), ev(" go "), ev("no_index"), ev("missing"), ev(""), ev(5), { event: {} }, {}, undefined, null, { event: null }, "go", { event: { name: "g".repeat(200) } }];
  for (const action of actions) for (const ctx of [{}, { itemIndex: 0 }, { itemIndex: 2 }, { itemIndex: 7 }]) {
    await rec("decisions", "receipt", [{ surfaceId: "s1", acted }, "src", action, ctx], (s, src, a, c) => nul(host.a2uiActionReceipt(s, src, a, c)));
  }
  for (const surface of [{ surfaceId: "s1" }, { surfaceId: "s1", acted: null }, { surfaceId: "s1", acted: {} }, { surfaceId: "S".repeat(100), acted: { [`${"S".repeat(100)}:${"c".repeat(40)}:go:0`.slice(0, 128)]: { cut: 1 } } }]) {
    await rec("decisions", "receipt", [surface, "c".repeat(40), ev("go"), {}], (s, src, a, c) => nul(host.a2uiActionReceipt(s, src, a, c)));
  }
  const spaces = [[], [{ id: "a", name: "Alpha" }], [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }]];
  for (const reference of ["a", "alpha", "A", "Alpha", "b", "beta", "nope", "", "  a  ", 5, null, undefined, { id: "a" }]) {
    for (const list of [spaces[1], spaces[2], [{ id: "a", name: "Alpha", builtin: true }, { id: "a2", name: "Alpha", mine: true }], [{ id: "a", name: "Alpha", builtin: true }, { id: "a2", name: "Alpha" }], [{ id: "a", name: "x", builtin: true }], [{ name: "NoId" }], [null, { id: "a" }], [{ id: "a", name: "Alpha", builtin: true }, { id: "b", name: "alpha", mine: false }], spaces[0]]) {
      await rec("decisions", "space", [list, reference], (l, r) => nul(host.resolveAccessibleSpace(l, r)));
    }
  }
  const checkComps = [{ "@checks": [{ condition: { "@call": "required", args: { value: { "@path": "/name" } } }, message: "Name is required" }] }, { "@checks": [{ condition: { "@call": "required", args: { value: { "@path": "/missing" } } }, message: "Needed" }, { condition: { "@call": "length", args: { value: { "@path": "/name" }, min: 5 } }, message: "Too short" }, { condition: true, message: "fine" }, { condition: false, message: "never" }] }, { "@checks": [] }, { "@checks": "x" }, {}, { "@checks": [null, 5, { condition: { valid: false }, message: "bad" }, { message: "no condition" }, { condition: false }, { condition: false, message: 5 }, { condition: { "@call": "email", args: { value: "x" } }, message: "email" }] }];
  for (const comp of checkComps) for (const ctx of ctxs.slice(0, 2)) await rec("decisions", "evaluateChecks", [comp, data, ctx], (c, d, x) => host.evaluateChecks(c, d, x));
  const events = [ev("go", { a: { "@path": "/name" }, b: 5, c: { "@call": "formatString", args: { value: "x ${/name}" } } }), { event: { name: "go", userMessage: "Hi {{name}}", context: {} } }, { event: { name: "go", userMessage: { "@path": "/name" } } }, { event: { name: "go", userMessage: "" } }, { event: { name: "go", context: { u: { "@path": "/nope" }, n: null } } }, { event: { name: 5 } }, { event: "x" }, { event: { name: "go", context: 5 } }, { event: { name: "go", context: [] } }, { functionCall: { "@call": "openUrl", args: { url: "https://example.com" } } }, {}, null, undefined, 5, { event: { name: "" } }, { event: { name: "go", context: { "@path": "/ans" } } }, { event: { name: "go", context: { deep: { x: { "@path": "/items/0/name" } } } } }];
  for (const action of events) for (const ctx of ctxs.slice(0, 3)) await rec("decisions", "actionEvent", [action, data, ctx], (a, d, x) => nul(host.resolveActionEvent(a, d, x)));
}

const nul = (x) => (x === undefined ? null : x);

function bundle(surface) {
  const data = surface.dataModel ?? {};
  const out = {};
  const guard = (f) => { try { return f(); } catch (e) { return `throws ${e.name}`; } };
  for (const comp of surface.components ?? []) {
    if (!comp || typeof comp !== "object") continue;
    const key = comp.id;
    for (const ctx of [{}, { scopePath: "/items/1", itemIndex: 1 }]) {
      const tag = `${key}${ctx.scopePath ?? ""}`;
      out[tag] = [
        guard(() => host.resolveDecisionStatus(surface, comp, data, ctx)),
        comp.component === "QuestionCard" ? guard(() => host.resolveQuestionCardState(surface, comp, data, ctx)) : null,
        comp.component === "QuestionCard" ? guard(() => host.isA2uiAcknowledgement(surface, comp, data, ctx)) : null,
        guard(() => host.a2uiAnswerField(comp, "selected", data, ctx)),
      ];
    }
  }
  return out;
}
