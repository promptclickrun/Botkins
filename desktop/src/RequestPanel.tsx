import { useId, useState } from "react";
import { DecisionCode, DecisionPages, RequestDetails } from "./DecisionPages";
import { FrostCard } from "./FrostSheet";
import A2uiSurface from "./A2uiSurface";
import { groupSurface, requestSurface, type Group } from "./shared/interactionGroup";
import { requestThread, type RequestWorker } from "./shared/childWork";
import { statusSurface } from "./shared/statusSurface";
import { decisionText } from "./pluginStarts";
import { DETACHED_LINE } from "./keep";
import type { AgentRequest, FormField, SavedCredential, SecureFieldKind } from "./types";
import {
  CredentialChoice,
  StructuredCredentialBar,
  credentialOptionLabel,
  detectSecurePreset,
  inferStructuredField,
  isSecretField,
  looksSecret,
  useSavedCredentials,
  type Picked,
} from "./CredentialPicker";

function secureInputAttrs(kind: SecureFieldKind): {
  type: "password" | "text" | "date";
  inputMode?: "numeric";
  autoComplete: string;
} {
  switch (kind) {
    case "password":
      return { type: "password", autoComplete: "current-password" };
    case "code":
      return { type: "password", inputMode: "numeric", autoComplete: "one-time-code" };
    case "card-number":
      return { type: "password", inputMode: "numeric", autoComplete: "off" };
    case "card-cvv":
      return { type: "password", inputMode: "numeric", autoComplete: "off" };
    case "card-expiry":
      return { type: "text", inputMode: "numeric", autoComplete: "off" };
    case "card-holder":
      return { type: "text", autoComplete: "off" };
    case "id-number":
      return { type: "password", autoComplete: "off" };
    case "date":
      return { type: "date", autoComplete: "off" };
    case "text":
      return { type: "text", autoComplete: "off" };
    default:
      return { type: "password", autoComplete: "off" };
  }
}
import { RequestHeader, useGroupDecision } from "./AskCards";
import type { Bot } from "./types";

