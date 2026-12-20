import { accessSync, constants, statSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { electronNodeExecutable } from "../electron-node.mjs";

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function launcher(dir, name, module, args = []) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const command = [electronNodeExecutable(), "--no-warnings", fileURLToPath(new URL(module, import.meta.url)), ...args];
  // Do not run a project's Node preloads in the adapter itself.
  const body = "#!/bin/sh\n" + 'if [ "${NODE_OPTIONS+x}" ]; then export BOTKINS_SAVED_NODE_OPTIONS="$NODE_OPTIONS"; unset NODE_OPTIONS; fi\n' + (process.versions.electron ? "ELECTRON_RUN_AS_NODE=1 " : "") + "exec " + command.map(quote).join(" ") + ' "$@"\n';
  const path = join(dir, name);
  try { if (readFileSync(path, "utf8") === body) return path; } catch {}
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, body, { mode: 0o700, flag: "wx" });
  renameSync(tmp, path);
  return path;
}

export function shellLauncher(dir, shell) {
  const selected = shell || (process.platform === "darwin" ? "/bin/zsh" : resolveTool(process.env.PATH ?? "", "bash", dir) || "/bin/sh");
  // Preserve the basename used by the engine to select shell syntax and flags.
  return launcher(join(dir, "compute", "shell"), basename(selected), "./shell.mjs", [dir, selected]);
}
export function runnerPath(dir) {
  const bin = join(dir, "compute", "bin");
  launcher(bin, "node", "./node.mjs", [bin]);
  return bin;
}

// Third-party providers choose their own shell. Only add adapters for
// executables present on that provider's PATH, never alter a signed command.
export function providerEnvironment(compute, env) {
  if (!compute || process.platform === "win32" || !process.execve || !env.PATH) return env;
  const bin = join(compute.dir, "compute", "provider");
  for (const name of ["node", "npm", "pnpm", "yarn", "bun", "cargo", "make", "cmake", "go", "xcodebuild"]) {
    if (resolveTool(env.PATH, name, bin)) launcher(bin, name, "./provider.mjs", [compute.dir, bin, name]);
  }
  return { ...env, PATH: bin + delimiter + env.PATH };
}

export function resolveTool(path, name, bin) {
  // The shell can canonicalize PATH while the adapter still has the symlinked data path.
  // Compare file identities so neither name (nor another link) can launch the adapter again.
  const adapter = statSync(resolve(bin, name), { throwIfNoEntry: false });
  for (const folder of path.split(delimiter)) {
    const file = resolve(folder, name);
    try {
      if (resolve(folder) === bin) continue;
      const candidate = statSync(file, { throwIfNoEntry: false });
      if (!candidate?.isFile() || (adapter && candidate.dev === adapter.dev && candidate.ino === adapter.ino)) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {}
  }
}
