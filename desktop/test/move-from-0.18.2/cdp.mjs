// Says something in the desktop app's window, as its pages do (`window.botkins.…`), over the DevTools
// port that the test starts the app with, and prints the answer as JSON.
//
//   node cdp.mjs <port> '<expression>'
//
// Waits for the window to be there, so it is also how a test waits for the app to start.
const [port, expression] = process.argv.slice(2);
if (!expression) throw new Error("node cdp.mjs <port> <expression>");
const until = Date.now() + Number(process.env.CDP_SECONDS ?? 120) * 1000;
const pause = () => new Promise((done) => setTimeout(done, 1000));

/** One question to one page. */
function ask(url, code) {
  let timer;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    timer = setTimeout(() => {
      socket.close();
      reject(new Error("The window did not answer in time."));
    }, Math.max(1000, until - Date.now()));
    socket.onerror = () => reject(new Error("The window could not be reached."));
    socket.onclose = () => reject(new Error("The window closed."));
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: code, awaitPromise: true, returnByValue: true } }));
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      socket.onclose = null;
      socket.close();
      if (message.error) return reject(new Error(message.error.message));
      const { result, exceptionDetails } = message.result;
      if (exceptionDetails) return reject(Object.assign(new Error(exceptionDetails.exception?.description?.split("\n")[0] ?? exceptionDetails.text), { thrown: true }));
      resolve(result.value);
    };
    // Left running, the timer would hold the program open after the answer or the failure.
  }).finally(() => clearTimeout(timer));
}

/** The page that has the app's bridge: the window, not a page a bot made. */
async function page() {
  const pages = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  for (const one of pages.filter((entry) => entry.type === "page")) {
    if ((await ask(one.webSocketDebuggerUrl, "typeof window.botkins?.snapshot").catch(() => "")) === "function") return one.webSocketDebuggerUrl;
  }
  return null;
}

let url = null;
while (!url) {
  url = await page().catch(() => null);
  if (url) break;
  if (Date.now() > until) {
    console.error("cdp: the app's window did not appear.");
    process.exit(3);
  }
  await pause();
}
try {
  const answer = await ask(url, "(async () => JSON.stringify((await (" + expression + ")) ?? null))()");
  // Ended here: an app that is busy may never answer the connection's close, which would hold this open.
  process.stdout.write(answer + "\n", () => process.exit(0));
} catch (error) {
  console.error("cdp: " + error.message);
  process.exit(1);
}
