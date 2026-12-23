// What the system itself says about the windows on the screen, for a smoke test on a Mac or Windows:
// which app is in front, which window a point belongs to, and a real click. Coordinates are the screen's.
import { execFile, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));

/** Another app, in full screen. Answers once the system shows it so. */
export async function fullScreen(dir) {
  const electron = createRequire(import.meta.url)("electron");
  const other = spawn(electron, [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), join(here, "full-screen.cjs"), join(dir, "other")], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The other app never got the whole screen")), 25_000);
    other.stdout.on("data", (chunk) => String(chunk).includes("full") && (clearTimeout(timer), resolve()));
    other.once("exit", (code) => (clearTimeout(timer), reject(new Error("The other app ended: " + code))));
  });
  return {
    pid: other.pid,
    async close() {
      const gone = new Promise((resolve) => other.once("exit", resolve));
      other.stdin.end();
      await Promise.race([gone, wait(5000).then(() => other.kill())]);
    },
  };
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function mac(script) {
  const { stdout } = await run("osascript", ["-l", "JavaScript", "-e", script], { timeout: 20_000 });
  return JSON.parse(stdout);
}
const APPS = 'ObjC.import("AppKit"); ';
const WINDOWS = 'ObjC.import("CoreGraphics"); ObjC.import("Foundation"); const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0))); ';

const PS = `
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class Desk {
  [StructLayout(LayoutKind.Sequential)] public struct P { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(P p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[void][Desk]::SetProcessDPIAware()
function About($h) { $s = New-Object System.Text.StringBuilder 300; [void][Desk]::GetWindowText($h, $s, 300); $p = [uint32]0; [void][Desk]::GetWindowThreadProcessId($h, [ref]$p); return @{ title = $s.ToString(); pid = $p; app = (Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName } }
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $a = $line.Split(" ")
  switch ($a[0]) {
    "front" { $out = About ([Desk]::GetForegroundWindow()) }
    "at" { $q = New-Object Desk+P; $q.X = [int]$a[1]; $q.Y = [int]$a[2]; $out = About ([Desk]::GetAncestor([Desk]::WindowFromPoint($q), 2)) }
    "click" { [void][Desk]::SetCursorPos([int]$a[1], [int]$a[2]); Start-Sleep -Milliseconds 120; [Desk]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 60; [Desk]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero); $out = @{ done = $true } }
    "activate" { $out = @{ done = (New-Object -ComObject WScript.Shell).AppActivate([int]$a[1]) } }
  }
  [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress)); [Console]::Out.Flush()
}
`;

/** Null where there is no such look at the screen (Linux). `dir` is a folder for its script. */
export async function openDesk(dir) {
  if (process.platform === "darwin") {
    return {
      front: () => mac(APPS + 'const app = $.NSWorkspace.sharedWorkspace.frontmostApplication; JSON.stringify({ app: ObjC.unwrap(app.localizedName), pid: app.processIdentifier })'),
      /** The windows of one app the person can see now, in the space that is shown. */
      shown: (pid) => mac(WINDOWS + `JSON.stringify(list.filter((one) => one.kCGWindowOwnerPID === ${Number(pid)}).map((one) => ({ layer: one.kCGWindowLayer, x: one.kCGWindowBounds.X, y: one.kCGWindowBounds.Y, width: one.kCGWindowBounds.Width, height: one.kCGWindowBounds.Height })))`),
      /** Another app, in front. */
      async other() {
        await run("open", ["-a", "TextEdit"]);
        return "TextEdit";
      },
      close: () => run("osascript", ["-e", 'tell application "TextEdit" to quit saving no'], { timeout: 8000 }).catch(() => run("pkill", ["-x", "TextEdit"]).catch(() => {})),
    };
  }
  if (process.platform !== "win32") return null;
  const file = join(dir, "desk.ps1");
  writeFileSync(file, PS);
  const shell = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = [];
  let rest = "";
  shell.stdout.on("data", (chunk) => {
    rest += chunk;
    for (let at; (at = rest.indexOf("\n")) >= 0; rest = rest.slice(at + 1)) waiting.shift()?.(JSON.parse(rest.slice(0, at)));
  });
  const ask = (line) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The system didn't answer: " + line)), 30_000);
    waiting.push((value) => (clearTimeout(timer), resolve(value)));
    shell.stdin.write(line + "\r\n");
  });
  let pad;
  return {
    front: () => ask("front"),
    at: (x, y) => ask(`at ${Math.round(x)} ${Math.round(y)}`),
    click: (x, y) => ask(`click ${Math.round(x)} ${Math.round(y)}`),
    async other() {
      pad = spawn("notepad.exe", { stdio: "ignore" });
      await wait(2500);
      await ask("activate " + pad.pid);
      return "notepad";
    },
    close() {
      pad?.kill();
      shell.stdin.end();
      shell.kill();
    },
  };
}
