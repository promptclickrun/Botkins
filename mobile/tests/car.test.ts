// CarPlay: what the car shows and when it may listen (src/features/car). The logic runs against
// hand-made calls, in every order a drive can bring.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AI_OFF_ERROR, AI_OFF_HERE } from "../link-host/ai-sharing.mjs";
import { NOT_CONNECTED, NOT_SENT, phoneCallProblem, phoneProblem } from "../src/features/voice/phase";
import { CAR_REASONS, CAR_ROSTER_MAX, CAR_STATES, type CarBot, CarProblem, carProblemLine, carState, carStateTitles, carTeam, carWords, EMPTY_WORDS, INTERRUPTION_MS, shorten } from "../src/features/car/model";
import { type CarCallState, type CarScreen, CarSession, type CarTeam } from "../src/features/car/session";

const listed = (names: string[], computer = "Studio") => names.map((name, i) => ({ id: `b${i}`, name, host: "h1", computer }));
const bots = carTeam(listed(["Gordie", "Alfie", "Glory"]));
const on: CarCallState = { status: "listening", muted: false, working: false };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function drive({ listens = true, team = { bots, main: bots[0], empty: "none" } as CarTeam, boot = async () => {}, sync = async (): Promise<unknown> => true } = {}) {
  const log: string[] = [];
  const screens: CarScreen[] = [];
  const calls: { bot: CarBot; tell: (state: CarCallState) => void; ended: number; mutes: boolean[] }[] = [];
  const world = { listens, team };
  const session = new CarSession({
    show: (screen) => screens.push(screen),
    boot, sync,
    team: () => world.team,
    listens: () => world.listens,
    call(bot, tell) {
      const one = { bot, tell, ended: 0, mutes: [] as boolean[] };
      calls.push(one);
      log.push(`call ${bot.id}`);
      return { mute: (muted) => one.mutes.push(muted), end: () => { one.ended++; log.push(`end ${bot.id}`); } };
    },
    release: () => log.push("release"),
  });
  return { session, log, screens, calls, world, last: () => screens.at(-1)! };
}

test("the team keeps the person's order, stops at eight and tells same names apart", () => {
  const many = carTeam(listed(["I", "H", "G", "F", "E", "D", "C", "B", "A"]));
  assert.equal(many.length, CAR_ROSTER_MAX);
  assert.deepEqual(many.map((bot) => bot.name), ["I", "H", "G", "F", "E", "D", "C", "B"]);
  const two = carTeam([{ id: "h1/a", name: "Gordie", host: "h1", computer: "Studio" }, { id: "h2/a", name: "gordie ", host: "h2", computer: "Cloud server" }]);
  assert.deepEqual(two.map((bot) => bot.titles[0]), ["Gordie · Studio", "gordie · Cloud server"]);
  assert.equal(two[1]!.name, "gordie", "the voice screen says the name alone");
  assert.equal(shorten("👩‍🚀👩‍🚀👩‍🚀 and a long name", 6).includes("\ufffd"), false);
});

test("five states, as the SDK allows, and working is one of its own", () => {
  assert.equal(CAR_STATES.length, 5);
  const of = (status: "starting" | "listening" | "thinking" | "speaking", extra = {}) => carState({ status, muted: false, working: false, ...extra });
  assert.equal(of("starting", { muted: true }), "connecting");
  assert.equal(of("listening"), "listening");
  assert.equal(of("thinking"), "working");
  assert.equal(of("listening", { working: true }), "working", "the bot is still busy after the voice went quiet");
  assert.equal(of("speaking", { working: true }), "speaking");
  assert.equal(of("speaking", { muted: true }), "muted");
  assert.deepEqual(carStateTitles("listening", "Gordie"), ["Gordie is listening", "Listening"]);
});

