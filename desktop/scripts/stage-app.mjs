// The folder that a package of the desktop app is made from: the page, the shell around the Botkins
// host, and what the host reads beside itself. The JavaScript host stays in the repository, where the
// Rust one is compared with it, and is in no package. scripts/package-mac.mjs, package-windows.mjs
// and package-linux.mjs each stage the app here and hand the folder to electron-builder.
//
// Which files the shell needs is read from its own imports, so nothing has to be listed twice.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
/** Where the app starts, and the pages' own scripts, which nothing imports. */
const ENTRIES = ["desktop/start.mjs", "desktop/preload.cjs"];
/** The JavaScript app: `start.mjs` starts it only in a checkout. */
const OLD_APP = "desktop/main.mjs";
/** What the host reads beside itself: its bundled skills, and the kit that faces are drawn from. */
const FOR_THE_HOST = ["desktop/skills", "design/botkins-kit/customize.js", "design/botkins-kit/motion", "design/botkins-kit/avatars"];
/** The runtime that GitHub ships for the Copilot plan, a program of its own. Its JavaScript is not used. */
const COPILOT = "@microsoft/copilot-sdk";
/** Packages that only the Windows shell loads (desktop/dock-win32.mjs): no other system's package carries them. */
const WINDOWS_ONLY = ["koffi"];

const slashes = (path) => path.split(sep).join("/");

/** The files a module names beside itself: `new URL("./page.html", import.meta.url)` and the shell's `here("preload.cjs")`. A name with no extension is no file. */
function namedBy(root, file) {
  const text = readFileSync(join(root, file), "utf8");
  const beside = [...text.matchAll(/new URL\(\s*["'](\.{1,2}\/[^"']+\.\w+)["']\s*,\s*import\.meta\.url\s*\)/g)].map(([, name]) => resolve(root, dirname(file), name));
  const own = [...text.matchAll(/\bhere\(["']([^"']+\.\w+)["']\)/g)].map(([, name]) => resolve(root, "desktop", name));
  return [...beside, ...own].map((path) => slashes(relative(root, path))).filter((path) => !path.startsWith("..") && !path.startsWith("dist/"));
}

/**
 * What the shell is made of.
 * @returns `loaded`, the files that are read each time the app starts; `files`, those and what is read
 *   when it is asked for; and `packages`, the npm packages they import. Paths are from desktop/.
 */
