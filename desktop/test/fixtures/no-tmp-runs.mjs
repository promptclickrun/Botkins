// Runs one Claude Code turn (claudeTurn on the stand-in) and one Pi session turn (PiProvider on the
// stand-in) with every Botkins folder under argv[2]. The caller points TMPDIR at an empty folder
// and checks it stays empty (test/disk-health.test.mjs). The stand-ins write a spill file in
// their own temporary folder (FAKE_SCRATCH=1), as the real programs do.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeTurn } from "../../desktop/harness/claude.mjs";
import { PiProvider } from "../../desktop/providers/pi/index.mjs";
import { ToolBridge } from "../../desktop/providers/toolbridge.mjs";

const root = process.argv[2];
const fakeClaude = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
const fakePi = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));

const bridge = new ToolBridge();
await claudeTurn(
  { model: "claude-test", system: [{ type: "text", text: "Be brief." }], messages: [{ role: "user", content: "hi" }], tools: [{ name: "lookup", description: "x", input_schema: { type: "object", properties: {} } }] },
  { file: "claude", env: { PATH: process.env.PATH, FAKE_CLAUDE: "text", FAKE_SCRATCH: "1" }, cwd: join(root, "harness", "claude"), bridge, emit: () => {}, relay: false,
    launch: (_file, args, options) => spawn(process.execPath, [fakeClaude, ...args], options) },
);
await bridge.stop();

mkdirSync(join(root, "work"), { recursive: true });
const binary = join(root, "pi-bin");
writeFileSync(binary, "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(fakePi) + ' "$@"\n');
chmodSync(binary, 0o755);
const pi = new PiProvider({ dataDir: join(root, "pi"), binary, env: { PATH: process.env.PATH, HOME: root, FAKE_SCRATCH: "1" } });
const session = await pi.openSession({
  sessionId: "chat-1", established: false, hasReplies: false, folder: join(root, "work"),
  model: { model: "opus", source: "botkins-claude", reasoningEffort: "high" },
  inference: { providers: [{ name: "botkins-claude", config: { name: "Claude", baseUrl: "http://127.0.0.1:1/claude", api: "anthropic-messages", apiKey: "s", models: [{ id: "opus", name: "Opus", reasoning: true, input: ["text"], contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } }] },
  instructions: "You are Testy.", context: "", tools: [], skills: { directories: [], disabled: [] }, mcpServers: {}, history: () => [],
  handlers: { permission: async () => ({ allow: true }) },
});
const { text } = await session.send({ prompt: "hello" });
await pi.stop();
process.stdout.write(JSON.stringify({ pi: text }) + "\n");
