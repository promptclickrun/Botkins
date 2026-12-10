// Many chats and one very long chat for the demo computer (dev-host.mjs), to try the phone at the
// size a busy person really has: BOTKINS_DEV_CHATS=1200 adds that many chats, BOTKINS_DEV_LONG_CHAT=2000
// adds one chat of that many messages ("chat-long", pinned so it is easy to find). Everything is
// made from the index, so two runs give the same chats and a measurement can be repeated.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const TOPICS = ["Release notes", "Token refresh", "Pricing page", "Watch face", "Weekly plan", "Relay move", "Onboarding copy", "Crash on launch", "Board cleanup", "Invoice run", "Travel plan", "Reading list", "Voice latency", "Widget layout", "Docs pass", "Search ranking"];
const ASKS = ["Can you look at this again?", "What is left to do here?", "Summarize where this stands.", "Draft the next step.", "Check the numbers once more.", "Is anything blocking?"];
const ANSWERS = [
  "Two things are still open: the copy needs a final pass and the checklist is not reviewed.",
  "Done. I moved the open items to the board and marked the rest as shipped.",
  "It stands where it did yesterday: **one blocker**, the review, and nothing else waiting.",
  "Here is a draft. It keeps the short version first and the detail under it.",
  "The numbers hold. The only change is the yearly price, which went from $12 to $10 a seat.",
  "Nothing is blocking. The slow part is the build, which takes about nine minutes.",
];

/** A long reply with what a real one holds: headings, a list, a table and fenced code of `lines` lines. */
function longReply(i, lines) {
  const code = Array.from({ length: lines }, (_, n) => "  const step" + n + " = await run(" + JSON.stringify("stage-" + (n % 7)) + ", { retries: " + (n % 3) + ", index: " + (i + n) + " });").join("\n");
  return [
    "## Step " + i + ": what changed",
    "",
    "Here is the whole of it, short version first.",
    "",
    "**The short version:** move one piece at a time, keep the old path open for a day, and watch the error count after each move.",
    "",
    "1. Check that every computer runs this week's release.",
    "2. Write down which phones each computer serves.",
    "3. Pick a quiet hour: half past is better than the hour.",
    "",
    "| Stage | Owner | Status |",
    "| --- | --- | --- |",
    "| Prepare | Mira | Ready |",
    "| Move | Patch | Drafting |",
    "| Verify | Scout | Planned |",
    "",
    "```ts",
    "export async function move" + i + "() {",
    code,
    "  return true;",
    "}",
    "```",
    "",
    "> Nothing here needs a new phone build. The relay address is the only thing that changes.",
    "",
    "- The first move is the risky one.",
    "- After it, each move is the same five minutes.",
    "- Roll back by pointing the address at the old relay.",
  ].join("\n");
}

/**
 * Adds `chats` chats and, with `longChat` > 0, one chat of that many messages to a seeded state
 * (mock-backend.mjs seed()). Chats are spread over the bots and the last 120 days, newest first;
 * a few are unread, a few pinned, some filed in the state's sections, some archived.
 */
export function addBulk(state, { chats = 0, longChat = 0, now = Date.now() } = {}) {
  const bots = state.bots.filter((bot) => !bot.hidden);
  const sections = (state.sections ?? []).map((section) => section.id);
  for (let i = 0; i < chats; i++) {
    const bot = bots[i % bots.length];
    const time = now - Math.round((i + 1) * ((120 * DAY) / Math.max(1, chats)));
    const count = 2 + (i % 5) * 2;
    const messages = [];
    for (let m = 0; m < count; m++) {
      const user = m % 2 === 0;
      messages.push({ role: user ? "user" : "assistant", text: user ? ASKS[(i + m) % ASKS.length] : ANSWERS[(i + m) % ANSWERS.length], time: time - (count - m) * MIN, runId: "run-bulk-" + i + "-" + (m >> 1) });
    }
    state.chats.push({
      id: "chat-bulk-" + i,
      botId: bot.id,
      title: TOPICS[i % TOPICS.length] + " " + (i + 1),
      time,
      messages,
      ...(i % 19 === 3 && { unread: true }),
      ...(i % 400 === 7 && { pinned: true }),
      ...(sections.length && i % 11 === 5 && { sectionId: sections[i % sections.length] }),
      ...(i % 53 === 17 && { archived: true }),
    });
  }
  if (longChat > 0) {
    const bot = bots[1 % bots.length];
    const messages = [];
    for (let m = 0; m < longChat; m++) {
      const user = m % 2 === 0;
      const turn = m >> 1;
      // Every fifth reply is a long one; every twentieth holds a 300-line code block.
      const text = user ? ASKS[turn % ASKS.length] + " (" + (turn + 1) + ")" : turn % 5 === 0 ? longReply(turn, turn % 20 === 0 ? 300 : 30) : ANSWERS[turn % ANSWERS.length];
      messages.push({ role: user ? "user" : "assistant", text, time: now - (longChat - m) * 3 * MIN, runId: "run-long-" + turn });
    }
    state.chats.push({ id: "chat-long", botId: bot.id, title: "The long one", time: now - 5 * MIN, pinned: true, messages });
  }
  return state;
}