test("the car's words never ask a driver to pick up the iPhone, and never repeat an error's own text", () => {
  // The one thing only the iPhone can do says first that the car has to be parked.
  const { permission, ...reasons } = CAR_REASONS;
  assert.match(permission, /^When you're parked, /);
  const all = [...Object.values(reasons), ...Object.values(EMPTY_WORDS).flatMap((words) => [words.title, words.subtitle])];
  for (const line of all) assert.doesNotMatch(line, /pick up|open (botkins|settings|the app)|on (your |the )?(i?phone) (to|and)|unlock (it|your|the|iphone)|\btap\b/i, line);
  assert.equal(carProblemLine(new CarProblem("gone")), CAR_REASONS.gone);
  assert.equal(carProblemLine("Turn the microphone on for Botkins in Settings."), CAR_REASONS.microphone);
  assert.equal(carProblemLine(new Error("That computer is not connected.")), CAR_REASONS.offline);
  assert.equal(carProblemLine("429 insufficient_quota sk-secret"), CAR_REASONS.failed);
  assert.equal(carProblemLine(undefined), CAR_REASONS.failed);
});

test("what a call on this phone really fails with gets the right line", () => {
  const mic = new Error("The microphone could not be started.");
  assert.equal(carProblemLine(phoneCallProblem(mic, mic)), CAR_REASONS.microphone);
  for (const off of [AI_OFF_ERROR, AI_OFF_HERE]) assert.equal(carProblemLine(off), "AI sharing is off.", "true whether the phone or the computer turned it off");
  assert.equal(carProblemLine("The computer is no longer connected."), CAR_REASONS.offline);
  for (const line of [NOT_CONNECTED, NOT_SENT, "The connection wasn't ready. Your action wasn't sent.", "The computer's reply was lost. Your action may have gone through."]) assert.equal(carProblemLine(line), CAR_REASONS.offline);
  assert.equal(carProblemLine(phoneProblem("mic-blocked")), CAR_REASONS.microphone);
  assert.equal(carProblemLine(phoneProblem("transcribe-failed")), CAR_REASONS.unheard);
});

test("a request waits until the drive is over (contracts/voice-place-v1.json)", () => {
  const golden = JSON.parse(readFileSync(join(__dirname, "../../contracts/voice-place-v1.json"), "utf8"));
  for (const { name, from, to } of golden.words) assert.equal(carWords(from), to, name);
  assert.equal(carWords("I need your approval before I can go on: Pay 12 dollars. It is on screen in the chat."), "I need your approval before I can go on: Pay 12 dollars. It can wait in the chat until the drive is over. Nothing is approved by voice.", "a talk by turns says it in the bot's own voice");
  // The words it looks for are the ones the call really uses.
  assert.ok(readFileSync(join(__dirname, "../link-host/voice-call.mjs"), "utf8").includes("It is on screen in the chat, where you can answer it. I can't answer it for you."));
});

test("opening the app starts the main bot, once, and nothing starts before it", async () => {
  const car = drive();
  assert.equal(car.calls.length, 0);
  const opening = car.session.opened();
  assert.deepEqual(car.last(), { kind: "voice", state: "connecting" }, "voice comes first at launch");
  await opening;
  assert.deepEqual(car.log, ["call b0"]);
  await car.session.opened();
  assert.equal(car.calls.length, 1, "coming back to the app keeps the call");
  car.calls[0]!.tell(on);
  assert.deepEqual(car.last(), { kind: "voice", bot: bots[0], state: "listening" });
});

test("with the setting off, and when CarPlay brings the app back by itself, it opens on the team", async () => {
  for (const [options, returned] of [[{ listens: false }, false], [{}, true]] as const) {
    const car = drive(options);
    await car.session.opened(returned);
    assert.equal(car.calls.length, 0);
    assert.equal(car.last().kind, "team");
    car.session.tap("b1");
    assert.deepEqual(car.log, ["call b1"]);
  }
});

test("the setting is read again once this phone's storage is: a cold start can't listen against it", async () => {
  const car = drive({ boot: async () => { car.world.listens = false; } });
  await car.session.opened();
  assert.equal(car.calls.length, 0);
  assert.equal(car.last().kind, "team");
});

test("a main bot that isn't there now is not replaced by another", async () => {
  const car = drive({ team: { bots, empty: "none" } });
  await car.session.opened();
  assert.equal(car.calls.length, 0);
  assert.equal(car.last().kind, "team");
});

test("leaving, or unplugging, while the app still opens starts nothing", async () => {
  for (const leave of ["away", "closed"] as const) {
    let booted!: () => void;
    const car = drive({ boot: () => new Promise<void>((resolve) => { booted = resolve; }) });
    const opening = car.session.opened();
    car.session[leave]();
    booted();
    await opening;
    assert.equal(car.calls.length, 0, leave);
  }
});

test("the team button while the app still opens goes to the team, and stays there", async () => {
  let booted!: () => void;
  const car = drive({ boot: () => new Promise<void>((resolve) => { booted = resolve; }) });
  const opening = car.session.opened();
  car.session.end();
  booted();
  await opening;
  assert.equal(car.calls.length, 0);
  assert.equal(car.last().kind, "team");
});

test("a second tap doesn't start a second call, and a tap on a bot that is gone starts none", async () => {
  const car = drive({ listens: false });
  await car.session.opened();
  car.session.tap("b1");
  car.session.tap("b1");
  car.session.tap("b2");
  assert.deepEqual(car.log, ["call b1"]);
  car.session.end();
  car.world.team = { bots: bots.slice(0, 1), main: bots[0], empty: "none" };
  car.session.tap("b2");
  assert.equal(car.calls.length, 1);
});

test("End stops the call, gives the sound back and shows the team; late news from it changes nothing", async () => {
  const car = drive();
  await car.session.opened();
  car.calls[0]!.tell(on);
  car.session.end();
  assert.deepEqual(car.log, ["call b0", "end b0", "release"]);
  assert.equal(car.last().kind, "team");
  const shown = car.screens.length;
  car.calls[0]!.tell({ status: "ended", muted: false, working: false, problem: "late" });
  car.calls[0]!.tell(on);
  assert.equal(car.screens.length, shown);
  car.session.tap("b1");
  car.calls[0]!.tell({ status: "ended", muted: false, working: false });
  assert.equal(car.calls[1]!.ended, 0, "the old call can't hang up the new one");
});

test("mute goes to the call at once and back", async () => {
  const car = drive();
  await car.session.opened();
  car.session.mute();
  assert.deepEqual(car.calls[0]!.mutes, [true]);
  car.calls[0]!.tell({ ...on, muted: true });
  assert.equal((car.last() as { state: string }).state, "muted");
  car.session.mute();
  assert.deepEqual(car.calls[0]!.mutes, [true, false]);
});

test("a call that fails says why in the car's own words, and Try again is one new call", async () => {
  const car = drive({ listens: false });
  await car.session.opened();
  car.session.tap("b1");
  car.calls[0]!.tell({ status: "ended", muted: false, working: false, problem: new CarProblem("offline") });
  assert.deepEqual(car.last(), { kind: "team", bots, alert: CAR_REASONS.offline });
  assert.ok(car.log.includes("release"));
  car.session.retry();
  car.session.retry();
  assert.deepEqual(car.calls.map((one) => one.bot.id), ["b1", "b1"]);
  car.calls[1]!.tell({ status: "ended", muted: false, working: false, problem: "x" });
  car.session.dismiss();
  assert.deepEqual(car.last(), { kind: "team", bots });
});

test("a phone call shuts the microphone, keeps the person's own mute, and ends a talk that waits too long", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const car = drive();
  await car.session.opened();
  const [call] = car.calls;
  car.session.interrupted(true);
  car.session.interrupted(false);
  assert.deepEqual(call!.mutes, [true, false]);
  car.session.mute();
  car.session.interrupted(true);
  car.session.interrupted(false);
  assert.deepEqual(call!.mutes.slice(2), [true, true, true], "still muted after it");
  t.mock.timers.tick(INTERRUPTION_MS * 2);
  assert.equal(call!.ended, 0, "it was given back in time");
  car.session.interrupted(true);
  t.mock.timers.tick(INTERRUPTION_MS);
  assert.equal(call!.ended, 1);
  assert.equal(car.last().kind, "team");
});

