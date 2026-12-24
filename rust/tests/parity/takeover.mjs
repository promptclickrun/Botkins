// The Rust host takes the JavaScript host's place on the same data, and gives it back.
//
//   node takeover.mjs [--area <file name>] [--only <scenario>] [--max <n>] [--folders] [--from-rust]
//
// A scenario (scenarios/) fills a data folder on the JavaScript host. Then both hosts open a copy of
// it, and the phone that was paired comes back to each: what it is sent must be the same. At last
// the JavaScript host opens what the Rust host left, and must still find the same. It ends with
// status 1 when anything differs that isn't new on every start.
//
// With --from-rust it is the other way round, as for a person who goes back: the Rust host fills the folder, the
// JavaScript host opens it, and the Rust host opens what that one left.
//
// With --folders the two hosts' folders are compared too, as each left them (folders.mjs), and what
// differs there is listed. Much of it is notes each host keeps for itself, so it is read, not counted.
import { cpSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lightPart } from "../../../desktop/desktop/link/parts.mjs";
import { folderShape } from "./folders.mjs";
import { differences, hostFor, normaliser, phone, startJs, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const folder = join(dirname(fileURLToPath(import.meta.url)), "scenarios");
const [own, other] = args.includes("--from-rust") ? [startRust, startJs] : [startJs, startRust];
const called = (start) => (start === startRust ? "the Rust host" : "the JavaScript host");
const areas = readdirSync(folder).filter((file) => file.endsWith(".mjs") && (!option("--area") || file === option("--area") + ".mjs")).sort();
const temporary = () => realpathSync(mkdtempSync(join(tmpdir(), "bk-both-")));

// What is new on every start, or tells which host it is: no part of what is kept. (The Rust host has
// one harness and says so in `harnessOptions`, so that the apps offer no other.)
const NEW = [/^\.meta\.(capabilities|version|epoch)/, /^\.providers\.revision/, /^\.(wiki|hooks|artifacts)\.revision/, /^\.live\./, /\.lastSeen$/, /^\.homeWidgets/, /^\.settings\.harnessOptions/];

// What the JavaScript host changes on its second start by itself, so it shows when it opens the
// folder again: a main chat is dated on the start after the one that made it.
const SECOND = ([path, before, after]) => /^\.chats\[\d+\]\.completedAt$/.test(path) && before === "(nothing)" && after === "0";

/** Opens a folder with a host, and gives what the phone is sent of it when it comes back. */
async function opened(start, root, scenario, pairing) {
  // The JavaScript host of a trial has its keys in plain files, so the Rust host has too.
  const env = { ...scenario.host?.env, BOTKINS_KEY_SOURCE: "none" };
  const host = await start({ ...(scenario.host ?? {}), env, folder: root });
  let back;
  try {
    back = await phone(host, undefined, pairing);
    // What a start makes anew comes a moment later, on a busy computer a longer one.
    await new Promise((done) => setTimeout(done, Number(process.env.SETTLE ?? 1500)));
    // What the phone reads when it opens each chat, and what the scenario asks for besides. With light
    // steps, as the apps ask: after a start the JavaScript host has a finished run's long tool texts
    // on disk only and says `more`, where the Rust host, which reads them back, sends them along.
    for (const chat of back.parts.chats ?? []) back.parts["page of " + chat.id] = lightPart(await back.client.call("link.messages", chat.id, 1e6, 100));
    Object.assign(back.parts, await scenario.reads?.(back.client, back.parts));
    const known = { "<computer>": back.parts.meta?.serverId, "<device>": pairing.deviceId, "<port>": host.port };
    return normaliser(root, known)(Object.fromEntries(Object.entries(back.parts).sort(([a], [b]) => (a < b ? -1 : 1))));
  } catch (error) {
    throw new Error(host.kind + ": " + error.message + "\n" + host.log().slice(-2500));
  } finally {
    back?.client.stop();
    await host.stop();
  }
}

/** The folders the hosts leave, with what they made up named. One namer for both, so that an id both have is called the same. */
const leaving = (root, pairing) => {
  const name = normaliser(root, { "<device>": pairing.deviceId });
  return () => name(folderShape(root));
};

let failed = 0;
for (const file of areas) {
  const scenarios = (await import(join(folder, file))).default.filter((scenario) => !option("--only") || scenario.name === option("--only"));
  for (const scenario of scenarios) {
    const name = file.slice(0, -4) + ": " + scenario.name;
    const roots = [];
    try {
      const first = temporary();
      roots.push(first);
      const host = await own({ ...(scenario.host ?? {}), env: { ...scenario.host?.env, BOTKINS_KEY_SOURCE: "none" }, folder: first });
      const model = scenario.model && (await startModel(scenario.model, { border: host.border }));
      let pairing;
      try {
        const h = await hostFor(host, model);
        ({ pairing } = h);
        // Another area's scenario is only here for what it leaves behind, wherever it gets to.
        await scenario.run(h).catch((error) => {
          if (scenario.strict) throw error;
        });
        h.client.stop();
      } finally {
        await (scenario.kill ? host.kill() : host.stop());
        await model?.close();
      }
      await scenario.after?.(first);
      // A copy each: the paths in the data are of the folder, so both are opened in the same place, one
      // after the other.
      const kept = temporary();
      roots.push(kept);
      const put = (from, to) => (rmSync(to, { recursive: true, force: true }), cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true }));
      put(first, kept);
      const same = await opened(own, first, scenario, pairing);
      const left = args.includes("--folders") && leaving(first, pairing);
      const folders = left ? [left()] : null;
      put(kept, first);
      const there = await opened(other, first, scenario, pairing);
      folders?.push(left());
      const again = await opened(own, first, scenario, pairing);
      const different = [
        ...differences(same, there).filter(([path]) => !NEW.some((rule) => rule.test(path))).map((one) => ["on " + called(other), ...one]),
        ...differences(same, again).filter((one) => !NEW.some((rule) => rule.test(one[0])) && !SECOND(one)).map((one) => ["back on " + called(own), ...one]),
      ];
      if (folders) {
        for (const [path, before, after] of differences(...folders).slice(0, Number(option("--max") ?? 30))) console.log(`   in the folder of ${name}: ${path}\n      before ${before}\n      after  ${after}`);
      }
      if (!different.length) console.log("same " + name + " (" + Object.keys(same).length + " parts)");
      else {
        failed++;
        console.log(`DIFF ${name} (${different.length})`);
        for (const [where, path, before, after] of different.slice(0, Number(option("--max") ?? 30))) console.log(`   ${where}: ${path}\n      before ${before}\n      after  ${after}`);
      }
    } catch (error) {
      failed++;
      console.log("FAIL " + name + "\n   " + error.message.split("\n").join("\n   "));
    } finally {
      if (!process.env.KEEP) for (const root of roots) rmSync(root, { recursive: true, force: true });
    }
  }
}
console.log(failed ? failed + " different" : "All the same.");
process.exit(failed ? 1 : 0);
