// What a bot's change to a workflow does to its credentialed steps.
//
// A step's attached credentials are only as safe as what decides how they are used: the step's prompt,
// the bot that runs it, the triggers that start the workflow, and the steps that feed it. So a bot
// (workflow_create, workflow_update) may change any of these for a step that carries credentials only
// after the owner approves a card that shows the change. `credentialChanges` lists the steps that need
// that card and why. `credentialReviewKey` fingerprints the change, so that what is saved is exactly
// what the owner saw: if the workflow changes while the card waits, the key no longer matches.
//
// Removing credentials, and edits that leave every credentialed step and its inputs as they were,
// need no card.

import { createHash } from "node:crypto";

// Trigger config that Botkins itself sets or that holds a secret: never part of what is compared.
const VOLATILE_CONFIG = new Set(["routeId", "secretRef", "secret", "hasSecret", "nextAt", "when"]);

function stableConfig(config) {
  const out = {};
  for (const key of Object.keys(config ?? {}).sort()) {
    if (VOLATILE_CONFIG.has(key)) continue;
    out[key] = config[key];
  }
  return out;
}

function nodeShape(node) {
  return {
    id: node.id,
    kind: node.kind,
    label: node.label ?? "",
    ...(node.triggerKind ? { triggerKind: node.triggerKind } : {}),
    config: stableConfig(node.config),
  };
}

function credentialShape(node) {
  const list = Array.isArray(node?.config?.credentials) ? node.config.credentials : [];
  return {
    credentials: list
      .map((c) => ({ id: c.id, ...(Array.isArray(c.destinations) ? { destinations: [...c.destinations].sort() } : {}) }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    allowExternalCredentials: node?.config?.allowExternalCredentials === true,
  };
}

/** The steps that feed `nodeId`, and the edges between them, in a form that compares as JSON. */
function upstreamShape(wf, nodeId) {
  const nodes = wf?.nodes ?? [];
  const edges = wf?.edges ?? [];
  const seen = new Set([nodeId]);
  const queue = [nodeId];
  while (queue.length) {
    const at = queue.shift();
    for (const e of edges) {
      if (e.to === at && !seen.has(e.from)) {
        seen.add(e.from);
        queue.push(e.from);
      }
    }
  }
  seen.delete(nodeId);
  return {
    nodes: nodes.filter((n) => seen.has(n.id)).map(nodeShape).sort((a, b) => (a.id < b.id ? -1 : 1)),
    edges: edges
      .filter((e) => (seen.has(e.from) || e.from === nodeId) && (seen.has(e.to) || e.to === nodeId))
      .map((e) => `${e.from}>${e.to}:${e.branch || "default"}`)
      .sort(),
  };
}

function triggersShape(wf) {
  return (wf?.nodes ?? [])
    .filter((n) => n.kind === "trigger")
    .map(nodeShape)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Step config that `credentialChanges` reports under its own reason, not as a step setting.
const OWN_REASON_KEYS = new Set(["credentials", "allowExternalCredentials", "prompt", "botId", "botName"]);

/**
 * The step settings, other than its credentials, prompt and bot, whose value differs: every field a bot
 * controls that can reach the step's turn (outputFields with their descriptions and choices, outputKey,
 * quiet, and any field added later). The label counts too.
 */
export function changedStepSettings(before, after) {
  const keys = new Set([...Object.keys(before?.config ?? {}), ...Object.keys(after?.config ?? {})]);
  const out = [];
  if ((before?.label ?? "") !== (after?.label ?? "")) out.push("label");
  for (const key of [...keys].sort()) {
    if (OWN_REASON_KEYS.has(key)) continue;
    if (!same(before?.config?.[key], after?.config?.[key])) out.push(key);
  }
  return out;
}

/** The steps that feed `nodeId`, for showing: ids in order from the trigger side. */
export function upstreamNodes(wf, nodeId) {
  const shape = upstreamShape(wf, nodeId);
  const ids = new Set(shape.nodes.map((n) => n.id));
  return (wf?.nodes ?? []).filter((n) => ids.has(n.id));
}

/** A trigger's or step's config with signing material and Botkins' own bookkeeping removed, for comparing and showing. */
export function shownConfig(node) {
  return stableConfig(node?.config);
}

/** Whether `after` only takes away from `before`: fewer credentials, each as it was, and no new external opt-in. */
function onlyNarrows(before, after) {
  const was = credentialShape(before);
  const now = credentialShape(after);
  if (now.allowExternalCredentials && !was.allowExternalCredentials) return false;
  return now.credentials.every((c) => was.credentials.some((p) => same(p, c)));
}

/**
 * The credentialed Agent steps of `after` that a bot's change touches, each with `reasons` (credentials,
 * prompt, bot, triggers, upstream) and the step as it was (`before`, or null) and as it will be (`after`).
 * `before` is the saved workflow, or null for a new one.
 */
export function credentialChanges(before, after) {
  const out = [];
  const triggersChanged = !same(triggersShape(before), triggersShape(after));
  for (const node of after?.nodes ?? []) {
    if (node.kind !== "agent" || !Array.isArray(node.config?.credentials) || !node.config.credentials.length) continue;
    const prev = (before?.nodes ?? []).find((n) => n.id === node.id && n.kind === "agent") ?? null;
    const reasons = [];
    if (!prev || !onlyNarrows(prev, node)) reasons.push("credentials");
    if (prev && (prev.config?.prompt ?? "") !== (node.config?.prompt ?? "")) reasons.push("prompt");
    if (prev && changedStepSettings(prev, node).length) reasons.push("settings");
    if (prev && ((prev.config?.botId ?? "") !== (node.config?.botId ?? "") || (prev.config?.botName ?? "") !== (node.config?.botName ?? ""))) {
      reasons.push("bot");
    }
    if (prev && triggersChanged) reasons.push("triggers");
    if (prev && !same(upstreamShape(before, node.id), upstreamShape(after, node.id))) reasons.push("upstream");
    if (reasons.length) out.push({ nodeId: node.id, reasons, before: prev, after: node });
  }
  return out;
}

/** A fingerprint of a reviewed change: the credentialed steps, the triggers, and what feeds each step, before and after. */
export function credentialReviewKey(before, after, changes) {
  const parts = changes.map((change) => ({
    nodeId: change.nodeId,
    reasons: change.reasons,
    before: change.before ? { node: nodeShape(change.before), upstream: upstreamShape(before, change.nodeId) } : null,
    after: { node: nodeShape(change.after), upstream: upstreamShape(after, change.nodeId) },
  }));
  return createHash("sha256")
    .update(JSON.stringify({ parts, triggersBefore: triggersShape(before), triggersAfter: triggersShape(after) }))
    .digest("hex");
}
