// Not for the branch: asks real Windows how a reader ends after each way of serving the extra-password pipe.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { tmpdir } from "node:os";

const [, shipped] = readFileSync("mobile/link-host/proton-login.mjs", "utf8").match(/const WINDOWS_PIPE = `([\s\S]*?)`;/);
const closing = shipped
  .replace("$pipe = [IO.Pipes.NamedPipeServerStream]::new(", "$new = { [IO.Pipes.NamedPipeServerStream]::new(")
  .replace("'Out', 1, 'Byte', 'None', 0, 0, $acl)", "'Out', 2, 'Byte', 'None', 0, 0, $acl) }\n$pipe = & $new")
  .replace("    } finally { $pipe.Disconnect() }", "    } finally { $next = & $new; $pipe.Dispose(); $pipe = $next }");
if (!closing.includes("$next = & $new") || !closing.includes("$pipe = & $new")) throw new Error("the variant was not made");

const rust = join(tmpdir(), "reader.rs");
writeFileSync(rust, `fn main() {
  let path = std::env::args().nth(1).unwrap();
  for attempt in 1..=3 {
    match std::fs::read_to_string(&path) {
      Ok(text) => println!("  rust read {attempt}: ok, {} bytes", text.len()),
      Err(error) => println!("  rust read {attempt}: error {:?} {:?}", error.kind(), error.raw_os_error()),
    }
    std::thread::sleep(std::time::Duration::from_millis(std::env::args().nth(2).unwrap().parse().unwrap()));
  }
}`);
const reader = join(tmpdir(), "reader.exe");
const built = spawnSync("rustc", ["--edition", "2021", "-o", reader, rust], { stdio: "inherit" });
if (built.status !== 0) throw new Error("no reader");
const node = join(tmpdir(), "reader.cjs");
writeFileSync(node, `const fs = require("node:fs");
for (let attempt = 1; attempt <= 3; attempt++) {
  try { console.log("  node read " + attempt + ": ok, " + fs.readFileSync(process.argv[2], "utf8").length + " bytes"); }
  catch (error) { console.log("  node read " + attempt + ": error " + error.code + " " + error.message); }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[3]));
}`);

const root = process.env.SystemRoot || "C:\\Windows";
const exe = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
let number = 0;
for (const [label, script] of [["disconnect (as shipped)", shipped], ["close", closing]]) {
  for (const [kind, command, args] of [["rust", reader, []], ["node", process.execPath, [node]]]) {
    for (const wait of [0, 500]) {
      console.log(`${label}, ${kind} reader, ${wait} ms between reads`);
      const name = "botkins-probe-" + process.pid + "-" + number++;
      const server = spawn(exe, ["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", script], { env: { SystemRoot: root, BOTKINS_PASS_PIPE: name }, stdio: ["pipe", "pipe", "inherit"] });
      let ready;
      const started = new Promise((resolve) => (ready = resolve));
      createInterface({ input: server.stdout }).on("line", (line) => {
        if (line === "ready") ready();
        if (line === "ask") server.stdin.write(Buffer.from("made-up-answer").toString("base64") + "\n");
      });
      await started;
      const child = spawn(command, [...args, "\\\\.\\pipe\\" + name, String(wait)], { stdio: ["ignore", "pipe", "inherit"] });
      child.stdout.pipe(process.stdout, { end: false });
      const timer = setTimeout(() => { console.log("  timed out"); child.kill(); }, 30000);
      await new Promise((resolve) => child.on("exit", resolve));
      clearTimeout(timer);
      server.kill();
    }
  }
}
