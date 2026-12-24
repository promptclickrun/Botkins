import { mod, play, rig, save } from "../lib.mjs";
import { WORLD } from "./memory.mjs";

const FILES = {
  "files/pip/AGENTS.md": "Be brief.\nAsk before sending mail.\n",
  "files/pip/USER.md": "Name: Colt\nLives in Leeds\n",
  "files/pip/IDENTITY.md": "I am Pip, a helper.\n",
  "files/pip/PERSONALITY.md": "Warm and plain.\n",
  "files/pip/TOOLS.md": "The printer is in the hall.\nHome address: 12 Main Street\n",
  "files/pip/PROACTIVE_PREFERENCES.md": "# Proactive preferences\n\n## Tell me about\n- Flights\n\n## Never tell me about\n- Sports\n",
  "files/gordie/AGENTS.md": "Gordie rules\n",
  "memory/pip/MEMORY.md": "- Likes oat milk\n- Meets at 9:30\n",
  "memory/pip/derived/people-index.md": "# People\n- Anna (sister)\n- Leo (son)\n- Lives at 12 Main Street\n",
  "memory/pip/derived/domains.md": "# Domains\n## travel\n- Prefers aisle seats\n",
  "memory/pip/alignment/SYNTHESIS.md": "## Who this person is\n- Colt, runs a small shop\n\n## What they value\n- Plain talk\n\n## Boundaries\n- No calls after nine\n\n## Current frictions\n- Slow mornings\n\n## Open repairs\n- _none yet_\n\n## How to do better\n- Lead with the answer\n",
  "memory/gordie/MEMORY.md": "- Gordie fact\n",
};

const TOKENS = {
  t1: { kind: "personality", botId: "pip", source: { id: "s1", version: "1", name: "Sage" }, text: "Calm and wise.\n", current: "Warm and plain.\n" },
  t2: { kind: "personality", botId: "gordie", source: { id: "s2", version: "2", name: "Wit" }, text: "Dry wit.\n", current: "" },
  t4: { kind: "personality", botId: "pip", source: { id: "s4", version: "3", name: "Calm" }, text: "Calm and wise.\n", current: "Short answers.\n" },
  t3: { kind: "hook", botId: "pip", source: { id: "s3", version: "1", name: "Hook" }, text: "x", current: "" },
};

