import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// No workspace, Link, provider or host logs. A process lives for one operation or capture.
export function localAsr(binary, directory) {
  let active;
  return async (sender, request) => {
    const { op, id } = request;
    const line = JSON.stringify(request);
    if (!Number.isSafeInteger(id) || line.length >= 50000) throw new Error("Invalid request");
    if (op === "neuProgress") {
      if (active?.id !== id || active.sender !== sender) return {};
      return { received: Number(await readFile(join(directory, "voice-progress"), "utf8").catch(() => "0")) };
    }
    if (op === "cancel" || op === "abort") {
      if (active?.id === id && active.sender === sender) active.close();
      return {};
    }
    if (!active && ["neuInfo", "neuDownload", "install", "check", "remove", "open"].includes(op)) {
      const child = spawn(binary, ["tiny-asr", directory], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      const reader = createInterface({ input: child.stdout });
      const close = () => {
        if (active !== session) return;
        active = undefined;
        sender.off("destroyed", close);
        sender.off("did-start-navigation", close);
        clearTimeout(session.timer);
        session.reply?.({ error: true });
        child.kill();
      };
      const session = active = { id, sender, child, close };
      sender.once("destroyed", close);
      sender.once("did-start-navigation", close);
      child.on("error", close).on("exit", close);
      child.stdin.on("error", close);
      reader.on("line", (value) => {
        try {
          session.reply?.(JSON.parse(value));
          session.reply = undefined;
        } catch { close(); }
      });
    }
    const session = active;
    if (!session || session.id !== id || session.sender !== sender || session.reply) return { error: true };
    clearTimeout(session.timer);
    session.timer = setTimeout(session.close, op === "neuDownload" ? 900000 : op === "install" ? 310000 : 30000);
    const result = await new Promise(resolve => {
      session.reply = resolve;
      session.child.stdin.write(line + "\n");
    });
    if (result.error || !["push", "open"].includes(op)) session.close();
    return result;
  };
}
