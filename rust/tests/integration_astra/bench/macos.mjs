import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const systemPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const source = fileURLToPath(new URL("./macos.c", import.meta.url));

export class BenchError extends Error {}

export function roleCommand(root, parent, pid) {
  try {
    const row = readFileSync(join(root, `.role-${parent}-${pid}`), "utf8");
    if (/^[^\r\n]+\n$/.test(row)) return row.slice(0, -1);
  } catch {}
}

export function requireBench(condition, message) {
  if (!condition) throw new BenchError(message);
}

export function isolatedEnv(root) {
  const home = join(root, "home"), tmp = join(root, "tmp");
  for (const dir of [home, tmp]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    APPDATA: home, LOCALAPPDATA: home, CODEX_HOME: join(home, "codex"), COPILOT_HOME: join(home, "copilot"),
    PATH: `${dirname(process.execPath)}:${systemPath}`, SHELL: "/bin/sh", LANG: "C", LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
    DO_NOT_TRACK: "1", PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
    COPILOT_DISABLE_KEYTAR: "1", BOTKINS_KEY_SOURCE: "file",
  };
}

function command(file, args, { env, cwd, timeout = 15_000 } = {}) {
  return spawnSync(file, args, { env, cwd, timeout, encoding: "utf8", maxBuffer: 128 * 1024 });
}

export function buildMacTools(root, env) {
  const selected = command("/usr/bin/xcode-select", ["-p"], { env, cwd: root });
  requireBench(selected.status === 0, "A locally installed macOS SDK is required; nothing was installed.");
  const dev = selected.stdout.trim();
  const clt = dev === "/Library/Developer/CommandLineTools";
  const clang = join(dev, clt ? "usr/bin/clang" : "Toolchains/XcodeDefault.xctoolchain/usr/bin/clang");
  const sdk = join(dev, clt ? "SDKs/MacOSX.sdk" : "Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk");
  try {
    accessSync(clang, constants.X_OK);
    accessSync(join(sdk, "usr/include/libproc.h"), constants.R_OK);
  } catch {
    throw new BenchError("The selected macOS toolchain has no usable clang or SDK; nothing was installed.");
  }
  const bind = join(root, "loopback.dylib"), sample = join(root, "proc-sample");
  const flags = ["-isysroot", sdk, "-arch", process.arch === "arm64" ? "arm64" : "x86_64", "-O2", "-Wall", "-Wextra", "-Werror"];
  for (const [out, extra] of [[bind, ["-DBENCH_LOOPBACK", "-dynamiclib"]], [sample, []]]) {
    requireBench(command(clang, [...flags, ...extra, source, "-o", out], { env, cwd: root }).status === 0,
      "The Mac benchmark helper could not compile with the installed SDK.");
  }
  return { bind, sample };
}

const userHome = () => userInfo().homedir;
const privateLeaves = [".codex", ".claude", "Library/Keychains", "Library/Application Support/Botkins", "Library/Application Support/botkins-rs"];
const privatePaths = () => [...new Set([userHome(), process.env.HOME].filter(Boolean).map(home => resolve(home)))].flatMap(
  home => privateLeaves.map(leaf => join(home, leaf)),
);
const within = (root, path) => {
  const suffix = relative(root, path);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(`..${sep}`) && !suffix.startsWith(sep));
};

export function privateArtifact(path) {
  return privatePaths().some(root => within(root, path)) ||
    path.split(sep).some(part => part === ".codex" || part === ".claude" || part === "Keychains" || part.endsWith(".app"));
}

export function sandboxProfile(root, repo, binaries) {
  const literal = path => `(literal ${JSON.stringify(path)})`;
  const sub = path => `(subpath ${JSON.stringify(path)})`;
  const dependencies = realpathSync(join(repo, "desktop/node_modules"));
  const dirs = [...new Set([root, repo, dependencies])];
  const files = [realpathSync(process.execPath), ...binaries];
  return `(version 1)
(allow default)
(deny network*)
(allow network-bind network-inbound (local ip "localhost:*") (local unix-socket ${sub(root)}))
(allow network-outbound (remote ip "localhost:*") (remote unix-socket ${sub(root)}))
(deny file-read-data ${sub("/Users")} ${sub(userHome())})
(allow file-read-data ${dirs.map(sub).join(" ")} ${files.map(literal).join(" ")})
(deny file-read* ${[...privatePaths(), "/Library/Keychains", "/System/Library/Keychains"].map(sub).join(" ")})
(deny file-write*)
(allow file-write* ${sub(root)} (literal "/dev/null"))
(deny process-exec (literal "/usr/bin/security"))
(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.secd") (global-name "com.apple.SecurityServer")
  (global-name "com.apple.mDNSResponder") (global-name "com.apple.mDNSResponder.dnsproxy"))
`;
}

export function versionOf(file, cwd, env, bind) {
  const result = command(file, ["--version"], {
    cwd, env: bind ? { ...env, DYLD_PRINT_LIBRARIES: "1", DYLD_INSERT_LIBRARIES: bind } : env,
  });
  requireBench(result.status === 0, "An explicit binary could not run its local version check.");
  requireBench(!bind || result.stderr.includes(bind),
    "An explicit binary could not run with the benchmark's loopback binding guard.");
  const version = /^(?:botkinsd\s+|opencode v)?(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)$/.exec(result.stdout.trim())?.[1];
  requireBench(version, "An explicit binary did not report a recognizable version.");
  return version;
}
