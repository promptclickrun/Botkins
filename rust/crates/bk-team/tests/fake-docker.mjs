// A stand-in for `docker` in the isolation tests: it records its arguments, then plays the container.
// FAKE_ARGS is the file the arguments go to (one JSON list per line). FAKE_MODE says how the container behaves:
// real (runs the real runner), garbage, early, exit, hang, double, doublenull, doublegarbage, badreply.
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_ARGS, JSON.stringify(args) + "\n");
const mode = process.env.FAKE_MODE ?? "real";
const asked = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
if (args[0] === "rm") process.exit(0);
if (mode === "real") {
  const child = spawn(process.execPath, ["-e", args.at(-1)], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 1));
} else if (mode === "garbage") console.log("not json");
else if (mode === "early") console.log(JSON.stringify({ text: "early" }));
else if (mode === "exit") process.exit(0);
else if (mode === "double") console.log(asked + "\n" + JSON.stringify({ x: 1 }));
else if (mode === "doublenull") console.log(asked + "\nnull");
else if (mode === "doublegarbage") console.log(asked + "\nzzz");
else if (mode === "badreply") {
  console.log(asked);
  createInterface({ input: process.stdin }).once("line", () => console.log(JSON.stringify({ text: 5 })));
}
// Everything but real, exit and badreply waits for the host to give up.
if (!["real", "exit"].includes(mode)) process.stdin.resume();
