import { basename } from "node:path";

// Recognition is advisory. Never evaluate, tokenize for execution, or splice
// arguments into a user's shell expression. Runner argv is handled separately.
export function classify(command) {
  const argv = Array.isArray(command);
  const text = argv ? "" : String(command).slice(0, 32768);
  for (const part of argv ? [""] : text.split(/&&|\|\||[;\n|]/)) {
    const line = part.trim().replace(/^(?:[\w]+=[^\s]+\s+|env\s+|exec\s+|nice\s+(?:-n\s+\d+\s+)?)+/, "");
    const [program, ...args] = argv ? command : line.split(/\s+/);
    const name = basename(program).replace(/\.(cmd|exe)$/, "");
    const rest = args.join(" ");
    if (name === "node" && testIndex(args) >= 0) return { kind: "test", requested: explicit(args) };
    if (/^(npm|pnpm|yarn|bun|npx|cargo|go|swift|uv|pip3?|python3?|deno)$/.test(name)) {
      if (/^(?:run(?:-script)? )?(?:test|t|check|typecheck|lint|jest|vitest|tsc|pytest|playwright)\b|^-m pytest\b/.test(rest)) return { kind: "test" };
      if (/^(?:run )?(?:build|compile|package|release)\b/.test(rest)) return { kind: "build" };
      if (/^(?:ci|i|install|add|update|sync)\b|^-m pip install\b/.test(rest)) return { kind: "install" };
    }
    if (/^(make|gmake|ninja|cmake|xcodebuild|gradle[w]?|mvn|tsc|vite|webpack|rustc)$/.test(name)) return { kind: "build" };
    if (/^(pytest|jest|vitest|playwright)$/.test(name)) return { kind: "test" };
  }
  return { kind: "unknown" };
}
function testIndex(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--test") return i;
    if (!args[i].startsWith("-") || ["--", "-e", "-p", "--eval", "--print", "-"].includes(args[i])) break;
    if (["--import", "--require", "-r", "--loader", "--experimental-loader", "--test-concurrency", "--conditions"].includes(args[i])) i++;
  }
  return -1;
}
function explicit(args) {
  const at = args.findIndex(x => /^--test-concurrency(?:=|$)/.test(x));
  const n = at < 0 ? 0 : Number(args[at].split("=")[1] ?? args[at+1]);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}
export function budget(args, workers) {
  if (!workers || testIndex(args) < 0 || args.some(a => a === "--test-isolation=none")) return args;
  const out = [...args];
  let found = false;
  for (let i=0; i<args.length && args[i] !== "--"; i++) {
    if (!/^--test-concurrency(?:=|$)/.test(args[i])) continue;
    found = true;
    const split = args[i] === "--test-concurrency";
    const n = Number(split ? args[i+1] : args[i].split("=")[1]);
    if (n > workers) out[split ? i+1 : i] = (split ? "" : "--test-concurrency=") + workers;
  }
  return found ? out : ["--test-concurrency=" + workers, ...out];
}
export function nodeArgs(args, env) {
  const workers = Number(env.BOTKINS_WORKERS);
  const adjusted = budget(args, workers);
  if (adjusted === args) return args;
  // Inner pools get a single worker, never another whole grant.
  Object.assign(env, environment(env, 1));
  if (env.BOTKINS_PROGRESS_DIR) adjusted.unshift("--import", new URL("./file-progress.mjs", import.meta.url).href);
  return adjusted;
}

export function environment(base, workers) {
  const env = { ...base };
  if (!workers) return env;
  for (const name of ["CARGO_BUILD_JOBS", "CMAKE_BUILD_PARALLEL_LEVEL", "GOMAXPROCS", "npm_config_jobs", "RAYON_NUM_THREADS", "UV_CONCURRENT_BUILDS", "BOTKINS_WORKERS"]) {
    if (!env[name] || Number(env[name]) > workers) env[name] = String(workers);
  }
  if (!env.MAKEFLAGS) env.MAKEFLAGS = "-j" + workers;
  for (const name of ["OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"]) env[name] ??= "1";
  return env;
}
