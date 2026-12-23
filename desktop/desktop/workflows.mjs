// Event-based Workflows for Botkins Routines.
// Workflows live beside existing Routines in workspace state (`state.workflows` and `state.workflowRuns`),
// so existing cron routines keep working unchanged with zero data loss.

import { approval } from "./approval-mode.mjs";
import { turnGrants } from "./team-turn.mjs";
import { cleanNotifyChannels, onlyKeepsNotifyChannels } from "./channels/types.mjs";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { automationReply } from "./automation-model.mjs";
import { defineTool } from "./providers/provider.mjs";
import { nextTime } from "./panels.mjs";
import { compileCadence, describeCadence, localZone } from "./routines.mjs";
import { resolveOwnerHostTimeZone } from "./time-location.mjs";
import { geofenceEventMatches, geofenceLabelMatches } from "./geofences.mjs";
import { applyA2uiMessages, summarizeA2uiSurface } from "./link/a2ui.mjs";
import { collectChatSurfaces, detachPromotedA2uiSurface, refreshCardSummary } from "./a2ui-host.mjs";
import {
  NODE_KINDS,
  TRIGGER_KINDS,
  WEBHOOK_AUTH_MODES,
  WORKFLOW_EXTERNAL_TRIGGER_KINDS,
  MAX_WORKFLOW_CREDENTIALS,
  OUTPUT_DESTINATIONS,
  WORKFLOW_MODES,
  WORKFLOW_TASK_ACTIONS,
  defaultNodeLabel,
  nodeOutputFields,
  parseTemplateTokens,
  resolveTemplate,
  parseNeedsYou,
  frameExternalPrompt,
  lookupField,
  evaluateCondition,
  analyzeWorkflowFields,
  validateWorkflow,
  isValidFieldName,
} from "./workflow-fields.mjs";
import { cleanCredentialDestinations } from "./workflow-credential-destinations.mjs";
import { shownText } from "./shown-text.mjs";
import { turnLive } from "./child-work.mjs";
import { changedStepSettings, credentialChanges, credentialReviewKey, shownConfig, upstreamNodes } from "./workflow-credential-review.mjs";
import {
  WorkflowGithubAuth,
  createDefaultGithubPoller,
  findMentionInText,
  parseMentionHandles,
} from "./workflow-github.mjs";
import {
  buildGithubTriggerPayload,
  evaluateGithubTriggerFilters,
  extractFailingCheckConclusion,
  normalizeAssigneeList,
  normalizeGithubEvents,
  normalizeGithubRepos,
  normalizeGithubTriggerConfig,
  normalizeLabelList,
  normalizeRawGithubWebhook,
} from "./workflow-github-events.mjs";
import {
  buildPushPollFingerprint,
  checkCrossWorkflowChainCap,
  checkSameWorkflowSelfGuard,
  collectEnabledGithubRepos,
  deserializeGithubCursor,
  ensureGithubWorkflowStores,
  findOldestWaitingDelivery,
  isDuplicateDelivery,
  isEventCausedByBot,
  listGithubDeliveries,
  recordGithubDelivery,
  recordGithubOfflineGap,
  recordGithubRunItem,
  serializeGithubCursor,
} from "./workflow-github-ledger.mjs";
import {
  createDefaultGithubOutputClient,
  createWorkspaceActionStore,
  executeGithubOutputNode,
} from "./workflow-github-output.mjs";
import { exportWorkflow, parseImportedWorkflow } from "./workflow-port.mjs";
import { normalizeStages } from "./link/task-pipelines.mjs";
import { normalizeActor, normalizeActorList } from "./link/task-roles.mjs";
import { gateField, gateQuestions, gateState } from "./decisions.mjs";
import { agentOriginOf } from "./child-work.mjs";
import {
  MAX_EXTERNAL_HOPS,
  ackExternalPending,
  ackSettledExternalRequests,
  advanceLineage,
  appendAttributedMessage,
  cancelExternalWork,
  checkExternalAccess,
  checkExternalReadTool,
  checkWorkflowOutputTaskCycle,
  checkWorkflowTriggerCycle,
  collectExternalUpdates,
  ensureExternalChat,
  externalActorName,
  externalByRef,
  findExternalPrincipalByRef,
  formatExternalPrompt,
  isExternalActor,
  isTerminalExternalState,
  normalizeLineage,
  resolveRelayBot,
  sendExternalWork,
  stripLeadingMention,
} from "./external-work.mjs";

/** A gated step is skipped only when the decision model is at least this sure it needs nothing. */
export const GATE_SKIP = 0.85;

const MAX_RUNS = 200;
const MAX_WEBHOOK_BYTES = 64 * 1024;
const WEBHOOK_TIMESTAMP_TOLERANCE_SEC = 300;
const WEBHOOK_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WEBHOOK_SEEN = 1000;
const MAX_WEBHOOK_SECRET_LEN = 512;
const MAX_WEBHOOK_SIGNATURES = 16;
const ACTIVE_STATUSES = new Set(["running", "waiting_approval"]);
const FINAL_STEP_STATUSES = new Set(["completed", "failed", "skipped", "rejected"]);
const GOAL_CATEGORIES = ["health", "relationships", "finance", "career", "interests", "productivity", "other"];

/**
 * The next updatedAt for a workflow: now, but always later than its last one. A bot's approved
 * change is refused when updatedAt moved while the card waited (Workflows.update), so two
 * changes in the same millisecond must still differ.
 */
function nextUpdatedAt(wf, now = Date.now()) {
  return Math.max(now, (Number(wf?.updatedAt) || 0) + 1);
}

function clampStr(v, max = 200) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function formatLocalParts(ms, timeZone) {
  const tz = timeZone || localZone();
  const date = new Date(ms);
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
        .formatToParts(date)
        .filter((p) => p.type !== "literal")
        .map((p) => [p.type, p.value]),
    );
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long" }).format(date);
    const hour = parts.hour === "24" ? "00" : parts.hour;
    return {
      local_date: `${parts.year}-${parts.month}-${parts.day}`,
      local_time: `${hour}:${parts.minute}`,
      weekday,
      run_time: date.toISOString(),
      timezone: tz,
    };
  } catch {
    const iso = date.toISOString();
    return {
      local_date: iso.slice(0, 10),
      local_time: iso.slice(11, 16),
      weekday: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][date.getUTCDay()],
      run_time: iso,
      timezone: "UTC",
    };
  }
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function generateWebhookSecret(authMode = "standard") {
  // Standard Webhooks uses whsec_<base64>; 24 random bytes encode cleanly to 32 base64 chars with no padding.
  return "whsec_" + randomBytes(24).toString(authMode === "legacy" ? "hex" : "base64");
}

function validateWebhookSecretInput(secret) {
  if (typeof secret !== "string") throw new Error("Webhook secret must be a non-empty string.");
  const trimmed = secret.trim();
  if (!trimmed) throw new Error("Webhook secret cannot be empty.");
  if (trimmed.length > MAX_WEBHOOK_SECRET_LEN) {
    throw new Error(`Webhook secret is too long (max ${MAX_WEBHOOK_SECRET_LEN} characters).`);
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error("Webhook secret must not contain line breaks or control characters.");
  }
  return trimmed;
}

function decodeStandardWebhookSecret(secret) {
  const trimmed = String(secret || "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("whsec_")) {
    const rest = trimmed.slice("whsec_".length);
    if (!rest) return null;
    const normalized = rest.replace(/-/g, "+").replace(/_/g, "/");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return null;
    const buf = Buffer.from(normalized, "base64");
    return buf.length > 0 ? buf : null;
  }
  // Provider-issued secrets without a whsec_ prefix are used as UTF-8 key bytes.
  return Buffer.from(trimmed, "utf8");
}

function verifyStandardWebhook({ hdr, bodyBuf, secret, nowMs }) {
  const webhookId = (hdr["webhook-id"] || "").trim();
  const tsRaw = (hdr["webhook-timestamp"] || "").trim();
  const sigHeader = (hdr["webhook-signature"] || "").trim();
  if (!webhookId || !tsRaw || !sigHeader) {
    return { ok: false, error: "Missing Standard Webhooks signature headers." };
  }
  if (!/^\d+$/.test(tsRaw)) {
    return { ok: false, error: "Invalid webhook timestamp." };
  }
  const tsSec = Number(tsRaw);
  if (!Number.isSafeInteger(tsSec)) {
    return { ok: false, error: "Invalid webhook timestamp." };
  }
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - tsSec) > WEBHOOK_TIMESTAMP_TOLERANCE_SEC) {
    return { ok: false, error: "Webhook timestamp outside tolerance." };
  }
  const keyBytes = decodeStandardWebhookSecret(secret);
  if (!keyBytes) {
    return { ok: false, error: "Webhook secret is not valid." };
  }
  const prefix = Buffer.from(`${webhookId}.${tsRaw}.`, "utf8");
  const expected = createHmac("sha256", keyBytes).update(prefix).update(bodyBuf).digest("base64");
  const parts = sigHeader.split(/\s+/).slice(0, MAX_WEBHOOK_SIGNATURES);
  for (const part of parts) {
    const comma = part.indexOf(",");
    if (comma <= 0) continue;
    const version = part.slice(0, comma);
    const sig = part.slice(comma + 1);
    if (version !== "v1" || !sig) continue;
    if (safeEqual(sig, expected)) {
      return { ok: true, webhookId };
    }
  }
  return { ok: false, error: "Invalid webhook signature." };
}

function extractWebhookEventType(parsedJson) {
  if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) return null;
  const candidates = [
    parsedJson.metadata && typeof parsedJson.metadata === "object" ? parsedJson.metadata.trigger_slug : null,
    parsedJson.event_type,
    parsedJson.type,
    parsedJson.event,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return null;
}

function normalizeWebhookFields(rawFields) {
  if (!Array.isArray(rawFields)) return [];
  const out = [];
  for (const raw of rawFields) {
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      out.push({ name: trimmed, path: trimmed, type: "string" });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const name = clampStr(raw.name, 64);
    if (!name) continue;
    const path = clampStr(raw.path, 160);
    const type = ["string", "number", "boolean"].includes(raw.type) ? raw.type : "string";
    const description = clampStr(raw.description, 200);
    const choices = Array.isArray(raw.choices)
      ? raw.choices.map((c) => clampStr(String(c ?? ""), 80)).filter(Boolean)
      : undefined;
    out.push({
      name,
      type,
      ...(path && path !== name ? { path } : {}),
      ...(description ? { description } : {}),
      ...(choices?.length ? { choices } : {}),
    });
  }
  return out;
}

/** Auto-places nodes cleanly in columns from left (triggers) to right (outputs) when positions are missing. */
export function autoLayoutNodes(nodes, edges) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const outgoing = new Map(nodes.map((n) => [n.id, []]));
  const inDegree = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of edges) {
    if (byId.has(e.from) && byId.has(e.to)) {
      outgoing.get(e.from).push(e.to);
      inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
    }
  }
  const depth = new Map();
  const queue = [];
  for (const n of nodes) {
    if (n.kind === "trigger" || (inDegree.get(n.id) ?? 0) === 0) {
      depth.set(n.id, 0);
      queue.push(n.id);
    }
  }
  while (queue.length) {
    const id = queue.shift();
    const d = depth.get(id) ?? 0;
    for (const next of outgoing.get(id) ?? []) {
      const prev = depth.get(next);
      if (prev === undefined || prev < d + 1) {
        depth.set(next, d + 1);
        queue.push(next);
      }
    }
  }
  const columns = new Map();
  for (const n of nodes) {
    const col = depth.get(n.id) ?? 0;
    if (!columns.has(col)) columns.set(col, []);
    columns.get(col).push(n);
  }
  for (const [col, list] of columns.entries()) {
    list.forEach((n, row) => {
      if (!n.position || typeof n.position.x !== "number" || typeof n.position.y !== "number") {
        n.position = { x: 64 + col * 340, y: 72 + row * 190 };
      }
    });
  }
  return nodes;
}