export const PROFILE_SCENES = [
  {
    name: "profile files",
    files: FILES,
    steps: [
      ["profile.read", "pip", "AGENTS.md"], ["profile.read", "gordie", "USER.md"], ["profile.read", "pip", "OTHER.md"], ["profile.read", "nobody", "AGENTS.md"],
      ["profile.write", "pip", { file: "IDENTITY.md", text: "I am Pip, the helper.\n" }], ["profile.write", "pip", { file: "TOOLS.md", text: "New tools\n" }],
      ["profile.write", "pip", { file: "USER.md", text: "Name: Colt Coan\n", expectedText: "Name: Colt\nLives in Leeds\n" }],
      ["profile.write", "pip", { file: "USER.md", text: "Name: Colt X\n", expectedText: "stale text" }],
      ["profile.write", "gordie", { file: "PERSONALITY.md", text: "Gordie style\n" }], ["profile.write", "pip", { file: "BAD.md", text: "x" }],
      ["profile.view", "pip"], ["profile.view", "gordie"], ["profile.view", "nobody"],
      ["profile.set", "pip", "AGENTS.md", "Be brief.\nAsk before sending mail.\n", "Be very brief.\n"], ["profile.set", "pip", "AGENTS.md", "stale", "Nope\n"], ["profile.set", "pip", "PROACTIVE_PREFERENCES.md", undefined, "# New\n"],
      ["profile.context", "pip", { skip: [] }], ["profile.context", "pip", { skip: ["USER.md"] }], ["profile.context", "gordie", { skip: [] }], ["profile.context", "pip", { skip: [], files: ["TOOLS.md"] }],
      ["tree"],
    ],
  },
  {
    name: "personal context",
    files: FILES,
    steps: [
      ["context.build", "pip", { ownerOnly: true }], ["context.build", "pip", { ownerOnly: true, lightContext: true }], ["context.build", "pip", { ownerOnly: false }],
      ["context.build", "pip", { ownerOnly: true, promptWindowTokens: 8000 }], ["context.build", "pip", { ownerOnly: true, promptWindowTokens: 40000 }],
      ["context.build", "gordie", { ownerOnly: true }], ["context.build", "scout", { ownerOnly: true }],
      ["context.proactive", "pip"], ["context.proactive", "gordie"],
      ["synthesis.render", "pip", {}], ["synthesis.render", "pip", { contextWindow: 8000 }], ["synthesis.render", "pip", { reservedBytes: 49000 }], ["synthesis.render", "gordie", {}],
      ["memory.write", "pip", "- " + "A long memory line that fills the room. ".repeat(40) + "\n" + Array.from({ length: 30 }, (_, i) => `- Line ${i} ` + "x".repeat(60)).join("\n")],
      ["context.build", "pip", { ownerOnly: true }], ["context.build", "pip", { ownerOnly: true, promptWindowTokens: 12000 }],
      ["memory.context", "pip", 12000],
    ],
  },
  {
    name: "parts off",
    files: FILES,
    settings: { continuityParts: "off" },
    steps: [["context.build", "pip", { ownerOnly: true }], ["context.proactive", "pip"], ["context.build", "pip", { ownerOnly: false }]],
  },
  {
    name: "personalities",
    files: { ...FILES, "files/pip/PERSONALITY.md": "Warm and plain.\n" },
    tokens: TOKENS,
    steps: [
      ["pers.list", "pip"], ["pers.list", null], ["pers.list", "nobody"],
      ["pers.set", "pip", { op: "save", name: "Plain", text: "Warm and plain.\n" }],
      ["pers.set", "pip", { op: "save", name: "plain", text: "Duplicate name" }],
      ["pers.set", "pip", { op: "save", name: "Bad\u0007Name", text: "x" }], ["pers.set", "pip", { op: "save", name: "Empty", text: "  " }],
      ["pers.set", "pip", { op: "save", name: "Terse", text: "Short answers.\n" }],
      ["pers.set", "pip", { op: "assign", id: "$r7.items.1.id", revision: "$r7.items.1.revision", previous: "Warm and plain.\n" }],
      ["pers.set", "pip", { op: "assign", id: "$r7.items.0.id", revision: "wrong", previous: "x" }],
      ["pers.list", "pip"],
      ["pers.set", "pip", { op: "assign", id: "$r10.items.0.id", revision: "$r10.items.0.revision", previous: "stale" }],
      ["pers.set", "pip", { op: "install", token: "t1", previous: "Short answers.\n" }],
      ["pers.set", "pip", { op: "install", token: "t1" }],
      ["pers.set", "pip", { op: "install", token: "t2" }], ["pers.set", "pip", { op: "install", token: "t3" }], ["pers.set", "pip", { op: "install", token: "nope" }],
      ["pers.set", "pip", { op: "install", token: "t4", previous: "Short answers.\n" }],
      ["profile.write", "pip", { file: "PERSONALITY.md", text: "Hand written\n" }],
      ["pers.set", "pip", { op: "assign", id: "$r17.items.0.id", revision: "$r17.items.0.revision", previous: "Hand written\n" }],
      ["pers.set", "pip", { op: "clear", previous: "Warm and plain.\n" }],
      ["pers.set", "pip", { op: "remove", id: "$r20.items.1.id", revision: "wrong" }],
      ["pers.set", "pip", { op: "remove", id: "$r20.items.1.id", revision: "$r20.items.1.revision" }],
      ["pers.set", null, { op: "assign", id: "$r20.items.0.id", revision: "$r20.items.0.revision", previous: "" }],
      ["pers.set", "pip", { op: "bogus" }], ["pers.set", "pip", {}],
      ["tree"],
    ],
  },
];

export default async function () {
  const prof = await mod("bot-profile-files.mjs");
  const ctx = await mod("continuity-context.mjs");
  const dream = await mod("dreaming.mjs");
  const pers = await mod("personalities.mjs");
  const { Memory } = await mod("memory.mjs");
  const list = [];
  for (const scene of PROFILE_SCENES) {
    const spec = { ...WORLD, files: scene.files, settings: scene.settings ?? {}, ...(scene.tokens && { tokens: scene.tokens }) };
    const r = rig(spec);
    r.ws.memory = new Memory(r.ws);
    const market = {
      reviews: new Map(Object.entries(scene.tokens ?? {})),
      recall(token) {
        const review = this.reviews.get(token);
        if (!review) throw new Error("Review this personality again for the selected bot.");
        return review;
      },
    };
    const ops = {
      "profile.read": (b, f) => prof.readProfile(r.ws, b, f), "profile.write": (b, o) => prof.writeProfile(r.ws, b, o), "profile.view": (b) => prof.botProfileView(r.ws, b),
      "profile.set": (b, f, p, t) => prof.setBotProfileFile(r.ws, b, f, p, t), "profile.context": (b, o) => prof.profileContext(r.ws, b, o),
      "context.build": (b, o) => ctx.buildPersonalContext(r.ws, r.ws.bot(b), o), "context.proactive": (b) => ctx.readOwnerProactiveContext(r.ws, b),
      "synthesis.render": (b, o) => dream.renderSynthesisContext(r.ws, b, o), "memory.write": (b, t) => r.ws.memory.write(b, t), "memory.context": (b, n) => r.ws.memory.context({ id: b }, n),
      "pers.list": (b) => pers.personalities(r.ws, b), "pers.set": (b, a) => pers.setPersonality(r.ws, market, b, a),
    };
    list.push({ name: scene.name, rig: spec, out: play(r, ops, scene.steps) });
    r.done();
  }
  save("profile", list);
}
