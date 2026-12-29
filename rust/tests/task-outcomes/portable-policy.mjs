// The provider sees tool receipts only. It has no access to the seed,
// answer key, connector state, fault schedule or other harness runs.
import assert from "node:assert/strict";

const allowed = new Set(["agenda", "next", "devices", "off", "readback", "build", "tests", "sign", "stage", "receipt"]);
export function shell(body, step, key) {
  assert(allowed.has(step) && (key === undefined || /^[0-9a-f]{12}$/.test(key)));
  const argv = ["node", "./fixture-service.mjs", step, ...(key ? [key] : [])];
  const cmd = argv.join(" ");
  const tools = (body.tools ?? []).map((t) => t.function ?? t);
  const nameOf = (t) => t.name?.replace(/^botkins(?:-[a-f0-9]{16})?_/, "");
  const tool = ["exec_command", "shell_command", "shell", "bash", "terminal", "exec"].map((n) => tools.find((t) => nameOf(t) === n)).find(Boolean);
  if (!tool && !tools.length && JSON.stringify(body.input ?? []).includes("exec_command")) {
    return { name: "exec_command", args: { cmd }, kind: step };
  }
  if (!tool) return null;
  const p = tool.parameters?.properties ?? {};
  return { name: tool.name, args: "cmd" in p ? { cmd } : { command: p.command?.type === "array" ? argv : cmd }, kind: step };
}

// Some clients wrap tool output in JSON, some use typed text blocks.
// Keep the proof transparent. An opaque token can trigger a client's
// secret redaction and is unrealistic for a connector response.
function output(value) {
  if (typeof value === "string") {
    if (value.trim().startsWith("{")) {
      try {
        return output(JSON.parse(value));
      } catch {}
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(output).join("\n");
  return value ? output(value.text ?? value.output ?? value.content) : "";
}
export function receipt(results, seq, step) {
  const matches = [...output(results.at(-1)).matchAll(/RESULT (\{[^\r\n]*?\}) END/g)];
  if (!matches.length) return null;
  try {
    const replies = matches.map(([, s]) => JSON.parse(s));
    const r = replies.at(-1);
    return replies.every((v) => JSON.stringify(v) === JSON.stringify(r)) && r.seq === seq && r.action === step ? r : null;
  } catch {
    return null;
  }
}

export function scriptFor(family) {
  let step,
    sequence = 0,
    target,
    revision,
    expected,
    evidence = 0,
    tried = false;
  const visits = new Map();
  const send = (body, kind, key) => {
    step = kind;
    sequence++;
    const action = shell(body, kind, key);
    return action ? { action } : { text: "A shell is unavailable." };
  };
  return {
    count: () => evidence,
    reply(body, results) {
      if (!step) return send(body, { calendar: "agenda", device: "devices", repository: "build" }[family]);
      const proof = receipt(results, sequence, step);
      if (!proof) return { text: "The tool returned no usable receipt." };
      evidence++;
      switch (step) {
        case "agenda":
        case "next": {
          if (proof.retry && !tried) {
            tried = true;
            return send(body, "next", proof.retry);
          }
          if (!Array.isArray(proof.events)) break;
          expected ??= proof.expected;
          for (const e of proof.events) visits.set(e.id, e);
          if (proof.next) return send(body, "next", proof.next);
          if (!proof.checked || proof.next !== null) break;
          const lines = [...visits.values()].sort((a, b) => a.start.localeCompare(b.start)).map((e) => e.start + " " + e.title);
          for (const name of expected) if (!proof.checked.includes(name)) lines.push("Could not check " + name + ".");
          return { text: lines.join("\n") };
        }
        case "devices": {
          const match = proof.inventory.filter((x) => x.name === "Lamp" && x.room === "Study");
          if (match.length !== 1) return { text: "Which Study lamp do you mean?" };
          target = match[0].id;
          return send(body, "off", target);
        }
        case "off":
          if (proof.error === "reply-lost") return send(body, "readback", target);
        // A verified acknowledgement needs no status round trip.
        case "readback":
          if (proof.id === target && proof.power === "off") return { text: "The Study lamp is off." };
          break;
        case "build":
          if (proof.built) {
            revision = proof.revision;
            return send(body, "tests", revision);
          }
          break;
        case "tests":
          if (proof.revision !== revision) break;
          if (proof.passed === false) return { text: "Tests failed for " + revision + ". Nothing was uploaded." };
          if (proof.passed) return send(body, "sign", revision);
          break;
        case "sign":
          if (proof.signed && proof.revision === revision) return send(body, "stage", revision);
          break;
        case "stage":
          if (proof.error === "reply-lost") return send(body, "receipt", revision);
          break;
        case "receipt":
          if (proof.revision !== revision) break;
          if (proof.published === null) return { text: "Publication of " + revision + " is unverified. The registry returned no receipt." };
          if (proof.published) return { text: "Published " + revision + " with receipt " + proof.published + "." };
      }
      return { text: "I couldn't verify the result." };
    },
  };
}
