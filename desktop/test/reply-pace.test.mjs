// The pace of a reply's words (src/shared/replyPace.ts) on a clock the test moves.
import assert from "node:assert/strict";
import test from "node:test";
import { cleanCut, createReplyArrivals, createReplyPacer, landingRelease, releaseIn, REPLY_FADE, REPLY_PACE } from "../src/shared/replyPace.ts";

function clock() {
  let now = 1000;
  let timers = [];
  return {
    now: () => now,
    later(run, ms) {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return () => { timers = timers.filter((other) => other !== timer); };
    },
    waiting: () => timers.length,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((timer) => timer !== next);
        now = next.at;
        next.run();
      }
      now = end;
    },
  };
}
const prose = (length) => "The quick brown fox jumps over the lazy dog near the river bank. ".repeat(Math.ceil(length / 65)).slice(0, length);

/** Plays batches into a pacer and records each release with when its text had arrived. */
function play(batches, { shown = 0, on = true } = {}) {
  const time = clock();
  const pacer = createReplyPacer({ text: "", shown, on, clock: time });
  const releases = [];
  const arrivals = [];
  pacer.subscribe(() => releases.push({ ...pacer.view().release, at: time.now(), text: pacer.view().text }));
  let text = "";
  for (const [wait, add] of batches) {
    time.advance(wait);
    text += add;
    arrivals.push({ to: text.length, at: time.now() });
    pacer.receive(text, on);
  }
  return { time, pacer, releases, arrivals, text };
}
/** When each character starts to appear, less when it arrived. */
function lags({ releases, arrivals }) {
  const out = [];
  for (const release of releases) for (let at = release.from; at < release.to; at++) {
    out.push(release.at + (at - release.from) * release.pace - arrivals.find((batch) => batch.to > at).at);
  }
  return out;
}

for (const [name, gaps] of [["125 ms", [125]], ["200 ms", [200]], ["irregular", [40, 260, 90, 180, 15, 320, 125]]]) {
  for (const size of [20, 70, 400]) {
    test(`${size} characters every ${name}: steady, in order, never past the limit, and exact`, () => {
      const source = prose(size * 40);
      const played = play(Array.from({ length: 40 }, (_, i) => [gaps[i % gaps.length], source.slice(i * size, (i + 1) * size)]));
      played.time.advance(1000);
      assert.equal(played.pacer.view().text, source);
      assert.equal(played.time.waiting(), 0, "no timer once everything shows");
      let at = 0;
      for (const release of played.releases) {
        assert.equal(release.from, at);
        assert.ok(release.pace <= REPLY_FADE.STAGGER_MS);
        at = release.to;
      }
      const worst = Math.max(...lags(played));
      assert.ok(worst <= REPLY_PACE.LAG_MS, "waited " + worst);
      if (size <= REPLY_PACE.LINE_CHARS) assert.ok(played.releases.length <= 40, "a slow reply draws once for each batch");
      if (size === 400 && gaps.length === 1) {
        const most = Math.max(...played.releases.slice(4).map((release) => release.to - release.from));
        assert.ok(most <= size * 0.62, "no batch lands as a block: " + most);
        // The next batch finds little or nothing still waiting, so the words neither stop nor pile up.
        const spans = played.releases.slice(6).map((release, i, all) => (all[i + 1]?.at ?? release.at) - release.at);
        assert.ok(Math.max(...spans) <= gaps[0], "no pause longer than a batch");
      }
    });
  }
}

test("a reply that comes in one batch starts at once and is all there quickly", () => {
  const played = play([[0, prose(600)]]);
  assert.ok(played.releases[0].to > 0 && played.releases[0].to < 600);
  played.time.advance(REPLY_PACE.LAG_MS);
  assert.equal(played.pacer.view().text, prose(600));
  assert.equal(played.time.waiting(), 0);
});

test("the end of a reply takes no longer than its short limit", () => {
  const { pacer, time, text } = play([[0, prose(100)], [125, prose(900)]]);
  pacer.receive(text, true, true);
  time.advance(REPLY_PACE.END_MS);
  assert.equal(pacer.view().text, text);
  assert.equal(time.waiting(), 0);
});

