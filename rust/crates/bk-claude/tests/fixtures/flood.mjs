// A stand-in for Claude Code that writes a very long reply, for the tests of what happens when the reader is slow.
//
// When its input ends it writes FLOOD_COUNT text deltas, each FLOOD_SIZE characters after an eight-digit number that counts
// them from 0, then the end of the reply. It writes to its output with blocking writes, so when nobody reads it waits, as the
// real program does on a full pipe. FLOOD_PROGRESS names a file that is rewritten with the number of lines written so far,
// so that a test can tell that it is waiting.
import { closeSync, openSync, readSync, writeFileSync, writeSync } from "node:fs";

const count = Number(process.env.FLOOD_COUNT);
const size = Number(process.env.FLOOD_SIZE);
const progress = process.env.FLOOD_PROGRESS;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

// Reads the input to its end.
const buffer = Buffer.alloc(65536);
for (;;) {
  try {
    if (readSync(0, buffer, 0, buffer.length, null) === 0) break;
  } catch (error) {
    if (error.code === "EAGAIN") Atomics.wait(sleeper, 0, 0, 2);
    else if (error.code === "EOF") break;
    else throw error;
  }
}

const write = (text) => {
  const bytes = Buffer.from(text + "\n");
  let done = 0;
  while (done < bytes.length) {
    try {
      done += writeSync(1, bytes, done);
    } catch (error) {
      // A full pipe: wait for the reader.
      if (error.code === "EAGAIN") Atomics.wait(sleeper, 0, 0, 1);
      else if (error.code === "EPIPE") process.exit(0);
      else throw error;
    }
  }
};
const native = (event) => write(JSON.stringify({ type: "stream_event", event }));
let lines = 0;
const note = () => progress && writeFileSync(progress, String(lines));

native({ type: "message_start", message: { id: "msg_flood", type: "message", role: "assistant", model: "claude-fake", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } });
native({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
const pad = "x".repeat(size);
for (let number = 0; number < count; number++) {
  native({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: String(number).padStart(8, "0") + pad } });
  lines = number + 1;
  if (number % 5 === 0) note();
}
note();
native({ type: "content_block_stop", index: 0 });
native({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
native({ type: "message_stop" });
write(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1 }));
