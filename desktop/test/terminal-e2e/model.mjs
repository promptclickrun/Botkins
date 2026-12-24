// The model of run.sh: an OpenAI endpoint on this computer, which the container reaches. It answers
// every message with the same sentence, word by word, slowly enough that a phone behind the relay
// sees it grow.
//
//   node model.mjs <port>
import { startModel } from "../../../rust/tests/parity/model.mjs";

const title = (text) => text.startsWith("<conversation>");
await startModel((text) => (title(text) ? "A test chat" : { text: "Hello from the stand-in model, one word after the other.", pace: 250 }), { port: Number(process.argv[2]), address: "0.0.0.0" });
console.log("ready");
