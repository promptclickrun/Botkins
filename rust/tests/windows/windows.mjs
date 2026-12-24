// What the test of the packaged Windows app (app.test.mjs) asks of the system: unpacking a package the
// way a person does, starting `Botkins.exe` with a profile of its own, and reading the process list.
//
// Nothing of a test run is in the app: it is started as it ships, and driven from outside.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = resolve(here, "../../../desktop");
export const { _electron, expect } = createRequire(join(desktop, "package.json"))("@playwright/test");

/** Runs PowerShell and gives what it printed, as UTF-8. */
export const powershell = (script) =>
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'; " + script], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });

/** Unpacks a release zip into a folder. 7-Zip keeps names that are not ASCII and reads paths of any length. */
export function unzip(zip, folder) {
  mkdirSync(folder, { recursive: true });
  execFileSync("7z", ["x", zip, "-o" + folder, "-y", "-bso0", "-bsp0"], { stdio: ["ignore", "inherit", "inherit"] });
  return folder;
}

/** Every process there is: { pid, parent, name, path, cmd, born }. */
export function processes() {
  const out = powershell(
    "$all = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; parent = [int]$_.ParentProcessId; name = $_.Name; path = $_.ExecutablePath; cmd = $_.CommandLine; born = $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }) } }); ConvertTo-Json -Compress -InputObject $all",
  );
  return JSON.parse(out);
}

/** The processes below `root` in the tree, `root` among them. A parent id that was used again is no parent. */
export function below(list, root) {
  const found = list.filter((p) => p.pid === root);
  for (let at = 0; at < found.length; at++) {
    const parent = found[at];
    for (const child of list) if (child.parent === parent.pid && child.born >= parent.born && !found.includes(child)) found.push(child);
  }
  return found;
}

const lower = (text) => String(text ?? "").toLowerCase();

/** The processes whose program or command line names one of these folders. */
export const from = (list, ...folders) => list.filter((p) => folders.some((folder) => lower(p.path).startsWith(lower(folder) + "\\") || lower(p.cmd).includes(lower(folder) + "\\") || lower(p.cmd).includes(lower(folder) + '"')));

/** Which of `before` still run: the same id, started at the same moment. */
export const stillThere = (before, now) => before.filter((p) => now.some((q) => q.pid === p.pid && q.born === p.born));

/** The host's processes on a data folder: `{ run: pid, workspace: pid, … }`. */
export function hostRoles(list, data) {
  const roles = {};
  for (const p of list) {
    if (lower(p.name) !== "botkins-host.exe" || !lower(p.cmd).includes(lower(data))) continue;
    const role = /\srole (\w+)/.exec(p.cmd)?.[1] ?? (/\srun(\s|$)/.test(p.cmd) ? "run" : null);
    if (role) roles[role] = p.pid;
  }
  return roles;
}

export const describe = (list) => list.map((p) => `${p.pid} (of ${p.parent}) ${p.name}: ${p.cmd ?? p.path ?? ""}`).join("\n");

/** A profile folder of its own, and the environment that makes a program take it for the person's. */
export function profile(folder) {
  const at = {
    USERPROFILE: folder,
    APPDATA: join(folder, "AppData", "Roaming"),
    LOCALAPPDATA: join(folder, "AppData", "Local"),
    HOME: folder,
  };
  for (const path of [at.APPDATA, at.LOCALAPPDATA, join(folder, "Documents"), join(folder, "Downloads"), join(folder, "Desktop")]) mkdirSync(path, { recursive: true });
  const env = {};
  // Nothing of the test run or of GitHub's machine tells the app how to behave.
  for (const [name, value] of Object.entries(process.env)) if (!/^(BOTKINS_|GITHUB_|GH_|ACTIONS_|RUNNER_|CI$|ELECTRON_RUN_AS_NODE$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|HOME$|HOMEDRIVE$|HOMEPATH$)/i.test(name)) env[name] = value;
  const [, drive, path] = /^([A-Za-z]:)(.*)$/.exec(folder) ?? [null, "C:", folder];
  Object.assign(env, at, { HOMEDRIVE: drive, HOMEPATH: path || "\\", BOTKINS_LINK_BIND: "127.0.0.1", NO_PROXY: "127.0.0.1,localhost" });
  // The programs a start from Explorer finds, Windows's own first. Git's shell, which runs this test, puts
  // its GNU tar and others before them, and the app would run those instead. Elsewhere the tests are skipped.
  if (process.platform === "win32") {
    const found = powershell('[Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")').trim();
    for (const name of Object.keys(env)) if (/^path$/i.test(name)) delete env[name];
    env.Path = [join(process.env.SystemRoot, "System32"), found, dirname(process.execPath)].join(";");
  }
  return { folder, env };
}

/** A picture of the whole screen: what the system itself puts over the app (a dialog, a warning) is on it. */
export function screenPicture(file) {
  powershell(
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $at = [System.Windows.Forms.SystemInformation]::VirtualScreen; $picture = New-Object System.Drawing.Bitmap $at.Width, $at.Height; [System.Drawing.Graphics]::FromImage($picture).CopyFromScreen($at.Left, $at.Top, 0, 0, $picture.Size); " +
      `$picture.Save('${file.replaceAll("'", "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
  );
}

/** Starts an installed app. Answers once its window has the app's own calls. */
export async function launch(install, env) {
  const app = await _electron.launch({ executablePath: join(install, "Botkins.exe"), args: [], cwd: install, env, chromiumSandbox: true, timeout: 180000 });
  const lines = [];
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on("data", (chunk) => lines.push(String(chunk)));
  try {
    const page = await app.firstWindow({ timeout: 180000 });
    await page.waitForFunction(() => !!window.botkins, null, { timeout: 180000 });
    return { app, page, output: () => lines.join(""), data: await app.evaluate(({ app }) => app.getPath("userData")) };
  } catch (error) {
    // An app that is left would hold the single instance's lock for the next step.
    endTree(app.process().pid);
    error.message += "\nThe app printed:\n" + lines.join("").slice(-4000);
    throw error;
  }
}

/** Ends a process and all it started, when it did not end by itself. */
export function endTree(pid) {
  try {
    execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
  } catch {
    // Already gone.
  }
}

/** Files below `folder` with this name, not following links. */
export function findFiles(folder, name, depth = 6) {
  if (depth < 0 || !existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return findFiles(path, name, depth - 1);
    return lower(entry.name) === lower(name) ? [path] : [];
  });
}

/** A folder's size in bytes and how many files it has. */
export function sizeOf(folder) {
  let bytes = 0;
  let files = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    bytes += statSync(join(entry.parentPath, entry.name)).size;
    files++;
  }
  return { bytes, files };
}

export const note = (file, value) => writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2));