test("unplugging ends the call and draws nothing more; plugging in alone starts none", async () => {
  const car = drive();
  await car.session.opened();
  car.session.closed();
  assert.deepEqual(car.log, ["call b0", "end b0", "release"]);
  const shown = car.screens.length;
  car.session.refresh();
  car.session.tap("b0");
  car.session.end();
  assert.equal(car.screens.length, shown);
  assert.equal(car.calls.length, 1);
});

test("a talk goes on behind the map, and voice that moves to the phone leaves it the sound", async () => {
  const car = drive();
  await car.session.opened();
  car.session.away();
  assert.equal(car.calls[0]!.ended, 0);
  car.session.moved();
  assert.deepEqual(car.log, ["call b0", "end b0"], "no release: the phone has the sound now");
});

test("no bots: it asks the computer once, says why, and fills in when they come", async () => {
  let synced = 0;
  const car = drive({ team: { bots: [], empty: "offline" }, sync: async () => { synced++; } });
  await car.session.opened();
  assert.deepEqual(car.last(), { kind: "empty", reason: "offline" });
  assert.equal(car.calls.length, 0);
  assert.ok(synced >= 1);
  car.world.team = { bots, main: bots[0], empty: "none" };
  car.session.refresh();
  assert.equal(car.last().kind, "team");
  assert.equal(car.calls.length, 0, "bots that arrive later don't start the microphone");
  await tick();
});