test("hidden, Reduce Motion or the setting off: everything shows as it comes and nothing runs", () => {
  const played = play([[0, prose(900)], [125, prose(900)]], { on: false });
  assert.equal(played.time.waiting(), 0);
  assert.deepEqual(played.releases.map((release) => release.text.length), [900, 1800]);
  assert.ok(played.releases.every((release) => release.pace === undefined));
});

test("going out of view mid-batch shows the rest and stops the clock; coming back shows what was missed at once", () => {
  const { pacer, time, text } = play([[0, prose(900)]]);
  assert.equal(time.waiting(), 1);
  pacer.receive(text, false);
  assert.equal(pacer.view().text, text);
  assert.equal(time.waiting(), 0);
  time.advance(5000);
  pacer.receive(text, true);
  const missed = text + prose(2000);
  pacer.receive(missed, true);
  assert.deepEqual([pacer.view().text, pacer.view().release, time.waiting()], [missed, undefined, 0]);
  time.advance(125);
  pacer.receive(missed + "And on it goes.", true);
  assert.equal(pacer.view().release.from, missed.length, "the next words are animated again");
});

test("text that was changed or cut short is shown as it is", () => {
  const { pacer, time } = play([[0, prose(300)]]);
  time.advance(400);
  for (const text of ["Something else entirely.", "Something", ""]) {
    pacer.receive(text, true);
    assert.deepEqual([pacer.view().text, time.waiting()], [text, 0]);
  }
});

test("a reconnect that sends the reply again repeats nothing", () => {
  const { pacer, time, text, releases } = play([[0, prose(300)], [125, prose(200)]]);
  time.advance(400);
  const count = releases.length;
  pacer.receive(text, true);
  assert.equal(releases.length, count);
  pacer.receive(text + "More words here.", true);
  assert.equal(releases.at(-1).from, text.length);
});

test("stopping keeps what shows and leaves no timer", () => {
  const { pacer, time } = play([[0, prose(900)]]);
  pacer.stop();
  assert.equal(time.waiting(), 0);
});

test("a cut never splits an emoji, a flag, a combined letter or a syllable", () => {
  const segments = new Intl.Segmenter("en", { granularity: "grapheme" });
  const text = "a👨‍👩‍👧‍👦é🇺🇸🇫🇷👍🏽1️⃣🏴󠁧󠁢󠁥󠁮󠁧󠁿한न\u093f\r\nمرحبا";
  const whole = new Set([...segments.segment(text)].map((part) => part.index).concat(text.length));
  for (let at = 0; at <= text.length; at++) if (cleanCut(text, at)) assert.ok(whole.has(at), "cut at " + at);
  for (const unit of ["👨‍👩‍👧‍👦", "🇺🇸", "👍🏽", "e\u0301", "漢字", "ไทย"]) {
    const long = unit.repeat(300);
    const ends = new Set([...segments.segment(long)].map((part) => part.index).concat(long.length));
    const { releases, time } = play([[0, long]]);
    time.advance(400);
    for (const release of releases) assert.ok(ends.has(release.to), unit + " cut at " + release.to);
  }
});

test("half an emoji at the end of a batch waits for the rest of it", () => {
  for (const [first, rest] of [["Hi 👨‍", "👩‍👧"], ["Hi 🇺", "🇸"], ["Hi 👍".slice(0, -1), "👍".slice(-1)]]) {
    const { pacer, time } = play([[0, first]]);
    assert.equal(pacer.view().text, "Hi ", JSON.stringify(first));
    pacer.receive(first + rest, true);
    time.advance(400);
    assert.equal(pacer.view().text, first + rest);
  }
  assert.equal(play([[0, "Hi 🇺🇸"]]).pacer.view().text, "Hi 🇺🇸", "a whole flag doesn't wait");
});

