// Run installed command-line programs only against our disposable repository
// and loopback script. Never load the user's HOME or copy provider secrets.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { effort, model, modelEntry } from "./fixture.mjs";

async function config(file, data) {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

async function launch(harness, home, job, url) {
  const env = {
    PATH: process.env.PATH, HOME: home, TERM: "dumb", LANG: "C.UTF-8", TZ: "UTC", NO_COLOR: "1",
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"), TMPDIR: join(home, "tmp"),
    NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1",
    DO_NOT_TRACK: "1", NODE_USE_ENV_PROXY: "1", CI: "true",
  };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) env[key] = "http://127.0.0.1:1";
  await mkdir(env.TMPDIR, { recursive: true });
  const exe = process.env["OUTCOMES_" + harness.toUpperCase()] || harness;
  const provider = { baseUrl: url, api: "openai-completions", apiKey: "fixture-only", models: [modelEntry] };
  if (harness === "pi" || harness === "oppi") provider.models = [{ ...modelEntry, thinkingLevelMap: { xhigh: "xhigh" } }];
  switch (harness) {
    case "pi":
    case "oppi": {
      env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
      env.PI_SKIP_VERSION_CHECK = "1";
      env.OPPI_OUTPUT_DIR = join(home, "output");
      await config(join(env.PI_CODING_AGENT_DIR, "models.json"), { providers: { fixture: provider } });
      return { exe, env, args: ["--provider", "fixture", "--model", model, "--thinking", effort, "--no-session", "--print", job.prompt] };
    }
    case "codex": {
      env.CODEX_HOME = join(home, ".codex");
      await mkdir(env.CODEX_HOME);
      const settings = [
        'model_provider="fixture"', 'model_reasoning_effort="' + effort + '"',
        'model_providers.fixture={name="Fixture",base_url="' + url + '",wire_api="responses"}',
        "analytics.enabled=false", "check_for_update_on_startup=false",
      ];
      return { exe, env, args: ["exec", "--skip-git-repo-check", "--ephemeral", "-m", model, "--sandbox", job.portable === true ? "workspace-write" : "read-only",
        ...settings.flatMap(s => ["-c", s]), job.prompt] };
    }
    case "hermes": {
      // Keep optional speech dependencies from triggering a package install during cold starts.
      env.HERMES_DISABLE_LAZY_INSTALLS = "1";
      env.HERMES_HOME = join(home, ".hermes");
      env.OPENAI_API_KEY = "fixture-only";
      env.OPENAI_BASE_URL = url;
      await config(join(env.HERMES_HOME, "config.yaml"), {
        model: { default: model, provider: "custom", base_url: url, api_key: "fixture-only", context_length: 200000 },
        agent: { reasoning_effort: effort }, terminal: { backend: "local", cwd: job.folder },
        memory: { memory_enabled: false, user_profile_enabled: false },
      });
      return { exe, env, args: ["chat", "-Q", "--provider", "custom", "-m", model, "-q", job.prompt] };
    }
    case "openclaw": {
      provider.models = [{ ...modelEntry, compat: { supportedReasoningEfforts: ["low", "medium", "high", "xhigh"], reasoningEffortMap: { xhigh: "xhigh" } } }];
      env.OPENCLAW_HOME = home;
      env.OPENCLAW_STATE_DIR = join(home, ".openclaw");
      env.OPENCLAW_CONFIG_PATH = join(env.OPENCLAW_STATE_DIR, "openclaw.json");
      await config(env.OPENCLAW_CONFIG_PATH, {
        models: { mode: "replace", providers: { fixture: provider } },
        agents: { defaults: { workspace: job.folder, skipBootstrap: true, model: { primary: "fixture/" + model } } },
      });
      return { exe, env, args: ["agent", "--local", "--session-id", randomUUID(), "--message", job.prompt, "--thinking", effort, "--json"] };
    }
    default: throw Error("Unknown harness");
  }
}

export async function runCLI(harness, home, job, server, debug) {
  const { exe, args, env } = await launch(harness, home, job, server.url);
  const start = performance.now();
  const proc = spawn(exe, args, { cwd: job.folder, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", timedOut = false;
  proc.stdout.on("data", chunk => { stdout = (stdout + chunk).slice(-50000); });
  proc.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-50000); });
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-proc.pid, "SIGKILL"); } catch {}
  }, job.synthesize ? 330000 : 60000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      proc.once("error", reject);
      proc.once("close", resolve);
    });
  } finally {
    clearTimeout(timer);
  }
  const end = performance.now();
  if (debug) console.error(harness, code, stdout.slice(-900), stderr.slice(-900));
  let text = stdout.trim();
  if (harness === "hermes") text = text.replace(/^⚠ tirith security scanner [^\n]+\n/, "").replace(/\nsession_id: [a-z0-9_]+$/i, "").trim();
  if (harness === "openclaw" && code === 0) {
    const json = JSON.parse(text);
    text = (json.payloads ?? json.result?.payloads ?? []).map(p => p.text).join("\n").trim();
  }
  return { start, end, setup: 0, text, code, timedOut };
}