function extractJsonObject(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(candidate.slice(first, last + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function validateStructuredFields(obj, outputFields) {
  if (!obj || typeof obj !== "object") return { ok: false, error: "Expected a JSON object." };
  const cleaned = {};
  const problems = [];
  for (const field of outputFields) {
    const has = Object.prototype.hasOwnProperty.call(obj, field.name);
    let val = has ? obj[field.name] : undefined;
    if ((val === undefined || val === null || val === "") && field.required !== false) {
      problems.push(`missing "${field.name}"`);
      continue;
    }
    if (val === undefined || val === null) {
      cleaned[field.name] = "";
      continue;
    }
    if (field.type === "number") {
      const num = Number(val);
      if (Number.isNaN(num)) {
        problems.push(`"${field.name}" must be a number`);
        continue;
      }
      val = num;
    } else if (field.type === "boolean") {
      if (typeof val === "string") {
        if (val.toLowerCase() === "true") val = true;
        else if (val.toLowerCase() === "false") val = false;
        else {
          problems.push(`"${field.name}" must be a boolean`);
          continue;
        }
      } else {
        val = Boolean(val);
      }
    } else {
      val = typeof val === "string" ? val : JSON.stringify(val);
    }
    if (Array.isArray(field.choices) && field.choices.length) {
      const match = field.choices.find((c) => String(c).toLowerCase() === String(val).toLowerCase());
      if (!match) {
        problems.push(`"${field.name}" must be one of: ${field.choices.join(", ")}`);
        continue;
      }
      val = match;
    }
    cleaned[field.name] = val;
  }
  return problems.length ? { ok: false, error: problems.join("; ") } : { ok: true, fields: cleaned };
}

function normalizeStatusList(val) {
  if (Array.isArray(val)) return val.map((s) => String(s).toLowerCase().trim()).filter(Boolean);
  if (typeof val === "string" && val.trim()) {
    return val
      .split(",")
      .map((s) => s.toLowerCase().trim())
      .filter(Boolean);
  }
  return [];
}

function summarizeCiRollup(rollup) {
  if (!Array.isArray(rollup) || !rollup.length) return "none";
  const states = rollup.map((item) => String(item?.conclusion || item?.state || item?.status || "").toUpperCase());
  if (states.some((s) => ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED"].includes(s))) return "failing";
  if (states.some((s) => ["PENDING", "IN_PROGRESS", "QUEUED", "EXPECTED", "WAITING"].includes(s))) return "pending";
  if (states.every((s) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(s))) return "passing";
  return "mixed";
}

function formatGithubLabels(labels) {
  if (typeof labels === "string") return labels;
  if (!Array.isArray(labels)) return "";
  return labels
    .map((l) => (typeof l === "string" ? l : l?.name || ""))
    .filter(Boolean)
    .join(", ");
}

function githubUpdateFingerprint(item, labels) {
  return JSON.stringify([
    item.updatedAt || item.updated_at || "",
    String(item.state || "").toLowerCase(),
    item.title || "",
    item.body || "",
    labels,
  ]);
}

/** Strips vault references when sending workflows over sync / RPC to remote devices. */
const CARD_BADGE_TONES = new Set(["neutral", "positive", "warning", "negative", "accent"]);

function safeExternalUrl(raw) {
  if (typeof raw !== "string") return "";
  const url = raw.trim();
  if (!/^https?:\/\//i.test(url)) return "";
  return url;
}

function resolveCardBlock(block, context) {
  if (!block || typeof block !== "object" || typeof block.type !== "string") return null;
  const r = (v) => (typeof v === "string" ? resolveTemplate(v, context) : v);
  switch (block.type) {
    case "markdown": {
      const text = String(r(block.text ?? "")).trim();
      return text ? { type: "markdown", text } : null;
    }
    case "metric": {
      const label = String(r(block.label ?? "")).trim();
      const value = String(r(block.value ?? "")).trim();
      const note = block.note !== undefined ? String(r(block.note)).trim() : "";
      if (!label && !value) return null;
      return { type: "metric", label, value, ...(note ? { note } : {}) };
    }
    case "list": {
      const items = (Array.isArray(block.items) ? block.items : [])
        .map((it) => String(r(it)).trim())
        .filter(Boolean);
      return items.length ? { type: "list", items } : null;
    }
    case "table": {
      const columns = (Array.isArray(block.columns) ? block.columns : []).map((c) => String(r(c)).trim());
      const rows = (Array.isArray(block.rows) ? block.rows : [])
        .filter(Array.isArray)
        .map((row) => row.map((cell) => String(r(cell)).trim()));
      return columns.length && rows.length ? { type: "table", columns, rows } : null;
    }
    case "badges": {
      const items = (Array.isArray(block.items) ? block.items : [])
        .map((it) => {
          if (!it || typeof it !== "object") return null;
          const label = String(r(it.label ?? "")).trim();
          if (!label) return null;
          const tone = CARD_BADGE_TONES.has(it.tone) ? it.tone : undefined;
          return { label, ...(tone ? { tone } : {}) };
        })
        .filter(Boolean);
      return items.length ? { type: "badges", items } : null;
    }
    case "progress": {
      const label = String(r(block.label ?? "")).trim();
      const note = block.note !== undefined ? String(r(block.note)).trim() : "";
      return label ? { type: "progress", label, value: Number(block.value ?? 0), max: Number(block.max ?? 100), ...(note ? { note } : {}) } : null;
    }
    default:
      return null;
  }
}

function resolveOutputCard(cardCfg, context, fallbackTitle, fallbackText, ws) {
  const title = resolveTemplate(cardCfg.title || "", context).trim() || fallbackTitle;
  const subtitle = typeof cardCfg.subtitle === "string" ? resolveTemplate(cardCfg.subtitle, context).trim() : "";
  const rawNeedsYou = typeof cardCfg.needsYou === "string" ? resolveTemplate(cardCfg.needsYou, context) : cardCfg.needsYou;
  const needsYou = parseNeedsYou(rawNeedsYou);
  const body = typeof cardCfg.body === "string" ? resolveTemplate(cardCfg.body, context).trim() : "";

  const resolvedFields = Array.isArray(cardCfg.fields)
    ? cardCfg.fields
        .map((f) => {
          if (!f || typeof f !== "object") return null;
          const label = resolveTemplate(String(f.label ?? ""), context).trim();
          const value = resolveTemplate(String(f.value ?? ""), context).trim();
          if (!value) return null;
          const tone = CARD_BADGE_TONES.has(f.tone) ? f.tone : undefined;
          return { label, value, ...(tone ? { tone } : {}) };
        })
        .filter(Boolean)
    : [];

  let blocks = [];
  if (Array.isArray(cardCfg.blocks) && cardCfg.blocks.length) {
    blocks = cardCfg.blocks.map((b) => resolveCardBlock(b, context)).filter(Boolean);
  } else {
    if (resolvedFields.length) {
      blocks.push({
        type: "badges",
        items: resolvedFields.map((f) => ({
          label: f.label ? `${f.label}: ${f.value}` : f.value,
          ...(f.tone ? { tone: f.tone } : {}),
        })),
      });
    }
    const md = body || fallbackText;
    if (md) blocks.push({ type: "markdown", text: md });
  }

  let link;
  if (cardCfg.link && typeof cardCfg.link === "object") {
    const url = safeExternalUrl(resolveTemplate(String(cardCfg.link.url ?? ""), context));
    if (url) {
      const label = resolveTemplate(String(cardCfg.link.label ?? ""), context).trim() || "View on GitHub";
      link = { label, url };
    }
  }

  let dispatch;
  if (cardCfg.dispatch && typeof cardCfg.dispatch === "object") {
    const prompt = resolveTemplate(String(cardCfg.dispatch.prompt ?? ""), context).trim();
    if (prompt) {
      const botIdRaw = typeof cardCfg.dispatch.botId === "string" ? cardCfg.dispatch.botId.trim() : "";
      const botNameRaw = typeof cardCfg.dispatch.botName === "string" ? resolveTemplate(cardCfg.dispatch.botName, context).trim() : "";
      const bots = ws?.state?.bots ?? [];
      const matchedBot =
        (botIdRaw ? bots.find((b) => b.id === botIdRaw) : null) ??
        (botNameRaw ? bots.find((b) => b.name.toLowerCase() === botNameRaw.toLowerCase()) : null);
      const chatTitle =
        typeof cardCfg.dispatch.chatTitle === "string"
          ? resolveTemplate(cardCfg.dispatch.chatTitle, context).trim()
          : "";
      const label =
        typeof cardCfg.dispatch.label === "string"
          ? resolveTemplate(cardCfg.dispatch.label, context).trim()
          : "";
      dispatch = {
        ...(matchedBot ? { botId: matchedBot.id, botName: matchedBot.name } : {}),
        ...(!matchedBot && botIdRaw ? { botId: botIdRaw } : {}),
        ...(!matchedBot && botNameRaw ? { botName: botNameRaw } : {}),
        ...(label ? { label } : {}),
        ...(chatTitle ? { chatTitle } : {}),
        prompt,
      };
    }
  }

  const actionCard = {
    id: `card_${randomUUID().slice(0, 10)}`,
    title,
    ...(subtitle ? { subtitle } : {}),
    blocks,
    ...(link ? { link } : {}),
    needsYou,
    ...(dispatch ? { dispatch } : {}),
    state: "open",
  };

  const parts = [`**${title}** — ${needsYou ? "Needs your direction" : "No input needed"}`];
  if (subtitle) parts.push(subtitle);
  if (resolvedFields.length) {
    parts.push(resolvedFields.map((f) => (f.label ? `${f.label}: ${f.value}` : f.value)).join(" · "));
  }
  if (body) parts.push(body);
  else if (!fallbackText) {
    for (const b of blocks) {
      if (b.type === "markdown" && b.text) parts.push(b.text);
      else if (b.type === "list" && b.items?.length) parts.push(b.items.map((x) => `- ${x}`).join("\n"));
    }
  }
  if (link) parts.push(`[${link.label}](${link.url})`);

  return { actionCard, fallbackText: parts.join("\n\n") };
}

function resolveTemplateDeep(value, context, depth = 0) {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === "string") return resolveTemplate(value, context);
  if (Array.isArray(value)) return value.map((item) => resolveTemplateDeep(item, context, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveTemplateDeep(v, context, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Resolves an Output node's `a2ui` configuration (array of v1.0 messages, `{ messages, onAction, targetWorkflowId, dispatch }`,
 * or JSON string) with `{{field}}` templates and validates it against A2UI v1.0 + the Basic Catalog.
 */
function resolveOutputA2ui(a2uiCfg, context, wf, run, bot, targetChat, ws) {
  let rawMessages;
  let onAction;
  let targetWorkflowId;
  let dispatch;
  let allowMembers = false;
  let decisions;
  let decision;
  if (typeof a2uiCfg === "string") {
    const resolvedStr = resolveTemplate(a2uiCfg, context).trim();
    const parsed = JSON.parse(resolvedStr);
    rawMessages = Array.isArray(parsed) ? parsed : [parsed];
  } else if (Array.isArray(a2uiCfg)) {
    rawMessages = resolveTemplateDeep(a2uiCfg, context);
  } else if (a2uiCfg && typeof a2uiCfg === "object") {
    onAction = a2uiCfg.onAction;
    targetWorkflowId = typeof a2uiCfg.targetWorkflowId === "string" && a2uiCfg.targetWorkflowId.trim() ? a2uiCfg.targetWorkflowId.trim() : undefined;
    allowMembers = a2uiCfg.allowMembers === true;
    if (a2uiCfg.decisions && typeof a2uiCfg.decisions === "object" && !Array.isArray(a2uiCfg.decisions)) {
      decisions = resolveTemplateDeep(a2uiCfg.decisions, context);
    }
    if (typeof a2uiCfg.decision === "string" && a2uiCfg.decision.trim()) {
      decision = resolveTemplate(a2uiCfg.decision, context).trim();
    }
    if (a2uiCfg.dispatch && typeof a2uiCfg.dispatch === "object") {
      dispatch = resolveTemplateDeep(a2uiCfg.dispatch, context);
    }
    if (typeof a2uiCfg.messages === "string") {
      const parsed = JSON.parse(resolveTemplate(a2uiCfg.messages, context).trim());
      rawMessages = Array.isArray(parsed) ? parsed : [parsed];
    } else if (Array.isArray(a2uiCfg.messages)) {
      rawMessages = resolveTemplateDeep(a2uiCfg.messages, context);
    } else if (a2uiCfg.version === "1.0") {
      rawMessages = [resolveTemplateDeep(a2uiCfg, context)];
    }
  }
  if (!Array.isArray(rawMessages) || !rawMessages.length) {
    throw new Error("Output a2ui resolved to no A2UI v1.0 messages.");
  }

  // Ensure workflow-posted createSurface IDs don't collide across multiple runs unless explicitly targeting an update.
  const existingEntries = collectChatSurfaces(targetChat, ws?.state?.runs ?? []);
  const existingSurfaces = [...existingEntries.values()].map((e) => e.surface);
  const usedIds = new Set(existingSurfaces.filter((s) => !s.deleted).map((s) => s.surfaceId));
  const idMap = new Map();
  const normalizedMessages = rawMessages.map((m) => {
    if (m?.createSurface?.surfaceId && usedIds.has(m.createSurface.surfaceId)) {
      const nextId = `${m.createSurface.surfaceId}-${run.id.slice(0, 8)}`;
      idMap.set(m.createSurface.surfaceId, nextId);
      return { ...m, createSurface: { ...m.createSurface, surfaceId: nextId } };
    }
    if (m?.updateComponents?.surfaceId && idMap.has(m.updateComponents.surfaceId)) {
      return { ...m, updateComponents: { ...m.updateComponents, surfaceId: idMap.get(m.updateComponents.surfaceId) } };
    }
    if (m?.updateDataModel?.surfaceId && idMap.has(m.updateDataModel.surfaceId)) {
      return { ...m, updateDataModel: { ...m.updateDataModel, surfaceId: idMap.get(m.updateDataModel.surfaceId) } };
    }
    if (m?.deleteSurface?.surfaceId && idMap.has(m.deleteSurface.surfaceId)) {
      return { ...m, deleteSurface: { ...m.deleteSurface, surfaceId: idMap.get(m.deleteSurface.surfaceId) } };
    }
    return m;
  });

  const wfMeta = {
    workflowId: wf.id,
    workflowName: wf.name,
    runId: run.id,
    ...(onAction && onAction !== "bot" ? { onAction } : {}),
    ...(targetWorkflowId ? { targetWorkflowId } : {}),
    ...(decisions ? { decisions } : {}),
    ...(decision ? { decision } : {}),
  };

  const applied = applyA2uiMessages(existingSurfaces, normalizedMessages, {
    botId: bot?.id,
    workflow: wfMeta,
    ...(allowMembers ? { allowMembers: true } : {}),
    ...(dispatch ? { dispatch } : {}),
    now: Date.now(),
  });

  const deletedSet = new Set(applied.deletedIds);
  const promotedSurfaces = [];
  const seenPromoted = new Set();

  // Apply deletes in place so deleted surfaces stay hidden without re-entering the chat.
  for (const id of applied.deletedIds) {
    const prev = existingEntries.get(id);
    const next = applied.surfaces.get(id);
    if (prev && next) {
      const list = prev.container.a2uiSurfaces;
      const idx = list.findIndex((s) => s.surfaceId === id);
      if (idx >= 0) list[idx] = next;
      if (prev.kind === "message") refreshCardSummary(prev.container);
    }
  }

  // Promote live updated surfaces onto the new workflow message so the refreshed card
  // lands at the bottom of the chat canvas instead of staying stranded above.
  for (const id of applied.updatedIds) {
    if (deletedSet.has(id) || seenPromoted.has(id)) continue;
    const prev = existingEntries.get(id);
    const next = applied.surfaces.get(id);
    if (!next || next.deleted) continue;
    if (prev) {
      if (prev.kind === "message") {
        detachPromotedA2uiSurface(prev.container, id);
      } else if (Array.isArray(prev.container?.a2uiSurfaces)) {
        const idx = prev.container.a2uiSurfaces.findIndex((s) => s?.surfaceId === id);
        if (idx >= 0) prev.container.a2uiSurfaces.splice(idx, 1);
      }
    }
    promotedSurfaces.push(next);
    seenPromoted.add(id);
  }

  const createdSurfaces = applied.createdIds
    .map((id) => applied.surfaces.get(id))
    .filter((s) => s && !s.deleted && !seenPromoted.has(s.surfaceId));
  const surfaces = [...promotedSurfaces, ...createdSurfaces];
  // Only a new workflow output renews the prompt. User edits also change updatedAt.
  for (const surface of surfaces) surface.promptAt = surface.updatedAt;
  const fallbackText = surfaces
    .map((s) => summarizeA2uiSurface(s).text)
    .filter(Boolean)
    .join("\n\n");

  return { surfaces, updatedIds: applied.updatedIds, deletedIds: applied.deletedIds, fallbackText };
}

/**
 * Resolves a workflow step model choice (bare model ID string, `provider/id` string,
 * or `{ model, provider?, source?, reasoningEffort? }` selection object) into the
 * `{ model, provider?, source?, reasoningEffort? }` selection object expected by
 * `ws.runnerFor` and `provider.openSession`.
 */
export async function resolveWorkflowModelSelection(ws, requestedModel) {
  const settings = ws?.state?.settings ?? {};
  const fallbackBot = ws?.state?.bots?.find((b) => b.primary) ?? ws?.state?.bots?.[0];
  let raw = requestedModel || settings.routineModel || fallbackBot?.model || settings.model;
  // A Botkins Router choice runs on a pool model (desktop/router.mjs).
  if (raw?.provider === "botkins-router" || raw === "router" || raw === "botkins-router/router") raw = ws?.router?.resolve?.(typeof raw === "string" ? { provider: "botkins-router", model: "router" } : raw) ?? null;
  if (!raw) return null;

  const catalog = typeof ws?.models === "function" ? await ws.models().catch(() => []) : [];
  // Matched against real models only: "router" by name was resolved above, never handed to a provider.
  const entries = (Array.isArray(catalog) ? catalog : []).filter((m) => m?.provider !== "botkins-router");
  const available = entries.filter((m) => m && m.available !== false);
  const pools = available.length ? [available, entries] : [entries];
  const defaultProvider =
    ws?.providers?.default ??
    settings.routineModel?.provider ??
    fallbackBot?.model?.provider ??
    settings.model?.provider;

  const pickById = (pool, id) => {
    const matches = pool.filter((m) => typeof m.id === "string" && m.id.toLowerCase() === id);
    if (!matches.length) return null;
    if (defaultProvider) {
      const preferred = matches.find((m) => m.provider === defaultProvider);
      if (preferred) return preferred;
    }
    return matches[0];
  };

  const toSelection = (match, extra = {}) => ({
    model: match.id,
    ...(match.provider && { provider: match.provider }),
    ...(match.source && { source: match.source }),
    ...(extra.reasoningEffort && { reasoningEffort: extra.reasoningEffort }),
    ...(extra.fastMode && { fastMode: extra.fastMode }),
  });

  if (typeof raw === "object") {
    const modelId = typeof raw.model === "string" ? raw.model.trim() : "";
    if (!modelId) {
      const fallback = settings.routineModel || fallbackBot?.model || settings.model;
      return fallback && fallback !== raw ? resolveWorkflowModelSelection(ws, fallback) : null;
    }
    const providerId = typeof raw.provider === "string" ? raw.provider.trim() : "";
    const extra = {
      ...(raw.reasoningEffort && { reasoningEffort: raw.reasoningEffort }),
      ...(raw.fastMode && { fastMode: raw.fastMode }),
    };
    if (providerId) {
      for (const pool of pools) {
        const hit = pool.find(
          (m) =>
            m.provider === providerId &&
            typeof m.id === "string" &&
            m.id.toLowerCase() === modelId.toLowerCase() &&
            (!raw.source || m.source === raw.source),
        );
        if (hit) return toSelection(hit, extra);
      }
      return {
        model: modelId,
        provider: providerId,
        ...(raw.source && { source: raw.source }),
        ...extra,
      };
    }
    const lower = modelId.toLowerCase();
    for (const pool of pools) {
      const hit = pickById(pool, lower);
      if (hit) return toSelection(hit, extra);
    }
    return {
      model: modelId,
      ...(raw.source && { source: raw.source }),
      ...extra,
    };
  }

  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) {
    const fallback = settings.routineModel || fallbackBot?.model || settings.model;
    return fallback && fallback !== raw ? resolveWorkflowModelSelection(ws, fallback) : null;
  }
  const lower = trimmed.toLowerCase();
  for (const pool of pools) {
    const hit =
      pool.find((m) => m.provider && `${m.provider}/${m.id}`.toLowerCase() === lower) ??
      pool.find((m) => m.source && `${m.source}/${m.id}`.toLowerCase() === lower) ??
      pickById(pool, lower) ??
      pool.find((m) => typeof m.name === "string" && m.name.toLowerCase() === lower);
    if (hit) return toSelection(hit);
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const prefix = trimmed.slice(0, slash);
    const rest = trimmed.slice(slash + 1);
    if (ws?.providers?.byId?.has?.(prefix)) {
      return { provider: prefix, model: rest };
    }
  }
  return { model: trimmed };
}

/** Strips vault references when sending workflows over sync / RPC to remote devices. */
export function sanitizeWorkflow(wf) {
  if (!wf || typeof wf !== "object") return wf;
  return {
    ...wf,
    nodes: (wf.nodes ?? []).map((n) => {
      if (n.kind !== "trigger" || n.triggerKind !== "webhook") return n;
      const { secretRef, secret, ...rest } = n.config ?? {};
      return { ...n, config: { ...rest, hasSecret: !!(secretRef || n.config?.hasSecret) } };
    }),
  };
}

/** Keeps only non-secret credential attachment metadata on an agent step. */
export function cleanWorkflowCredentials(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const id = clampStr(raw.id, 200);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = clampStr(raw.name, 120) || id;
    const source = clampStr(raw.source, 40) || "vault";
    const kind = clampStr(raw.kind, 40);
    // `destinations` pins where the step may send this credential (desktop/workflow-credential-destinations.mjs).
    // A list that is present stays present, even when it cleans to empty: an empty list allows nothing.
    const destinations = Array.isArray(raw.destinations) ? cleanCredentialDestinations(raw.destinations).list : null;
    out.push({
      id,
      name,
      source,
      ...(kind ? { kind } : {}),
      ...(destinations ? { destinations } : {}),
    });
    if (out.length >= MAX_WORKFLOW_CREDENTIALS) break;
  }
  return out;
}

/**
 * The credential list a bot proposes for a step. Each entry is `{ id, destinations }`; an id the step
 * already carries may leave out `destinations` to keep what it has. A new or changed entry must pin at
 * least one destination. Names and sources are filled in from the credential store before the card.
 */
function proposedCredentials(raw, before, nodeId) {
  if (!Array.isArray(raw)) throw new Error(`Credentials on ${nodeId} must be a list of { id, destinations }.`);
  if (raw.length > MAX_WORKFLOW_CREDENTIALS) throw new Error(`Step ${nodeId} can attach at most ${MAX_WORKFLOW_CREDENTIALS} credentials.`);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (!id) throw new Error(`Each credential on ${nodeId} needs the id that find_saved_credentials returned.`);
    if (seen.has(id)) throw new Error(`Duplicate credential id "${id}" on ${nodeId}.`);
    seen.add(id);
    const kept = before.find((c) => c.id === id);
    if (item.destinations === undefined && kept) {
      out.push(kept);
      continue;
    }
    const cleaned = cleanCredentialDestinations(item.destinations, { strict: true });
    if (cleaned.error) throw new Error(`Credential "${id}" on ${nodeId}: ${cleaned.error}`);
    if (!cleaned.list.length) {
      throw new Error(`Credential "${id}" on ${nodeId} needs at least one destination (a host like api.example.com, or an https:// address).`);
    }
    out.push({ id, name: kept?.name || id, source: kept?.source || "vault", ...(kept?.kind ? { kind: kept.kind } : {}), destinations: cleaned.list });
  }
  return out;
}

const CREDENTIAL_SOURCE_LABELS = { vault: "Botkins Vault", onepassword: "1Password", bitwarden: "Bitwarden", protonpass: "Proton Pass" };
const CHANGE_REASON_LABELS = {
  credentials: "credentials",
  prompt: "step prompt",
  settings: "step settings",
  bot: "bot",
  triggers: "triggers",
  upstream: "steps that feed it",
};

/** Text shown line by line, so a prompt keeps its lines and every hidden character is still spelled out. */
const shownLines = (text) => String(text ?? "").split(/\r?\n/).map(shownText).join("\n");

function credentialLines(node) {
  const list = cleanWorkflowCredentials(node?.config?.credentials);
  if (!list.length) return ["  (none)"];
  return list.map((c) => {
    const where = Array.isArray(c.destinations)
      ? c.destinations.length
        ? "only to " + c.destinations.map(shownText).join(", ") + " (HTTPS requests, and logins or forms on those pages in the Botkins extension)"
        : "nowhere (no destination)"
      : "any site the prompt names (attached by you in the canvas)";
    return `  - ${shownText(c.name)} (${shownText(c.kind || "login")}, ${CREDENTIAL_SOURCE_LABELS[c.source] || shownText(c.source)}). Sent ${where}.`;
  });
}

function stepBotName(ws, node) {
  const bots = ws.state?.bots ?? [];
  const bot = bots.find((b) => b.id === node?.config?.botId) ?? (node?.config?.botName ? bots.find((b) => b.name.toLowerCase() === String(node.config.botName).toLowerCase()) : null);
  return shownText(bot?.name || node?.config?.botName || node?.config?.botId || (bots.find((b) => b.primary) ?? bots[0])?.name || "the main bot");
}

/** A config, sanitized (no signing material), one key per line, for the card. */
function configLines(config, indent) {
  const keys = Object.keys(config ?? {});
  if (!keys.length) return [indent + "(no settings)"];
  // Every value is shown whole: a long output-field description or prompt reaches the step's turn whole too.
  return keys.map((key) => indent + shownText(key) + ": " + shownLines(JSON.stringify(config[key], null, 1)).split("\n").join("\n" + indent + "  "));
}

function nodeScopeLines(node, indent = "  ") {
  const head = `${indent}- ${shownText(node.kind === "trigger" ? node.triggerKind : node.kind)} "${shownText(node.label || node.id)}" (${shownText(node.id)})`;
  return [head, ...configLines(shownConfig(node), indent + "    ")];
}

function triggerLines(wf) {
  const triggers = (wf?.nodes ?? []).filter((n) => n.kind === "trigger");
  if (!triggers.length) return ["  (none)"];
  return triggers.flatMap((n) => nodeScopeLines(n));
}

function upstreamLines(wf, nodeId) {
  const all = upstreamNodes(wf, nodeId);
  const ids = new Set([...all.map((n) => n.id), nodeId]);
  const nodes = all.filter((n) => n.kind !== "trigger");
  // Every edge on a path into the step, with its branch: which condition or approval outcome leads here.
  const edges = (wf?.edges ?? [])
    .filter((e) => ids.has(e.from) && ids.has(e.to))
    .map((e) => `  ${shownText(e.from)} -> ${shownText(e.to)} (${shownText(e.branch || "default")})`);
  return [
    "  Paths into this step:",
    ...(edges.length ? edges.map((line) => "  " + line) : ["    (nothing)"]),
    ...(nodes.length ? nodes.flatMap((n) => nodeScopeLines(n)) : ["  (no other steps before it)"]),
  ];
}

const OWN_STEP_KEYS = ["credentials", "allowExternalCredentials", "prompt", "botId", "botName"];
const stepSettings = (node) => shownConfig({ config: Object.fromEntries(Object.entries(node?.config ?? {}).filter(([k]) => !OWN_STEP_KEYS.includes(k))) });

/** The text of the owner's card for a bot's change to credentialed steps. Names and sources only, never a value. */
function credentialCardDetail(ws, before, after, changes) {
  const external = (after.nodes ?? []).filter((n) => n.kind === "trigger" && WORKFLOW_EXTERNAL_TRIGGER_KINDS.includes(n.triggerKind));
  const lines = [
    "A bot wants a workflow step to use saved credentials. The step's bot calls use_credential on its own, with nobody watching, every time the workflow runs.",
    "",
    "Workflow: " + shownText(after.name),
    "Triggers now:",
    ...triggerLines(after),
  ];
  if (before && changes.some((c) => c.reasons.includes("triggers"))) lines.push("Triggers before:", ...triggerLines(before));
  for (const change of changes) {
    const node = change.after;
    const prev = change.before;
    const externalOn = node.config?.allowExternalCredentials === true && external.length > 0;
    lines.push(
      "",
      `Step: ${shownText(node.label || node.id)}` + (prev ? ` (changed: ${change.reasons.map((r) => CHANGE_REASON_LABELS[r] || r).join(", ")})` : " (new)"),
      "Runs as: " + stepBotName(ws, node) + (prev && change.reasons.includes("bot") ? ` (was ${stepBotName(ws, prev)})` : ""),
      "Credentials:",
      ...credentialLines(node),
    );
    if (prev && change.reasons.includes("credentials")) lines.push("Credentials before:", ...credentialLines(prev));
    if (externalOn) {
      lines.push(
        `WARNING: this step uses its credentials on runs started from outside (${external.map((n) => shownText(n.triggerKind)).join(", ")}). A stranger's text can then steer the step.`,
      );
    }
    lines.push("Step settings (output fields and their descriptions reach the step's turn too):", ...configLines(stepSettings(node), "  "));
    if (prev && change.reasons.includes("settings")) {
      lines.push("Changed settings: " + changedStepSettings(prev, node).map(shownText).join(", "), "Step settings before:", ...configLines(stepSettings(prev), "  "));
    }
    lines.push("Steps that feed it:", ...upstreamLines(after, node.id));
    if (prev && change.reasons.includes("upstream")) lines.push("Steps that fed it before:", ...upstreamLines(before, node.id));
    if (prev && change.reasons.includes("prompt")) lines.push("", "Prompt before:", shownLines(prev.config?.prompt));
    lines.push("", prev && change.reasons.includes("prompt") ? "Prompt now:" : "Prompt:", shownLines(node.config?.prompt));
  }
  return lines.join("\n");
}

/**
 * A webhook's signing secret decides who can start a workflow. On a workflow with credentialed steps a bot
 * may not set one, and every webhook trigger that was there keeps the secret it had. Only the owner rotates it.
 */
/** Whether a workflow has an Agent step with attached credentials. */
export function hasCredentialedSteps(wf) {
  return (wf?.nodes ?? []).some((n) => n.kind === "agent" && Array.isArray(n.config?.credentials) && n.config.credentials.length > 0);
}

function refuseBotSigningSecrets(before, after, pendingWebhookSecrets) {
  // Credentials before or after: removing the last credential and setting a secret in one edit is refused whole,
  // so a bot can't strip the credentials to slip a secret change past this check.
  if (!hasCredentialedSteps(before) && !hasCredentialedSteps(after)) return;
  if (pendingWebhookSecrets?.size) {
    throw new Error("A bot can't set a webhook signing secret on a workflow with credentials. The owner sets or rotates it in the canvas.");
  }
  for (const node of before?.nodes ?? []) {
    if (node.kind !== "trigger" || node.triggerKind !== "webhook") continue;
    const now = (after.nodes ?? []).find((n) => n.id === node.id);
    if (now?.kind === "trigger" && now.triggerKind === "webhook" && (now.config?.secretRef ?? null) !== (node.config?.secretRef ?? null)) {
      throw new Error("A bot can't change a webhook's signing secret on a workflow with credentials.");
    }
  }
}

/** Refuses a bot's change to credentialed steps that the owner did not approve, as `approved` (a review key). */
function requireCredentialApproval(before, after, approved) {
  const changes = credentialChanges(before, after);
  if (!changes.length) return;
  if (approved && approved === credentialReviewKey(before, after, changes)) return;
  throw new Error("This change touches a step with credentials. The computer's owner must approve it first.");
}

function scrubWorkflowValue(value, scrubFn) {
  if (typeof scrubFn !== "function") return value;
  if (typeof value === "string") return scrubFn(value);
  if (Array.isArray(value)) return value.map((v) => scrubWorkflowValue(v, scrubFn));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubWorkflowValue(v, scrubFn)]));
  }
  return value;
}

function summarizeCredentialAuditForStep(grants, workflowRunId, workflowNodeId) {
  if (!grants || typeof grants.audit !== "function") return [];
  return grants
    .audit({ workflowRunId, workflowNodeId, limit: 25 })
    .reverse()
    .map((a) => ({
      id: a.id,
      at: a.at,
      credentialId: a.credentialId,
      credentialName: a.credentialName || a.credentialId,
      source: a.source || "vault",
      destination: a.destination || "",
      operation: a.operation || "",
      operationLabel: a.operationLabel || a.operation || "",
      outcome: a.outcome || "",
      ...(a.grantLevel ? { grantLevel: a.grantLevel } : {}),
      ...(a.reason ? { reason: a.reason } : {}),
    }));
}

export class Workflows {
  constructor(ws, options = {}) {
    this.ws = ws;
    this.githubAuth = options.githubAuth ?? new WorkflowGithubAuth();
    this.githubPoller = options.githubPoller ?? createDefaultGithubPoller(this.githubAuth);
    this._getGithubInstallationToken =
      typeof options.getGithubInstallationToken === "function" ? options.getGithubInstallationToken : null;
    this.githubOutputClient =
      options.githubOutputClient ??
      createDefaultGithubOutputClient({
        auth: this.githubAuth,
        getInstallationToken: (repo) => this._getGithubInstallationToken?.(repo) ?? Promise.resolve(null),
        requiresAppForWrite: (repo) => {
          const agent = this.ws.state.githubAgent;
          const key = repo.toLowerCase();
          // A suspended or expired binding still names the intended author.
          return agent?.repos?.[key]?.answerMentions === true || agent?.installations?.some((i) => i.repos?.includes(key));
        },
      });
    this.githubActionStore = options.githubActionStore ?? createWorkspaceActionStore(ws);
    this.modelRunner = options.modelRunner ?? null;
    this.waitingTurns = new Map(); // turnRunId -> { resolve, reject, workflowRunId, nodeId, structuredAnswer }
    this.activeExecutions = new Map(); // workflowRunId -> Promise
    this.githubPolling = new Set(); // `${workflowId}:${nodeId}`
    this.githubLastPoll = new Map(); // `${workflowId}:${nodeId}` -> ms
    this.githubCursors = new Map(); // `${workflowId}:${nodeId}:${repoLower}` -> { initialized, prs, issues, comments }
    this.onGithubReposChange = typeof options.onGithubReposChange === "function" ? options.onGithubReposChange : null;
    this.githubRelayConnected = false;
    this.githubRelayLostAt = null;
    this.githubBotLogins = Array.isArray(options.githubBotLogins) ? options.githubBotLogins : ["botkins-agent"];
    this._unsubInbox = null;
    this._unsubPrincipals = null;
    this._recoverTimer = null;
    this._syncingExternal = false;

    this.ensureState();
    this.migrateDeprecatedGithubMentionHandles();
    this.migrateLegacyWebhookTriggers();
    this.loadGithubCursorsFromState();
    this.bindEvents();
    this.scheduleExternalRecovery();
  }

  close() {
    if (this._recoverTimer) {
      clearImmediate(this._recoverTimer);
      this._recoverTimer = null;
    }
    this._unsubInbox?.();
    this._unsubInbox = null;
    this._unsubPrincipals?.();
    this._unsubPrincipals = null;
  }

  /** Migrates saved webhook triggers without an explicit authMode to `legacy` so existing integrations keep working. */
  migrateLegacyWebhookTriggers() {
    let changed = false;
    for (const wf of this.ws.state.workflows ?? []) {
      for (const node of wf?.nodes ?? []) {
        if (node?.kind !== "trigger" || node.triggerKind !== "webhook") continue;
        node.config ??= {};
        if (!node.config.authMode) {
          node.config.authMode = "legacy";
          changed = true;
        }
      }
    }
    if (changed) this.ws.save();
  }

  /** Wires a dynamic GitHub App installation token provider (from the relay WebSocket) into output steps. */
  setGithubInstallationTokenProvider(fn) {
    this._getGithubInstallationToken = typeof fn === "function" ? fn : null;
  }

  /** Migrates saved GitHub trigger nodes whose mentionHandle(s) contain the legacy `@botkins-bot` to `@botkins-agent`. */
  migrateDeprecatedGithubMentionHandles() {
    let changed = false;
    for (const wf of this.ws.state.workflows ?? []) {
      for (const node of wf?.nodes ?? []) {
        if (node?.kind !== "trigger" || node.triggerKind !== "github" || !node.config) continue;
        if (typeof node.config.mentionHandle === "string" && /\bbotkins-bot\b/i.test(node.config.mentionHandle)) {
          node.config.mentionHandle = node.config.mentionHandle.replace(/@?botkins-bot\b/gi, "@botkins-agent");
          changed = true;
        }
        if (Array.isArray(node.config.mentionHandles)) {
          let arrChanged = false;
          const next = [];
          const seen = new Set();
          for (const h of node.config.mentionHandles) {
            const raw = String(h ?? "").trim();
            const replaced = raw.replace(/^@+/, "").toLowerCase() === "botkins-bot" ? "botkins-agent" : raw.replace(/^@+/, "").toLowerCase();
            if (replaced !== raw.replace(/^@+/, "").toLowerCase()) arrChanged = true;
            if (replaced && !seen.has(replaced)) {
              seen.add(replaced);
              next.push(replaced);
            }
          }
          if (arrChanged) {
            node.config.mentionHandles = next;
            changed = true;
          }
        }
      }
    }
    if (changed) this.ws.save();
  }

  /** Attaches a callback invoked whenever the set of enabled GitHub trigger repositories changes (for relay subscriptions). */
  setGithubReposListener(fn) {
    this.onGithubReposChange = typeof fn === "function" ? fn : null;
    this.notifyGithubReposChanged();
  }

  /** Returns the sorted, deduplicated lowercased `owner/repo` list for all enabled GitHub triggers (max 100). */
  subscribedGithubRepos() {
    return collectEnabledGithubRepos(this.all);
  }

  notifyGithubReposChanged() {
    if (!this.onGithubReposChange) return;
    try {
      this.onGithubReposChange(this.subscribedGithubRepos());
    } catch {}
  }

  /**
   * Notifies workflows of relay connection state transitions.
   * When the relay reconnects after a drop, records a merged `offline:<from>` gap marker on enabled
   * GitHub triggers and triggers a bounded persisted-cursor catch-up poll to recover missed events.
   */
  onRelayStateChanged(connected, now = Date.now()) {
    const isUp = Boolean(connected);
    if (this.githubRelayConnected && !isUp) {
      this.githubRelayLostAt = now;
    } else if (!this.githubRelayConnected && isUp) {
      this.notifyGithubReposChanged();
      if (this.githubRelayLostAt !== null) {
        const lostAt = this.githubRelayLostAt;
        this.githubRelayLostAt = null;
        if (recordGithubOfflineGap(this.ws.state, this.all, lostAt, now)) {
          this.ws.save();
        }
        // Bounded backfill after offline/sleep gap using persisted cursors.
        void this.pollAllEnabledGithubTriggers();
      }
    }
    this.githubRelayConnected = isUp;
  }

  /** Hydrates persisted `workflowGithubCursors` from workspace state into in-memory Maps. */
  loadGithubCursorsFromState() {
    ensureGithubWorkflowStores(this.ws.state);
    this.githubCursors.clear();
    for (const [key, raw] of Object.entries(this.ws.state.workflowGithubCursors || {})) {
      const hydrated = deserializeGithubCursor(raw);
      if (hydrated) this.githubCursors.set(key, hydrated);
    }
  }

  persistGithubCursor(cursorKey, cursor) {
    ensureGithubWorkflowStores(this.ws.state);
    cursor.lastPollAt = Date.now();
    this.githubCursors.set(cursorKey, cursor);
    this.ws.state.workflowGithubCursors[cursorKey] = serializeGithubCursor(cursor);
    this.ws.save();
  }

  /** Local GitHub CLI auth status for Workflow GitHub triggers. */
  async githubStatus(options = {}) {
    return await this.githubAuth.status({ includeRepos: options?.includeRepos === true });
  }

  /** Starts an interactive `gh auth login --web` device-code sign-in on this host. */
  async githubSignInStart() {
    return await this.githubAuth.startSignIn();
  }

  /** Cancels an in-progress `gh auth login` device-code sign-in on this host. */
  async githubSignInCancel() {
    return await this.githubAuth.cancelSignIn();
  }

  /** Lists labels and assignees/reviewers across one or more repos for UI pickers. */
  async githubCatalog(options = {}) {
    const rawRepos = Array.isArray(options?.repos)
      ? options.repos
      : typeof options?.repo === "string" && options.repo.trim()
        ? [options.repo.trim()]
        : [];
    const repos = normalizeGithubRepos({ repos: rawRepos }).slice(0, 10);
    const includeLabels = options?.includeLabels !== false;
    const includeAssignees = options?.includeAssignees !== false;
    if (!repos.length) return { repos: [], labels: [], assignees: [] };

    const labelMap = new Map();
    const assigneeMap = new Map();

    await Promise.all(
      repos.map(async (repo) => {
        if (includeLabels && typeof this.githubAuth?.listRepoLabels === "function") {
          const list = await this.githubAuth.listRepoLabels(repo).catch(() => []);
          for (const item of Array.isArray(list) ? list : []) {
            const name = typeof item === "string" ? item.trim() : String(item?.name || "").trim();
            if (!name) continue;
            const key = name.toLowerCase();
            if (!labelMap.has(key)) {
              labelMap.set(key, {
                name,
                color: typeof item === "object" && typeof item?.color === "string" ? item.color : "",
                description: typeof item === "object" && typeof item?.description === "string" ? item.description : "",
              });
            }
          }
        }
        if (includeAssignees && typeof this.githubAuth?.listRepoAssignees === "function") {
          const list = await this.githubAuth.listRepoAssignees(repo).catch(() => []);
          for (const item of Array.isArray(list) ? list : []) {
            const login = typeof item === "string" ? item.trim() : String(item?.login || "").trim();
            if (!login) continue;
            const key = login.toLowerCase();
            if (!assigneeMap.has(key)) {
              assigneeMap.set(key, {
                login,
                type: typeof item === "object" && typeof item?.type === "string" ? item.type : "User",
              });
            }
          }
        }
      }),
    );

    return {
      repos,
      labels: [...labelMap.values()].slice(0, 500),
      assignees: [...assigneeMap.values()].slice(0, 500),
    };
  }

  /** Lists recorded GitHub deliveries for a workflow (or specific trigger node), newest first. */
  listGithubDeliveries(workflowId, nodeId = null, limit = 50) {
    this.ensureState();
    return listGithubDeliveries(this.ws.state, workflowId, nodeId, limit);
  }

  /**
   * Persists a GitHub delivery record into the shared durable ledger (keeping up to 50 non-waiting
   * rows per trigger, never pruning `waiting`, and bounding `payloadJson` per #352 rules).
   */
  recordGithubDelivery(record) {
    this.ensureState();
    recordGithubDelivery(this.ws.state, record);
    this.ws.save();
  }

  /** Replays the most recent started GitHub delivery payload for a trigger node. */
  replayLastGithubEvent(workflowId, nodeId = null, teamMemberId) {
    this.ensureState();
    const wf = this.get(workflowId);
    const list = (this.ws.state.workflowGithubDeliveries ?? [])
      .filter(
        (d) =>
          d &&
          d.workflowId === workflowId &&
          (!nodeId || d.nodeId === nodeId) &&
          d.outcome === "started" &&
          d.reason !== "offline" &&
          d.payloadJson,
      )
      .sort((a, b) => Date.parse(b.receivedAt || "") - Date.parse(a.receivedAt || ""));
    const latest = list[0];
    if (!latest) {
      throw new Error("No previous GitHub event is available to replay for this trigger.");
    }
    const triggerNode = wf.nodes.find((n) => n.id === latest.nodeId && n.kind === "trigger" && n.triggerKind === "github");
    if (!triggerNode) {
      throw new Error("GitHub trigger node no longer exists on this workflow.");
    }
    let payload = {};
    try {
      payload = JSON.parse(latest.payloadJson);
    } catch {
      throw new Error("Stored GitHub event payload could not be parsed.");
    }
    // Re-evaluate current trigger filters so edits to filters (e.g. notBot/baseBranch/labels) are respected on replay.
    const filterResult = evaluateGithubTriggerFilters(triggerNode.config, payload, {
      sender: payload.sender ?? payload.author,
      author: payload.author,
    });
    if (!filterResult.pass) {
      throw new Error(`Last GitHub event no longer matches this trigger's filters (${filterResult.reason || "filter"}).`);
    }
    // Keep `manual: false` so untrusted external-event framing, model escaping, and echo guards remain enforced;
    // mark `replay: true` for audit and display only.
    const run = this.startRun(wf, triggerNode, payload, { manual: false, replay: true, teamMemberId });
    this.recordGithubDelivery({
      workflowId: wf.id,
      nodeId: triggerNode.id,
      deliveryId: `replay:${randomUUID().slice(0, 12)}`,
      event: latest.event,
      repository: latest.repository ?? null,
      number: latest.number ?? null,
      pullRequest: latest.pullRequest ?? null,
      title: latest.title ?? null,
      url: latest.url ?? null,
      receivedAt: new Date().toISOString(),
      outcome: "started",
      reason: null,
      reasonDetail: null,
      runId: run.id,
      payloadJson: latest.payloadJson,
    });
    return run;
  }

  ensureState() {
    this.ws.state.workflows ??= [];
    this.ws.state.workflowRuns ??= [];
    if (!this.ws.state.workflowWebhookSeen || typeof this.ws.state.workflowWebhookSeen !== "object" || Array.isArray(this.ws.state.workflowWebhookSeen)) {
      this.ws.state.workflowWebhookSeen = {};
    }
    ensureGithubWorkflowStores(this.ws.state);
  }

  get all() {
    this.ensureState();
    return this.ws.state.workflows;
  }

  get runs() {
    this.ensureState();
    return this.ws.state.workflowRuns;
  }

  bindEvents() {
    const events = this.ws.events;
    if (!events?.on) return;

    events.on("task.created", (payload) => {
      void this.onTaskEvent("created", payload);
    });
    events.on("task.status", (payload) => {
      void this.onTaskEvent("status_changed", payload);
    });
    events.on("turn", ({ chat, run }) => {
      this.onTurnFinished(chat, run);
    });
    events.on("chat.message", (payload) => {
      void this.onChatMessage(payload);
    });
  }

  /** Lists all workflows (with safe webhook secret flags). */
  list() {
    return this.all.map((wf) => sanitizeWorkflow(wf));
  }

  /** Lists runs (optionally filtered by workflowId). */
  listRuns(workflowId = null, limit = 50) {
    const src = workflowId ? this.runs.filter((r) => r.workflowId === workflowId) : this.runs;
    return src.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  get(id) {
    const wf = this.all.find((w) => w.id === id);
    if (!wf) throw new Error("Workflow not found.");
    return wf;
  }

  getRun(runId) {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) throw new Error("Workflow run not found.");
    return run;
  }

  /** Normalizes incoming workflow nodes & edges and compiles schedule triggers. */
  normalizeGraph(rawNodes, rawEdges, existingNodes = [], { by = "owner", existingEdges = [] } = {}) {
    const prevById = new Map(existingNodes.map((n) => [n.id, n]));
    const bots = this.ws.state.bots ?? [];
    const pendingWebhookSecrets = new Map();

    const nodes = (Array.isArray(rawNodes) ? rawNodes : []).map((raw) => {
      const id = clampStr(raw?.id, 80) || "n_" + randomUUID().slice(0, 8);
      const kind = NODE_KINDS.includes(raw?.kind) ? raw.kind : "agent";
      const prev = prevById.get(id);
      const cfg = raw?.config && typeof raw.config === "object" ? structuredClone(raw.config) : {};

      // Resolve botName -> botId if only botName was supplied
      if (!cfg.botId && typeof cfg.botName === "string" && cfg.botName.trim()) {
        const match = bots.find((b) => b.name.toLowerCase() === cfg.botName.trim().toLowerCase());
        if (match) cfg.botId = match.id;
      }

      const node = {
        id,
        kind,
        ...(kind === "trigger" ? { triggerKind: TRIGGER_KINDS.includes(raw?.triggerKind) ? raw.triggerKind : "manual" } : {}),
        label: clampStr(raw?.label, 80) || defaultNodeLabel({ kind, triggerKind: raw?.triggerKind }),
        ...(raw?.position && typeof raw.position.x === "number" && typeof raw.position.y === "number"
          ? { position: { x: Math.round(raw.position.x), y: Math.round(raw.position.y) } }
          : {}),
        config: cfg,
      };

      if (node.kind === "trigger" && node.triggerKind === "schedule") {
        const kind = cfg.cadence || (cfg.cron ? "custom" : "daily");
        const compiled = compileCadence(
          {
            kind,
            time: cfg.time || "09:00",
            days: cfg.days,
            date: cfg.date,
            cron: cfg.cron,
          },
          cfg.timezone || resolveOwnerHostTimeZone(this.ws?.state?.settings, localZone()).zone,
        );
        node.config = {
          ...cfg,
          cadence: compiled.cadence.kind,
          cron: compiled.cron,
          timezone: compiled.timezone,
          when: describeCadence(compiled.cadence),
          // Preserve nextAt if cron/timezone didn't change, otherwise compute next future occurrence.
          nextAt:
            prev?.config?.cron === compiled.cron && prev?.config?.timezone === compiled.timezone && typeof prev?.config?.nextAt === "number"
              ? prev.config.nextAt
              : compiled.nextAt,
        };
      }

      if (node.kind === "trigger" && node.triggerKind === "webhook") {
        // Preserve existing routeId or generate a >=96-bit unguessable routeId (128 bits).
        const prevWebhook = prev?.kind === "trigger" && prev?.triggerKind === "webhook" ? prev : null;
        const routeId = prevWebhook?.config?.routeId || randomBytes(16).toString("hex");
        const secretRef =
          prevWebhook?.config?.secretRef ||
          // Only the owner may point a trigger at a vault entry: a bot, an import or the socket never names one.
          (by === "owner" && typeof cfg.secretRef === "string" && cfg.secretRef.startsWith("vault:") ? cfg.secretRef : null);
        const rawProvidedSecret = typeof cfg.secret === "string" ? cfg.secret.trim() : "";
        if (rawProvidedSecret) {
          pendingWebhookSecrets.set(node.id, validateWebhookSecretInput(rawProvidedSecret));
        }
        const rawAuthMode = typeof cfg.authMode === "string" ? cfg.authMode.trim() : "";
        const authMode = rawAuthMode || prevWebhook?.config?.authMode || (prevWebhook ? "legacy" : "standard");
        const fields = normalizeWebhookFields(cfg.fields);
        node.config = {
          routeId,
          authMode,
          ...(fields.length ? { fields } : {}),
          ...(secretRef ? { secretRef } : {}),
          hasSecret: !!(secretRef || rawProvidedSecret),
        };
      }

      if (node.kind === "trigger" && node.triggerKind === "github") {
        node.config = normalizeGithubTriggerConfig(node.config);
      }

      // A Notification step's channel destinations ("channel-notify-v1") are the owner's choice: a bot or an
      // imported file can keep or remove the ones already there, never add one. Each is a conversation its
      // connection already serves.
      if (node.kind === "output") {
        const before = prev?.kind === "output" && Array.isArray(prev.config?.channels) ? prev.config.channels : [];
        // A bot that rewrites a step without naming its channels leaves the owner's choice as it was.
        if (by === "bot" && cfg.channels === undefined && before.length) cfg.channels = before;
        if (cfg.destination !== "notification" || cfg.channels == null || (Array.isArray(cfg.channels) && !cfg.channels.length)) {
          delete node.config.channels;
        } else {
          const wanted = cleanNotifyChannels(cfg.channels);
          if (by !== "owner" && !onlyKeepsNotifyChannels(before, wanted)) throw new Error("Only the computer's owner can send a workflow's notifications to a channel.");
          const checked = this.ws.channels?.checkNotifyTargets ? this.ws.channels.checkNotifyTargets(wanted, { keep: before }) : [];
          if (checked.length) node.config.channels = checked;
          else delete node.config.channels;
        }
      }

      // Attached credentials on an Agent step: the owner attaches them in the canvas. A bot may keep the
      // ones already there, remove them, or propose new ones with pinned destinations; the bot tools
      // (workflow_create, workflow_update) show the owner an approval card for any change that
      // `credentialChanges` reports, and `create`/`update` refuse such a change without that approval.
      // Imports and the control socket must never keep, add, swap, or opt into credentials.
      if (node.kind === "agent") {
        // Normalize external agent target (`config.actor = { kind: "external", id }` or legacy `externalAgentId`).
        if (typeof cfg.externalAgentId === "string" && cfg.externalAgentId.trim() && !cfg.actor) {
          node.config.actor = { kind: "external", id: cfg.externalAgentId.trim() };
        }
        delete node.config.externalAgentId;
        if (node.config.actor !== undefined && node.config.actor !== null) {
          const rawActor = node.config.actor;
          const normActor = normalizeActor(rawActor, { strict: true, label: "agent step actor" });
          if (normActor.kind === "person") {
            throw new Error(`Agent step "${node.label || node.id}" cannot target a person; choose a bot or external agent.`);
          }
          if (normActor.kind === "external") {
            const prevExtId = prev?.kind === "agent" && prev.config?.actor?.kind === "external" ? prev.config.actor.id : null;
            if (normActor.id !== prevExtId) {
              if (!this.ws.inbox?.enabled) throw new Error("External agents are not configured on this computer.");
              findExternalPrincipalByRef(this.ws, normActor, { allowName: false });
            }
            node.config.actor = normActor;
            const resolvedName = externalActorName(this.ws, normActor.id);
            if (resolvedName) node.config.externalAgentName = resolvedName;
          } else {
            node.config.actor = normActor;
            if (!node.config.botId) node.config.botId = normActor.id;
            delete node.config.externalAgentName;
          }
        } else {
          delete node.config.actor;
          delete node.config.externalAgentName;
        }
        // Quiet ("don't notify") is stored only when on: absent means the step notifies as before.
        if (cfg.quiet === true) node.config.quiet = true;
        else delete node.config.quiet;
        // The decision gate ("decision-savings-v1") is stored only when on: absent means the step always runs.
        // Only the computer's owner may turn on, modify, or widen the prompt/input scope of a decision gate
        // (it sends selected step inputs to the decision provider).
        const prevGate = prev?.kind === "agent" ? gateField(prev.config?.gate) : null;
        const prevPrompt = prev?.kind === "agent" ? String(prev.config?.prompt ?? "") : "";
        const nextPrompt = String(cfg.prompt ?? "");
        const prevFields = new Set(parseTemplateTokens(prevPrompt).map((t) => t.name));
        const nextFields = parseTemplateTokens(nextPrompt).map((t) => t.name);
        const promptChanged = prevPrompt !== nextPrompt;
        const fieldsWidened = nextFields.some((f) => !prevFields.has(f));
        if (by === "bot" && cfg.gate === undefined && prevGate) {
          // If a bot edits an already-gated step's prompt or widens its fields, disable the gate until the owner re-enables it.
          if (promptChanged || fieldsWidened) delete node.config.gate;
          else node.config.gate = prevGate;
        } else {
          const gate = gateField(cfg.gate);
          const sameGate = JSON.stringify(prevGate) === JSON.stringify(gate);
          if (by !== "owner" && gate && (!sameGate || promptChanged || fieldsWidened)) {
            throw new Error("Only the computer's owner can enable or edit a workflow step's decision gate or its gated prompt.");
          }
          if (gate) node.config.gate = gate;
          else delete node.config.gate;
        }
        if (by === "bot") {
          const before = prev?.kind === "agent" ? cleanWorkflowCredentials(prev.config?.credentials) : [];
          const beforeExternal = before.length > 0 && prev.config?.allowExternalCredentials === true;
          if (cfg.credentials === undefined) {
            // A bot that rewrites a step without naming its credentials leaves them as they were.
            if (before.length) node.config.credentials = before;
            else delete node.config.credentials;
          } else if (Array.isArray(cfg.credentials) && cfg.credentials.length === 0) {
            delete node.config.credentials;
          } else {
            node.config.credentials = proposedCredentials(cfg.credentials, before, node.id);
          }
          const kept = Array.isArray(node.config.credentials) && node.config.credentials.length > 0;
          const external = cfg.allowExternalCredentials === undefined ? beforeExternal : cfg.allowExternalCredentials === true;
          if (kept && external) node.config.allowExternalCredentials = true;
          else delete node.config.allowExternalCredentials;
        } else if (by !== "owner") {
          const hasRawCreds =
            cfg.credentials !== undefined &&
            !(Array.isArray(cfg.credentials) && cfg.credentials.length === 0);
          if (hasRawCreds || cfg.allowExternalCredentials === true) {
            throw new Error("Only the computer's owner can attach, keep, or edit credentials on a workflow step.");
          }
          delete node.config.credentials;
          delete node.config.allowExternalCredentials;
        } else {
          if (cfg.credentials !== undefined) {
            if (Array.isArray(cfg.credentials)) {
              if (cfg.credentials.length <= MAX_WORKFLOW_CREDENTIALS) {
                // Check for invalid items before cleaning so validateWorkflow catches empty IDs.
                const hasInvalid = cfg.credentials.some(
                  (c) => !c || typeof c !== "object" || typeof c.id !== "string" || !c.id.trim(),
                );
                if (!hasInvalid) {
                  const wanted = cleanWorkflowCredentials(cfg.credentials);
                  if (wanted.length) node.config.credentials = wanted;
                  else delete node.config.credentials;
                }
              }
            }
          }
          if (
            !Array.isArray(node.config.credentials) ||
            !node.config.credentials.length ||
            node.config.allowExternalCredentials !== true
          ) {
            delete node.config.allowExternalCredentials;
          }
        }
      } else if (by !== "owner" && (cfg.credentials !== undefined || cfg.allowExternalCredentials !== undefined)) {
        throw new Error("Only the computer's owner can attach, keep, or edit credentials on a workflow step.");
      }

      return node;
    });

    const ids = new Set(nodes.map((n) => n.id));
    const edges = (Array.isArray(rawEdges) ? rawEdges : [])
      .filter((e) => e && ids.has(e.from) && ids.has(e.to) && e.from !== e.to)
      .map((e) => ({
        id: clampStr(e.id, 80) || "e_" + randomUUID().slice(0, 8),
        from: e.from,
        to: e.to,
        branch: clampStr(e.branch, 32) || "default",
      }));

    // If a non-owner changed the ordered normalized graph behavior (node order, IDs, kinds, configs, or edges —
    // excluding only layout positions and labels) while any gated step exists, clear every decision gate until
    // the owner explicitly re-enables it.
    if (by !== "owner" && existingNodes.length) {
      const nodeSignature = (node) => {
        const { secretRef: _s, hasSecret: _h, routeId: _r, ...cfg } = node?.config ?? {};
        return { id: node?.id ?? "", kind: node?.kind ?? "", triggerKind: node?.triggerKind ?? null, cfg };
      };
      const graphSignature = (nodeList, edgeList) =>
        JSON.stringify({
          nodes: (Array.isArray(nodeList) ? nodeList : []).map(nodeSignature),
          edges: (Array.isArray(edgeList) ? edgeList : [])
            .map((e) => `${e.from}->${e.to}:${e.branch || "default"}`)
            .sort(),
        });
      if (graphSignature(existingNodes, existingEdges) !== graphSignature(nodes, edges)) {
        for (const node of nodes) {
          if (node.kind === "agent" && node.config?.gate) {
            delete node.config.gate;
          }
        }
      }
    }

    autoLayoutNodes(nodes, edges);
    return { nodes, edges, pendingWebhookSecrets };
  }

  /**
   * A workflow's project scope and mode ("task-pipelines-v1"): `projectId` keeps its task triggers to that project's
   * tasks (and lists it with the project); `mode: "pipeline"` with `stages` makes it a task pipeline. Fields left out
   * of `data` stay as they are on `prev`.
   */
  scopeFields(data, prev) {
    const out = {};
    if (data?.projectId !== undefined) {
      if (data.projectId === null || data.projectId === "") out.projectId = undefined;
      else {
        const project = (this.ws.state.projects ?? []).find((p) => p.id === data.projectId);
        if (!project) throw new Error("This project no longer exists.");
        out.projectId = project.id;
      }
    } else if (prev?.projectId) out.projectId = prev.projectId;
    const mode = data?.mode !== undefined ? data.mode : prev?.mode;
    if (mode !== undefined && mode !== null && !WORKFLOW_MODES.includes(mode)) throw new Error("Use graph or pipeline for a workflow's mode.");
    if (mode === "pipeline") {
      out.mode = "pipeline";
      out.stages = data?.stages !== undefined ? normalizeStages(data.stages, { strict: true }) : prev?.stages ?? [];
    } else {
      out.mode = undefined;
      out.stages = undefined;
    }
    return out;
  }

  /** The workflow `create` would save, and its webhook secrets, without saving anything. */
  prepareCreate(data, { strictFields = false, by = "owner" } = {}) {
    const name = clampStr(data?.name, 80);
    if (!name) throw new Error("Workflow name is required.");
    const now = Date.now();
    const { nodes, edges, pendingWebhookSecrets } = this.normalizeGraph(data?.nodes ?? [], data?.edges ?? [], [], { by });
    const wf = {
      id: randomUUID(),
      name,
      description: clampStr(data?.description, 500),
      enabled: data?.enabled !== false,
      pausedAt: data?.enabled === false ? now : null,
      nodes,
      edges,
      ...this.scopeFields(data, null),
      createdAt: now,
      updatedAt: now,
    };

    for (const key of ["projectId", "mode", "stages"]) if (wf[key] === undefined) delete wf[key];
    const check = validateWorkflow(wf, { strictFields });
    if (!check.valid) throw new Error(check.errors.join(" "));
    if (by === "bot") refuseBotSigningSecrets(null, wf, pendingWebhookSecrets);
    return { wf, pendingWebhookSecrets };
  }

  /**
   * Creates a new workflow. `strictFields: true` rejects missing/ambiguous/partial fields (used by bot tools).
   * A bot's workflow with credentials is saved only with `approved`, the key of the change the owner approved.
   */
  create(data, { strictFields = false, by = "owner", approved, prepared } = {}) {
    // `prepared` is what `prepareCreate` returned for the card the owner saw: the same nodes, saved as they were shown.
    const { wf, pendingWebhookSecrets } = prepared ?? this.prepareCreate(data, { strictFields, by });
    if (by === "bot") requireCredentialApproval(null, wf, approved);

    this.applyPendingWebhookSecrets(wf, pendingWebhookSecrets);
    // Ensure every authenticated webhook trigger has a vault-backed secret ready on creation if vault is available.
    this.ensureWebhookSecrets(wf);

    this.all.unshift(wf);
    this.ws.save();
    this.notifyGithubReposChanged();
    return sanitizeWorkflow(wf);
  }

  /** The workflow `update` would save, and its webhook secrets, without changing anything. */
  prepareUpdate(id, patch, { strictFields = false, by = "owner" } = {}) {
    const wf = this.get(id);
    const nextName = patch?.name !== undefined ? clampStr(patch.name, 80) : wf.name;
    if (!nextName) throw new Error("Workflow name is required.");

    const graph =
      patch?.nodes !== undefined || patch?.edges !== undefined
        ? this.normalizeGraph(patch.nodes ?? wf.nodes, patch.edges ?? wf.edges, wf.nodes, { by, existingEdges: wf.edges })
        : { nodes: wf.nodes, edges: wf.edges, pendingWebhookSecrets: new Map() };

    const candidate = {
      ...wf,
      name: nextName,
      description: patch?.description !== undefined ? clampStr(patch.description, 500) : wf.description,
      nodes: graph.nodes,
      edges: graph.edges,
      ...this.scopeFields(patch, wf),
      updatedAt: nextUpdatedAt(wf),
    };
    for (const key of ["projectId", "mode", "stages"]) if (candidate[key] === undefined || candidate[key] === null) delete candidate[key];

    const check = validateWorkflow(candidate, { strictFields });
    if (!check.valid) throw new Error(check.errors.join(" "));
    if (by === "bot") refuseBotSigningSecrets(wf, candidate, graph.pendingWebhookSecrets);
    return { wf, candidate, pendingWebhookSecrets: graph.pendingWebhookSecrets, basedOn: wf.updatedAt };
  }

  /**
   * Updates an existing workflow's metadata, nodes, edges, or enabled state. A bot's change to a
   * credentialed step (see `credentialChanges`) is saved only with `approved`, the key the owner approved.
   */
  update(id, patch, { strictFields = false, by = "owner", approved, prepared } = {}) {
    const { wf, candidate, pendingWebhookSecrets } = prepared ?? this.prepareUpdate(id, patch, { strictFields, by });
    if (prepared && (this.get(id) !== wf || wf.updatedAt !== prepared.basedOn)) {
      throw new Error("The workflow changed while the change waited for approval. Read it again with workflow_get and propose the change again.");
    }
    if (by === "bot") requireCredentialApproval(wf, candidate, approved);

    this.applyPendingWebhookSecrets(candidate, pendingWebhookSecrets);

    wf.name = candidate.name;
    wf.description = candidate.description;
    wf.nodes = candidate.nodes;
    wf.edges = candidate.edges;
    for (const key of ["projectId", "mode", "stages"]) {
      if (candidate[key] === undefined) delete wf[key];
      else wf[key] = candidate[key];
    }
    wf.updatedAt = candidate.updatedAt;

    this.ensureWebhookSecrets(wf);

    if (patch?.enabled === false && wf.enabled) {
      wf.enabled = false;
      wf.pausedAt = Date.now();
    } else if (patch?.enabled === true && !wf.enabled) {
      this.applyResume(wf, Date.now());
    }

    this.ws.save();
    this.notifyGithubReposChanged();
    return sanitizeWorkflow(wf);
  }

  applyPendingWebhookSecrets(wf, pendingWebhookSecrets) {
    if (!pendingWebhookSecrets || pendingWebhookSecrets.size === 0) return;
    if (!this.ws.vault || this.ws.vault.locked) throw new Error("Credential vault is unavailable.");
    for (const [nodeId, secretValue] of pendingWebhookSecrets.entries()) {
      const node = wf.nodes.find((n) => n.id === nodeId && n.kind === "trigger" && n.triggerKind === "webhook");
      if (!node) continue;
      if (node.config.secretRef) {
        try {
          this.ws.vault.remove(node.config.secretRef);
        } catch {}
      }
      node.config.secretRef = this.ws.vault.put(secretValue, {
        label: `Webhook · ${wf.name}`,
        kind: "workflow-webhook",
        owner: "workflow:" + wf.id,
      });
      node.config.hasSecret = true;
    }
  }

  ensureWebhookSecrets(wf) {
    if (!this.ws.vault || this.ws.vault.locked) return;
    for (const node of wf.nodes) {
      if (node.kind === "trigger" && node.triggerKind === "webhook" && node.config.authMode !== "none" && !node.config.secretRef) {
        const secret = generateWebhookSecret(node.config.authMode || "standard");
        const ref = this.ws.vault.put(secret, {
          label: `Webhook · ${wf.name}`,
          kind: "workflow-webhook",
          owner: "workflow:" + wf.id,
        });
        node.config.secretRef = ref;
        node.config.hasSecret = true;
      }
    }
  }

  /** Sets a webhook trigger's authMode (`standard`, `none`, or `legacy`) without disturbing unrelated steps. */
  setWebhookAuthMode(workflowId, nodeId, authMode) {
    if (!WEBHOOK_AUTH_MODES.includes(authMode)) {
      throw new Error(`Webhook authMode must be one of: ${WEBHOOK_AUTH_MODES.join(", ")}.`);
    }
    const wf = this.get(workflowId);
    const node = wf.nodes.find((n) => n.id === nodeId && n.kind === "trigger" && n.triggerKind === "webhook");
    if (!node) throw new Error("Webhook trigger node not found.");
    node.config ??= {};
    node.config.routeId ||= randomBytes(16).toString("hex");
    node.config.authMode = authMode;
    this.ensureWebhookSecrets(wf);
    wf.updatedAt = nextUpdatedAt(wf);
    this.ws.save();
    return {
      ok: true,
      workflowId: wf.id,
      name: wf.name,
      nodeId: node.id,
      routeId: node.config.routeId,
      authMode: node.config.authMode,
      hasSecret: Boolean(node.config.secretRef),
    };
  }

  /** Stores a user- or provider-supplied webhook secret in the vault without echoing it back. */
  setWebhookSecret(workflowId, nodeId, secret) {
    const wf = this.get(workflowId);
    const node = wf.nodes.find((n) => n.id === nodeId && n.kind === "trigger" && n.triggerKind === "webhook");
    if (!node) throw new Error("Webhook trigger node not found.");
    if (!this.ws.vault || this.ws.vault.locked) throw new Error("Credential vault is unavailable.");
    const cleaned = validateWebhookSecretInput(secret);
    if (node.config.secretRef) {
      try {
        this.ws.vault.remove(node.config.secretRef);
      } catch {}
    }
    node.config.routeId ||= randomBytes(16).toString("hex");
    node.config.secretRef = this.ws.vault.put(cleaned, {
      label: `Webhook · ${wf.name}`,
      kind: "workflow-webhook",
      owner: "workflow:" + wf.id,
    });
    node.config.hasSecret = true;
    wf.updatedAt = nextUpdatedAt(wf);
    this.ws.save();
    return { ok: true, routeId: node.config.routeId, hasSecret: true };
  }

  /** Generates a fresh webhook secret in the vault and returns the plaintext once for the person to copy. */
  rotateWebhookSecret(workflowId, nodeId) {
    const wf = this.get(workflowId);
    const node = wf.nodes.find((n) => n.id === nodeId && n.kind === "trigger" && n.triggerKind === "webhook");
    if (!node) throw new Error("Webhook trigger node not found.");
    if (!this.ws.vault || this.ws.vault.locked) throw new Error("Credential vault is unavailable.");
    const secret = generateWebhookSecret(node.config.authMode || "standard");
    if (node.config.secretRef) {
      try {
        this.ws.vault.remove(node.config.secretRef);
      } catch {}
    }
    node.config.routeId ||= randomBytes(16).toString("hex");
    node.config.secretRef = this.ws.vault.put(secret, {
      label: `Webhook · ${wf.name}`,
      kind: "workflow-webhook",
      owner: "workflow:" + wf.id,
    });
    node.config.hasSecret = true;
    wf.updatedAt = nextUpdatedAt(wf);
    this.ws.save();
    return { routeId: node.config.routeId, secret };
  }

  /** Pauses a workflow: event & schedule triggers stop firing; manual runs still work. */
  pause(id) {
    const wf = this.get(id);
    wf.enabled = false;
    wf.pausedAt = Date.now();
    wf.updatedAt = nextUpdatedAt(wf, wf.pausedAt);
    this.ws.save();
    this.notifyGithubReposChanged();
    return sanitizeWorkflow(wf);
  }

  applyResume(wf, now = Date.now()) {
    wf.enabled = true;
    wf.pausedAt = null;
    wf.updatedAt = nextUpdatedAt(wf, now);
    // Skip any schedule occurrences missed while paused by advancing nextAt past `now`.
    for (const node of wf.nodes) {
      if (node.kind === "trigger" && node.triggerKind === "schedule" && node.config?.cron) {
        node.config.nextAt = nextTime(node.config.cron, node.config.timezone || localZone(), now);
      }
    }
  }

  /** Resumes a paused workflow, advancing schedule triggers past now so missed runs are skipped. */
  resume(id, now = Date.now()) {
    const wf = this.get(id);
    this.applyResume(wf, now);
    this.ws.save();
    this.notifyGithubReposChanged();
    return sanitizeWorkflow(wf);
  }

  /** Deletes a workflow and its vault-owned webhook secrets. */
  remove(id) {
    const wf = this.get(id);
    this.ensureState();
    const removedRoutes = new Set();
    for (const node of wf.nodes) {
      if (node.kind === "trigger" && node.triggerKind === "webhook" && node.config?.routeId) {
        removedRoutes.add(node.config.routeId + ":");
      }
      if (this.ws.vault && !this.ws.vault.locked && node.config?.secretRef) {
        try {
          this.ws.vault.remove(node.config.secretRef);
        } catch {}
      }
    }
    if (removedRoutes.size && this.ws.state.workflowWebhookSeen) {
      for (const key of Object.keys(this.ws.state.workflowWebhookSeen)) {
        for (const prefix of removedRoutes) {
          if (key.startsWith(prefix)) {
            delete this.ws.state.workflowWebhookSeen[key];
            break;
          }
        }
      }
    }
    this.ws.state.workflows = this.all.filter((w) => w.id !== id);
    this.ws.save();
    this.notifyGithubReposChanged();
    return true;
  }

  /** Exports a workflow as portable JSON (agents by name, no secrets). */
  exportJson(id, appVersion = "0.17.17") {
    const wf = this.get(id);
    return exportWorkflow(wf, this.ws.state.bots ?? [], appVersion);
  }

  /** Imports a portable JSON workflow. Starts paused (`enabled: false`). */
  importJson(raw, agentMap = {}) {
    const { draft, unresolvedAgents } = parseImportedWorkflow(raw, this.ws.state.bots ?? [], agentMap);
    const created = this.create(draft, { strictFields: false, by: "import" });
    return { workflow: created, unresolvedAgents };
  }

  /** Returns whether this workflow currently has an open (running or waiting_approval) run. */
  hasOpenRun(workflowId) {
    return this.runs.some((r) => r.workflowId === workflowId && ACTIVE_STATUSES.has(r.status));
  }

  /** Starts a workflow manually (works even when the workflow is paused!). */
  runManual(workflowId, { triggerNodeId = null, inputs = {}, triggeredBy = "person" } = {}, teamMemberId) {
    const wf = this.get(workflowId);
    let trigger =
      (triggerNodeId ? wf.nodes.find((n) => n.id === triggerNodeId && n.kind === "trigger") : null) ||
      wf.nodes.find((n) => n.kind === "trigger" && n.triggerKind === "manual") ||
      wf.nodes.find((n) => n.kind === "trigger");
    if (!trigger) throw new Error("Workflow has no trigger node.");

    // Validate required declared inputs on manual triggers
    const declaredInputs = Array.isArray(trigger.config?.inputs) ? trigger.config.inputs : [];
    const provided = inputs && typeof inputs === "object" ? inputs : {};
    const extraFields = {};
    for (const spec of declaredInputs) {
      if (!spec?.name) continue;
      const val = provided[spec.name];
      if ((val === undefined || val === null || val === "") && spec.required) {
        throw new Error(`Missing required input "${spec.name}".`);
      }
      if (val !== undefined && val !== null) extraFields[spec.name] = val;
    }

    const basePayload =
      trigger.triggerKind === "schedule"
        ? formatLocalParts(Date.now(), trigger.config?.timezone || localZone())
        : {
            run_time: new Date().toISOString(),
            triggered_by: triggeredBy,
            ...provided,
            ...extraFields,
          };

    return this.startRun(wf, trigger, basePayload, { manual: true, teamMemberId });
  }

  /**
   * Periodic tick (called every ~5s from runtime.mjs):
   * 1. Fires due schedule triggers (one open run per workflow; missed occurrences collapse to one run).
   * 2. Polls enabled GitHub triggers on their configured interval.
   */
  tick(now = Date.now()) {
    this.recoverExternal();
    let dirty = false;
    const pendingPolls = [];
    for (const wf of this.all) {
      if (!wf.enabled) continue;
      for (const node of wf.nodes) {
        if (node.kind !== "trigger") continue;

        if (node.triggerKind === "schedule" && node.config?.cron) {
          const tz = node.config.timezone || localZone();
          if (typeof node.config.nextAt !== "number") {
            node.config.nextAt = nextTime(node.config.cron, tz, now);
            dirty = true;
            continue;
          }
          if (node.config.nextAt <= now) {
            // Advance past `now` first so multiple missed occurrences collapse into ONE run.
            node.config.nextAt = nextTime(node.config.cron, tz, now);
            dirty = true;
            // One open run per workflow for schedule triggers.
            if (this.hasOpenRun(wf.id)) continue;
            const payload = formatLocalParts(now, tz);
            this.startRun(wf, node, payload);
          }
        }

        if (node.triggerKind === "github" && normalizeGithubRepos(node.config).length > 0) {
          const key = `${wf.id}:${node.id}`;
          const intervalMs = Math.max(1, Number(node.config.pollMinutes) || 5) * 60_000;
          const last = this.githubLastPoll.get(key) ?? 0;
          if (!this.githubPolling.has(key) && now - last >= intervalMs) {
            this.githubLastPoll.set(key, now);
            const p = this.pollGithubTrigger(wf, node, key);
            pendingPolls.push(p);
          }
        }
      }
    }
    if (dirty) this.ws.save();
    return pendingPolls.length ? Promise.all(pendingPolls) : undefined;
  }

  /** Polls GitHub PRs, issues, comments, and mentions across all configured `repos[]` and fires matching events. */
  async pollGithubTrigger(wf, node, key) {
    if (this.githubPolling.has(key)) return;
    this.githubPolling.add(key);
    try {
      const repos = normalizeGithubRepos(node.config);
      if (!repos.length) return;
      for (const repo of repos) {
        await this.pollGithubTriggerRepo(wf, node, `${key}:${repo.toLowerCase()}`, repo);
      }
    } catch {
      // Quiet on transient poll errors; next tick retries.
    } finally {
      this.githubPolling.delete(key);
    }
  }

  async pollGithubTriggerRepo(wf, node, cursorKey, repo) {
    const rawBatch = await this.githubPoller(repo, node.config);
    const batch = Array.isArray(rawBatch)
      ? { prs: rawBatch, issues: [], comments: [], viewerLogin: "" }
      : {
          prs: Array.isArray(rawBatch?.prs) ? rawBatch.prs : [],
          issues: Array.isArray(rawBatch?.issues) ? rawBatch.issues : [],
          comments: Array.isArray(rawBatch?.comments) ? rawBatch.comments : [],
          viewerLogin: typeof rawBatch?.viewerLogin === "string" ? rawBatch.viewerLogin.trim().replace(/^@/, "") : "",
        };

    let cursor = this.githubCursors.get(cursorKey);
    // Legacy configs (single `repo` without `repos`, or explicit legacy event names) keep legacy poll event names
    // when no canonical event names were supplied, unless `config.events` uses canonical names.
    const legacyList = Array.isArray(node.config?._legacyEvents) ? node.config._legacyEvents : [];
    const evInfo = normalizeGithubEvents(node.config?.events);
    const hasExplicitCanonical = Array.isArray(node.config?.events) && node.config.events.length > 0 && legacyList.length === 0;
    const useLegacyNames = legacyList.length > 0 || (!hasExplicitCanonical && node.config?._legacyRepoOnly === true);
    const rawWantedSet = new Set(legacyList.map((e) => e.toLowerCase()));
    const canonicalSet = new Set(evInfo.canonical);
    const wantsAll = !evInfo.explicit;

    const wantsLegacy = (legacyEv) => useLegacyNames && (wantsAll || rawWantedSet.has(legacyEv));
    const wantsCanonical = (canonicalEv) => !useLegacyNames && (wantsAll || canonicalSet.has(canonicalEv));

    const mentionHandleStr = Array.isArray(node.config?.mentionHandles) && node.config.mentionHandles.length
      ? node.config.mentionHandles.join(",")
      : node.config?.mentionHandle;
    const botHandles = parseMentionHandles(mentionHandleStr);
    const userHandles = batch.viewerLogin ? parseMentionHandles(batch.viewerLogin, "") : [];
    const combinedHandles = [...new Set([...botHandles, ...userHandles])];

    const checkUserMention = (text) => (wantsLegacy("user_mentioned") && userHandles.length ? findMentionInText(text, userHandles) : null);
    const checkBotMention = (text) => (wantsLegacy("bot_mentioned") && botHandles.length ? findMentionInText(text, botHandles) : null);
    const checkCanonicalMention = (text) => (wantsCanonical("mention") && combinedHandles.length ? findMentionInText(text, combinedHandles) : null);

    const reviewerSet = (pr) => {
      const reqs = Array.isArray(pr.reviewRequests) ? pr.reviewRequests : Array.isArray(pr.requested_reviewers) ? pr.requested_reviewers : [];
      return new Set(reqs.map((r) => String(r?.login || r?.name || r || "").toLowerCase()).filter(Boolean));
    };

    const emit = (ev, item, opts) => this.fireGithubEvent(wf, node, repo, ev, item, opts);

    if (!cursor) {
      // First poll seeds current state unless `fireInitial` is explicitly set (useful in tests).
      cursor = { initialized: true, prs: new Map(), issues: new Map(), comments: new Map() };
      for (const pr of batch.prs) {
        const ci = summarizeCiRollup(pr.statusCheckRollup);
        const failConclusion = extractFailingCheckConclusion(pr.statusCheckRollup);
        const review = String(pr.reviewDecision || "NONE").toLowerCase();
        const labelsList = normalizeLabelList(pr.labels);
        const labelsStr = labelsList.join(", ");
        const assigneesList = normalizeAssigneeList(pr.assignees);
        const reviewers = reviewerSet(pr);
        const merged = Boolean(pr.merged || pr.mergedAt || pr.merged_at || String(pr.state || "").toLowerCase() === "merged");
        const fp = githubUpdateFingerprint(pr, labelsStr);
        const text = `${pr.title || ""}\n${pr.body || ""}`;
        const userMatch = checkUserMention(text);
        const botMatch = checkBotMention(text);
        const canonMatch = checkCanonicalMention(text);
        cursor.prs.set(pr.number, {
          review,
          ci,
          failConclusion,
          fp,
          merged,
          labels: new Set(labelsList.map((l) => l.toLowerCase())),
          assignees: new Set(assigneesList.map((a) => a.toLowerCase())),
          reviewers,
          userMentioned: Boolean(userMatch),
          botMentioned: Boolean(botMatch),
          canonicalMentioned: Boolean(canonMatch),
        });
        if (node.config?.fireInitial) {
          if (wantsLegacy("pr_opened")) emit("pr_opened", pr, { itemType: "pr", pullRequest: true, review, ci, labelsList, assigneesList });
          else if (wantsCanonical("pr.opened")) emit("pr.opened", pr, { itemType: "pr", pullRequest: true, review, ci, labelsList, assigneesList });
          if (userMatch) emit("user_mentioned", pr, { itemType: "pr", pullRequest: true, review, ci, labelsList, assigneesList, mention: userMatch });
          if (botMatch) emit("bot_mentioned", pr, { itemType: "pr", pullRequest: true, review, ci, labelsList, assigneesList, mention: botMatch });
          if (canonMatch) emit("mention", pr, { itemType: "pr", pullRequest: true, review, ci, labelsList, assigneesList, mention: canonMatch });
        }
      }
      for (const issue of batch.issues) {
        const labelsList = normalizeLabelList(issue.labels);
        const labelsStr = labelsList.join(", ");
        const assigneesList = normalizeAssigneeList(issue.assignees);
        const state = String(issue.state || "open").toLowerCase();
        const fp = githubUpdateFingerprint(issue, labelsStr);
        const text = `${issue.title || ""}\n${issue.body || ""}`;
        const userMatch = checkUserMention(text);
        const botMatch = checkBotMention(text);
        const canonMatch = checkCanonicalMention(text);
        cursor.issues.set(issue.number, {
          fp,
          state,
          labels: new Set(labelsList.map((l) => l.toLowerCase())),
          assignees: new Set(assigneesList.map((a) => a.toLowerCase())),
          userMentioned: Boolean(userMatch),
          botMentioned: Boolean(botMatch),
          canonicalMentioned: Boolean(canonMatch),
        });
        if (node.config?.fireInitial) {
          if (wantsLegacy("issue_opened")) emit("issue_opened", issue, { itemType: "issue", pullRequest: false, labelsList, assigneesList });
          else if (wantsCanonical("issue.opened")) emit("issue.opened", issue, { itemType: "issue", pullRequest: false, labelsList, assigneesList });
          if (userMatch) emit("user_mentioned", issue, { itemType: "issue", pullRequest: false, labelsList, assigneesList, mention: userMatch });
          if (botMatch) emit("bot_mentioned", issue, { itemType: "issue", pullRequest: false, labelsList, assigneesList, mention: botMatch });
          if (canonMatch) emit("mention", issue, { itemType: "issue", pullRequest: false, labelsList, assigneesList, mention: canonMatch });
        }
      }
      for (const comment of batch.comments) {
        const cid = String(comment.id ?? comment.url ?? "");
        if (!cid) continue;
        const labelsList = normalizeLabelList(comment.labels);
        const labelsStr = labelsList.join(", ");
        const fp = githubUpdateFingerprint(comment, labelsStr);
        const userMatch = checkUserMention(comment.body || "");
        const botMatch = checkBotMention(comment.body || "");
        const canonMatch = checkCanonicalMention(comment.body || "");
        cursor.comments.set(cid, {
          fp,
          userMentioned: Boolean(userMatch),
          botMentioned: Boolean(botMatch),
          canonicalMentioned: Boolean(canonMatch),
        });
        if (node.config?.fireInitial) {
          if (wantsLegacy("issue_comment")) emit("issue_comment", comment, { itemType: "comment", labelsList });
          else if (wantsCanonical("comment")) emit("comment", comment, { itemType: "comment", labelsList });
          if (userMatch) emit("user_mentioned", comment, { itemType: "comment", labelsList, mention: userMatch });
          if (botMatch) emit("bot_mentioned", comment, { itemType: "comment", labelsList, mention: botMatch });
          if (canonMatch) emit("mention", comment, { itemType: "comment", labelsList, mention: canonMatch });
        }
      }
      this.persistGithubCursor(cursorKey, cursor);
      return;
    }

    // 1. Pull requests
    for (const pr of batch.prs) {
      const ci = summarizeCiRollup(pr.statusCheckRollup);
      const failConclusion = extractFailingCheckConclusion(pr.statusCheckRollup);
      const review = String(pr.reviewDecision || "NONE").toLowerCase();
      const labelsList = normalizeLabelList(pr.labels);
      const labelsStr = labelsList.join(", ");
      const assigneesList = normalizeAssigneeList(pr.assignees);
      const reviewers = reviewerSet(pr);
      const merged = Boolean(pr.merged || pr.mergedAt || pr.merged_at || String(pr.state || "").toLowerCase() === "merged");
      const fp = githubUpdateFingerprint(pr, labelsStr);
      const text = `${pr.title || ""}\n${pr.body || ""}`;
      const userMatch = checkUserMention(text);
      const botMatch = checkBotMention(text);
      const canonMatch = checkCanonicalMention(text);
      const prev = cursor.prs.get(pr.number);
      const common = { itemType: "pr", pullRequest: true, review, ci, checkConclusion: failConclusion || ci, labelsList, assigneesList, merged };

      if (!prev) {
        cursor.prs.set(pr.number, {
          review,
          ci,
          failConclusion,
          fp,
          merged,
          labels: new Set(labelsList.map((l) => l.toLowerCase())),
          assignees: new Set(assigneesList.map((a) => a.toLowerCase())),
          reviewers,
          userMentioned: Boolean(userMatch),
          botMentioned: Boolean(botMatch),
          canonicalMentioned: Boolean(canonMatch),
        });
        if (wantsLegacy("pr_opened")) emit("pr_opened", pr, common);
        else if (wantsCanonical("pr.opened")) emit("pr.opened", pr, common);
        if (wantsCanonical("assigned") && assigneesList.length) emit("assigned", pr, common);
        if (wantsCanonical("pr.reviewRequested") && reviewers.size) emit("pr.reviewRequested", pr, common);
        if (userMatch) emit("user_mentioned", pr, { ...common, mention: userMatch });
        if (botMatch) emit("bot_mentioned", pr, { ...common, mention: botMatch });
        if (canonMatch) emit("mention", pr, { ...common, mention: canonMatch });
      } else {
        if (prev.review !== review) {
          prev.review = review;
          if (wantsLegacy("pr_review")) emit("pr_review", pr, common);
          else if (wantsCanonical("pr.reviewSubmitted")) emit("pr.reviewSubmitted", pr, common);
        }
        if (prev.ci !== ci || prev.failConclusion !== failConclusion) {
          prev.ci = ci;
          prev.failConclusion = failConclusion;
          if (wantsLegacy("ci_status")) emit("ci_status", pr, common);
          else if (wantsCanonical("pr.checksFailed") && (failConclusion || ci === "failing")) {
            emit("pr.checksFailed", pr, { ...common, checkConclusion: failConclusion || "failure" });
          }
        }
        if (!prev.merged && merged) {
          prev.merged = true;
          if (wantsCanonical("pr.merged")) emit("pr.merged", pr, { ...common, state: "merged", merged: true });
        }
        const addedReviewers = [...reviewers].filter((r) => !prev.reviewers.has(r));
        if (addedReviewers.length) {
          prev.reviewers = reviewers;
          if (wantsCanonical("pr.reviewRequested")) emit("pr.reviewRequested", pr, common);
        }
        const addedAssignees = assigneesList.filter((a) => !prev.assignees.has(a.toLowerCase()));
        if (addedAssignees.length) {
          prev.assignees = new Set(assigneesList.map((a) => a.toLowerCase()));
          if (wantsCanonical("assigned")) emit("assigned", pr, common);
        }
        if (prev.fp !== fp) {
          prev.fp = fp;
          if (wantsLegacy("pr_updated")) emit("pr_updated", pr, common);
          else if (wantsCanonical("pr.updated")) emit("pr.updated", pr, common);
        }
        if (userMatch && !prev.userMentioned) {
          prev.userMentioned = true;
          emit("user_mentioned", pr, { ...common, mention: userMatch });
        } else if (!userMatch) {
          prev.userMentioned = false;
        }
        if (botMatch && !prev.botMentioned) {
          prev.botMentioned = true;
          emit("bot_mentioned", pr, { ...common, mention: botMatch });
        } else if (!botMatch) {
          prev.botMentioned = false;
        }
        if (canonMatch && !prev.canonicalMentioned) {
          prev.canonicalMentioned = true;
          emit("mention", pr, { ...common, mention: canonMatch });
        } else if (!canonMatch) {
          prev.canonicalMentioned = false;
        }
      }
    }

    // 2. Issues
    for (const issue of batch.issues) {
      const labelsList = normalizeLabelList(issue.labels);
      const labelsStr = labelsList.join(", ");
      const assigneesList = normalizeAssigneeList(issue.assignees);
      const state = String(issue.state || "open").toLowerCase();
      const fp = githubUpdateFingerprint(issue, labelsStr);
      const text = `${issue.title || ""}\n${issue.body || ""}`;
      const userMatch = checkUserMention(text);
      const botMatch = checkBotMention(text);
      const canonMatch = checkCanonicalMention(text);
      const prev = cursor.issues.get(issue.number);
      const common = { itemType: "issue", pullRequest: false, labelsList, assigneesList, state };

      if (!prev) {
        cursor.issues.set(issue.number, {
          fp,
          state,
          labels: new Set(labelsList.map((l) => l.toLowerCase())),
          assignees: new Set(assigneesList.map((a) => a.toLowerCase())),
          userMentioned: Boolean(userMatch),
          botMentioned: Boolean(botMatch),
          canonicalMentioned: Boolean(canonMatch),
        });
        if (wantsLegacy("issue_opened")) emit("issue_opened", issue, common);
        else if (wantsCanonical("issue.opened")) emit("issue.opened", issue, common);
        if (wantsCanonical("assigned") && assigneesList.length) emit("assigned", issue, common);
        if (userMatch) emit("user_mentioned", issue, { ...common, mention: userMatch });
        if (botMatch) emit("bot_mentioned", issue, { ...common, mention: botMatch });
        if (canonMatch) emit("mention", issue, { ...common, mention: canonMatch });
      } else {
        if (prev.state !== "closed" && state === "closed") {
          if (wantsCanonical("issue.closed")) emit("issue.closed", issue, common);
        }
        prev.state = state;

        const newlyAddedLabels = labelsList.filter((l) => !prev.labels.has(l.toLowerCase()));
        if (newlyAddedLabels.length) {
          prev.labels = new Set(labelsList.map((l) => l.toLowerCase()));
          if (wantsCanonical("issue.labeled")) {
            for (const addedLabel of newlyAddedLabels) {
              emit("issue.labeled", issue, { ...common, addedLabel });
            }
          }
        }
        const newlyAddedAssignees = assigneesList.filter((a) => !prev.assignees.has(a.toLowerCase()));
        if (newlyAddedAssignees.length) {
          prev.assignees = new Set(assigneesList.map((a) => a.toLowerCase()));
          if (wantsCanonical("assigned")) emit("assigned", issue, common);
        }
        if (prev.fp !== fp) {
          prev.fp = fp;
          if (wantsLegacy("issue_updated")) emit("issue_updated", issue, common);
        }
        if (userMatch && !prev.userMentioned) {
          prev.userMentioned = true;
          emit("user_mentioned", issue, { ...common, mention: userMatch });
        } else if (!userMatch) {
          prev.userMentioned = false;
        }
        if (botMatch && !prev.botMentioned) {
          prev.botMentioned = true;
          emit("bot_mentioned", issue, { ...common, mention: botMatch });
        } else if (!botMatch) {
          prev.botMentioned = false;
        }
        if (canonMatch && !prev.canonicalMentioned) {
          prev.canonicalMentioned = true;
          emit("mention", issue, { ...common, mention: canonMatch });
        } else if (!canonMatch) {
          prev.canonicalMentioned = false;
        }
      }
    }

    // 3. Issue & PR comments
    for (const comment of batch.comments) {
      const cid = String(comment.id ?? comment.url ?? "");
      if (!cid) continue;
      const labelsList = normalizeLabelList(comment.labels);
      const labelsStr = labelsList.join(", ");
      const fp = githubUpdateFingerprint(comment, labelsStr);
      const userMatch = checkUserMention(comment.body || "");
      const botMatch = checkBotMention(comment.body || "");
      const canonMatch = checkCanonicalMention(comment.body || "");
      const prev = cursor.comments.get(cid);
      const common = { itemType: "comment", labelsList };

      if (!prev) {
        cursor.comments.set(cid, {
          fp,
          userMentioned: Boolean(userMatch),
          botMentioned: Boolean(botMatch),
          canonicalMentioned: Boolean(canonMatch),
        });
        if (wantsLegacy("issue_comment")) emit("issue_comment", comment, common);
        else if (wantsCanonical("comment")) emit("comment", comment, common);
        if (userMatch) emit("user_mentioned", comment, { ...common, mention: userMatch });
        if (botMatch) emit("bot_mentioned", comment, { ...common, mention: botMatch });
        if (canonMatch) emit("mention", comment, { ...common, mention: canonMatch });
      } else {
        if (prev.fp !== fp) prev.fp = fp;
        if (userMatch && !prev.userMentioned) {
          prev.userMentioned = true;
          emit("user_mentioned", comment, { ...common, mention: userMatch });
        } else if (!userMatch) {
          prev.userMentioned = false;
        }
        if (botMatch && !prev.botMentioned) {
          prev.botMentioned = true;
          emit("bot_mentioned", comment, { ...common, mention: botMatch });
        } else if (!botMatch) {
          prev.botMentioned = false;
        }
        if (canonMatch && !prev.canonicalMentioned) {
          prev.canonicalMentioned = true;
          emit("mention", comment, { ...common, mention: canonMatch });
        } else if (!canonMatch) {
          prev.canonicalMentioned = false;
        }
      }
    }

    this.persistGithubCursor(cursorKey, cursor);
  }

  /** Triggers one bounded poll across all enabled GitHub triggers (used after relay offline/sleep reconnect). */
  async pollAllEnabledGithubTriggers() {
    const pending = [];
    for (const wf of this.all) {
      if (!wf.enabled) continue;
      for (const node of wf.nodes) {
        if (node.kind !== "trigger" || node.triggerKind !== "github") continue;
        if (!normalizeGithubRepos(node.config).length) continue;
        const key = `${wf.id}:${node.id}`;
        if (this.githubPolling.has(key)) continue;
        this.githubLastPoll.set(key, Date.now());
        pending.push(this.pollGithubTrigger(wf, node, key));
      }
    }
    if (pending.length) await Promise.allSettled(pending);
  }

  /**
   * Consumes a verified `github-delivery` frame pushed over the relay WebSocket and routes it
   * through every enabled GitHub trigger watching `frame.repository`.
   * Returns an array of delivery outcomes `{ workflowId, nodeId, deliveryId, outcome, reason?, runId? }`.
   */
  receiveGithubDelivery(frame, now = Date.now()) {
    if (!frame || typeof frame !== "object") return [];
    const deliveryId = String(frame.deliveryId || "").trim();
    const rawEvent = String(frame.event || "").trim().toLowerCase();
    const repository = String(frame.repository || frame.payload?.repository?.full_name || "").trim();
    const payloadObj = frame.payload && typeof frame.payload === "object" ? frame.payload : {};
    if (!deliveryId || !rawEvent || !repository) return [];
    if (rawEvent === "push") this.ws.channelRepos?.pushed(repository, payloadObj.ref);

    const repoLower = repository.toLowerCase();
    const receivedAt = typeof frame.receivedAt === "string" && frame.receivedAt ? frame.receivedAt : new Date(now).toISOString();
    const results = [];

    for (const wf of this.all) {
      if (!wf.enabled) continue;
      for (const node of wf.nodes) {
        if (node.kind !== "trigger" || node.triggerKind !== "github") continue;
        const repos = normalizeGithubRepos(node.config);
        if (!repos.some((r) => r.toLowerCase() === repoLower)) continue;

        const mentionHandleStr =
          Array.isArray(node.config?.mentionHandles) && node.config.mentionHandles.length
            ? node.config.mentionHandles.join(",")
            : node.config?.mentionHandle;
        const mentionHandles = parseMentionHandles(mentionHandleStr);
        const candidates = normalizeRawGithubWebhook(
          rawEvent,
          { ...payloadObj, repository: payloadObj.repository ?? { full_name: repository } },
          { mentionHandles },
        );
        if (!candidates.length) continue;

        for (let idx = 0; idx < candidates.length; idx++) {
          const cand = candidates[idx];
          const candidateDeliveryId = idx === 0 ? deliveryId : `${deliveryId}:${cand.event}`;
          const updatedAt = cand.updatedAt || "";
          const fp = buildPushPollFingerprint(
            repository,
            cand.event,
            cand.payload.number,
            updatedAt,
            cand.objectKey || "",
          );
          const outcome = this.processGithubCandidate(wf, node, {
            deliveryId: candidateDeliveryId,
            fingerprint: fp,
            event: cand.event,
            payload: cand.payload,
            sender: cand.sender,
            author: cand.author,
            objectKey: cand.objectKey,
            receivedAt,
            now,
          });
          if (outcome) results.push(outcome);
        }
      }
    }
    return results;
  }

  /**
   * Acknowledges an accepted `@mention` with an \u{1F440} reaction on the summoning comment or item, the way the
   * built-in mention responder does, so the person sees the workflow picked it up before its steps finish.
   * Once per object across workflows; best effort, never blocks or fails the run.
   */
  ackGithubMention({ event, repository, number, objectKey, causedByBot }) {
    if (event !== "mention" || causedByBot || !repository || !objectKey) return;
    if (typeof this.githubOutputClient?.addReaction !== "function") return;
    const key = `${String(repository).toLowerCase()}|${objectKey}`;
    this._ackedGithubMentions ??= new Map();
    const now = Date.now();
    for (const [k, at] of this._ackedGithubMentions) if (now - at > 60 * 60_000) this._ackedGithubMentions.delete(k);
    if (this._ackedGithubMentions.has(key)) return;
    this._ackedGithubMentions.set(key, now);
    Promise.resolve()
      .then(() => this.githubOutputClient.addReaction(repository, { objectKey, number, content: "eyes" }))
      .catch(() => {});
  }

  /** Checks whether `workflowId` already has an active run for `(repository, number)`. */
  hasActiveGithubItemRun(workflowId, repository, number) {
    const repoLow = String(repository || "").trim().toLowerCase();
    const num = Number(number) || 0;
    if (!repoLow || !num) return false;
    return this.runs.some(
      (r) =>
        r.workflowId === workflowId &&
        ACTIVE_STATUSES.has(r.status) &&
        String(r.context?.repository || r.context?.repo || "").trim().toLowerCase() === repoLow &&
        Number(r.context?.number || 0) === num,
    );
  }

  /**
   * Unified GitHub candidate ingress pipeline (shared by relay push and local `gh` poller):
   * 1. Deduplicate by `(workflowId, nodeId, deliveryId)` and push/poll fingerprint
   * 2. Evaluate trigger filters (repo/event/notBot/firstTime/labels/title/branch/author) -> `skipped/filter`
   * 3. Same-workflow 1-hour self-loop guard (`sending` race + objectIds) -> `skipped/self`
   * 4. Cross-workflow 3-per-10m chain cap -> `skipped/chain`
   * 5. Per-`(workflowId, repository, number)` serialization -> `waiting` queue or `started`
   */
  processGithubCandidate(
    wf,
    node,
    { deliveryId, fingerprint = "", event, payload, sender = null, author = null, objectKey = null, receivedAt = new Date().toISOString(), now = Date.now() },
  ) {
    if (!wf.enabled) return null;
    if (isDuplicateDelivery(this.ws.state, wf.id, node.id, deliveryId, fingerprint)) {
      return null;
    }

    const repository = String(payload?.repository || payload?.repo || "").trim();
    const number = Number(payload?.number) || 0;
    const pullRequest = Boolean(payload?.pull_request);
    const title = String(payload?.title || "").slice(0, 240);
    const causedByBot = isEventCausedByBot(sender ?? payload?.sender, author ?? payload?.author, this.githubBotLogins);
    const payloadJson = JSON.stringify(payload);

    const baseRecord = {
      workflowId: wf.id,
      nodeId: node.id,
      deliveryId,
      fingerprint,
      event,
      repository: repository || null,
      number: number || null,
      pullRequest,
      title: title || null,
      url: typeof payload?.url === "string" && payload.url ? payload.url : null,
      receivedAt,
      causedByBot,
      objectKey: objectKey || null,
      payloadJson,
    };

    // 1. Evaluate filters
    const filterResult = evaluateGithubTriggerFilters(node.config, payload, { sender, author });
    if (!filterResult.pass) {
      // Only record filter skips when repo & event matched (or record all matched-repo candidates that failed filters).
      if (filterResult.reason !== "repo" && filterResult.reason !== "event") {
        recordGithubDelivery(this.ws.state, {
          ...baseRecord,
          outcome: "skipped",
          reason: "filter",
          reasonDetail: filterResult.reason || null,
          runId: null,
          payloadJson: null,
        });
        this.ws.save();
        return { workflowId: wf.id, nodeId: node.id, deliveryId, outcome: "skipped", reason: "filter" };
      }
      return null;
    }

    // 2. Same-workflow 1-hour self-loop guard (A -> B is allowed because scoped by workflowId)
    const selfCheck = checkSameWorkflowSelfGuard(this.ws.state, {
      workflowId: wf.id,
      repository,
      number,
      objectKey,
      causedByBot,
      now,
    });
    if (selfCheck.blocked) {
      recordGithubDelivery(this.ws.state, {
        ...baseRecord,
        outcome: "skipped",
        reason: "self",
        reasonDetail: selfCheck.detail || null,
        runId: null,
        payloadJson: null,
      });
      this.ws.save();
      return { workflowId: wf.id, nodeId: node.id, deliveryId, outcome: "skipped", reason: "self" };
    }

    // 3. Cross-workflow 3-per-10m chain cap
    const chainCheck = checkCrossWorkflowChainCap(this.ws.state, {
      repository,
      number,
      causedByBot,
      now,
    });
    if (chainCheck.blocked) {
      recordGithubDelivery(this.ws.state, {
        ...baseRecord,
        outcome: "skipped",
        reason: "chain",
        reasonDetail: null,
        runId: null,
        payloadJson: null,
      });
      this.ws.save();
      return { workflowId: wf.id, nodeId: node.id, deliveryId, outcome: "skipped", reason: "chain" };
    }

    // 4. Per-item serialization: queue as `waiting` if this workflow already has an active run on (repo, number)
    if (this.hasActiveGithubItemRun(wf.id, repository, number)) {
      recordGithubDelivery(this.ws.state, {
        ...baseRecord,
        outcome: "waiting",
        reason: null,
        reasonDetail: null,
        runId: null,
      });
      this.ws.save();
      this.ackGithubMention({ event, repository, number, objectKey, causedByBot });
      return { workflowId: wf.id, nodeId: node.id, deliveryId, outcome: "waiting", reason: null };
    }

    // 5. Start run and record ledger + github run history
    const run = this.startRun(wf, node, payload, { githubDeliveryId: deliveryId, causedByBot });
    this.ackGithubMention({ event, repository, number, objectKey, causedByBot });
    recordGithubRunItem(this.ws.state, {
      runId: run.id,
      workflowId: wf.id,
      nodeId: node.id,
      deliveryId,
      repository,
      number,
      pullRequest,
      title,
      causedByBot,
      startedAt: now,
    });
    recordGithubDelivery(this.ws.state, {
      ...baseRecord,
      outcome: "started",
      reason: null,
      reasonDetail: null,
      runId: run.id,
    });
    this.ws.save();
    return { workflowId: wf.id, nodeId: node.id, deliveryId, outcome: "started", runId: run.id };
  }

  /** Dequeues the oldest waiting GitHub delivery for `(workflowId, repository, number)` once a run settles. */
  dequeueNextWaitingGithubDelivery(settledRun, now = Date.now()) {
    if (!settledRun || settledRun.triggerKind !== "github") return null;
    const wf = this.all.find((w) => w.id === settledRun.workflowId);
    if (!wf || !wf.enabled) return null;
    const repository = String(settledRun.context?.repository || settledRun.context?.repo || "").trim();
    const number = Number(settledRun.context?.number) || 0;
    if (!repository || !number) return null;
    if (this.hasActiveGithubItemRun(wf.id, repository, number)) return null;

    while (true) {
      const next = findOldestWaitingDelivery(this.ws.state, wf.id, repository, number);
      if (!next) return null;
      const triggerNode = wf.nodes.find((n) => n.id === next.nodeId && n.kind === "trigger" && n.triggerKind === "github");
      if (!triggerNode || !next.payloadJson) {
        recordGithubDelivery(this.ws.state, { ...next, outcome: "skipped", reason: "refused" });
        this.ws.save();
        continue;
      }

      // Re-check cross-workflow 3-per-10m chain cap at dequeue time!
      const chainCheck = checkCrossWorkflowChainCap(this.ws.state, {
        repository,
        number,
        causedByBot: Boolean(next.causedByBot),
        now,
      });
      if (chainCheck.blocked) {
        recordGithubDelivery(this.ws.state, {
          ...next,
          outcome: "skipped",
          reason: "chain",
          runId: null,
          payloadJson: null,
        });
        this.ws.save();
        continue;
      }

      let payload;
      try {
        payload = JSON.parse(next.payloadJson);
      } catch {
        recordGithubDelivery(this.ws.state, { ...next, outcome: "skipped", reason: "refused" });
        this.ws.save();
        continue;
      }

      const run = this.startRun(wf, triggerNode, payload, {
        githubDeliveryId: next.deliveryId,
        causedByBot: Boolean(next.causedByBot),
      });
      recordGithubRunItem(this.ws.state, {
        runId: run.id,
        workflowId: wf.id,
        nodeId: triggerNode.id,
        deliveryId: next.deliveryId,
        repository,
        number,
        pullRequest: Boolean(next.pullRequest),
        title: String(next.title || ""),
        causedByBot: Boolean(next.causedByBot),
        startedAt: now,
      });
      recordGithubDelivery(this.ws.state, {
        ...next,
        outcome: "started",
        reason: null,
        reasonDetail: null,
        runId: run.id,
        receivedAt: new Date(now).toISOString(),
      });
      this.ws.save();
      return run;
    }
  }

  fireGithubEvent(wf, node, repo, event, item, opts = {}) {
    if (!wf.enabled) return null;
    const payload = buildGithubTriggerPayload(repo, event, item, opts);
    const updatedAt = item.updatedAt || item.updated_at || "";
    let objectKey = opts.objectKey || null;
    if (!objectKey) {
      if (opts.itemType === "comment" && item.id) objectKey = `comment:${item.id}`;
      else if (opts.addedLabel) objectKey = `label:${String(opts.addedLabel).toLowerCase()}`;
      else if (event === "issue.opened" && payload.number) objectKey = `issue:${payload.number}`;
      else if (event === "pr.opened" && payload.number) objectKey = `pr:${payload.number}`;
      else if (event === "issue.closed" || event === "pr.merged") objectKey = "close";
    }
    const extraId = objectKey || (item.id ? String(item.id) : "");
    const fingerprint = buildPushPollFingerprint(repo, event, payload.number, updatedAt, extraId);
    const deliveryId = opts.deliveryId || `poll:${fingerprint}:${Date.now()}`;
    return this.processGithubCandidate(wf, node, {
      deliveryId,
      fingerprint,
      event,
      payload,
      sender: opts.sender ?? item.sender ?? item.user ?? item.author,
      author: item.author ?? item.user,
      objectKey,
    });
  }

  /** Handles Task Board created & status-changed events. */
  async onTaskEvent(eventKind, { task, from, to }) {
    if (!task) return;
    const bot = task.botId ? this.ws.state.bots.find((b) => b.id === task.botId) : null;
    const extAssignee = task.assignee?.kind === "external" ? task.assignee : null;
    const botName = bot?.name ?? (extAssignee ? externalActorName(this.ws, extAssignee.id) ?? "" : "");
    const hasExternalInput = Boolean(task.externalAttribution || extAssignee);

    for (const wf of this.all) {
      if (!wf.enabled) continue;
      for (const node of wf.nodes) {
        if (node.kind !== "trigger" || node.triggerKind !== "task") continue;
        const cfg = node.config ?? {};
        const wantedEvent = cfg.event || "status_changed";
        if (wantedEvent !== "any" && wantedEvent !== eventKind) continue;
        if (cfg.taskId && cfg.taskId !== task.id) continue;
        // A workflow scoped to a project hears only that project's tasks ("task-pipelines-v1").
        if (wf.projectId && task.projectId !== wf.projectId) continue;
        if (cfg.titleContains && !String(task.title || "").toLowerCase().includes(String(cfg.titleContains).toLowerCase())) continue;
        if (cfg.botId && cfg.botId !== task.botId) continue;
        if (!cfg.botId && cfg.botName && botName.toLowerCase() !== String(cfg.botName).toLowerCase()) continue;
        if (cfg.actor?.kind === "external" && (!extAssignee || extAssignee.id !== cfg.actor.id)) continue;

        const fromList = normalizeStatusList(cfg.fromStatus);
        if (fromList.length && !fromList.includes(String(from ?? "").toLowerCase())) continue;
        const toList = normalizeStatusList(cfg.toStatus);
        if (toList.length && !toList.includes(String(to ?? task.status ?? "").toLowerCase())) continue;

        // Prevent Task <-> Workflow feedback cycles and unbounded hop chains.
        if (!checkWorkflowTriggerCycle(wf.id, task).ok) continue;
        const lineage = advanceLineage(task.externalLineage, {
          wfId: wf.id,
          taskId: task.id,
          ...(extAssignee && { actor: externalByRef(extAssignee.id) }),
        });

        this.startRun(
          wf,
          node,
          {
            id: task.id,
            title: task.title || "",
            bot: botName,
            from: from ?? "",
            to: to ?? task.status ?? "",
            result: task.result ?? "",
            problem: task.problem ?? "",
            priority: task.priority ?? "normal",
            projectId: task.projectId ?? "",
            stage: this.ws.pipelines?.stageName(task) ?? "",
          },
          { lineage, hasExternalInput },
        );
      }
    }
  }

  /** Handles finished turns: resolves in-flight agent steps and fires Routine-finished triggers. */
  onTurnFinished(chat, run) {
    if (!run) return;

    // 1. Resolve in-flight workflow agent step waiting on this turn.
    const waiter = this.waitingTurns.get(run.id);
    if (waiter) {
      this.waitingTurns.delete(run.id);
      const reply = this.extractTurnReply(chat, run);
      if (run.status === "Stopped" || run.ending === "stopped") {
        waiter.reject(new Error("Agent step was stopped."));
      } else if (run.status === "Needs you" || run.ending === "failed") {
        waiter.reject(new Error(run.detail || "Agent step failed."));
      } else {
        waiter.resolve({ reply, structuredAnswer: waiter.structuredAnswer, chatId: chat.id, runId: run.id });
      }
      return;
    }

    // 2. Fire Routine-finished triggers when an existing cron routine completes.
    if (run.scheduleId == null || !chat) return;
    const sched = (chat.schedules ?? []).find((s) => s.id === run.scheduleId && s.routine);
    if (!sched) return;

    const bot = this.ws.state.bots.find((b) => b.id === chat.botId);
    const botName = bot?.name ?? "";
    // Silent script checks have no reply. A legacy message without a run id must not wake a watcher again.
    const result = run.silent || run.noOutput || run.script?.empty ? "" : this.extractTurnReply(chat, run);
    const status = run.ending === "failed" || run.status === "Needs you" ? "failed" : run.ending === "stopped" ? "stopped" : "done";

    for (const wf of this.all) {
      if (!wf.enabled) continue;
      for (const node of wf.nodes) {
        if (node.kind !== "trigger" || node.triggerKind !== "routine") continue;
        const cfg = node.config ?? {};
        if (cfg.routineChatId && cfg.routineChatId !== chat.id) continue;
        if (cfg.routineName && !String(chat.title || "").toLowerCase().includes(String(cfg.routineName).toLowerCase())) continue;
        if (cfg.botId && cfg.botId !== chat.botId) continue;
        if (cfg.onlyOnStatus && cfg.onlyOnStatus !== "any" && cfg.onlyOnStatus !== status) continue;

        this.startRun(wf, node, {
          routine_id: chat.id,
          routine_name: chat.title || "Routine",
          bot: botName,
          status,
          result,
          run_id: run.id,
          finished_at: new Date(run.finished || Date.now()).toISOString(),
        }, { hasExternalInput: !!sched.scriptInput });
      }
    }
  }

  /** Handles ordinary chat messages to a bot (or @mentions). */
  async onChatMessage({ chat, bot, text, sender, time }) {
    if (!chat || !text) return;
    const botName = bot?.name ?? "";
    const lowText = String(text).toLowerCase();

    for (const wf of this.all) {
      if (!wf.enabled) continue;
      for (const node of wf.nodes) {
        if (node.kind !== "trigger" || node.triggerKind !== "chat") continue;
        const cfg = node.config ?? {};
        if (cfg.chatId && cfg.chatId !== chat.id) continue;
        if (cfg.botId && cfg.botId !== chat.botId) continue;
        if (cfg.mentionOnly) {
          const targetName = cfg.botId
            ? this.ws.state.bots.find((b) => b.id === cfg.botId)?.name ?? botName
            : botName;
          if (!targetName || !lowText.includes("@" + targetName.toLowerCase())) continue;
        }
        if (cfg.textContains && !lowText.includes(String(cfg.textContains).toLowerCase())) continue;

        this.startRun(wf, node, {
          chat_id: chat.id,
          chat_title: chat.title || "",
          bot: botName,
          sender: sender || "owner",
          text: String(text),
          time: new Date(time || Date.now()).toISOString(),
        });
      }
    }
  }

  /** Handles validated owner geofence transitions (`{ label, event, at }`, never coordinates). */
  onGeofence({ label, event, at } = {}) {
    if (!label || (event !== "enter" && event !== "exit")) return [];
    const started = [];
    const iso = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
    for (const wf of this.all) {
      if (!wf.enabled) continue;
      // Coalesce open runs so rapid or replayed geofence events cannot pile up active runs.
      const hasOpenRun = this.runs.some(
        (r) => r.workflowId === wf.id && (r.status === "running" || r.status === "waiting"),
      );
      if (hasOpenRun) continue;
      for (const node of wf.nodes) {
        if (node.kind !== "trigger" || node.triggerKind !== "geofence") continue;
        const cfg = node.config ?? {};
        if (!geofenceLabelMatches(cfg.label ?? cfg.place, label)) continue;
        if (!geofenceEventMatches(cfg.event, event)) continue;
        const run = this.startRun(wf, node, {
          label: String(label),
          event,
          at: iso,
        });
        if (run?.id) started.push({ workflowId: wf.id, runId: run.id });
        break;
      }
    }
    return started;
  }

  /** Handles inbound messages from external Channel Hooks (Slack, Telegram, Discord, iMessage). */
  onChannelMessage({ channel, connection, conversation, sender, text, isDirect, mentionsBot } = {}) {
    if (!channel || !connection) return;
    const lowText = String(text ?? "").toLowerCase();
    for (const wf of this.all) {
      if (!wf.enabled) continue;
      for (const node of wf.nodes) {
        if (node.kind !== "trigger" || node.triggerKind !== "channel") continue;
        const cfg = node.config ?? {};
        if (cfg.channel && String(cfg.channel).toLowerCase() !== String(channel).toLowerCase()) continue;
        if (cfg.connection && cfg.connection !== connection) continue;
        if (cfg.conversation && cfg.conversation !== conversation) continue;
        if (cfg.sender && cfg.sender !== sender) continue;
        // (directOnly and mentionOnly are what the window saved before it used the trigger's own field names.)
        const direct = cfg.isDirect ?? (cfg.directOnly === true ? true : undefined);
        if (direct === true && !isDirect) continue;
        if (direct === false && isDirect) continue;
        if ((cfg.mentionsBot === true || cfg.mentionOnly === true) && !mentionsBot) continue;
        if (cfg.textContains && !lowText.includes(String(cfg.textContains).toLowerCase())) continue;

        this.startRun(wf, node, {
          channel: String(channel),
          connection: String(connection),
          conversation: String(conversation ?? ""),
          sender: String(sender ?? ""),
          text: String(text ?? ""),
          isDirect: Boolean(isDirect),
          mentionsBot: Boolean(mentionsBot),
        });
      }
    }
  }

  pruneWebhookSeen(nowMs) {
    this.ensureState();
    const seen = this.ws.state.workflowWebhookSeen;
    for (const [key, ts] of Object.entries(seen)) {
      if (typeof ts !== "number" || nowMs - ts >= WEBHOOK_IDEMPOTENCY_TTL_MS) {
        delete seen[key];
      }
    }
    const keys = Object.keys(seen);
    if (keys.length > MAX_WEBHOOK_SEEN) {
      keys.sort((a, b) => seen[a] - seen[b]);
      for (const key of keys.slice(0, keys.length - MAX_WEBHOOK_SEEN)) {
        delete seen[key];
      }
    }
    return seen;
  }

  /**
   * Handles incoming webhook HTTP requests (`POST /botkins/v1/webhooks/:routeId`).
   * Enforces 64KB max body, one authMode per trigger (`standard`, `none`, `legacy`),
   * 24h webhook-id idempotency, and nested declared JSON field extraction.
   */
  handleWebhook(routeId, { method = "POST", headers = {}, rawBody = "", now = Date.now() } = {}) {
    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ""), "utf8");
    if (bodyBuf.length > MAX_WEBHOOK_BYTES) {
      return { status: 413, body: { error: "Payload too large (max 64 KB)." } };
    }

    let matchWf = null;
    let matchNode = null;
    for (const wf of this.all) {
      const node = wf.nodes.find((n) => n.kind === "trigger" && n.triggerKind === "webhook" && n.config?.routeId === routeId);
      if (node) {
        matchWf = wf;
        matchNode = node;
        break;
      }
    }
    if (!matchWf || !matchNode) {
      return { status: 404, body: { error: "Webhook route not found." } };
    }
    if (!matchWf.enabled) {
      return { status: 409, body: { error: "Workflow is paused." } };
    }

    // Normalize header keys to lowercase
    const hdr = {};
    for (const [k, v] of Object.entries(headers ?? {})) {
      hdr[k.toLowerCase()] = Array.isArray(v) ? v[0] : String(v ?? "");
    }

    const authMode = WEBHOOK_AUTH_MODES.includes(matchNode.config?.authMode) ? matchNode.config.authMode : "legacy";
    const nowMs = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
    let headerWebhookId = (hdr["webhook-id"] || "").trim();

    if (authMode === "standard") {
      const expectedSecret = matchNode.config?.secretRef ? this.ws.vault?.get(matchNode.config.secretRef) : null;
      if (!expectedSecret) {
        return { status: 401, body: { error: "Webhook secret is not configured." } };
      }
      const verified = verifyStandardWebhook({ hdr, bodyBuf, secret: expectedSecret, nowMs });
      if (!verified.ok) {
        return { status: 401, body: { error: verified.error } };
      }
      headerWebhookId = verified.webhookId;
    } else if (authMode === "legacy") {
      const expectedSecret = matchNode.config?.secretRef ? this.ws.vault?.get(matchNode.config.secretRef) : null;
      if (!expectedSecret) {
        return { status: 401, body: { error: "Webhook secret is not configured." } };
      }
      const authHeader = hdr["authorization"] || "";
      const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
      const direct = hdr["x-botkins-secret"] || "";
      const sigHeader = hdr["x-hub-signature-256"] || hdr["x-botkins-signature"] || "";
      const expectedHmac = "sha256=" + createHmac("sha256", expectedSecret).update(bodyBuf).digest("hex");

      const authorized =
        (bearer && safeEqual(bearer, expectedSecret)) ||
        (direct && safeEqual(direct, expectedSecret)) ||
        (sigHeader && safeEqual(sigHeader.trim(), expectedHmac));

      if (!authorized) {
        return { status: 401, body: { error: "Unauthorized webhook secret." } };
      }
    }

    // Drop duplicate webhook-id deliveries within 24h after authentication succeeds.
    if (headerWebhookId) {
      const seen = this.pruneWebhookSeen(nowMs);
      const dedupKey = `${routeId}:${headerWebhookId.slice(0, 200)}`;
      if (typeof seen[dedupKey] === "number" && nowMs - seen[dedupKey] < WEBHOOK_IDEMPOTENCY_TTL_MS) {
        return { status: 200, body: { ok: true, duplicate: true, webhookId: headerWebhookId } };
      }
      seen[dedupKey] = nowMs;
      this.pruneWebhookSeen(nowMs);
    }

    const rawText = bodyBuf.toString("utf8");
    let parsedJson = null;
    if (rawText.trim()) {
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parsedJson = null;
      }
    }

    const resolvedWebhookId =
      headerWebhookId || (parsedJson && typeof parsedJson.id === "string" && parsedJson.id.trim() ? parsedJson.id.trim() : "");
    const resolvedEventType = extractWebhookEventType(parsedJson);

    const payload = {
      body: rawText,
      payload: parsedJson !== null ? JSON.stringify(parsedJson, null, 2) : rawText,
      method: String(method).toUpperCase(),
      received_at: new Date(nowMs).toISOString(),
      ...(resolvedWebhookId ? { webhook_id: resolvedWebhookId } : {}),
      ...(resolvedEventType ? { event_type: resolvedEventType } : {}),
    };

    // Extract declared webhook fields with exact case-sensitive matching, supporting nested dot paths.
    const declaredFields = Array.isArray(matchNode.config?.fields) ? matchNode.config.fields : [];
    if (parsedJson && typeof parsedJson === "object") {
      for (const rawSpec of declaredFields) {
        const spec = typeof rawSpec === "string" ? { name: rawSpec.trim(), path: rawSpec.trim() } : rawSpec;
        if (!spec?.name) continue;
        const val = lookupField(parsedJson, spec.path || spec.name);
        if (val !== undefined) payload[spec.name] = val;
      }
    }

    const run = this.startRun(matchWf, matchNode, payload);
    return { status: 202, body: { ok: true, runId: run.id, workflowId: matchWf.id } };
  }

  /** Creates a run record and begins executing the workflow graph asynchronously. */
  startRun(wf, triggerNode, triggerPayload, { manual = false, replay = false, teamMemberId, lineage = null, hasExternalInput = false } = {}) {
    const now = Date.now();
    const steps = {};
    for (const node of wf.nodes) {
      steps[node.id] = {
        nodeId: node.id,
        kind: node.kind,
        label: node.label,
        status: node.id === triggerNode.id ? "completed" : "pending",
        ...(node.id === triggerNode.id ? { startedAt: now, finishedAt: now, outputs: structuredClone(triggerPayload) } : {}),
      };
    }

    const run = {
      id: randomUUID(),
      workflowId: wf.id,
      workflowName: wf.name,
      triggerNodeId: triggerNode.id,
      triggerKind: triggerNode.triggerKind,
      manual,
      ...(replay ? { replay: true } : {}),
      ...(teamMemberId && { teamMemberId }),
      ...(lineage ? { lineage: normalizeLineage(lineage) } : {}),
      ...(hasExternalInput ? { hasExternalInput: true } : {}),
      status: "running",
      startedAt: now,
      finishedAt: null,
      error: null,
      pendingApproval: null,
      context: structuredClone(triggerPayload),
      steps,
    };

    this.runs.unshift(run);
    if (this.runs.length > MAX_RUNS) this.runs.length = MAX_RUNS;
    this.ws.save();

    this.launchExecution(run.id);
    return run;
  }

  /**
   * Retries a failed (or rejected/cancelled) run from `fromNodeId` (or its first failed step),
   * using the workflow's CURRENT node settings and preserving completed upstream outputs.
   */
  retryRun(runId, fromNodeId = null, options = {}, teamMemberId) {
    const run = this.getRun(runId);
    if (ACTIVE_STATUSES.has(run.status)) throw new Error("This run is already active.");
    const wf = this.get(run.workflowId);

    const targetId =
      fromNodeId ||
      Object.values(run.steps).find((s) => s.status === "failed")?.nodeId ||
      Object.values(run.steps).find((s) => s.status === "rejected")?.nodeId;
    if (!targetId) throw new Error("No failed step found to retry.");
    const targetNode = wf.nodes.find((n) => n.id === targetId);
    if (!targetNode) throw new Error("That step no longer exists in the workflow.");

    // Find target and all its downstream descendants in the CURRENT graph.
    const outgoing = new Map(wf.nodes.map((n) => [n.id, []]));
    for (const e of wf.edges) outgoing.get(e.from)?.push(e.to);

    const toReset = new Set([targetId]);
    const queue = [targetId];
    while (queue.length) {
      const cur = queue.shift();
      for (const next of outgoing.get(cur) ?? []) {
        if (!toReset.has(next)) {
          toReset.add(next);
          queue.push(next);
        }
      }
    }

    // Ensure any newly added nodes in the current workflow exist in run.steps.
    for (const node of wf.nodes) {
      if (!run.steps[node.id] || toReset.has(node.id)) {
        run.steps[node.id] = {
          nodeId: node.id,
          kind: node.kind,
          label: node.label,
          status: "pending",
        };
      } else {
        run.steps[node.id].label = node.label;
      }
    }

    // Rebuild run.context cleanly from surviving completed steps so stale outputs from failed/downstream steps don't leak.
    const rebuilt = {};
    const ordered = Object.values(run.steps)
      .filter((s) => s.status === "completed" && s.outputs && typeof s.outputs === "object")
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const st of ordered) Object.assign(rebuilt, st.outputs);

    run.context = rebuilt;
    run.status = "running";
    run.finishedAt = null;
    run.error = null;
    run.errorCode = null;
    run.githubUncertain = null;
    run.pendingApproval = null;
    run.retriedAt = Date.now();
    if (teamMemberId) run.teamMemberId = teamMemberId;
    else delete run.teamMemberId;
    run.retryPass = (Number(run.retryPass) || 0) + 1;
    run.allowUncertainRetry = options?.allowUncertainRetry === true;
    this.ws.save();

    this.launchExecution(run.id);
    return run;
  }

  /** Responds to a waiting approval step ("approved" or "rejected") and resumes the run. */
  respondApproval(runId, nodeId, decision, note = "", delegate) {
    const run = this.getRun(runId);
    if (run.status !== "waiting_approval") throw new Error("This run is not waiting for approval.");
    const targetNodeId = nodeId || run.pendingApproval?.nodeId;
    const step = run.steps[targetNodeId];
    if (!step || step.status !== "waiting_approval") throw new Error("That step is not waiting for approval.");
    const norm = String(decision || "").toLowerCase();
    if (norm !== "approved" && norm !== "rejected") throw new Error("Decision must be 'approved' or 'rejected'.");

    const wf = this.get(run.workflowId);
    const node = wf.nodes.find((n) => n.id === targetNodeId);
    const now = Date.now();
    const outputs = { approval_decision: norm };
    if (node?.config?.noteField && isValidFieldName(node.config.noteField)) {
      outputs[node.config.noteField] = String(note ?? "");
    }

    step.status = "completed";
    step.branch = norm;
    step.decision = norm;
    if (delegate) step.decidedByBotId = delegate;
    step.note = String(note ?? "").slice(0, 1000);
    step.outputs = outputs;
    step.finishedAt = now;
    Object.assign(run.context, outputs);
    run.pendingApproval = null;

    // If rejected and there is no outgoing "rejected" branch, finish the run as cancelled/rejected cleanly.
    const rejectedEdges = wf.edges.filter((e) => e.from === targetNodeId && e.branch === "rejected");
    if (norm === "rejected" && !rejectedEdges.length) {
      step.status = "rejected";
      run.status = "cancelled";
      run.finishedAt = now;
      run.error = note ? `Rejected: ${note}` : delegate ? "Rejected by project agent." : "Rejected by person.";
      this.markUntakenPendingAsSkipped(wf, run);
      this.ws.save();
      this.dequeueNextWaitingGithubDelivery(run);
      return run;
    }

    run.status = "running";
    this.ws.save();
    this.launchExecution(run.id);
    return run;
  }

  /** Cancels an active or waiting run. */
  cancelRun(runId) {
    const run = this.getRun(runId);
    if (!ACTIVE_STATUSES.has(run.status)) return run;
    run.status = "cancelled";
    run.finishedAt = Date.now();
    run.pendingApproval = null;
    for (const step of Object.values(run.steps)) {
      if (step.externalDispatch && !step.externalDispatch.settled) {
        cancelExternalWork(this.ws, step.externalDispatch);
        step.externalDispatch.settled = true;
      }
      if (step.status === "running" || step.status === "waiting_approval") {
        step.status = "skipped";
        step.finishedAt = run.finishedAt;
      }
    }
    this.ws.save();
    this.dequeueNextWaitingGithubDelivery(run);
    return run;
  }

  /** Awaits completion (or waiting_approval pause) of an active run. Handy for tests and tools. */
  async waitForRun(runId) {
    const pending = this.activeExecutions.get(runId);
    if (pending) await pending;
    return this.getRun(runId);
  }

  launchExecution(runId) {
    if (this.activeExecutions.has(runId)) return;
    const p = this.executeRun(runId).finally(() => {
      this.activeExecutions.delete(runId);
    });
    this.activeExecutions.set(runId, p);
  }

  markUntakenPendingAsSkipped(wf, run) {
    for (const node of wf.nodes) {
      const st = run.steps[node.id];
      if (st && st.status === "pending") {
        st.status = "skipped";
        st.finishedAt = Date.now();
      }
    }
  }

  /** Computes which pending nodes can run now and which are permanently unreachable (skipped). */
  stepScheduling(wf, run) {
    const incoming = new Map(wf.nodes.map((n) => [n.id, []]));
    for (const e of wf.edges) {
      if (incoming.has(e.to)) incoming.get(e.to).push(e);
    }

    const edgeStatus = (edge) => {
      const src = run.steps[edge.from];
      if (!src) return "dead";
      if (src.status === "skipped" || src.status === "failed" || src.status === "rejected") return "dead";
      if (src.status !== "completed") return "waiting";
      // Check branch matching for condition & approval nodes
      if (src.kind === "condition") {
        const chosen = src.branch || "no";
        return edge.branch === chosen || (edge.branch === "default" && chosen === "yes") ? "active" : "dead";
      }
      if (src.kind === "approval") {
        const chosen = src.branch || "approved";
        return edge.branch === chosen || (edge.branch === "default" && chosen === "approved") ? "active" : "dead";
      }
      return "active";
    };

    const ready = [];
    const newlySkipped = [];

    for (const node of wf.nodes) {
      const st = run.steps[node.id];
      if (!st || st.status !== "pending") continue;
      if (node.kind === "trigger") {
        // Other trigger nodes on the same workflow that didn't fire this run are skipped.
        newlySkipped.push(node.id);
        continue;
      }
      const inc = incoming.get(node.id) ?? [];
      if (!inc.length) {
        newlySkipped.push(node.id);
        continue;
      }
      const states = inc.map(edgeStatus);
      if (states.every((s) => s === "dead")) {
        newlySkipped.push(node.id);
      } else if (states.every((s) => s === "active" || s === "dead") && states.some((s) => s === "active")) {
        ready.push(node);
      }
    }

    return { ready, newlySkipped };
  }

  /** Main DAG runner loop for a single workflow run. */
  async executeRun(runId) {
    const run = this.runs.find((r) => r.id === runId);
    if (!run) return;
    let wf;
    try {
      wf = this.get(run.workflowId);
    } catch {
      run.status = "failed";
      run.error = "Workflow was deleted.";
      run.finishedAt = Date.now();
      this.ws.save();
      return;
    }

    while (run.status === "running") {
      // Refresh wf reference in case it was edited live while running
      wf = this.all.find((w) => w.id === run.workflowId) ?? wf;
      const { ready, newlySkipped } = this.stepScheduling(wf, run);

      if (newlySkipped.length) {
        const now = Date.now();
        for (const id of newlySkipped) {
          run.steps[id].status = "skipped";
          run.steps[id].finishedAt = now;
        }
        this.ws.save();
        continue;
      }

      if (!ready.length) {
        // Keep waiting durably when an external agent step is in flight.
        const waitingExternal = Object.values(run.steps).find(
          (s) => s.status === "running" && s.externalDispatch && !s.externalDispatch.settled,
        );
        if (waitingExternal) return;
        // Check if waiting on approval or finished
        const waiting = Object.values(run.steps).find((s) => s.status === "waiting_approval");
        if (waiting) {
          run.status = "waiting_approval";
          this.ws.save();
          return;
        }
        const failed = Object.values(run.steps).find((s) => s.status === "failed");
        run.status = failed ? "failed" : "completed";
        if (failed && !run.error) run.error = failed.error || "Step failed.";
        run.finishedAt = Date.now();
        this.ws.save();
        this.dequeueNextWaitingGithubDelivery(run);
        return;
      }

      // Execute ready nodes sequentially in deterministic order (safe for shared context and live UI updates).
      for (const node of ready) {
        if (run.status !== "running") break;
        const step = run.steps[node.id];
        step.status = "running";
        step.startedAt = Date.now();
        step.finishedAt = null;
        step.error = null;
        step.errorCode = null;
        step.githubUncertain = null;
        this.ws.save();

        try {
          const outcome = await this.executeNode(wf, run, node);
          if (run.status !== "running") return;

          if (outcome?.waitingExternal) {
            if (outcome.summary) step.summary = outcome.summary;
            if (outcome.chatId) step.chatId = outcome.chatId;
            if (outcome.attribution) step.attribution = outcome.attribution;
            this.ws.save();
            return;
          }

          if (outcome?.waitingApproval) {
            step.status = "waiting_approval";
            step.summary = outcome.message;
            run.status = "waiting_approval";
            run.pendingApproval = {
              nodeId: node.id,
              label: node.label,
              message: outcome.message,
              requestedAt: Date.now(),
            };
            this.ws.save();
            this.ws.events?.emit("workflow.approval", { workflow: sanitizeWorkflow(wf), run, node, message: outcome.message });
            return;
          }

          if (outcome?.skipped) {
            // A decision gate skipped the step: the steps that only it leads to are skipped with it.
            step.status = "skipped";
            step.finishedAt = Date.now();
            if (outcome.summary) step.summary = outcome.summary;
            if (outcome.gate) step.gate = outcome.gate;
            this.ws.save();
            continue;
          }
          step.status = "completed";
          step.finishedAt = Date.now();
          if (outcome?.branch) step.branch = outcome.branch;
          if (outcome?.summary) step.summary = outcome.summary;
          if (outcome?.outputs && typeof outcome.outputs === "object") {
            step.outputs = outcome.outputs;
            Object.assign(run.context, outcome.outputs);
          }
          if (outcome?.chatId) step.chatId = outcome.chatId;
          if (Array.isArray(outcome?.channelNotifications)) step.channelNotifications = outcome.channelNotifications;
          if (Array.isArray(outcome?.credentialUses) && outcome.credentialUses.length) step.credentialUses = outcome.credentialUses;
          this.ws.save();
        } catch (err) {
          const scrub = (s) => (typeof this.ws.secureInputs?.scrubRecent === "function" ? this.ws.secureInputs.scrubRecent(s) : s);
          const rawErr = err?.message || String(err);
          step.status = "failed";
          step.finishedAt = Date.now();
          step.error = scrub(rawErr);
          const failedCredUses = summarizeCredentialAuditForStep(this.ws.secureInputs?.getStandingGrants?.(), run.id, node.id);
          if (failedCredUses.length) step.credentialUses = failedCredUses;
          const uncertain = err?.githubUncertain && typeof err.githubUncertain === "object"
            ? {
                nodeId: node.id,
                stepLabel: node.label,
                action: String(err.githubUncertain.action || "comment"),
                repository: String(err.githubUncertain.repository || ""),
                number: Number.isInteger(err.githubUncertain.number) ? err.githubUncertain.number : null,
                pullRequest: typeof err.githubUncertain.pullRequest === "boolean" ? err.githubUncertain.pullRequest : null,
                url: typeof err.githubUncertain.url === "string" ? err.githubUncertain.url : null,
              }
            : null;
          step.errorCode = typeof err?.code === "string" && err.code ? err.code : null;
          if (uncertain && step.errorCode === "githubUncertain") step.githubUncertain = uncertain;
          run.status = "failed";
          run.error = `${node.label}: ${step.error}`;
          run.errorCode = step.errorCode;
          if (uncertain && step.errorCode === "githubUncertain") run.githubUncertain = uncertain;
          run.finishedAt = Date.now();
          this.ws.save();
          this.dequeueNextWaitingGithubDelivery(run);
          return;
        }
      }
    }
  }

  async executeNode(wf, run, node) {
    switch (node.kind) {
      case "condition": {
        const res = evaluateCondition(node.config, run.context);
        return { branch: res.matched ? "yes" : "no", summary: res.detail };
      }
      case "approval": {
        const message = resolveTemplate(node.config?.message || `Approve step "${node.label}" in workflow "${wf.name}"?`, run.context);
        return { waitingApproval: true, message };
      }
      case "agent":
        return await this.executeAgentNode(wf, run, node);
      case "model":
        return await this.executeModelNode(wf, run, node);
      case "output":
        return await this.executeOutputNode(wf, run, node);
      default:
        throw new Error(`Unsupported step kind "${node.kind}".`);
    }
  }

  resolveBotForNode(node) {
    const bots = this.ws.state.bots ?? [];
    if (node.config?.botId) {
      const exact = bots.find((b) => b.id === node.config.botId);
      if (exact) return exact;
      if (node.config?.botName) {
        const byName = bots.find((b) => b.name.toLowerCase() === String(node.config.botName).toLowerCase());
        if (byName) return byName;
      }
      throw new Error(`Bot "${node.config.botName || node.config.botId}" is no longer available.`);
    }
    if (node.config?.botName) {
      const byName = bots.find((b) => b.name.toLowerCase() === String(node.config.botName).toLowerCase());
      if (byName) return byName;
      throw new Error(`Bot "${node.config.botName}" was not found.`);
    }
    const primary = bots.find((b) => b.primary) ?? bots[0];
    if (!primary) throw new Error("No bot available to run this step.");
    return primary;
  }

  /**
   * Returns true if any pending human `approval` node is reachable downstream from `startNodeId` in the workflow graph.
   * Conservatively disallows model skips upstream of a pending approval so untaken conditional edges or parallel joins
   * can never skip or bypass a human approval gate.
   */
  skipWouldBypassApproval(wf, run, startNodeId) {
    const outgoing = new Map();
    for (const e of wf.edges) {
      if (!outgoing.has(e.from)) outgoing.set(e.from, []);
      outgoing.get(e.from).push(e.to);
    }
    const seen = new Set([startNodeId]);
    const queue = [startNodeId];
    while (queue.length) {
      const cur = queue.shift();
      for (const nextId of outgoing.get(cur) ?? []) {
        if (seen.has(nextId)) continue;
        seen.add(nextId);
        const node = wf.nodes.find((n) => n.id === nextId);
        if (!node) continue;
        const st = run.steps[nextId];
        if (node.kind === "approval" && st && st.status === "pending") return true;
        queue.push(nextId);
      }
    }
    return false;
  }

  /**
   * Builds only the explicitly referenced template inputs for a gated Agent step (never exporting unreferenced
   * fields from `run.context`, such as raw webhook bodies or unrelated upstream/approval notes).
   */
  selectedGateInputs(node, context) {
    const rawPrompt = typeof node.config?.prompt === "string" ? node.config.prompt : "";
    const tokens = parseTemplateTokens(rawPrompt);
    const out = {};
    for (const { name } of tokens) {
      const val = lookupField(context, name);
      if (val !== undefined) out[name] = val;
    }
    return out;
  }

  /**
   * An Agent step's decision gate ("decision-savings-v1"): with `node.config.gate` and a Decision model set, asks it
   * whether the step needs to run. Returns { skipped, needs, model, latencyMs } (`skipped` when it is at least
   * GATE_SKIP sure the step needs nothing), or null when there is no gate. A skip records the step's avoided agent
   * turn as an estimated saving. Any failure runs the step.
   */
  async gateAgentStep(wf, run, node, bot, prompt) {
    const gate = node.config?.gate;
    const model = this.ws.state.settings?.decisionModel;
    const coordinator = this.ws.coordinator;
    if (!gate || !model?.model || typeof coordinator?.ask !== "function") return null;
    // Never let a model skip bypass a pending human approval downstream.
    if (this.skipWouldBypassApproval(wf, run, node.id)) return null;
    const step = run.steps[node.id];
    const startedAt = step?.startedAt ?? null;
    try {
      const inputs = this.selectedGateInputs(node, run.context);
      const state = gateState({ workflow: wf.name, step: node.label, prompt, inputs });
      const { answers, latencyMs, callId } = await coordinator.ask(model, state, gateQuestions(gate.question), { kind: "workflow", botId: bot.id, workflowId: wf.id, nodeId: node.id });
      // If the run was cancelled or this step attempt is no longer active, discard the gate verdict.
      if (run.status !== "running" || step?.status !== "running" || step?.startedAt !== startedAt) return null;
      const needs = answers.needs_step.p;
      const skipped = 1 - needs >= GATE_SKIP;
      if (skipped && callId) {
        // The step's agent turn is avoided: estimated from this step's recent turns, else a turn of the bot's model.
        const avoided = this.ws.avoidedTurn?.(bot.id, (r) => r.workflowNodeId === node.id && this.ws.state.chats.find((c) => c.id === r.chatId)?.workflowId === wf.id);
        if (avoided) this.ws.markDecisionAvoided?.(callId, avoided);
      }
      return { skipped, needs: Math.round(needs * 1000) / 1000, model: model.model, latencyMs };
    } catch {
      return null;
    }
  }

  /** Runs an Agent step by handing off to a Botkins bot via `ws.send(...)`, or an external agent via its scoped durable Inbox. */
  async executeAgentNode(wf, run, node) {
    const isExternalRun = (WORKFLOW_EXTERNAL_TRIGGER_KINDS.includes(run.triggerKind) && !run.manual) || run.hasExternalInput === true;
    const reader = isExternalRun ? "model" : "person";
    const stepPrompt = resolveTemplate(node.config?.prompt || "", run.context, { reader });
    if (!stepPrompt.trim()) throw new Error("Agent step prompt is empty.");
    const basePrompt = frameExternalPrompt(stepPrompt, run);

    if (isExternalActor(node.config?.actor)) {
      return await this.executeExternalAgentNode(wf, run, node, { stepPrompt, basePrompt });
    }

    const bot = this.resolveBotForNode(node);
    const step = run.steps[node.id];
    const startedAt = step?.startedAt ?? null;
    const gate = await this.gateAgentStep(wf, run, node, bot, stepPrompt);
    // Recheck run and step liveness after awaiting classification so a cancelled run never launches a chat or agent turn.
    if (run.status !== "running" || step?.status !== "running" || step?.startedAt !== startedAt) {
      return { cancelled: true };
    }
    if (gate?.skipped) return { skipped: true, summary: "Skipped by the decision gate (" + Math.round(gate.needs * 100) + "% needed).", gate };
    if (gate && run.steps[node.id]) run.steps[node.id].gate = gate;

    const workflowCredentials = cleanWorkflowCredentials(node.config?.credentials);
    if (workflowCredentials.length > 0 && isExternalRun && node.config?.allowExternalCredentials !== true) {
      throw new Error(
        `Step "${node.label}" has attached credentials on an externally triggered workflow (${run.hasExternalInput ? "external agent input" : run.triggerKind}) without allowExternalCredentials enabled.`,
      );
    }

    const credentialsNote = workflowCredentials.length
      ? `\n\n[Authorized credentials for this step]\nThe owner attached these saved credentials for this step. Call \`use_credential\` (or \`find_saved_credentials\`) using whichever HTTPS destination, browser tab, or app the instructions above specify:\n` +
        workflowCredentials
          .map(
            (c) =>
              `- id: ${c.id} | name: ${c.name}${c.kind ? ` | kind: ${c.kind}` : ""} | source: ${c.source}` +
              (Array.isArray(c.destinations) ? ` | only for: ${c.destinations.join(", ") || "(none)"}` : ""),
          )
          .join("\n")
      : "";

    const outputFields = Array.isArray(node.config?.outputFields)
      ? node.config.outputFields.filter((f) => f && isValidFieldName(f.name))
      : [];
    const outputKey = isValidFieldName(node.config?.outputKey) ? node.config.outputKey : "agent_reply";

    const schemaNote = outputFields.length
      ? `\n\n[Workflow structured output]\nCall the workflow_answer tool with these fields (or reply with a single JSON object containing them):\n` +
        outputFields
          .map((f) => `- ${f.name} (${f.type || "string"}${f.choices?.length ? `, choices: ${f.choices.join(" | ")}` : ""})${f.description ? `: ${f.description}` : ""}`)
          .join("\n")
      : "";

    const chatId = this.ws.createChat(bot.id, `Workflow · ${wf.name.slice(0, 60)}`);
    const chat = this.ws.state.chats.find((c) => c.id === chatId);
    if (chat) chat.workflowId = wf.id;
    // A quiet step (`quiet: true`) keeps its chat for the record but tells nobody when its turn finishes well.
    // A turn that fails still notifies (settleQuietRun in desktop/workspace.mjs).
    const quiet = node.config?.quiet === true;

    const runOneAttempt = async (promptText) => {
      return await new Promise((resolve, reject) => {
        const entry = { resolve, reject, workflowRunId: run.id, nodeId: node.id, structuredAnswer: null };
        let started;
        try {
          started = this.ws.send(chatId, promptText, {
            workflowRunId: run.id,
            ...(run.teamMemberId && { also: [run.teamMemberId] }),
            workflowNodeId: node.id,
            workflowName: wf.name,
            workflowNodeLabel: node.label,
            ...(quiet && { notify: false, workflowQuiet: true }),
            ...(workflowCredentials.length ? { workflowCredentials } : {}),
            title: `Workflow · ${wf.name.slice(0, 60)} · ${node.label.slice(0, 40)}`,
          });
        } catch (err) {
          return reject(err);
        }
        const turnRun = this.ws.state.runs.find((r) => r.chatId === chatId && r.workflowRunId === run.id && r.workflowNodeId === node.id);
        if (!turnRun) return reject(new Error("Could not start agent turn."));
        this.waitingTurns.set(turnRun.id, entry);
        // Handle synchronous completion if the test harness finished the turn immediately.
        if (turnRun.finished) {
          this.onTurnFinished(chat, turnRun);
        }
        void Promise.resolve(started).catch((err) => {
          if (this.waitingTurns.has(turnRun.id)) {
            this.waitingTurns.delete(turnRun.id);
            reject(err);
          }
        });
      });
    };

    const scrub = (s) => (typeof this.ws.secureInputs?.scrubRecent === "function" ? this.ws.secureInputs.scrubRecent(s) : s);

    let attempt = await runOneAttempt(basePrompt + credentialsNote + schemaNote);
    const scrubbedReply = scrub(attempt.reply || "");
    const credentialUses = summarizeCredentialAuditForStep(this.ws.secureInputs?.getStandingGrants?.(), run.id, node.id);

    if (!outputFields.length) {
      return {
        chatId,
        summary: scrubbedReply.slice(0, 240),
        outputs: { [outputKey]: scrubbedReply },
        ...(credentialUses.length ? { credentialUses } : {}),
      };
    }

    let parsed = attempt.structuredAnswer ? scrubWorkflowValue(attempt.structuredAnswer, scrub) : extractJsonObject(scrubbedReply);
    let check = validateStructuredFields(parsed, outputFields);
    if (!check.ok) {
      // Retry once with a concise correction prompt.
      const correction =
        `Your previous response did not provide valid structured workflow fields (${check.error}). ` +
        `Call workflow_answer or reply ONLY with a valid JSON object containing: ${outputFields.map((f) => f.name).join(", ")}.`;
      attempt = await runOneAttempt(correction);
      const retryReply = scrub(attempt.reply || "");
      parsed = attempt.structuredAnswer ? scrubWorkflowValue(attempt.structuredAnswer, scrub) : extractJsonObject(retryReply);
      check = validateStructuredFields(parsed, outputFields);
      if (!check.ok) {
        throw new Error(`Agent step did not return valid output fields (${check.error}).`);
      }
      attempt = { ...attempt, reply: retryReply };
    } else {
      attempt = { ...attempt, reply: scrubbedReply };
    }

    const outputs = scrubWorkflowValue({ ...check.fields }, scrub);
    if (isValidFieldName(node.config?.outputKey) && outputs[node.config.outputKey] === undefined) {
      outputs[node.config.outputKey] = attempt.reply;
    }
    const finalCredentialUses = summarizeCredentialAuditForStep(this.ws.secureInputs?.getStandingGrants?.(), run.id, node.id);
    return {
      chatId,
      summary: scrub(JSON.stringify(outputs)).slice(0, 240),
      outputs,
      ...(finalCredentialUses.length ? { credentialUses: finalCredentialUses } : {}),
    };
  }

  // ── External Agents workflow steps, revocation & durable recovery ────────────────────────

  /** Dispatches an Agent workflow step to an external principal over its scoped durable Inbox. */
  async executeExternalAgentNode(wf, run, node, { stepPrompt, basePrompt }) {
    if (cleanWorkflowCredentials(node.config?.credentials).length > 0 || node.config?.allowExternalCredentials === true) {
      throw new Error(`Step "${node.label}" runs on an external agent and cannot attach saved credentials.`);
    }
    const lineage = normalizeLineage(run.lineage);
    if (lineage.depth >= MAX_EXTERNAL_HOPS) {
      throw new Error("Stopped workflow step: maximum external agent handoff depth reached.");
    }

    const principalId = node.config.actor.id;
    let explicitBotId = null;
    if (node.config?.botId || node.config?.botName) {
      explicitBotId = this.resolveBotForNode(node).id;
    }
    const project = wf.projectId ? (this.ws.state.projects ?? []).find((p) => p.id === wf.projectId) ?? null : null;
    const access = resolveRelayBot(this.ws, {
      principalId,
      explicitBotId,
      preferredBotIds: project?.coordinator?.botId ? [project.coordinator.botId] : [],
      projectId: wf.projectId ?? null,
      resource: { kind: "workflow", id: wf.id, actions: ["read", "run"] },
    });
    if (!access.ok) throw new Error(access.reason);

    const step = run.steps[node.id];
    const startedAt = step?.startedAt ?? null;
    const gate = await this.gateAgentStep(wf, run, node, access.bot, stepPrompt);
    if (run.status !== "running" || step?.status !== "running" || step?.startedAt !== startedAt) {
      return { cancelled: true };
    }
    if (gate?.skipped) return { skipped: true, summary: "Skipped by the decision gate (" + Math.round(gate.needs * 100) + "% needed).", gate };
    if (gate && step) step.gate = gate;

    // Recheck live grants after async decision gate before dispatching.
    const postGateAccess = checkExternalAccess(this.ws, {
      principalId,
      botId: access.bot.id,
      projectId: wf.projectId ?? null,
      resource: { kind: "workflow", id: wf.id, actions: ["read", "run"] },
    });
    if (!postGateAccess.ok) throw new Error(postGateAccess.reason);

    const outputFields = Array.isArray(node.config?.outputFields)
      ? node.config.outputFields.filter((f) => f && isValidFieldName(f.name))
      : [];
    const outputKey = isValidFieldName(node.config?.outputKey) ? node.config.outputKey : "agent_reply";
    const schemaNote = outputFields.length
      ? `\n\n[Workflow structured output]\nReply starting with @${access.bot.name} followed by a single JSON object containing these fields:\n` +
        outputFields
          .map((f) => `- ${f.name} (${f.type || "string"}${f.choices?.length ? `, choices: ${f.choices.join(" | ")}` : ""})${f.description ? `: ${f.description}` : ""}`)
          .join("\n")
      : `\n\nReply starting with @${access.bot.name} with your result for workflow "${wf.name}" (step "${node.label}").`;

    const promptText = formatExternalPrompt(postGateAccess.principal.profile.name, basePrompt + schemaNote);
    const chat = ensureExternalChat(this.ws, {
      botId: access.bot.id,
      title: `Workflow · ${wf.name.slice(0, 60)}`,
      projectId: wf.projectId ?? null,
      workflowId: wf.id,
    });
    const attemptId = randomUUID().slice(0, 12);
    const turnId = `ext-wf:${run.id}:${node.id}:${attemptId}`;
    const idempotencyKey = `wf:${run.id}:${node.id}:1:${attemptId}`;
    const receipt = sendExternalWork(this.ws, {
      principalId,
      botId: access.bot.id,
      chatId: chat.id,
      turnId,
      text: promptText,
      idempotencyKey,
    });

    const now = Date.now();
    step.externalDispatch = {
      principalId,
      botId: access.bot.id,
      requestId: receipt.requestId,
      conversationId: receipt.conversationId,
      threadId: receipt.threadId,
      chatId: chat.id,
      turnId,
      attempt: 1,
      outputKey,
      outputFields: structuredClone(outputFields),
      startedAt: now,
      lastEventId: null,
      lastReplyText: "",
      settled: false,
      settledEventId: null,
      settledRequestIds: [],
    };
    run.lineage = advanceLineage(run.lineage, { wfId: wf.id, actor: externalByRef(principalId) });
    appendAttributedMessage(this.ws, chat.id, {
      role: "user",
      text: promptText,
      meta: { workflowRunId: run.id, workflowNodeId: node.id, externalRequestId: receipt.requestId },
    });
    this.ensureExternalWatchers();
    return {
      waitingExternal: true,
      chatId: chat.id,
      summary: `Waiting for ${postGateAccess.principal.profile.name}…`,
      attribution: postGateAccess.attribution,
    };
  }

  hasExternalRuns() {
    return this.runs.some((r) =>
      Object.values(r?.steps ?? {}).some((s) => Boolean(s?.externalDispatch)),
    );
  }

  ensureExternalWatchers() {
    if (!this.ws.inbox?.enabled || this.ws.closing) return;
    if (!this._unsubInbox) {
      this._unsubInbox = this.ws.inbox.service.host.subscribe(() => this.recoverExternal());
    }
    if (!this._unsubPrincipals) {
      this._unsubPrincipals = this.ws.inbox.principals.onChange(() => this.recheckExternalAccess());
    }
  }

  scheduleExternalRecovery() {
    if (!this.ws.inbox?.enabled || !this.hasExternalRuns() || this.ws.closing) return;
    this.ensureExternalWatchers();
    if (!this._recoverTimer) {
      this._recoverTimer = setImmediate(() => {
        this._recoverTimer = null;
        if (!this.ws.closing) this.recoverExternal();
      });
    }
  }

  failExternalWorkflowStep(run, nodeId, reason) {
    const step = run.steps?.[nodeId];
    if (!step) return;
    const scrub = (s) => (typeof this.ws.secureInputs?.scrubRecent === "function" ? this.ws.secureInputs.scrubRecent(s) : s);
    const cleanErr = scrub(String(reason || "External agent step failed."));
    const now = Date.now();
    if (step.externalDispatch) step.externalDispatch.settled = true;
    step.status = "failed";
    step.finishedAt = now;
    step.error = cleanErr;
    run.status = "failed";
    run.error = `${step.label || nodeId}: ${cleanErr}`;
    run.finishedAt = now;
    this.ws.save();
    this.dequeueNextWaitingGithubDelivery(run);
  }

  /** Immediately cancels and fails any running external workflow step whose live grants disappeared. */
  recheckExternalAccess() {
    if (this._syncingExternal || this.ws.closing || !this.ws.inbox?.enabled) return;
    this._syncingExternal = true;
    try {
      for (const run of this.runs) {
        if (run.status !== "running") continue;
        const wf = this.all.find((w) => w.id === run.workflowId) ?? null;
        for (const [nodeId, step] of Object.entries(run.steps ?? {})) {
          const dispatch = step?.externalDispatch;
          if (!dispatch || dispatch.settled || step.status !== "running") continue;
          const access = checkExternalAccess(this.ws, {
            principalId: dispatch.principalId,
            botId: dispatch.botId,
            projectId: wf?.projectId ?? null,
            resource: { kind: "workflow", id: run.workflowId, actions: ["read", "run"] },
          });
          if (!access.ok) {
            cancelExternalWork(this.ws, dispatch);
            this.failExternalWorkflowStep(run, nodeId, "External agent access revoked: " + access.reason);
            break;
          }
        }
      }
    } finally {
      this._syncingExternal = false;
    }
  }

  /** Recovers and reconciles all in-flight external workflow steps from durable Inbox state. */
  recoverExternal() {
    if (this._syncingExternal || this.ws.closing || !this.ws.inbox?.enabled || !this.hasExternalRuns()) return;
    this._syncingExternal = true;
    try {
      const settledIds = new Set();
      for (const run of this.runs) {
        for (const step of Object.values(run.steps ?? {})) {
          const d = step?.externalDispatch;
          if (!d) continue;
          if (d.settled && d.requestId) settledIds.add(d.requestId);
          for (const prevId of d.settledRequestIds ?? []) settledIds.add(prevId);
        }
      }
      if (settledIds.size) ackSettledExternalRequests(this.ws, settledIds);

      let hasOpen = false;
      for (const run of [...this.runs]) {
        for (const [nodeId, step] of Object.entries(run.steps ?? {})) {
          const d = step?.externalDispatch;
          if (!d || d.settled) continue;
          this.syncExternalWorkflowStep(run, nodeId);
          if (!d.settled && run.status === "running") hasOpen = true;
        }
      }
      if (hasOpen) this.ensureExternalWatchers();
    } finally {
      this._syncingExternal = false;
    }
  }

  syncExternalWorkflowStep(run, nodeId) {
    const step = run.steps?.[nodeId];
    const dispatch = step?.externalDispatch;
    if (!dispatch || dispatch.settled) return;
    if (run.status !== "running" || step.status !== "running") {
      cancelExternalWork(this.ws, dispatch);
      dispatch.settled = true;
      this.ws.save();
      return;
    }

    const wf = this.all.find((w) => w.id === run.workflowId) ?? null;
    if (!wf) {
      cancelExternalWork(this.ws, dispatch);
      this.failExternalWorkflowStep(run, nodeId, "Workflow was deleted.");
      return;
    }

    const { pendingItems, events, revokedError } = collectExternalUpdates(this.ws, dispatch);
    // Recheck ALL live grants (directional + workflow.read/run + project.read) BEFORE applying any reply.
    const access = checkExternalAccess(this.ws, {
      principalId: dispatch.principalId,
      botId: dispatch.botId,
      projectId: wf.projectId ?? null,
      resource: { kind: "workflow", id: wf.id, actions: ["read", "run"] },
    });
    if (revokedError || !access.ok) {
      const reason = "External agent access revoked: " + (access.ok ? revokedError.message : access.reason);
      cancelExternalWork(this.ws, dispatch);
      this.failExternalWorkflowStep(run, nodeId, reason);
      ackExternalPending(this.ws, pendingItems);
      return;
    }
    if (!events.length) return;

    const scrub = (s) => {
      let out = typeof this.ws.scrubOutput === "function" ? this.ws.scrubOutput(s) : s;
      if (typeof this.ws.secureInputs?.scrubRecent === "function") out = this.ws.secureInputs.scrubRecent(out);
      return out;
    };

    let dirty = false;
    let terminalEvent = null;
    for (const event of events) {
      if (!event || (event.eventId && event.eventId === dispatch.lastEventId)) continue;
      if (event.sender?.kind === "external" && event.sender.id !== dispatch.principalId) continue;
      dispatch.lastEventId = event.eventId ?? dispatch.lastEventId;
      dirty = true;
      const rawText = event.message?.text ? stripLeadingMention(scrub(event.message.text), access.bot.name) : "";
      if (event.type === "progress" && rawText) {
        step.summary = rawText.slice(0, 240);
      } else if (event.type === "reply" && rawText) {
        dispatch.lastReplyText = rawText;
        appendAttributedMessage(this.ws, dispatch.chatId, {
          role: "assistant",
          text: rawText,
          from: access.attribution,
          meta: { workflowRunId: run.id, workflowNodeId: nodeId, externalRequestId: dispatch.requestId, externalEventId: event.eventId },
        });
      }
      if (isTerminalExternalState(event.state)) {
        terminalEvent = { event, text: rawText };
        break;
      }
    }

    if (!terminalEvent) {
      if (dirty) this.ws.save();
      ackExternalPending(this.ws, pendingItems);
      return;
    }

    const { event, text } = terminalEvent;
    const finalReply = text || dispatch.lastReplyText || "";
    if (text) {
      appendAttributedMessage(this.ws, dispatch.chatId, {
        role: "assistant",
        text,
        from: access.attribution,
        meta: { workflowRunId: run.id, workflowNodeId: nodeId, externalRequestId: dispatch.requestId, externalEventId: event.eventId },
      });
    }

    if (event.state !== "completed") {
      dispatch.settled = true;
      dispatch.settledEventId = event.eventId ?? null;
      this.failExternalWorkflowStep(run, nodeId, finalReply || `External agent ${access.principal.profile.name} ${event.state} this step.`);
      ackExternalPending(this.ws, pendingItems);
      return;
    }

    const outputFields = Array.isArray(dispatch.outputFields) ? dispatch.outputFields : [];
    const outputKey = isValidFieldName(dispatch.outputKey) ? dispatch.outputKey : "agent_reply";
    let outputs;
    let summary;

    if (!outputFields.length) {
      outputs = { [outputKey]: finalReply };
      summary = finalReply.slice(0, 240);
    } else {
      const parsed = extractJsonObject(finalReply);
      const check = validateStructuredFields(parsed, outputFields);
      if (!check.ok) {
        if ((dispatch.attempt ?? 1) < 2) {
          // One durable correction round in the same thread, with live grants already rechecked above.
          const correction = formatExternalPrompt(
            access.principal.profile.name,
            `Your previous response did not provide valid structured workflow fields (${check.error}). ` +
              `Reply starting with @${access.bot.name} followed ONLY by a valid JSON object containing: ${outputFields.map((f) => f.name).join(", ")}.`,
          );
          const attemptId = randomUUID().slice(0, 12);
          const prevRequestId = dispatch.requestId;
          try {
            const receipt = sendExternalWork(this.ws, {
              principalId: dispatch.principalId,
              botId: dispatch.botId,
              chatId: dispatch.chatId,
              turnId: dispatch.turnId,
              text: correction,
              idempotencyKey: `wf:${run.id}:${nodeId}:2:${attemptId}`,
              conversationId: dispatch.conversationId,
              threadId: dispatch.threadId,
            });
            step.externalDispatch = {
              ...dispatch,
              settledRequestIds: [...(dispatch.settledRequestIds ?? []), prevRequestId],
              requestId: receipt.requestId,
              attempt: 2,
              lastEventId: null,
              lastReplyText: "",
            };
            step.summary = `Requested structured output retry from ${access.principal.profile.name}…`;
            appendAttributedMessage(this.ws, dispatch.chatId, {
              role: "user",
              text: correction,
              meta: { workflowRunId: run.id, workflowNodeId: nodeId, externalRequestId: receipt.requestId },
            });
            this.ws.save();
            ackExternalPending(this.ws, pendingItems);
            return;
          } catch (retryErr) {
            dispatch.settled = true;
            dispatch.settledEventId = event.eventId ?? null;
            this.failExternalWorkflowStep(run, nodeId, retryErr?.message || `External step did not return valid output fields (${check.error}).`);
            ackExternalPending(this.ws, pendingItems);
            return;
          }
        }
        dispatch.settled = true;
        dispatch.settledEventId = event.eventId ?? null;
        this.failExternalWorkflowStep(run, nodeId, `External agent step did not return valid output fields (${check.error}).`);
        ackExternalPending(this.ws, pendingItems);
        return;
      }
      outputs = scrubWorkflowValue({ ...check.fields }, scrub);
      if (isValidFieldName(dispatch.outputKey) && outputs[dispatch.outputKey] === undefined) {
        outputs[dispatch.outputKey] = finalReply;
      }
      summary = scrub(JSON.stringify(outputs)).slice(0, 240);
    }

    dispatch.settled = true;
    dispatch.settledEventId = event.eventId ?? null;
    step.status = "completed";
    step.finishedAt = Date.now();
    step.summary = summary;
    step.outputs = outputs;
    step.attribution = access.attribution;
    step.chatId = dispatch.chatId;
    Object.assign(run.context, outputs);
    run.hasExternalInput = true;
    this.ws.save();
    ackExternalPending(this.ws, pendingItems);
    this.launchExecution(run.id);
  }

  /** Runs a one-shot LLM model step with NO tools and optional structured JSON output fields. */
  async executeModelNode(wf, run, node) {
    const reader = (["github", "webhook", "channel", "geofence"].includes(run.triggerKind) && !run.manual) || run.hasExternalInput === true ? "model" : "person";
    const stepPrompt = resolveTemplate(node.config?.prompt || "", run.context, { reader });
    if (!stepPrompt.trim()) throw new Error("Model step prompt is empty.");
    const prompt = frameExternalPrompt(stepPrompt, run);
    const outputFields = Array.isArray(node.config?.outputFields)
      ? node.config.outputFields.filter((f) => f && isValidFieldName(f.name))
      : [];
    const outputKey = isValidFieldName(node.config?.outputKey) ? node.config.outputKey : "model_reply";

    const schemaInstruction = outputFields.length
      ? `\n\nRespond ONLY with a valid JSON object (no markdown fences, no extra prose) matching these fields:\n` +
        outputFields
          .map((f) => `- "${f.name}": ${f.type || "string"}${f.choices?.length ? ` (one of: ${f.choices.join(", ")})` : ""}${f.description ? ` — ${f.description}` : ""}`)
          .join("\n")
      : "";

    const invoke = async (userPrompt) => {
      if (this.modelRunner) {
        return String(await this.modelRunner({ prompt: userPrompt, model: node.config?.model, node, workflow: wf, run }) ?? "");
      }
      return await this.runOneShotModel(userPrompt, node.config?.model, run);
    };

    let rawText = await invoke(prompt + schemaInstruction);

    if (!outputFields.length) {
      return {
        summary: rawText.slice(0, 240),
        outputs: { [outputKey]: rawText },
      };
    }

    let check = validateStructuredFields(extractJsonObject(rawText), outputFields);
    if (!check.ok) {
      rawText = await invoke(
        `${prompt}${schemaInstruction}\n\nYour previous reply was invalid (${check.error}). Reply ONLY with a strict JSON object.`,
      );
      check = validateStructuredFields(extractJsonObject(rawText), outputFields);
      if (!check.ok) {
        throw new Error(`Model step did not return valid JSON fields (${check.error}).`);
      }
    }

    const outputs = { ...check.fields };
    if (isValidFieldName(node.config?.outputKey) && outputs[node.config.outputKey] === undefined) {
      outputs[node.config.outputKey] = rawText;
    }
    return { summary: JSON.stringify(check.fields).slice(0, 240), outputs };
  }

  /** Resolves a workflow step model override (string ID, `provider/id`, or selection object) into a provider selection object. */
  async resolveModelSelection(requestedModel) {
    return resolveWorkflowModelSelection(this.ws, requestedModel);
  }

  /** One-shot disposable model session (same pattern as desktop/summaries.mjs), zero tools. */
  async runOneShotModel(prompt, requestedModel, run) {
    return this.ws.agentWork.auxiliary(() => {
      if (run.status !== "running") throw new Error("The workflow run stopped.");
      return this.modelReply(prompt, requestedModel);
    });
  }

  async modelReply(prompt, requestedModel) {
    const ws = this.ws;
    const choice = await resolveWorkflowModelSelection(ws, requestedModel);
    if (!choice?.model) throw new Error("No model configured for this Model step.");
    return automationReply(ws, choice, {
      prompt,
      instructions: "You are a concise, precise step inside an automated workflow. Follow the prompt exactly and return only the requested output.",
    });
  }

  /** Executes an Output step (chat / feed / idea / goal / notification / github) with resolved `{{field}}` templates. */
  async executeOutputNode(wf, run, node) {
    const cfg = node.config ?? {};
    const dest = OUTPUT_DESTINATIONS.includes(cfg.destination) ? cfg.destination : "chat";

    if (dest === "task") return this.executeTaskOutput(wf, run, node);

    if (dest === "github") {
      const invokeModel = async (choicePrompt) => {
        const framed = frameExternalPrompt(choicePrompt, run);
        if (this.modelRunner) {
          return String(await this.modelRunner({ prompt: framed, model: cfg.model, node, workflow: wf, run }) ?? "");
        }
        return await this.runOneShotModel(framed, cfg.model, run);
      };
      return await executeGithubOutputNode({
        wf,
        run,
        node,
        client: this.githubOutputClient,
        actionStore: this.githubActionStore,
        runModel: invokeModel,
        pass: Number(run.retryPass ?? 0) || 0,
        allowUncertainRetry: run.allowUncertainRetry === true,
      });
    }

    const text = resolveTemplate(cfg.template || "", run.context).trim();
    const title = resolveTemplate(cfg.title || wf.name, run.context).trim() || wf.name;
    const hasCard = dest === "chat" && cfg.card && typeof cfg.card === "object" && !Array.isArray(cfg.card);
    const hasA2ui = dest === "chat" && cfg.a2ui !== undefined && cfg.a2ui !== null && (typeof cfg.a2ui !== "string" || cfg.a2ui.trim().length > 0);
    if (!hasCard && !hasA2ui && !text) throw new Error("Output message resolved to empty text.");

    if (dest === "chat") {
      const bot = this.resolveBotForNode(node);
      let target = cfg.chatId ? this.ws.state.chats.find((c) => c.id === cfg.chatId) : null;
      if (!target) {
        target =
          this.ws.state.chats.find((c) => c.botId === bot.id && c.main && !c.createdBy) ??
          this.ws.state.chats.find((c) => c.botId === bot.id && !c.archived && !c.panelId && !c.workflowId && !c.schedules?.some((s) => s.routine));
      }
      if (!target) {
        const id = this.ws.createChat(bot.id, wf.name);
        target = this.ws.state.chats.find((c) => c.id === id);
      }
      const now = Date.now();
      let actionCard;
      let a2uiSurfaces;
      let finalText = text;
      let textFromCards = false;
      if (hasCard) {
        const built = resolveOutputCard(cfg.card, run.context, title, text, this.ws);
        actionCard = built.actionCard;
        finalText = text || built.fallbackText;
      }
      if (hasA2ui) {
        const built = resolveOutputA2ui(cfg.a2ui, run.context, wf, run, bot, target, this.ws);
        if (built.surfaces.length) a2uiSurfaces = built.surfaces;
        if (!finalText && a2uiSurfaces) textFromCards = true;
        finalText = finalText || built.fallbackText || title;
        if (!a2uiSurfaces && !actionCard && !text && (built.updatedIds.length || built.deletedIds.length)) {
          this.ws.save();
          return { chatId: target.id, summary: `Updated A2UI surface in ${target.title || bot.name}` };
        }
      }
      target.messages.push({
        role: "assistant",
        text: finalText,
        time: now,
        fromWorkflow: { workflowId: wf.id, workflowName: wf.name, runId: run.id },
        ...(actionCard ? { actionCard } : {}),
        ...(a2uiSurfaces ? { a2uiSurfaces } : {}),
        // The text only repeats the card (it's there for notifications, search and older apps): the chat shows just the card.
        ...(textFromCards ? { textFromCards: true } : {}),
      });
      target.time = now;
      target.unread = true;
      (target.posted ??= []).push({ from: wf.name, text: finalText, time: now });
      if (target.posted.length > 10) target.posted.splice(0, target.posted.length - 10);
      this.ws.save();
      this.ws.events?.emit("chat.posted", { chat: target, bot, from: wf.name, text: finalText });
      return { chatId: target.id, summary: `Posted to ${target.title || bot.name}` };
    }

    if (dest === "feed" || dest === "idea" || dest === "goal") {
      const bot = this.resolveBotForNode(node);
      const lines = text.split("\n");
      const firstNonEmpty = lines.findIndex((l) => l.trim());
      const derivedTitle = firstNonEmpty >= 0 ? lines[firstNonEmpty].replace(/^[#>*\-\s`]+/, "").trim().slice(0, 120) : title;
      const derivedBody = firstNonEmpty >= 0 ? lines.slice(firstNonEmpty + 1).join("\n").trim() : text;
      const item = this.ws.board.post(bot.id, {
        kind: dest,
        title: (cfg.title ? title : derivedTitle || title).slice(0, 120),
        body: cfg.title ? text : derivedBody || text,
        ...(dest === "goal" && GOAL_CATEGORIES.includes(cfg.category) ? { category: cfg.category } : {}),
      });
      return { summary: `Posted to Today ${dest} (${item.title})` };
    }

    if (dest === "notification") {
      this.ws.events?.emit("workflow.notify", {
        workflow: sanitizeWorkflow(wf),
        run,
        node,
        title,
        body: text,
      });
      const channels = Array.isArray(cfg.channels) ? cfg.channels : [];
      if (!channels.length || !this.ws.channels?.notifyWorkflowStep) return { summary: `Sent notification: ${title}` };
      const results = await this.ws.channels.notifyWorkflowStep({ targets: channels, title, body: text, runId: run.id });
      const sent = results.filter((r) => r.ok).length;
      const failed = results.filter((r) => !r.ok);
      // A send that fails is in the run's step and the channel audit log; it never fails the workflow.
      return {
        summary: `Sent notification: ${title}` + ` (channels: ${sent}/${results.length} sent` + (failed.length ? `; ${failed.map((r) => r.reason).join(", ")}` : "") + ")",
        channelNotifications: results,
      };
    }

    throw new Error(`Unknown output destination "${dest}".`);
  }

  /**
   * A Task output step ("task-pipelines-v1"): create a task, move one (to a lane, or to a stage of its pipeline),
   * change its roles, or add a working note to it. Templates resolve against the run. A workflow scoped to a project
   * acts only on that project's tasks and makes its tasks there. What the step makes is Botkins' own work, recorded as
   * the workflow's: `createdBy` is "workflow:<id>".
   */
  executeTaskOutput(wf, run, node) {
    const cfg = node.config ?? {};
    const action = WORKFLOW_TASK_ACTIONS.includes(cfg.action) ? cfg.action : "create";
    const r = (value, max = 4000) => (typeof value === "string" ? resolveTemplate(value, run.context).trim().slice(0, max) : "");
    const tasks = this.ws.tasks;
    const actor = (value) => {
      if (value === undefined) return undefined;
      if (value === null || value === "") return null;
      const raw = typeof value === "string" ? r(value, 200) : value;
      if (typeof raw === "string") {
        if (raw.toLowerCase().startsWith("external:")) {
          return findExternalPrincipalByRef(this.ws, raw, { allowName: false });
        }
        const bot = (this.ws.state.bots ?? []).find((b) => b.id === raw || b.name.toLowerCase() === raw.toLowerCase());
        if (bot) return { kind: "bot", id: bot.id };
        if (raw === "owner" || raw === "person") return { kind: "person", id: "owner" };
        const person = tasks.people().find((p) => p.id === raw || p.name.toLowerCase() === raw.toLowerCase());
        if (person) return { kind: "person", id: person.id };
        const ext = findExternalPrincipalByRef(this.ws, raw, { allowName: raw.startsWith("@") });
        if (ext) return ext;
        throw new Error(`No bot, person, or external agent is called “${raw}”.`);
      }
      return normalizeActor(raw, { strict: true, label: "actor" });
    };
    const target = () => {
      const id = r(cfg.taskId, 200);
      const task = tasks.get(id);
      if (wf.projectId && task.projectId !== wf.projectId) throw new Error("This workflow acts only on its project's tasks.");
      return task;
    };
    if (action === "create") {
      const cycle = checkWorkflowOutputTaskCycle(run, null, "create");
      if (!cycle.ok) throw new Error(cycle.reason);
      const projectId = wf.projectId ?? (r(cfg.projectId, 200) || undefined);
      const parent = r(cfg.parentId, 200) || undefined;
      const status = cfg.status === "ready" ? "ready" : "later";
      const reviewers = Array.isArray(cfg.reviewers) ? normalizeActorList(cfg.reviewers.map(actor).filter(Boolean)) : undefined;
      const assignee = actor(cfg.assignee);
      const nextLineage = advanceLineage(run.lineage, {
        wfId: wf.id,
        ...(assignee?.kind === "external" && { actor: externalByRef(assignee.id) }),
      });
      const id = tasks.save(
        {
          title: r(cfg.title, 160) || wf.name,
          body: r(cfg.template, 100_000),
          ...(assignee && { assignee, botId: assignee.kind === "bot" ? assignee.id : null }),
          ...(cfg.orchestrator !== undefined && { orchestrator: actor(cfg.orchestrator) }),
          ...(reviewers && { reviewers }),
          priority: ["low", "normal", "high", "urgent"].includes(cfg.priority) ? cfg.priority : "normal",
          status,
          ...(projectId && { projectId }),
          ...(parent && { parentId: parent }),
          ...(cfg.pipelineId !== undefined && { pipelineId: cfg.pipelineId || null }),
          externalLineage: nextLineage,
        },
        "workflow:" + wf.id,
      );
      return { outputs: { taskId: id }, summary: `Created task ${tasks.get(id).title}` };
    }
    const task = target();
    if (action === "move") {
      const status = r(cfg.status, 20);
      const cycle = checkWorkflowOutputTaskCycle(run, task.id, status === "done" || status === "archived" ? "terminal" : "move");
      if (!cycle.ok) throw new Error(cycle.reason);
      const nextLineage = advanceLineage(run.lineage, { wfId: wf.id, taskId: task.id });
      if (cfg.stageId && this.ws.pipelines?.pipelineOf(task)) {
        task.externalLineage = nextLineage;
        this.ws.pipelines.moveTo(task.id, r(cfg.stageId, 80), { by: "system", note: r(cfg.note, 4000) });
        return { outputs: { taskId: task.id }, summary: `Moved ${task.title} to ${this.ws.pipelines.stageName(task) ?? "Done"}` };
      }
      tasks.move(task.id, status, { by: "system", note: r(cfg.note, 4000), externalLineage: nextLineage });
      return { outputs: { taskId: task.id }, summary: `Moved ${task.title} to ${status}` };
    }
    if (action === "assign") {
      const cycle = checkWorkflowOutputTaskCycle(run, task.id, "assign");
      if (!cycle.ok) throw new Error(cycle.reason);
      const patch = {};
      if (cfg.assignee !== undefined) patch.assignee = actor(cfg.assignee);
      if (cfg.orchestrator !== undefined) patch.orchestrator = actor(cfg.orchestrator);
      if (Array.isArray(cfg.reviewers)) patch.reviewers = normalizeActorList(cfg.reviewers.map(actor).filter(Boolean));
      if (cfg.verifier !== undefined) patch.verifier = actor(cfg.verifier);
      if (task.status === "working" && !tasks.isStoppedIdle(task) && patch.assignee !== undefined) {
        const cur = task.assignee ?? (task.botId ? { kind: "bot", id: task.botId } : null);
        const changed = (cur?.kind ?? null) !== (patch.assignee?.kind ?? null) || (cur?.id ?? null) !== (patch.assignee?.id ?? null);
        if (changed) throw new Error("That task is running. Assign it when it stops.");
      }
      const nextLineage = advanceLineage(run.lineage, {
        wfId: wf.id,
        taskId: task.id,
        ...(patch.assignee?.kind === "external" && { actor: externalByRef(patch.assignee.id) }),
      });
      tasks.save({ id: task.id, title: task.title, body: task.body, priority: task.priority, ...patch, externalLineage: nextLineage }, "system");
      return { outputs: { taskId: task.id }, summary: `Changed the roles of ${task.title}` };
    }
    // note
    const text = r(cfg.template, 600);
    if (!text) throw new Error("The note's text resolved to nothing.");
    const kind = ["finding", "decision", "blocker", "handoff"].includes(cfg.noteKind) ? cfg.noteKind : "finding";
    const bot = this.resolveBotForNode(node);
    const project = task.projectId ? (this.ws.state.projects ?? []).find((p) => p.id === task.projectId) ?? null : null;
    if (!this.ws.notes) throw new Error("Working notes aren't available.");
    const { note } = this.ws.notes.add({ kind, text }, { bot, chat: null, run: { workflowRunId: run.id }, task, project });
    return { outputs: { taskId: task.id, noteId: note?.id ?? "" }, summary: `Added a ${kind} note to ${task.title}` };
  }

  extractTurnReply(chat, run) {
    if (!chat?.messages?.length) return "";
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      const m = chat.messages[i];
      if (m.role === "assistant" && (!m.runId || m.runId === run.id) && typeof m.text === "string" && m.text.trim()) {
        return m.text.trim();
      }
    }
    return "";
  }

  /** Bot tools for building, editing, pausing, resuming, and running workflows live. */
  tools(bot, chat, run, task, { catalog = false } = {}) {
    const wf = this;
    const tools = [];

    // When this turn IS a workflow agent step with declared output fields, expose `workflow_answer`.
    if (catalog || (run?.workflowRunId && run?.workflowNodeId)) {
      const workflow = catalog ? null : this.all.find((w) => w.id === this.runs.find((r) => r.id === run.workflowRunId)?.workflowId);
      const stepNode = workflow?.nodes.find((n) => n.id === run.workflowNodeId);
      const declared = Array.isArray(stepNode?.config?.outputFields) ? stepNode.config.outputFields : [];
      if (catalog || declared.length) {
        tools.push(
          defineTool("workflow_answer", {
            family: "workflows",
            description:
              "Submit the structured output fields for the current workflow step. Call once when you have the required fields.",
            parameters: {
              type: "object",
              properties: {
                fields: {
                  type: "object",
                  description: "Object mapping each required output field name to its value.",
                },
              },
              required: ["fields"],
            },
            handler: async ({ fields }) => {
              const activeWaiter = wf.waitingTurns.get(run.id);
              const check = validateStructuredFields(fields, declared);
              if (!check.ok) return { error: check.error };
              if (activeWaiter) activeWaiter.structuredAnswer = check.fields;
              return { saved: true, fields: check.fields };
            },
          }),
        );
      }
    }

    // Panel refreshes and helper chats don't manage workflows.
    if (run?.panelId || chat?.helper) return tools;

    const record = (name, fn) => async (args) => {
      if (name !== "workflow_list" && name !== "workflow_get" && (agentOriginOf(task) || agentOriginOf(run))) {
        throw new Error("External agents cannot modify or trigger workflows directly.");
      }
      if (task?.stopped || wf.ws.closing) throw new Error("This turn is no longer active");
      return await fn(args);
    };

    /**
     * A bot's change to credentialed steps: fill in each credential's real name and source, show the owner
     * a card, and return the review key on a yes. Throws in a turn nobody attends, or when a person other
     * than the owner is in the chat. Same guard as a routine's script (desktop/routines.mjs approveScript).
     */
    const approveCredentials = async (before, after, { verb }) => {
      const changes = credentialChanges(before, after);
      if (!changes.length) return null;
      if (run?.scheduleId != null || run?.taskId || run?.panelId || run?.workflowRunId || chat?.helper) {
        throw new Error("Credentials on a workflow step can only be added or changed with the person there. Ask them in a chat.");
      }
      const people = typeof wf.ws.turnPeople === "function" ? wf.ws.turnPeople(chat, task).people : ["owner"];
      const invited = typeof wf.ws.chatPeople === "function" ? wf.ws.chatPeople(chat.id).invited : [];
      if (people.some((person) => person !== "owner") || invited.length) {
        throw new Error("Only the computer's owner can attach credentials to a workflow step, in a chat with nobody else in it.");
      }
      if (!wf.ws.interactions?.request) throw new Error("Approvals are unavailable here.");
      const store = wf.ws.secureInputs?.getCredentials?.();
      for (const change of changes) {
        const kept = new Map(cleanWorkflowCredentials(change.before?.config?.credentials).map((c) => [c.id, c]));
        const named = [];
        for (const cred of change.after.config.credentials) {
          if (kept.has(cred.id) && cred.name !== cred.id) {
            named.push(cred);
            continue;
          }
          if (!store) throw new Error("Saved credentials are not ready yet.");
          let entry = null;
          try {
            entry = typeof store.resolveEntry === "function" ? await store.resolveEntry(cred.id) : store.list().find((item) => item.id === cred.id);
          } catch (err) {
            throw new Error(`Could not read credential "${cred.id}": ${err?.message || err}`);
          }
          if (!entry) throw new Error(`No saved credential has the id "${cred.id}". Call find_saved_credentials and pass an id it returns.`);
          named.push({
            ...cred,
            name: String(entry.name || cred.id).slice(0, 120),
            source: String(entry.source || "vault").slice(0, 40),
            ...(entry.kind ? { kind: String(entry.kind).slice(0, 40) } : {}),
          });
        }
        change.after.config.credentials = named;
      }
      const key = credentialReviewKey(before, after, changes);
      const decision = await approval(wf.ws, chat, task, {
        botId: bot.id,
        kind: "permission",
        // The step's whole prompt is in the detail: it is read in the app, never answered from a notification.
        review: true,
        title: `${verb} credentials on the workflow "${shownText(after.name)}"?`,
        detail: credentialCardDetail(wf.ws, before, after, changes),
      });
      if (task?.stopped || task?.ended || wf.ws.closing || (wf.ws.active && !turnLive(wf.ws, chat, task))) throw new Error("This turn has ended.");
      if (decision?.action !== "approve") {
        throw new Error("The owner declined the credentials on this workflow. Nothing was saved.");
      }
      return key;
    };

    const nodeSchemaFull = {
      type: "object",
      properties: {
        id: { type: "string", description: "Short unique node ID (e.g. 't1', 'agent1', 'cond1', 'out1')." },
        kind: { type: "string", enum: NODE_KINDS },
        triggerKind: { type: "string", enum: TRIGGER_KINDS, description: "Required when kind is 'trigger'." },
        label: { type: "string" },
        position: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" } },
        },
        config: {
          type: "object",
          description:
            "Step config. Trigger(task): {event,toStatus,fromStatus,botName,taskId,titleContains}. Trigger(schedule): {cadence,time,days,cron,timezone}. Trigger(manual): {inputs}. Trigger(routine): {routineChatId,routineName,botId,onlyOnStatus}. Trigger(chat): {chatId,botId,mentionOnly,textContains}. Trigger(webhook): {authMode?:'standard'|'none'|'legacy',secret?,fields?:[{name,path?,type?}]}. Trigger(github): {repos,repo?,events,labels?,notBot?,firstTime?,titleContains?,baseBranch?,mentionHandles?,mentionHandle?,branch?,author?,pollMinutes?}. Events: issue.opened, issue.closed, issue.labeled, pr.opened, pr.updated, pr.reviewRequested, pr.reviewSubmitted, pr.checksFailed, pr.merged, comment, mention, assigned (legacy names migrated automatically). Trigger(channel): {channel,connection,conversation,sender,isDirect,mentionsBot,textContains}. Agent: {botName,botId,prompt,outputKey,outputFields,quiet?,gate?,credentials?,allowExternalCredentials?} (gate:{question?} = before the turn, the computer's Decision model may skip the step when it is sure the inputs need nothing; quiet:true = a finished turn sends no notification and leaves no unread mark; a failed turn still notifies; credentials:[{id,destinations}] with ids from find_saved_credentials and destinations as hosts like 'api.example.com' or https:// path prefixes; the owner approves a card before it is saved). Model: {model,prompt,outputKey,outputFields}. Condition: {expression,match,rules}. Approval: {message,noteField}. Output: {destination,chatId,botName,title,template,category,card,a2ui,action,repository,sameRepository,item,sameItem,body,labels,labelsFrom,assignees,reviewers,person,stateReason}. Destination 'github' supports actions: comment, label.add, label.remove, assign, review.request, review.approve, review.changes, close, reopen, issue.create. Optional card (chat destination only, {{field}} templates): {title,subtitle?,needsYou?,body?,fields?,link?,blocks?,dispatch?}. Optional a2ui (chat destination only, {{field}} templates in strings): array of A2UI v1.0 messages or {messages:[...],onAction?:'bot'|'resume'|'trigger',targetWorkflowId?,dispatch?}.",
        },
      },
      required: ["id", "kind"],
    };

    const nodeSchemaCompact = {
      type: "object",
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: NODE_KINDS },
        triggerKind: { type: "string", enum: TRIGGER_KINDS },
        label: { type: "string" },
        position: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" } },
        },
        config: {
          type: "object",
          description: "Kind-specific step config (call tool_get for full per-kind config fields and trigger variables).",
        },
      },
      required: ["id", "kind"],
    };

    const edgeSchema = {
      type: "object",
      properties: {
        id: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        branch: { type: "string", description: "'default', 'yes', 'no', 'approved', or 'rejected'." },
      },
      required: ["from", "to"],
    };

    const WORKFLOW_CREDENTIALS_DESC =
      "Saved credentials on an Agent step: call find_saved_credentials, then set the step's config.credentials to [{ id, destinations }] where destinations lists the hosts (\"api.example.com\") or https:// path prefixes the step may send that credential to (at least one; no wildcards, no subdomains unless listed). " +
      "Botkins shows the owner an approval card (workflow, step, bot, whole prompt, triggers, each credential by name and source) and saves only on approve; on a no, nothing is saved and you get an error to pass on. " +
      "Only in a chat with the owner alone, never in a routine, task or workflow turn. External triggers (github, webhook, channel) also need allowExternalCredentials: true. " +
      "On workflow_update, leave credentials out to keep them as they are; changing a credentialed step's prompt, bot, the triggers or the steps that feed it asks the owner again; credentials: [] removes them with no card. " +
      "During a run, use_credential (HTTPS requests, and page fills in a browser with the Botkins extension, which checks the page and its form targets against the list) refuses any destination not on the step's list.";
    const WORKFLOW_CREATE_FULL_DESC =
      "Create an event-based Workflow graph and show it live on the Routines › Workflows canvas. Rejects invalid graphs or broken/ambiguous {{field}} references; trigger fields are fixed per trigger kind (task: id,title,bot,from,to,result,problem,priority; schedule: local_date,local_time,weekday,run_time,timezone; manual: run_time,triggered_by; routine: routine_id,routine_name,bot,status,result,run_id,finished_at; chat: chat_id,chat_title,bot,sender,text,time; webhook: body,payload,method,received_at,webhook_id,event_type; github: event,repository,number,pull_request,title,body,url,state,author,sender,author_association,labels,added_label,assignees,base_branch,head_branch,head_sha,merged,review_state,review_body,comment_body,comment_url,check_conclusion,mention; channel: channel,connection,conversation,sender,text,isDirect,mentionsBot). " +
      "Prefer native triggers to polling; gate the agent behind a condition on 'yes'. For external data, a script-only routine feeds a routine trigger (onlyOnStatus: 'done', condition result exists). " +
      WORKFLOW_CREDENTIALS_DESC;
    const WORKFLOW_CREATE_EXAMPLES = [
      {
        name: "Write a brief on the first day of the month",
        enabled: false,
        nodes: [
          { id: "clock", kind: "trigger", triggerKind: "schedule", config: { cadence: "daily", time: "09:00" } },
          { id: "first", kind: "condition", config: { rules: [{ field: "local_date", op: "ends_with", value: "-01" }] } },
          { id: "brief", kind: "agent", config: { botId: bot?.id ?? "bot-id", prompt: "Write a brief for the month before {{local_date}}." } },
        ],
        edges: [{ from: "clock", to: "first", branch: "default" }, { from: "first", to: "brief", branch: "yes" }],
      },
      {
        name: "Triage new GitHub issues",
        nodes: [
          { id: "t1", kind: "trigger", triggerKind: "github", config: { repos: ["owner/repo"], events: ["issue.opened"] } },
          { id: "a1", kind: "agent", config: { botName: "Glory", prompt: "Summarize issue #{{number}}: {{title}}", outputKey: "summary" } },
          { id: "o1", kind: "output", config: { destination: "chat", botName: "Glory", template: "{{summary}}" } },
        ],
        edges: [
          { from: "t1", to: "a1", branch: "default" },
          { from: "a1", to: "o1", branch: "default" },
        ],
      },
    ];

    tools.push(
      defineTool("workflow_list", {
        family: "workflows",
        description:
          "List all event-based Workflows with their paused/active state, trigger kinds, step counts, and latest run status.",
        parameters: { type: "object", properties: {} },
        handler: record("workflow_list", async () =>
          wf.all
            .filter((w) => turnGrants(wf.ws, chat, task).workflow(w) && checkExternalReadTool(wf.ws, run, task, "workflow.read", w.id, w.projectId ?? null))
            .map((w) => {
              const latest = wf.runs.find((r) => r.workflowId === w.id);
              return {
                id: w.id,
                name: w.name,
                description: w.description,
                enabled: w.enabled,
                triggers: w.nodes.filter((n) => n.kind === "trigger").map((n) => ({ id: n.id, kind: n.triggerKind, label: n.label })),
                stepCount: w.nodes.length,
                latestRun: latest ? { id: latest.id, status: latest.status, startedAt: latest.startedAt, error: latest.error } : null,
              };
            }),
        ),
      }),
      defineTool("workflow_get", {
        family: "workflows",
        description: "Inspect one workflow's nodes, edges, available fields per step, and recent runs.",
        parameters: {
          type: "object",
          properties: { id: { type: "string", description: "Workflow ID from workflow_list." } },
          required: ["id"],
        },
        handler: record("workflow_get", async ({ id }) => {
          const item = wf.get(id);
          if (!turnGrants(wf.ws, chat, task).workflow(item) || !checkExternalReadTool(wf.ws, run, task, "workflow.read", item.id, item.projectId ?? null)) {
            throw new Error("Choose a workflow available to your role.");
          }
          return {
            workflow: run?.inbox ? { id: item.id, name: item.name, enabled: item.enabled, nodes: item.nodes.map(({ id, kind, label }) => ({ id, kind, label })) } : sanitizeWorkflow(item),
            fields: analyzeWorkflowFields(item),
            runs: run?.inbox ? wf.listRuns(id, 10).map(({ id, status, startedAt }) => ({ id, status, startedAt })) : wf.listRuns(id, 10),
          };
        }),
      }),
      defineTool("workflow_create", {
        family: "workflows",
        shortDescription: "Create an event-based Workflow graph on the Routines › Workflows canvas.",
        description:
          "Create an event-based Workflow graph on the Routines › Workflows canvas. Rejects broken {{field}} references. GitHub trigger fields include event, repository, number, author, author_association, labels, base_branch, head_branch, review_state, check_conclusion, mention. " +
          "Agent credentials: config.credentials [{id, destinations}] after find_saved_credentials; owner approves. Not polling: condition, agent on yes.",
        fullDescription: WORKFLOW_CREATE_FULL_DESC,
        parameters: {
          type: "object",
          properties: {
            name: { type: "string" },
            description: { type: "string" },
            enabled: { type: "boolean", description: "Defaults to true." },
            nodes: { type: "array", items: nodeSchemaCompact },
            edges: { type: "array", items: edgeSchema },
          },
          required: ["name", "nodes", "edges"],
        },
        fullParameters: {
          type: "object",
          properties: {
            name: { type: "string" },
            description: { type: "string" },
            enabled: { type: "boolean", description: "Set false to create paused. Defaults to true." },
            nodes: { type: "array", items: nodeSchemaFull },
            edges: { type: "array", items: edgeSchema },
          },
          required: ["name", "nodes", "edges"],
        },
        inputExamples: WORKFLOW_CREATE_EXAMPLES,
        handler: record("workflow_create", async (args) => {
          const prepared = wf.prepareCreate(args, { strictFields: true, by: "bot" });
          const approved = await approveCredentials(null, prepared.wf, { verb: "Attach" });
          return wf.create(args, { strictFields: true, by: "bot", approved, prepared });
        }),
      }),
      defineTool("workflow_update", {
        family: "workflows",
        shortDescription: "Update an existing workflow's name, nodes, edges, or enabled state.",
        description:
          "Update an existing workflow's name, description, nodes, edges, or enabled state; updates the open canvas live and rejects broken {{field}} references. " +
          "Leave an Agent step's credentials out to keep them; new credentials, or a change to a credentialed step's prompt, bot, triggers or upstream steps, need the owner's approval card; credentials: [] removes them.",
        fullDescription:
          "Update an existing workflow's name, description, nodes, edges, or enabled state; updates the open canvas live and rejects broken or ambiguous {{field}} references. " +
          WORKFLOW_CREATE_FULL_DESC,
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Workflow ID from workflow_list." },
            name: { type: "string" },
            description: { type: "string" },
            enabled: { type: "boolean" },
            nodes: { type: "array", items: nodeSchemaCompact },
            edges: { type: "array", items: edgeSchema },
          },
          required: ["id"],
        },
        fullParameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Workflow ID from workflow_list." },
            name: { type: "string" },
            description: { type: "string" },
            enabled: { type: "boolean" },
            nodes: { type: "array", items: nodeSchemaFull },
            edges: { type: "array", items: edgeSchema },
          },
          required: ["id"],
        },
        inputExamples: [{ id: "wf_123", enabled: false }],
        handler: record("workflow_update", async ({ id, ...patch }) => {
          const prepared = wf.prepareUpdate(id, patch, { strictFields: true, by: "bot" });
          const approved = await approveCredentials(prepared.wf, prepared.candidate, { verb: "Change" });
          return wf.update(id, patch, { strictFields: true, by: "bot", approved, prepared });
        }),
      }),
      defineTool("workflow_run", {
        family: "workflows",
        description:
          "Start a manual run of a workflow immediately (works even when the workflow is paused) and return the new run ID.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Workflow ID from workflow_list." },
            inputs: { type: "object", description: "Optional input fields for the manual trigger." },
          },
          required: ["id"],
        },
        handler: record("workflow_run", async ({ id, inputs }) => {
          const created = wf.runManual(id, { inputs, triggeredBy: bot?.name || "bot" });
          return { runId: created.id, status: created.status };
        }),
      }),
      defineTool("workflow_pause", {
        family: "workflows",
        description:
          "Pause a workflow so event and schedule triggers stop firing (manual runs still work; missed schedule runs are skipped on resume).",
        parameters: {
          type: "object",
          properties: { id: { type: "string", description: "Workflow ID from workflow_list." } },
          required: ["id"],
        },
        handler: record("workflow_pause", async ({ id }) => {
          const res = wf.pause(id);
          return { id: res.id, name: res.name, enabled: res.enabled };
        }),
      }),
      defineTool("workflow_resume", {
        family: "workflows",
        description: "Resume a paused workflow so event and schedule triggers fire again (missed schedule occurrences during pause are skipped).",
        parameters: {
          type: "object",
          properties: { id: { type: "string", description: "Workflow ID from workflow_list." } },
          required: ["id"],
        },
        handler: record("workflow_resume", async ({ id }) => {
          const res = wf.resume(id);
          return { id: res.id, name: res.name, enabled: res.enabled };
        }),
      }),
      defineTool("workflow_delete", {
        family: "workflows",
        description: "Delete a workflow permanently when the person asks.",
        parameters: {
          type: "object",
          properties: { id: { type: "string", description: "Workflow ID from workflow_list." } },
          required: ["id"],
        },
        handler: record("workflow_delete", async ({ id }) => {
          wf.remove(id);
          return { deleted: true, id };
        }),
      }),
    );

    return tools;
  }
}