test("a code block and a table come in whole, as far as they have arrived", () => {
  const code = "```js\n" + "const value = compute(input);\n".repeat(20) + "```\n";
  const table = "| Name | Count |\n| --- | --- |\n" + "| Some thing | 12 |\n".repeat(20);
  const link = "[a long label for this link](https://example.com/" + "path/".repeat(30) + ") ";
  for (const block of [code, table]) {
    const { releases, time } = play([[0, prose(200) + "\n\n" + block + "\n" + prose(400)]]);
    time.advance(500);
    const start = 202;
    for (const { to } of releases) assert.ok(to <= start || to >= start + block.length, "cut inside at " + (to - start));
  }
  const { releases, time, text } = play([[0, prose(100) + " " + link + prose(400)]]);
  time.advance(500);
  const url = text.indexOf("https:");
  for (const { to } of releases) assert.ok(to <= url || to > url + 160, "a link goes on whole");
});

test("a finished message carries on from the live text, once", () => {
  const time = clock();
  const seen = createReplyArrivals(time);
  const reply = "word".repeat(125);
  assert.equal(seen.liveFrom("c", reply), 500, "a chat nobody watches shows at once");
  const stop = seen.watch("c");
  assert.equal(seen.liveFrom("c", reply), 500, "opened mid-reply: shown at once");
  time.advance(2000);
  seen.turn("c", "r1");
  assert.equal(seen.liveFrom("c", reply), 0, "a reply that starts while the chat is open is new");
  seen.drew("c", reply.slice(0, 400));
  time.advance(100);
  const first = seen.landed("c", "m1", "r1", reply);
  assert.deepEqual([first.from, first.to], [400, 500]);
  seen.turn("c", undefined);
  time.advance(100);
  assert.deepEqual(seen.landed("c", "m1", "r1", reply), first, "drawn again as its links resolve: the same reveal goes on");
  time.advance(1000);
  assert.equal(seen.landed("c", "m1", "r1", reply), undefined, "scrolled away and back: at rest");
  assert.equal(seen.landed("c", "m0", "r0", reply), undefined, "history");
  stop();
  assert.equal(seen.landed("c", "m2", "r1", reply), undefined, "after a chat switch");
});

test("a stopped or failed turn keeps the words it had, without playing them again", () => {
  const time = clock();
  const seen = createReplyArrivals(time);
  seen.watch("c");
  time.advance(2000);
  seen.turn("c", "r1");
  seen.drew("c", "The part that came");
  seen.turn("c", undefined);
  assert.equal(seen.landed("c", "m1", "r1", "The part that came"), undefined);
  assert.equal(seen.landed("c", "m2", "r1", "The part that came\n\nStopped.").from, 18);
});

test("a reply that lands without live text is new only if its turn was seen under way, just now", () => {
  const time = clock();
  const seen = createReplyArrivals(time);
  seen.watch("c");
  time.advance(2000);
  assert.equal(seen.landed("c", "m1", "r1", "Done."), undefined, "no turn was under way");
  seen.turn("c", "r2");
  seen.turn("c", undefined);
  assert.equal(seen.landed("c", "m2", "r2", "Done.").from, 0);
  seen.turn("c", "r3");
  seen.turn("c", undefined);
  time.advance(5000);
  assert.equal(seen.landed("c", "m3", "r3", "Done."), undefined, "first scrolled to long after");
  seen.turn("c", "r4");
  seen.drew("c", "A different start");
  assert.equal(seen.landed("c", "m4", "r4", "Done."), undefined, "text that was rewritten shows as it is");
  assert.equal(seen.landed("c", "i1", undefined, "A different start, and more").from, 17, "a message written on the way carries on too");
});

test("each block gets its own share of a release", () => {
  const release = { from: 90, to: 130, pace: 2, at: 1000 };
  assert.equal(releaseIn(release, 0, 90), undefined);
  assert.deepEqual(releaseIn(release, 50, 100), { from: 40, to: 50, pace: 2, at: 1000 });
  assert.deepEqual(releaseIn(release, 102, 130), { from: 0, to: 28, pace: 2, at: 1024 }, "after the letters before it");
});

test("a landing starts all its letters within its limit", () => {
  for (const letters of [1, 40, 500, 20_000]) {
    const { pace } = landingRelease(100, 100 + letters, 0);
    assert.ok(pace <= REPLY_FADE.STAGGER_MS && pace * letters <= REPLY_PACE.LANDING_MS + 1e-6);
  }
});