function SchemaInput({
  name,
  field,
  required,
}: {
  name: string;
  field: FormField;
  required: boolean;
}) {
  const choices =
    field.enum?.map((v, i) => ({
      value: v,
      label: field.enumNames?.[i] || v,
    })) ??
    field.oneOf?.map((x) => ({ value: x.const, label: x.title || x.const }));
  if (field.type === "boolean")
    return (
      <input
        type="checkbox"
        name={name}
        defaultChecked={field.default === true}
      />
    );
  if (field.type === "array") {
    const items = field.items?.enum ?? field.items?.anyOf?.map((x) => x.const);
    return items ? (
      <select
        multiple
        name={name}
        required={required}
        defaultValue={Array.isArray(field.default) ? field.default : []}
      >
        {items.map((v) => (
          <option key={v}>{v}</option>
        ))}
      </select>
    ) : (
      <textarea
        name={name}
        required={required}
        placeholder="One item per line"
        defaultValue={
          Array.isArray(field.default) ? field.default.join("\n") : ""
        }
      />
    );
  }
  if (choices)
    return (
      <select
        name={name}
        required={required}
        defaultValue={String(field.default ?? "")}
      >
        <option value="">Choose…</option>
        {choices.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    );
  if (["number", "integer"].includes(field.type))
    return (
      <input
        type="number"
        step={field.type === "integer" ? "1" : "any"}
        min={field.minimum}
        max={field.maximum}
        name={name}
        required={required}
        defaultValue={String(field.default ?? "")}
      />
    );
  return (
    <input
      type={
        field.format === "email"
          ? "email"
          : field.format === "uri"
            ? "url"
            : field.format === "date"
              ? "date"
              : "text"
      }
      name={name}
      required={required}
      minLength={field.minLength}
      maxLength={field.maxLength ?? 32000}
      defaultValue={String(field.default ?? "")}
    />
  );
}
/** Whether a request takes the question or approval card (src/AskCards.tsx). The ones with their own words and rules keep this panel. */
function richCard(req: AgentRequest): "question" | "approval" | null {
  if (req.kind === "question" && !looksSecret(req.title, req.label)) return "question";
  if (req.kind === "permission" && !req.dispatch && !req.credentialGrant && !req.artifactGrant && !req.otpGrant && !req.recipientGrant && !req.review && !req.nodeJob) return "approval";
  return null;
}

export default function RequestPanel({ req, count, bot: fallback, worker = req.worker, botInfo, embedded, autoOpen }: { req: AgentRequest; count: number; bot: string; worker?: RequestWorker; botInfo?: Bot; embedded?: boolean; autoOpen?: boolean }) {
  const bot = worker?.name || fallback;
  if (!embedded) {
    const privateFields = req.kind === "secure" || (req.kind === "question" && looksSecret(req.title, req.label)) ||
      (req.kind === "form" && Object.entries(req.schema?.properties ?? {}).some(([name, field]) => isSecretField(name, field)));
    const thread = requestThread(worker, privateFields);
    const title = [bot, privateFields ? "Secure input" : decisionText(req.title), thread].filter(Boolean).join(" · ");
    return <FrostCard key={req.id} liveId={`request:${req.id}`} title={title} autoOpen={autoOpen} keepDraft={!privateFields}>
      {thread && <div className="decision-context">{bot} · {thread}</div>}
      <RequestPanel embedded req={req} count={count} bot={bot} botInfo={botInfo} worker={worker} />
    </FrostCard>;
  }
  if (req.group) return <GroupCard key={req.id} req={req} group={req.group} bot={botInfo} botName={bot} />;
  const card = richCard(req);
  if (card) return <A2uiSurface key={req.id} chatId={req.chatId} surface={requestSurface({ ...req, kind: card === "approval" ? "permission" : "question" })}
    decision={{ mode: "direct", req, bot: botInfo, botName: bot, count }} />;
  return <ProtectedRequest key={req.review ? JSON.stringify([req.id, req.detail, req.preview]) : req.id} req={req} count={count} bot={bot} botInfo={botInfo} />;
}

function GroupCard({ req, group, bot, botName }: { req: AgentRequest; group: Group; bot?: Bot; botName: string }) {
  const { binding, progress, error, send } = useGroupDecision(req, group);
  return <section className="request-panel decision-sheet" aria-label={req.title}>
    <RequestHeader bot={bot} title={`${botName} asks for ${group.items.length} responses`} count={1} expiresAt={req.expiresAt} />
    <div className="group-scroll">
      <A2uiSurface chatId={req.chatId} surface={groupSurface(group)} decision={binding} />
    </div>
    {error && <small role="alert">{error}</small>}
    <div className="request-controls"><span role="status">{progress.label}</span>
      <button className="primary" type="button" disabled={binding.busy || !progress.complete} onClick={send}>Send</button>
    </div>
  </section>;
}

function ProtectedRequest({
  req,
  count,
  bot,
  botInfo,
}: {
  req: AgentRequest;
  count: number;
  bot: string;
  botInfo?: Bot;
}) {
  const [lastPage, setLastPage] = useState(false);
  const canAllow = lastPage && (!req.review || !!req.detail);
  const [value, setValue] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const id = useId();
  const fields = Object.entries(req.schema?.properties ?? {});
  // A secret can be typed (masked) or answered with a saved credential, by its reference: the
  // computer puts the value in (desktop/savedcredentials.mjs). "" is the question's own answer.
  const secretQuestion = req.kind === "question" && looksSecret(req.title, req.label);
  const secretFields = req.kind === "form" ? fields.filter(([name, field]) => isSecretField(name, field)).map(([name]) => name) : [];
  const secure = req.kind === "secure";
  const securePreset = secure ? detectSecurePreset(req.preset, req.fields) : undefined;
  const shown = (text: string) => (req.kind === "permission" ? decisionText(text) : text);
  const saved = useSavedCredentials(secure || secretQuestion || secretFields.length > 0);
  const [picked, setPicked] = useState<Record<string, Picked>>({});
  const [selectedStructuredId, setSelectedStructuredId] = useState("");
  const pick = (key: string, next: Picked | undefined) =>
    setPicked((now) => {
      const { [key]: _, ...rest } = now;
      return next ? { ...rest, [key]: next } : rest;
    });
  const applyStructuredCredential = (credential: SavedCredential | undefined) => {
    setSelectedStructuredId(credential?.id ?? "");
    if (!credential || !securePreset || !req.fields?.length) {
      setPicked({});
      return;
    }
    const available = new Set(credential.fields ?? []);
    const next: Record<string, Picked> = {};
    for (const field of req.fields) {
      const mapped = inferStructuredField(securePreset, field);
      if (mapped && available.has(mapped)) {
        next[field.key] = {
          ref: { $credential: credential.id, field: mapped },
          name: `${credentialOptionLabel(credential)} · ${mapped}`,
        };
      }
    }
    setPicked(next);
  };
  async function reply(
    payload: Parameters<typeof window.botkins.respond>[1],
  ) {
    if (busy) return;
    setBusy(true);
    try {
      // Only this panel presents the full script and checks that its end is visible.
      await window.botkins.respond(req.id, req.review && ["approve", "today", "remember"].includes(payload.action) ? { ...payload, reviewed: true } : payload);
    } catch (e) {
      setError(secure ? "Couldn't send that. Check the fields and try again." : String(e));
      setBusy(false);
    }
  }
  return (
    <section
      className="request-panel decision-sheet"
      role="region"
      aria-label={
        secure ? "Secure input request" : req.kind === "permission" ? "Approval request" : "Clarifying question"
      }
    >
      <RequestHeader bot={botInfo} title={`${bot} · ${secure ? "Secure input" : req.kind === "permission" ? "Approval" : "Question"}`} expiresAt={req.expiresAt} count={count} hostName={req.hostName} hostId={req.hostId} />
      {req.askedBy && <small className="request-member">Asked by {req.askedBy.name}'s turn</small>}
      {req.detached && <small className="request-member">{DETACHED_LINE}</small>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (req.kind === "question") {
            const answer = picked[""] ? picked[""].ref : value.trim();
            // Nothing secret stays on screen once it is on its way.
            if (secretQuestion) setValue("");
            void reply({ action: "answer", value: answer });
          } else if (secure) {
            const data = new FormData(e.currentTarget);
            const content: Record<string, unknown> = {};
            for (const { key } of req.fields ?? []) {
              const entry = picked[key]?.ref ?? data.get(key);
              if (entry) content[key] = entry;
            }
            HTMLFormElement.prototype.reset.call(e.currentTarget);
            setPicked({});
            void reply({ action: "accept", content });
          } else if (req.kind === "form") {
            const data = new FormData(e.currentTarget);
            const content = Object.fromEntries(
              fields.flatMap<[string, unknown]>(([name, field]) => {
                if (field.type === "boolean") return [[name, data.has(name)]];
                if (field.type === "array")
                  return [
                    [
                      name,
                      data
                        .getAll(name)
                        .flatMap((x) => String(x).split("\n"))
                        .filter(Boolean),
                    ],
                  ];
                const v = data.get(name);
                return v == null || v === ""
                  ? []
                  : [
                      [
                        name,
                        ["number", "integer"].includes(field.type)
                          ? Number(v)
                          : String(v),
                      ],
                    ];
              }),
            );
            for (const name of secretFields) {
              if (picked[name]) content[name] = picked[name].ref;
              // A typed secret leaves the field as soon as it is on its way.
              const input = e.currentTarget.elements.namedItem(name);
              if (input instanceof HTMLInputElement) input.value = "";
            }
            void reply({ action: "accept", content });
          }
        }}
      >
        <DecisionPages className="request-scroll" review={req.review} onLastPage={setLastPage}>
          {/* An approval is a decision: what it shows goes through the rule for such text, so a
              command or a plugin's own message cannot look like another one (src/pluginStarts.ts). */}
          <A2uiSurface chatId={req.chatId} readOnly surface={statusSurface({ id: `request-${req.id}`,
            title: shown(req.title), caption: req.label && shown(req.label) })} />
          {req.credentialGrant && (
            <dl data-page-group="" className="scred-approval-meta" aria-label="Credential request details">
              <div>
                <dt>Bot</dt>
                <dd>{shown(req.sourceBotName || bot)}</dd>
              </div>
              {req.credentialName && (
                <div>
                  <dt>Credential</dt>
                  <dd>{shown(req.credentialName)}</dd>
                </div>
              )}
              {req.credentialSource && (
                <div>
                  <dt>Source vault</dt>
                  <dd>{shown(req.credentialSource)}</dd>
                </div>
              )}
              {req.destination && (
                <div>
                  <dt>Destination</dt>
                  <dd className="scred-mono">{shown(req.destination)}</dd>
                </div>
              )}
              {req.operation && (
                <div>
                  <dt>Operation</dt>
                  <dd className="scred-mono">{shown(req.operation)}</dd>
                </div>
              )}
            </dl>
          )}
          {req.credentialGrant && (
            <small className="scred-pin-note">
              {req.covers
                ? shown(req.covers) + " The secret value never enters the chat."
                : req.dispatch
                ? "Destination is pinned. Standing approval never fills on a different origin or cross-origin frame, and the secret value never enters the chat."
                : "Approval applies only to this request and destination. The secret value never enters the chat."}
            </small>
          )}
          {req.otpGrant && (
            <dl data-page-group="" className="scred-grant-meta">
              {req.otpOrigin && (
                <div>
                  <dt>Pinned site</dt>
                  <dd className="scred-mono">{shown(req.otpOrigin)}</dd>
                </div>
              )}
              {req.otpSource && (
                <div>
                  <dt>Source</dt>
                  <dd>{shown(req.otpSource)}</dd>
                </div>
              )}
              {req.otpSender && (
                <div>
                  <dt>Sender</dt>
                  <dd>{shown(req.otpSender)}</dd>
                </div>
              )}
            </dl>
          )}
          {req.otpGrant && (
            <small className="scred-pin-note">
              {req.otpSubmit
                ? "One-time code stays hidden from the bot and is wiped immediately after this single fill and submit."
                : "One-time code stays hidden from the bot and is wiped immediately after this single fill."}
            </small>
          )}
          {req.recipientGrant && (
            <dl data-page-group="" className="scred-grant-meta">
              <div>
                <dt>Channel</dt>
                <dd>{shown(req.channel === "imessage" ? "iMessage" : "Email")}</dd>
              </div>
              {(req.recipientLabel || req.recipient) && (
                <div>
                  <dt>Recipient</dt>
                  <dd className="scred-mono">{shown(req.recipientLabel || req.recipient || "")}</dd>
                </div>
              )}
              {req.connector && (
                <div>
                  <dt>Connector</dt>
                  <dd className="scred-mono">{shown(req.connector)}</dd>
                </div>
              )}
            </dl>
          )}
          {req.preview && !req.credentialGrant && !req.otpGrant && <DecisionCode text={shown(req.preview)} />}
          {secure && <p className="secure-destination">{req.detail}</p>}
          {req.review && (req.detail ? <>
            <strong>Full request</strong>
            <DecisionCode text={shown(req.detail)} />
          </> : <p role="alert">The full request is missing. You can’t approve it.</p>)}
          {req.detail && !secure && !req.review && (
            <RequestDetails text={shown(req.detail)} expanded={(!req.preview || !!req.dispatch) && !req.credentialGrant} />
          )}
          {req.remember && !req.dispatch && !req.otpGrant && (
            <small>
              {req.recipientGrant
                ? `Always allow lets ${req.botName || "this bot"} send to ${req.recipientLabel || req.recipient} without asking again. Manage it in Settings › Bot access.`
                : req.artifactGrant
                  ? `Always allow lets ${req.botName || "this bot"} do this again, flows included. Manage it in Settings › Tools and context › Claude artifacts.`
                  : `Remembering this approval allows ${req.remember} for this conversation.`}
            </small>
          )}
          {req.kind === "question" && (
            <>
              {!!req.choices?.length && (
                <div data-page-group="" className="answer-options">
                  {req.choices.map((c, i) => (
                    <button
                      key={i}
                      type="button"
                      aria-pressed={value === c}
                      onClick={() => setValue(c)}
                    >
                      {c}
                    </button>
                  ))}
                </div>
              )}
              {req.freeform && !secretQuestion && (
                <label htmlFor={id}>
                  Your answer
                  <textarea
                    id={id}
                    value={value}
                    maxLength={32000}
                    rows={2}
                    onChange={(e) => setValue(e.target.value)}
                  />
                </label>
              )}
              {req.freeform && secretQuestion && (
                <>
                  <label htmlFor={id}>
                    Your answer
                    <input
                      id={id}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={picked[""] ? "" : value}
                      placeholder={picked[""] ? "Using " + picked[""].name : undefined}
                      disabled={!!picked[""]}
                      maxLength={32000}
                      onChange={(e) => setValue(e.target.value)}
                    />
                  </label>
                  <CredentialChoice label="Your answer" saved={saved} picked={picked[""]} pick={(next) => pick("", next)} disabled={busy} />
                </>
              )}
            </>
          )}
          {secure && securePreset && (
            <StructuredCredentialBar
              preset={securePreset}
              saved={saved}
              selectedId={selectedStructuredId}
              onSelect={applyStructuredCredential}
              disabled={busy}
            />
          )}
          {secure && req.fields?.map(field => {
            const attrs = secureInputAttrs(field.kind);
            const mappedField = securePreset ? inferStructuredField(securePreset, field) ?? undefined : field.credentialField;
            return (
              <div className="scred-field" key={field.key}>
                <label>
                  {field.label}{field.optional && " (optional)"}
                  {field.hint && <small>{field.hint}</small>}
                  <input
                    name={field.key}
                    type={attrs.type}
                    inputMode={attrs.inputMode}
                    autoComplete={attrs.autoComplete}
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={32000}
                    placeholder={picked[field.key] ? "Using " + picked[field.key].name : undefined}
                    required={!field.optional && !picked[field.key]}
                    disabled={busy || !!picked[field.key]}
                  />
                </label>
                <CredentialChoice
                  label={field.label}
                  saved={saved}
                  picked={picked[field.key]}
                  fieldName={mappedField}
                  pick={next => {
                    if (!next) setSelectedStructuredId("");
                    pick(field.key, next);
                  }}
                  disabled={busy}
                />
              </div>
            );
          })}
          {req.kind === "form" && (
            <>
              {req.url && (
                <button
                  type="button"
                  onClick={() =>
                    window.botkins
                      .openLink(req.url!)
                      .catch((e) => setError(String(e)))
                  }
                >
                  Open requested link
                </button>
              )}
              {fields.map(([name, field]) =>
                secretFields.includes(name) ? (
                  <div className="scred-field" key={name}>
                    <label>
                      {field.title || name}
                      {field.description && <small>{field.description}</small>}
                      <input
                        type="password"
                        name={name}
                        autoComplete="off"
                        spellCheck={false}
                        required={!picked[name] && !!req.schema?.required?.includes(name)}
                        disabled={!!picked[name]}
                        placeholder={picked[name] ? "Using " + picked[name].name : undefined}
                        minLength={field.minLength}
                        maxLength={field.maxLength ?? 32000}
                      />
                    </label>
                    <CredentialChoice label={field.title || name} saved={saved} picked={picked[name]} pick={(next) => pick(name, next)} disabled={busy} />
                  </div>
                ) : (
                  <label key={name}>
                    {field.title || name}
                    {field.description && <small>{field.description}</small>}
                    <SchemaInput
                      name={name}
                      field={field}
                      required={!!req.schema?.required?.includes(name)}
                    />
                  </label>
                ),
              )}
            </>
          )}
        </DecisionPages>
        <div className="request-controls">
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              reply({ action: req.kind === "permission" ? "deny" : "cancel" })
            }
          >
            {req.kind === "permission" ? "Deny" : secure ? "Decline" : "Dismiss"}
          </button>
          {req.kind === "permission" ? (
            <>
              {req.credentialGrant && req.dispatch && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => reply({ action: "deny_always" })}
                >
                  Always deny
                </button>
              )}
              {req.dispatch && (
                <button type="button" disabled={busy || !canAllow} onClick={() => reply({ action: "today" })}>
                  Allow for today
                </button>
              )}
              {(req.dispatch || (req.remember && !req.otpGrant)) && (
                <button
                  type="button"
                  disabled={busy || !canAllow}
                  title={req.dispatch || req.artifactGrant || req.recipientGrant ? undefined : "Remember for " + req.remember}
                  onClick={() => reply({ action: "remember" })}
                >
                  {req.credentialGrant
                    ? "Always allow"
                    : req.recipientGrant
                      ? `Always allow for ${req.recipientLabel || req.recipient}`
                      : req.dispatch
                        ? "Always allow"
                        : req.artifactGrant
                          ? `Always allow${req.botName ? " for " + req.botName : ""}`
                          : "Allow for this chat"}
                </button>
              )}
              <button
                className="primary"
                type="button"
                disabled={busy || !canAllow}
                onClick={() => reply({ action: "approve" })}
              >
                {req.otpGrant ? (req.otpSubmit ? "Fill and submit code" : "Fill code") : req.dispatch ? "Allow this time" : req.artifactGrant ? "Allow for this chat" : "Allow once"}
              </button>
            </>
          ) : (
            <button
              className="primary"
              disabled={busy || (req.kind === "question" && !value.trim() && !picked[""])}
            >
              {!secure ? "Send answer" : req.fields?.length && req.fields.every((field) => picked[field.key]) ? "Allow this use" : "Send securely"}
            </button>
          )}
        </div>
        {error && <small role="alert">{error}</small>}
      </form>
    </section>
  );
}
