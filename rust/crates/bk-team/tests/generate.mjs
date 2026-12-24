// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript modules in mobile/link-host and desktop/desktop, run as they are.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import * as team from "./gen/team.mjs";
import * as tasks from "./gen/tasks.mjs";
import * as policy from "./gen/policy.mjs";
import * as desktop from "./gen/desktop.mjs";
import * as spaces from "./gen/spaces.mjs";
import * as isolation from "./gen/isolation.mjs";
import { refs } from "./gen/lib.mjs";
import * as W from "./world.mjs";

// The turn answers come from a fake `docker` that is a shell script, which Windows starts no program from: it would
// record that every turn is refused. Stop before anything is removed, so the recorded answers stay.
if (process.platform === "win32") throw new Error("these answers are recorded on Mac or Linux");

const dir = new URL("./golden/", import.meta.url);
mkdirSync(dir, { recursive: true });
// Stored gzipped: the cases repeat themselves, so the files are a twentieth of their size and stay reviewable in a diff of the generator.
// channel-rights.json is written by bk-projects/tests/channels.mjs.
for (const old of readdirSync(dir)) if (old.endsWith(".gz")) rmSync(new URL(old, dir));
const write = (name, value) => writeFileSync(new URL(name + ".gz", dir), gzipSync(JSON.stringify(value) + "\n", { level: 9 }));

write("team.json", { refs, cases: team.generate() });
write("tasks.json", { refs, cases: tasks.generate() });
write("policy.json", { refs, cases: policy.generate() });
write("desktop.json", { refs, cases: desktop.generate() });
const sp = spaces.generate();
write("events.json", { refs, cases: sp.events });
write("alert-words.json", { refs, cases: sp.alerts });
write("link-words.json", { refs, cases: sp.links });
write("scenarios.json", { keys: { main: spaces.KEY, other: spaces.OTHER_KEY }, open: sp.open, spaces: await spaces.spacesScenarios(), links: await spaces.linkScenarios(), alerts: await spaces.alertScenarios() });
const iso = await isolation.generate();
write("isolation.json", { refs, cases: iso.checks });
write("isolation-turns.json", { refs, image: iso.image, turns: iso.turns, replies: iso.replies });
write("authorize.json", team.generateAuthorize());
write("authorize-cases.json", team.generateCurated());
write("world.json", { team: W.team, principals: W.principals, lookups: W.lookupsBase });