export function appModules(root = ROOT) {
  // Asked for here, so that what only stages the host beside its programs (the terminal tarball,
  // and the Docker image made from it) needs no build tool.
  const { buildSync } = createRequire(import.meta.url)("esbuild");
  const seen = new Set();
  const packages = new Set();
  const loaded = new Set();
  let todo = ENTRIES;
  while (todo.length) {
    const { inputs } = buildSync({ absWorkingDir: root, entryPoints: todo, outdir: "out", bundle: true, write: false, metafile: true, platform: "node", format: "esm", packages: "external", external: ["electron", "./" + OLD_APP.split("/").at(-1)], logLevel: "silent" }).metafile;
    const starts = (file) => {
      if (loaded.has(file)) return;
      loaded.add(file);
      for (const { path, kind, external } of inputs[file]?.imports ?? []) if (!external && (kind !== "dynamic-import" || file === ENTRIES[0])) starts(path);
    };
    if (todo === ENTRIES) starts(ENTRIES[0]);
    for (const [file, { imports }] of Object.entries(inputs)) {
      seen.add(file);
      for (const { path, external } of imports) if (external && !path.startsWith("node:") && !path.startsWith(".") && path !== "electron") packages.add(path.startsWith("@") ? path.split("/", 2).join("/") : path.split("/")[0]);
    }
    // A package that is asked for with `createRequire` isn't among the imports.
    for (const file of seen) if (/\.[cm]?js$/.test(file)) for (const [, name] of readFileSync(join(root, file), "utf8").matchAll(/createRequire\([^)]*\)\(["']([^"'.][^"']*)["']\)/g)) packages.add(name.startsWith("@") ? name.split("/", 2).join("/") : name.split("/")[0]);
    const named = [...new Set([...seen].filter((file) => /\.[cm]?js$/.test(file)).flatMap((file) => namedBy(root, file)))].filter((file) => !seen.has(file) && file !== OLD_APP);
    for (const file of named) if (!/\.[cm]?js$/.test(file)) seen.add(file);
    todo = named.filter((file) => /\.[cm]?js$/.test(file));
  }
  return { loaded: [...loaded].sort(), files: [...seen].sort(), packages: [...packages].sort() };
}

/** npm packages and all that they need themselves, as folders below `modules`. */
export function packageFolders(names, modules) {
  const found = new Set();
  const visit = (name, from, optional = false) => {
    // As Node looks for it: in the package's own node_modules, then in each folder above.
    for (let at = from; ; at = dirname(at)) {
      const folder = join(at, "node_modules", name);
      if (existsSync(join(folder, "package.json"))) {
        if (found.has(folder)) return;
        found.add(folder);
        const { dependencies = {}, optionalDependencies = {} } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
        for (const needed of Object.keys(dependencies)) visit(needed, folder);
        // A package's program for one system is an optional one (koffi's): what is installed for this target comes along.
        for (const needed of Object.keys(optionalDependencies)) visit(needed, folder, true);
        return;
      }
      if (at === dirname(modules)) {
        if (optional) return;
        throw new Error(`${name} is not installed. Run npm ci in desktop/.`);
      }
    }
  };
  for (const name of names) visit(name, dirname(modules));
  return [...found].map((folder) => slashes(relative(modules, folder))).sort();
}

/** The name GitHub gives the Copilot runtime for a system. */
const copilotFor = (platform, arch) => `${COPILOT}-${platform}-${arch}`;

/**
 * Runs `use` with a node_modules that has the locked packages for a system: the checkout's own for
 * this computer, and else a fresh one, in which no package's own script has run.
 */
export function withModules({ platform, arch, root = ROOT, npm = process.env.npm_execpath, current = process }, use) {
  const own = join(root, "node_modules");
  if (platform === current.platform && arch === current.arch && existsSync(join(own, copilotFor(platform, arch)))) return use(own);
  const folder = mkdtempSync(join(tmpdir(), "botkins-modules-"));
  try {
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(join(root, name), join(folder, name));
    // Linux builds are for glibc (Debian, Ubuntu, Fedora and their kin).
    const args = ["ci", "--omit=dev", "--os=" + platform, "--cpu=" + arch, ...(platform === "linux" ? ["--libc=glibc"] : []), "--ignore-scripts", "--no-audit", "--no-fund"];
    execFileSync(npm ? process.execPath : "npm", npm ? [npm, ...args] : args, { cwd: folder, stdio: "inherit" });
    return use(join(folder, "node_modules"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Microsoft's sign-in library and its terms, in GitHub's Mac and Windows packages. Botkins passes them on to nobody. */
const MICROSOFT_SIGN_IN = /[\\/](lib)?(MicrosoftAuthClientCore|OneAuthInterop)\.[^\\/]*$/;

/**
 * Puts GitHub's Copilot runtime into `folder`/node_modules, as the host looks for it there
 * (rust/crates/bk-plans/src/copilot_cli.rs): the program, and the two files that say its versions.
 */
export function stageCopilot({ folder, modules, platform, arch }) {
  const program = copilotFor(platform, arch);
  if (!existsSync(join(modules, program, "package.json"))) throw new Error(`GitHub's Copilot runtime for ${platform} on ${arch} is not installed.`);
  cpSync(join(modules, program), join(folder, "node_modules", program), { recursive: true, dereference: true, filter: (path) => !MICROSOFT_SIGN_IN.test(path) });
  for (const file of ["package.json", "dist/cliVersion.js", "LICENSE", "LICENSE.md"]) {
    if (!existsSync(join(modules, COPILOT, file))) continue;
    mkdirSync(dirname(join(folder, "node_modules", COPILOT, file)), { recursive: true });
    copyFileSync(join(modules, COPILOT, file), join(folder, "node_modules", COPILOT, file));
  }
}

/** Puts what the host reads beside itself into `folder`, by its path in the app. */
export function stageForHost(folder, root = ROOT) {
  for (const item of FOR_THE_HOST) cpSync(join(root, item), join(folder, item), { recursive: true });
}

/**
 * Makes the folder of a package in `stage`: dist/, the shell's files and packages, and a package.json
 * with `build` as electron-builder reads it. What is in stage/resources goes beside the app in its
 * resources, and so do the host's programs, after packing (scripts/after-pack.mjs).
 * @param options.updates  False for a copy that never replaces itself with a release.
 */
export function stageApp({ stage, modules, build, platform, arch, updates = true, root = ROOT }) {
  if (!existsSync(join(root, "dist", "index.html"))) throw new Error("Build the app's page first: npm run build.");
  cpSync(join(root, "dist"), join(stage, "dist"), { recursive: true });
  const { files, packages: imported } = appModules(root);
  const packages = platform === "win32" ? imported : imported.filter((name) => !WINDOWS_ONLY.includes(name));
  for (const file of files) {
    mkdirSync(dirname(join(stage, file)), { recursive: true });
    copyFileSync(join(root, file), join(stage, file));
  }
  stageForHost(stage, root);
  // The app tells an administrator to install its updater from these files, by their path in the package.
  if (platform === "linux" && existsSync(join(root, "desktop/linux-service"))) cpSync(join(root, "desktop/linux-service"), join(stage, "desktop/linux-service"), { recursive: true });
  stageCopilot({ folder: join(stage, "resources"), modules, platform, arch });
  for (const folder of packageFolders(packages, modules)) cpSync(join(modules, folder), join(stage, "node_modules", folder), { recursive: true, dereference: true, filter: (path) => !relative(join(modules, folder), path).split(sep).includes("node_modules") });
  for (const item of ["assets", "build/entitlements.mac.plist"]) cpSync(join(root, item), join(stage, item), { recursive: true });
  const { dependencies, devDependencies, scripts: _scripts, bin: _bin, build: _build, ...pkg } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const needed = Object.fromEntries(packages.map((name) => [name, dependencies[name]]));
  const inside = ["dist", "desktop", "shared", "design"].filter((folder) => existsSync(join(stage, folder)));
  writeFileSync(join(stage, "package.json"), JSON.stringify({ ...pkg, ...(!updates && { updates: false }), dependencies: needed, devDependencies: { electron: devDependencies.electron }, build: { ...build, files: [...inside.map((folder) => folder + "/**"), "package.json"] } }, null, 2) + "\n");
}

// `node scripts/stage-app.mjs --list`: which files of desktop/ are the shell of the app.
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--list") console.log(appModules().files.join("\n"));
