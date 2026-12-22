// The chat overlay keeps ordinary drafts mounted while minimized.
// The words and the behaviour are the desktop app's
// (desktop/src/RequestPanel.tsx): a choice is picked, then sent with "Send answer".
//
// Secrets are typed masked or picked from saved credentials (the computer fills those in, so the
// value never reaches the phone), and are cleared the moment the answer goes. A request that looks
// destructive turns red and asks for a press-and-hold on Allow. A secure input (request/SecureInput)
// sends its values to the computer only. The plain logic is in request/logic.ts and
// request/secure.ts, tested by tests/requests.test.ts.
import { Check, CircleHelp, Folder, Hand, Info, ListChecks, Lock, ShieldAlert, Undo2, X } from "lucide-react-native";
import { type ComponentRef, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Alert, findNodeHandle, StyleSheet, Switch, type TextInputInstance, View } from "react-native";
import type { AgentRequest, Bot, FormField, RequestAnswer } from "@/link/types";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { Badge, BotAvatar, Button, DecisionModal, Field, FrostLayer, haptic, ReviewSheet, radius, space, switchColors, T, Tap, useTheme } from "@/ui";
import { shownText } from "@/ui/shownText";
import {
  choicesOf,
  countLabel,
  DETACHED_LINE,
  detailMode,
  foldHint,
  formReady,
  freeAnswerShown,
  heading,
  headerLabel,
  initialValue,
  isSecretField,
  looksDangerous,
  looksSecret,
  rememberNote,
  splitChoice,
  wordsFor,
} from "./request/logic";
import { approvalBadges, approvalHeading, approvalRows, type AskQuestion, expiryCaption, hasContext, questionCaption, questionSteps, rememberAsCheck, rememberCheckLabel, sendLabel, stepAnswer, stepLabel, togglePick } from "./request/askCard";
import { AnswerField, ChoiceGroup, ChoiceRow, Code, Disclosure, Frame, HOLD_EXTRA, HoldToAllow, LinkLine, Pair, type Picked, RequestRow, SecretInput, useReveal } from "./request/parts";
import { useRequestFocus } from "./request/focus";
import { isKnownKind, secureFieldsOf, UNKNOWN_LINE } from "./request/secure";
import { SecureInput } from "./request/SecureInput";
import { randomUUID } from "expo-crypto";
import { A2uiSurface } from "./A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import { groupProgress, groupSurface, requestSurface, sharedDraft, type BoundGroupCard, type Draft, type Group, type GroupBinding } from "../../../../desktop/src/shared/interactionGroup";

export { looksDangerous, looksSecret } from "./request/logic";

/** What the lock icon beside a button's label adds to its width. */
const ICON_EXTRA = 27;

function useRespond(request: AgentRequest) {
  const [busy, setBusy] = useState<string | null>(null);
  const sending = useRef(false);
  const respond = async (answer: RequestAnswer, which: string): Promise<boolean> => {
    if (busy || sending.current) return false;
    sending.current = true;
    setBusy(which);
    // A request that holds a script is shown whole in this panel (detailMode): it says so, and nothing else (a notification, a Live Activity) does.
    const shownWhole = request.review && ["approve", "today", "remember"].includes(answer.action);
    const done = await attempt(api.respond(request.id, shownWhole ? { ...answer, reviewed: true } : answer).then(() => true));
    if (done) haptic.success();
    sending.current = !!done;
    setBusy(null);
    return !!done;
  };
  return { busy, respond };
}

/** The title, and the label under it when there is one. Both can be selected and copied. */
function Head({ request }: { request: AgentRequest }) {
  // An approval is a decision: its words are shown made safe to read (a mark that turns text around can't make one command read as another).
  const safe = request.kind === "permission";
  return (
    <View style={{ gap: space.xs }}>
      <T variant="title2" selectable>
        {safe ? shownText(request.title) : request.title}
      </T>
      {!!request.label && (
        <T variant="subhead" color="muted" selectable>
          {safe ? shownText(request.label, { lines: true }) : request.label}
        </T>
      )}
    </View>
  );
}

/** The full request: under "Full request" when there is a preview, else shown. */
function Detail({ request }: { request: AgentRequest }) {
  const mode = detailMode(request);
  if (mode === "none" || !request.detail) return null;
  // An approval's full request is read for a decision too (a plugin's whole description can be in it): its lines stay, nothing else hides.
  const detail = request.kind === "permission" ? shownText(request.detail, { lines: true }) : request.detail;
  if (mode === "folded")
    return (
      <Disclosure title="Full request">
        <Code>{detail}</Code>
      </Disclosure>
    );
  return <Code>{detail}</Code>;
}

function GroupCard({ request, group, room }: { request: AgentRequest; group: Group; room: number }) {
  const [local, setDraft] = useState<Draft>({});
  const [syncing, setSyncing] = useState<number>();
  const draft = sharedDraft(group, local);
  const [submissionId, setId] = useState(() => randomUUID());
  const { busy: sending, respond } = useRespond(request);
  const busy = sending || syncing === group.revision;
  const progress = groupProgress(group, draft);
  const edit = (next: Draft) => { setDraft(next); setId(randomUUID()); };
  const sync: GroupBinding["sync"] = async (change, next) => {
    setSyncing(group.revision);
    edit(next);
    if (!await attempt(api.respond(request.id, change).then(() => true))) setSyncing(undefined);
  };
  return <Frame room={room} actions={<View style={{ gap: space.sm }}>
    <T accessibilityLiveRegion="polite">{progress.label}</T>
    <Button title="Send" wide variant="accent" style={{ minHeight: 48 }} loading={!!busy} disabled={!!busy || !progress.complete} onPress={() => void respond(progress.submission(submissionId), "send")} />
  </View>}>
    <A2uiSurface rich chatId={request.chatId} surface={groupSurface(group)}
      decision={{ mode: "group", group, draft, busy: !!busy, edit, sync, request }} />
  </Frame>;
}

export function DecisionFields({ request, item, fields, busy }: BoundGroupCard & { request: AgentRequest }) {
  const child = { ...item, chatId: request.chatId, botId: request.botId };
  return <View style={{ gap: space.sm, paddingVertical: space.md }}>
    <Head request={child} />
    {!!item.summary && <T>{shownText(item.summary, { lines: true })}</T>}
    {!!item.risk && <T>{item.risk} risk</T>}
    {approvalRows(item).map(([label, value]) => <T key={label}>{label}: {shownText(value)}</T>)}
    {!!item.preview && <Code>{shownText(item.preview, { lines: true })}</Code>}
    <Detail request={child} />
    <Context request={child} />
    {fields.map(field => {
      const { step } = field;
      return <View key={step.id} style={{ gap: space.sm }}>
        {!!step.id && <T weight="600">{step.prompt}</T>}
        {!!step.description && <T>{step.description}</T>}
        <ChoiceGroup multiple={step.multiSelect}>
          {step.options.map(option => <ChoiceRow key={option.label} parts={{ label: shownText(option.label), description: option.description }}
            badges={option.recommended || option.badge ? <Badge tone="accent" label={option.badge ?? "Recommended"} /> : undefined}
            multiple={!!step.multiSelect} disabled={busy} selected={field.picked.includes(option.label)} onPress={() => field.choose(option.label)} />)}
        </ChoiceGroup>
        {step.allowCustom && <AnswerField inputRef={null} label="Your answer" disabled={busy} text={field.typed} onChangeText={field.type} />}
        {step.skippable && <Button title={field.skipped ? "Undo skip" : "Skip"} variant="ghost" disabled={busy} onPress={field.skip} />}
        {!field.value && !field.skipped && <T variant="footnote" color="muted">{step.skippable ? "Answer or skip" : "Answer required"}</T>}
      </View>;
    })}
  </View>;
}

// --- The kinds ---------------------------------------------------------------------------------

const BADGE_TONE = { positive: "success", warning: "warning", negative: "danger", neutral: "neutral", accent: "accent" } as const;

export function Permission({ request, danger, room }: { request: AgentRequest; danger: boolean; room: number }) {
  const { colors } = useTheme();
  const { busy, respond } = useRespond(request);
  const words = wordsFor(
    "permission",
    request.dispatch,
    request.artifactGrant,
    request.botName,
    request.credentialGrant,
    request.recipientGrant,
    request.recipientLabel || request.recipient,
    request.otpGrant,
    request.otpSubmit,
  );
  // A plain approval's "Always allow" is a checkbox above the buttons; the others keep their own buttons.
  const check = rememberAsCheck(request);
  const [remember, setRemember] = useState(false);
  const approve = () => void respond({ action: check && remember ? "remember" : "approve" }, "approve");
  const always = () => void respond({ action: "remember" }, "remember");
  const badges = approvalBadges(request);
  const rows = approvalRows(request);
  const expiry = expiryCaption(request.expiresAt);
  const main = check && remember ? "Always allow" : check ? "Approve" : words.main;
  const missing = request.review && !request.detail?.trim();
  return (
    <Frame
      room={room}
      preview={!!request.label && <T variant="subhead">{shownText(request.label, { lines: true })}</T>}
      choices={missing ? [words.quiet] : [words.quiet, main]}
      review={!missing}
      deny={() => void respond({ action: "deny" }, "deny")}
      actions={
        missing ? <Button title="Deny" variant="secondary" disabled={!!busy} onPress={() => void respond({ action: "deny" }, "deny")} /> : <View style={{ gap: space.xs }}>
          <Pair
            quiet={{ label: words.quiet, render: (style) => <Button title={words.quiet} variant="secondary" style={style} loading={busy === "deny"} disabled={!!busy} onPress={() => void respond({ action: "deny" }, "deny")} /> }}
            main={
              danger
                ? { label: "Hold to " + main.toLowerCase(), extra: HOLD_EXTRA, render: (style) => <HoldToAllow label={main} style={style} busy={busy === "approve"} disabled={!!busy} onConfirm={approve} /> }
                : { label: main, render: (style) => <Button title={main} style={style} loading={busy === "approve"} disabled={!!busy} onPress={approve} /> }
            }
          />
          {request.dispatch && (
            <Button title="Allow for today" variant="secondary" wide loading={busy === "today"} disabled={!!busy} onPress={() => void respond({ action: "today" }, "today")} />
          )}
          {request.credentialGrant && request.dispatch && (
            <Button title="Always deny" variant="secondary" wide loading={busy === "deny_always"} disabled={!!busy} onPress={() => void respond({ action: "deny_always" }, "deny_always")} />
          )}
          {!check && (request.dispatch || !!request.remember) && !!words.remember && (
          <Button
            title={words.remember}
            wrapLabel
              variant="ghost"
              size="sm"
              wide
              loading={busy === "remember"}
              disabled={!!busy}
              onPress={
                danger
                  ? () =>
                      Alert.alert(words.remember + "?", request.remember + " won't ask again in this chat.", [
                        { text: "Cancel", style: "cancel" },
                        { text: words.remember ?? "Allow", style: "destructive", onPress: always },
                      ])
                  : always
              }
              accessibilityLabel={request.dispatch ? words.remember : "Allow " + request.remember + " for this chat"}
            />
          )}
        </View>
      }
    >
      {(!!badges.length || !!expiry) && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
          {badges.map((badge) => (
            <Badge key={badge.label} label={shownText(badge.label)} tone={BADGE_TONE[badge.tone]} />
          ))}
          {!!expiry && (
            <T variant="footnote" color="muted">
              {expiry}
            </T>
          )}
        </View>
      )}
      <Head request={request} />
      {request.credentialGrant && (
        <View style={{ gap: 4 }}>
          {!!request.credentialName && <T variant="footnote" color="muted">{"Credential: " + shownText(request.credentialName)}</T>}
          {!!request.credentialSource && <T variant="footnote" color="muted">{"Source vault: " + shownText(request.credentialSource)}</T>}
          {!!request.destination && <T variant="footnote" color="muted">{"Pinned destination: " + shownText(request.destination)}</T>}
          {!!request.operation && <T variant="footnote" color="muted">{"Operation: " + shownText(request.operation)}</T>}
          <T variant="footnote" color="muted">Destination is pinned; the value never enters the chat.</T>
        </View>
      )}
      {request.otpGrant && (
        <View style={{ gap: 4 }}>
          {!!request.otpOrigin && <T variant="footnote" color="muted">{"Pinned site: " + shownText(request.otpOrigin)}</T>}
          {!!request.otpSource && <T variant="footnote" color="muted">{"Source: " + shownText(request.otpSource)}</T>}
          {!!request.otpSender && <T variant="footnote" color="muted">{"Sender: " + shownText(request.otpSender)}</T>}
          <T variant="footnote" color="muted">
            {request.otpSubmit
              ? "One-time code stays hidden from the bot and is wiped immediately after this single fill and submit."
              : "One-time code stays hidden from the bot and is wiped immediately after this single fill."}
          </T>
        </View>
      )}
      {request.recipientGrant && (
        <View style={{ gap: 4 }}>
          <T variant="footnote" color="muted">{"Channel: " + (request.channel === "imessage" ? "iMessage" : "Email")}</T>
          {!!(request.recipientLabel || request.recipient) && (
            <T variant="footnote" color="muted">{"Recipient: " + shownText(request.recipientLabel || request.recipient || "")}</T>
          )}
          {!!request.connector && <T variant="footnote" color="muted">{"Connector: " + shownText(request.connector)}</T>}
        </View>
      )}
      {!!request.preview && !request.credentialGrant && !request.otpGrant && <Code danger={danger}>{shownText(request.preview, { lines: true })}</Code>}
      {rows.length > 0 && (
        <View>
          {rows.map(([name, value], i) => {
            const Icon = name === "Directory" ? Folder : name === "Undo" ? Undo2 : name === "What changes" ? ListChecks : Info;
            return (
              <View key={name} style={{ flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.md, borderTopWidth: i ? StyleSheet.hairlineWidth : 0, borderTopColor: colors.lineStrong }}>
                <Icon size={20} color={colors.ink2} />
                <View style={{ flex: 1, gap: 2 }}>
                  <T variant="footnote" color="muted">{name}</T>
                  <T variant="callout" selectable>{shownText(value)}</T>
                </View>
              </View>
            );
          })}
        </View>
      )}
      {missing && <T color="danger">The full request is missing. You can’t approve it.</T>}
      {!!request.detail && (detailMode(request) === "open"
        ? <Code danger={danger}>{shownText(request.detail, { lines: true })}</Code>
        : <Detail request={request} />)}
      {!!request.url && <LinkLine url={request.url} />}
      {check ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 54, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.lineStrong }}>
          <T variant="subhead" style={{ flex: 1 }}>
            {rememberCheckLabel(request.remember!)}
          </T>
          <Switch
            value={remember}
            disabled={!!busy}
            onValueChange={(next) => {
              haptic.select();
              if (next && danger)
                Alert.alert("Always allow?", request.remember + " won't ask again in this chat.", [
                  { text: "Cancel", style: "cancel" },
                  { text: "Always allow", style: "destructive", onPress: () => setRemember(true) },
                ]);
              else setRemember(next);
            }}
            {...switchColors(colors, remember)}
            accessibilityLabel={rememberCheckLabel(request.remember!)}
          />
        </View>
      ) : (
        !!request.remember &&
        !request.dispatch &&
        !request.otpGrant && (
          <T variant="footnote" color="muted">
            {rememberNote(request.remember, request.artifactGrant, request.botName, request.recipientGrant)}
          </T>
        )
      )}
    </Frame>
  );
}

/** The background a bot gave, folded under Show context: sections of text or a small table, and links. */
function Context({ request }: { request: AgentRequest }) {
  const { colors } = useTheme();
  if (!hasContext(request)) return null;
  return (
    <Disclosure title="Show context">
      <View style={{ gap: space.md, padding: space.md, borderRadius: radius.md, backgroundColor: colors.sunken }}>
        {request.context?.map((section, i) => (
          <View key={i} style={{ gap: 4 }}>
            <T variant="subhead" weight="700">
              {section.heading}
            </T>
            {!!section.text && (
              <T variant="subhead" selectable>
                {section.text}
              </T>
            )}
            {section.table?.rows.map((row, r) => (
              <View key={r} style={{ gap: 2, paddingVertical: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.line }}>
                {row.map((cell, c) => (
                  <T key={c} variant="footnote" color={c === 0 ? undefined : "muted"} weight={c === 0 ? "600" : undefined} selectable>
                    {c === 0 ? cell : section.table!.columns[c] + ": " + cell}
                  </T>
                ))}
              </View>
            ))}
          </View>
        ))}
        {request.links?.map((link) => <LinkLine key={link.url} url={link.url} label={link.label} />)}
      </View>
    </Disclosure>
  );
}

// The chat and Inbox mount separate trees for the same live question. Keep ordinary
// edits only in memory. Never put an answer into persisted app state or a host snapshot.
type QuestionDraft = { picked: Record<string, string[]>; typed: Record<string, string>; skipped: Record<string, boolean> };
const questionDrafts = new Map<string, QuestionDraft>();
function draftKey(r: AgentRequest, server?: string) {
  return JSON.stringify([r.hostId ?? server, r.chatId, r.id, r.time, r.title, r.questions, r.options, r.choices]);
}
useApp.subscribe?.((state, previous) => {
  if (!questionDrafts.size) return;
  if (state.pairing?.deviceId !== previous.pairing?.deviceId || state.pairing?.serverId !== previous.pairing?.serverId || state.unified !== previous.unified) {
    questionDrafts.clear();
    return;
  }
  const requests = state.parts.live?.requests;
  if (requests === previous.parts.live?.requests) return;
  const live = new Set(requests?.filter(r => r.kind === 'question' && (!r.expiresAt || r.expiresAt > Date.now())).map(r => draftKey(r, state.pairing?.serverId)));
  for (const key of questionDrafts.keys()) if (!live.has(key)) questionDrafts.delete(key);
});

export function Question({ request, room, bot, onPrivate, onSent }: { request: AgentRequest; room: number; bot?: string; onPrivate: () => void; onSent: () => void }) {
  const { busy, respond } = useRespond(request);
  const steps = questionSteps(request);
  const many = steps.length > 1;
  const server = useApp(s => s.pairing?.serverId);
  const privateInput = looksSecret(request.title, request.label) || steps.some(s => looksSecret(s.prompt));
  const key = privateInput || request.detached || (request.expiresAt && request.expiresAt <= Date.now()) ? undefined : draftKey(request, server);
  const saved = key && questionDrafts.get(key);
  const [picked, setPicked] = useState<Record<string, string[]>>(() => saved ? saved.picked : {});
  // What is typed per question, or a secret while it is being typed (cleared when it is sent).
  const [typed, setTyped] = useState<Record<string, string>>(() => saved ? saved.typed : {});
  const [skipped, setSkipped] = useState<Record<string, boolean>>(() => saved ? saved.skipped : {});
  useEffect(() => {
    if (!key || !(Object.keys(picked).length || Object.keys(typed).length || Object.keys(skipped).length)) return;
    questionDrafts.set(key, {picked, typed, skipped});
    if (questionDrafts.size > 32) questionDrafts.delete(questionDrafts.keys().next().value!);
  }, [key, picked, typed, skipped]);
  const reply = async (answer: RequestAnswer, which: string) => {
    const sent = await respond(answer, which);
    if (key && sent) questionDrafts.delete(key);
    return sent;
  };
  const [credential, setCredential] = useState<Picked>();
  const fields = useRef(new Map<string, TextInputInstance>());
  const secret = !many && looksSecret(request.title, request.label);
  const valueOf = (s: AskQuestion) => (skipped[s.id] ? null : stepAnswer(s, picked[s.id] ?? [], typed[s.id] ?? ""));
  const current = credential && !many ? credential.ref : valueOf(steps[0]);
  const ready = many ? steps.every(s => !!valueOf(s) || (s.skippable && skipped[s.id])) : !!current;

  const choose = (step: AskQuestion, label: string) => {
    setPicked({ ...picked, [step.id]: togglePick(step, picked[step.id] ?? [], label) });
    setSkipped({ ...skipped, [step.id]: false });
    // One answer at a time: picking a choice empties what was typed.
    if (typed[step.id]) {
      fields.current.get(step.id)?.clear();
      setTyped({ ...typed, [step.id]: "" });
    }
    setCredential(undefined);
  };
  const onType = (step: AskQuestion, text: string) => {
    setSkipped({ ...skipped, [step.id]: false });
    setTyped({ ...typed, [step.id]: text });
    if (text.trim()) setPicked({ ...picked, [step.id]: [] });
  };
  const send = async () => {
    if (!ready || busy) return;
    if (many) {
      const answers: Record<string, string> = {};
      for (const s of steps) {
        const value = valueOf(s);
        if (value) answers[s.id] = value;
      }
      if (await reply({ action: "answer", answers }, "send")) onSent();
      return;
    }
    if (!current) return;
    if (secret) {
      // Nothing secret stays on screen or in memory once it is on its way.
      setTyped({});
      setCredential(undefined);
      if (await respond({ action: "answer", value: current }, "send")) onPrivate();
    } else if (await reply({ action: "answer", value: current }, "send")) onSent();
  };
  const mainLabel = sendLabel(bot);
  const quietLabel = "Dismiss";
  const caption = questionCaption(request);

  return (
    <Frame
      room={room}
      preview={<>
        {!!request.summary && <T variant="subhead">{request.summary}</T>}
        {steps.map(step => <View key={step.id} style={{ gap: space.xs }}>
          {many && <T variant="subhead" weight="600">{step.prompt}</T>}
          {!!step.options.length && <T variant="footnote" color="muted">{step.options.map(option => option.label).join("  ·  ")}</T>}
        </View>)}
      </>}
      actions={
        <View style={{ gap: space.xs }}>
          <Pair
            quiet={{
              label: quietLabel,
              render: (style) => <Button title={quietLabel} variant="secondary" style={style} loading={busy === "cancel"} disabled={!!busy} onPress={() => void reply({ action: "cancel" }, "cancel")} />,
            }}
            main={{
              label: mainLabel,
              extra: secret ? ICON_EXTRA : 0,
              render: (style) => <Button title={mainLabel} wrapLabel icon={secret ? Lock : undefined} accessibilityLabel={secret ? "Send answer privately" : undefined} style={style} loading={busy === "send"} disabled={!ready || !!busy} onPress={() => void send()} />,
            }}
          />
        </View>
      }
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        {!!caption && (
          <T variant="footnote" color="muted" style={{ flexShrink: 1 }}>
            {caption}
          </T>
        )}
        <T variant="caption" weight="600" color="accentText">Waiting on you</T>
      </View>
      {steps.map((step, index) => (
      <View key={step.id} style={{ gap: space.sm }}>
        {many && <T variant="footnote" weight="600" color="accentText">{stepLabel(index, steps.length)}</T>}
      {many && index === 0 && (
        <T variant="subhead" color="muted" selectable>
          {request.title}
        </T>
      )}
      <T variant="title2" selectable>
        {many ? step.prompt : request.title}
      </T>
      {!many && !!request.label && (
        <T variant="subhead" color="muted" selectable>
          {request.label}
        </T>
      )}
      {index === 0 && !!request.summary && <T selectable>{request.summary}</T>}
      {many && !!step.description && <T variant="subhead" color="muted">{step.description}</T>}
      {index === 0 && !!request.detached && (
        <T variant="footnote" color="muted">
          {DETACHED_LINE}
        </T>
      )}
      {index === 0 && !!request.detail && <Detail request={request} />}
      {index === 0 && hasContext(request) && <Context request={request} />}
      {index === 0 && !!request.url && <LinkLine url={request.url} />}
      {step.options.length > 0 && (
        <ChoiceGroup multiple={step.multiSelect}>
          {step.options.map((option, i) => {
            // A plain choice ("Staging — safe to break") still reads as a label and a description.
            const parts = option.description ? { label: option.label, description: option.description } : splitChoice(option.label);
            const on = !skipped[step.id] && (picked[step.id] ?? []).includes(option.label);
            const badges = (option.recommended || option.badge) && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {option.recommended && <Badge label="Recommended" tone="accent" />}
                {!!option.badge && <Badge label={option.badge} tone="accent" />}
              </View>
            );
            return <ChoiceRow key={step.id + i + ":" + option.label} parts={parts} selected={on} multiple={!!step.multiSelect} badges={badges || undefined} disabled={!!busy} onPress={() => choose(step, option.label)} />;
          })}
        </ChoiceGroup>
      )}
      {(step.allowCustom || (!many && freeAnswerShown(request))) &&
        (secret ? (
          <SecretInput
            label="Your answer"
            value={typed[step.id] ?? ""}
            onChangeText={text => onType(step, text)}
            picked={credential}
            onPick={(next) => {
              setCredential(next);
              setPicked({});
            }}
            onClear={() => setCredential(undefined)}
            disabled={!!busy}
          />
        ) : (
          <AnswerField key={step.id} text={typed[step.id] ?? ""} onChangeText={text => onType(step, text)}
            inputRef={input => { if (input) fields.current.set(step.id, input); else fields.current.delete(step.id); }}
            label={step.options.length ? "Or type your own answer" : "Your answer"} disabled={!!busy} />
        ))}
      {many && step.skippable && !!request.defaultIfSkipped && (
        <T variant="footnote" color="muted">
          {"If you skip it: " + request.defaultIfSkipped}
        </T>
      )}
      {many && step.skippable && <Button title={skipped[step.id] ? "Undo skip" : "Skip"} variant="ghost" disabled={!!busy}
        onPress={() => setSkipped({ ...skipped, [step.id]: !skipped[step.id] })} />}
      </View>))}
    </Frame>
  );
}

/** A form's text or number field, kept in view when focused. */
function FormText({ label, field, value, onChange, disabled }: { label: string; field: FormField; value: unknown; onChange: (value: unknown) => void; disabled: boolean }) {
  const { ref, onFocus, onBlur } = useReveal();
  const numeric = field.type === "number" || field.type === "integer";
  return (
    <View ref={ref}>
      <Field
        label={label}
        hint={field.description}
        value={value === undefined ? "" : String(value)}
        editable={!disabled}
        onFocus={onFocus}
        onBlur={onBlur}
        keyboardType={numeric ? "decimal-pad" : field.format === "email" ? "email-address" : "default"}
        autoCapitalize={field.format === "email" || field.format === "uri" ? "none" : "sentences"}
        onChangeText={(text) => onChange(numeric ? (text.trim() === "" || Number.isNaN(Number(text)) ? undefined : Number(text)) : text)}
      />
    </View>
  );
}

function Form({ request, room, onPrivate }: { request: AgentRequest; room: number; onPrivate: () => void }) {
  const { colors } = useTheme();
  const { busy, respond } = useRespond(request);
  const words = wordsFor("form");
  const properties = Object.entries(request.schema?.properties ?? {});
  const required = request.schema?.required ?? [];
  const secretKeys = properties.filter(([key, field]) => isSecretField(key, field)).map(([key]) => key);
  const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(properties.map(([key, field]) => [key, initialValue(field, isSecretField(key, field))])));
  const [picked, setPicked] = useState<Record<string, Picked>>({});
  const set = (key: string, value: unknown) => setValues((now) => ({ ...now, [key]: value }));
  const ready = formReady(required, values, Object.keys(picked));
  const submit = async () => {
    const content: Record<string, unknown> = { ...values };
    for (const [key, choice] of Object.entries(picked)) content[key] = choice.ref;
    if (secretKeys.length) {
      // Nothing secret stays on screen or in memory once it is on its way.
      setValues((current) => ({ ...current, ...Object.fromEntries(secretKeys.map((key) => [key, ""])) }));
      setPicked({});
      if (await respond({ action: "accept", content }, "accept")) onPrivate();
    } else void respond({ action: "accept", content }, "accept");
  };
  return (
    <Frame
      room={room}
      preview={!!request.label && <T variant="subhead">{request.label}</T>}
      choices={[words.quiet, words.main]}
      actions={
        <Pair
          quiet={{ label: words.quiet, render: (style) => <Button title={words.quiet} variant="secondary" style={style} loading={busy === "cancel"} disabled={!!busy} onPress={() => void respond({ action: "cancel" }, "cancel")} /> }}
          main={{
            label: words.main,
            extra: secretKeys.length ? ICON_EXTRA : 0,
            render: (style) => <Button title={words.main} icon={secretKeys.length ? Lock : undefined} accessibilityLabel={secretKeys.length ? "Send answer privately" : undefined} style={style} loading={busy === "accept"} disabled={!ready || !!busy} onPress={() => void submit()} />,
          }}
        />
      }
    >
      <A2uiSurface rich chatId={request.chatId} surface={statusSurface({ id: `request-${request.id}`, title: request.title, caption: request.label })} />
      {!!request.detail && <Detail request={request} />}
      {!!request.url && <LinkLine url={request.url} />}
      {properties.map(([key, field]) => {
        const label = field.title ?? key;
        if (secretKeys.includes(key))
          return (
            <SecretInput
              key={key}
              label={label}
              hint={field.description}
              value={typeof values[key] === "string" ? (values[key] as string) : ""}
              onChangeText={(text) => set(key, text)}
              picked={picked[key]}
              onPick={(choice) => setPicked((now) => ({ ...now, [key]: choice }))}
              onClear={() => setPicked((now) => Object.fromEntries(Object.entries(now).filter(([name]) => name !== key)))}
              disabled={!!busy}
            />
          );
        if (field.type === "boolean")
          return (
            <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44 }}>
              <View style={{ flex: 1, gap: 2 }}>
                <T variant="callout">{label}</T>
                {!!field.description && (
                  <T variant="footnote" color="muted">
                    {field.description}
                  </T>
                )}
              </View>
              <Switch value={!!values[key]} disabled={!!busy} onValueChange={(next) => set(key, next)} {...switchColors(colors, !!values[key])} accessibilityLabel={label} />
            </View>
          );
        const choices = choicesOf(field);
        if (choices)
          return (
            <View key={key} style={{ gap: space.sm }}>
              <T variant="label" color="muted" style={{ paddingHorizontal: space.xs }}>
                {label}
              </T>
              {!!field.description && (
                <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
                  {field.description}
                </T>
              )}
              <ChoiceGroup label={label}>
                {choices.map((choice) => (
                  <ChoiceRow key={choice.value} parts={{ label: choice.label }} selected={values[key] === choice.value} disabled={!!busy} onPress={() => set(key, choice.value)} />
                ))}
              </ChoiceGroup>
            </View>
          );
        return <FormText key={key} label={label} field={field} value={values[key]} onChange={(value) => set(key, value)} disabled={!!busy} />;
      })}
    </Frame>
  );
}

/** A request this phone can't answer (a kind from a newer computer, or a secure input with nothing to fill): its title, a line, and a way to dismiss it. Nothing is guessed. */
function Unknown({ request, room }: { request: AgentRequest; room: number }) {
  const { busy, respond } = useRespond(request);
  return (
    <Frame room={room} actions={<Button title="Dismiss" variant="secondary" wide loading={!!busy} disabled={!!busy} onPress={() => void respond({ action: "cancel" }, "cancel")} />}>
      <A2uiSurface rich chatId={request.chatId} surface={statusSurface({ id: `request-${request.id}`, title: request.title, summary: UNKNOWN_LINE })} />
    </Frame>
  );
}

// --- The panel -------------------------------------------------------------------------------

/**
 * The card for a bot's request. `count` is how many requests wait in the chat ("1 of 3" beside the
 * heading). `maxHeight` is the most room the card may take; past it, its body scrolls.
 */
export function RequestPanel({ request, bot, maxHeight, count, onFold, onReveal, folded, source, close, skip, dismissFromInbox }: {
  request: AgentRequest; bot?: Bot; maxHeight: number; count?: number;
  onFold?: () => void; folded?: boolean; source?: React.RefObject<ComponentRef<typeof View> | null>;
  onReveal?: () => void; close?: () => void; skip?: () => void; dismissFromInbox?: () => void;
}) {
  const theme = useTheme();
  const { colors } = theme;
  const unified = useApp((s) => s.unified);
  const hostName = unified ? request.hostName || bot?.hostName : undefined;
  const [headerHeight, setHeaderHeight] = useState(0);
  const head = useRef<ComponentRef<typeof View>>(null);
  const asked = useRequestFocus((state) => (state.id === request.id ? state.seq : 0));
  useEffect(() => {
    if (!asked) return;
    onReveal?.();
    haptic.select();
    const node = head.current && findNodeHandle(head.current);
    if (node) AccessibilityInfo.setAccessibilityFocus(node);
    useRequestFocus.setState({ id: undefined });
  }, [asked, onReveal]);
  // After a secret answer, one quiet line stands in until the bot moves on.
  const [sent, setSent] = useState<string | null>(null);
  const kind = request.kind;
  const danger = kind === "permission" && !request.dispatch && looksDangerous(request);
  const secure = kind === "secure";
  const secureFields = secure ? secureFieldsOf(request) : [];
  const title = request.group ? `${bot?.name || "Your bot"} asks for ${request.group.items.length} responses`
    : kind === "permission" ? approvalHeading(request, bot?.name, danger) : heading(kind, bot?.name, danger);
  const of = countLabel(count);
  const tone = danger ? "danger" : "accentText";
  // The card's room under its heading.
  const room = Math.max(80, maxHeight - (headerHeight || Math.max(64, theme.control.row)) - 2);

  // A screen reader hears that a bot is waiting.
  useEffect(() => {
    if (!folded) AccessibilityInfo.announceForAccessibility(title);
  }, [folded, title]);

  if (sent)
    return (
      <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingHorizontal: space.lg, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
        {sent === "Sent" ? <Check size={15} color={colors.success} strokeWidth={2.4} /> : <Lock size={15} color={colors.success} strokeWidth={2.4} />}
        <T variant="subhead" weight="600" color="success">
          {sent}
        </T>
      </View>
    );

  const mark = danger ? (
    <ShieldAlert size={18} color={colors.danger} strokeWidth={2.4} />
  ) : secure ? (
    <Lock size={17} color={colors.info} strokeWidth={2.5} />
  ) : !isKnownKind(kind) ? (
    <CircleHelp size={18} color={colors.warning} strokeWidth={2.4} />
  ) : bot ? (
    <BotAvatar bot={bot} still size={34} state="waiting" />
  ) : (
    <Hand size={16} color={colors.accentText} strokeWidth={2.4} />
  );

  const privateDraft = secure || (kind === "question" && looksSecret(request.title, request.label)) ||
    (kind === "form" && Object.entries(request.schema?.properties ?? {}).some(([key, field]) => isSecretField(key, field)));
  if (folded && privateDraft) return null;
  // Drawn in a page that scrolls, the request is as tall as it needs: a limit would cut off its Respond button.
  const inline = !onFold && !close && !privateDraft;
  const body = (
      <View style={{ flexShrink: 1, maxHeight: inline ? undefined : maxHeight, borderTopLeftRadius: 34, borderTopRightRadius: 34, overflow: "hidden" }}>
        {!!onFold && <FrostLayer hidden={folded} source={source} />}
        <View ref={head} collapsable={false} onLayout={event => setHeaderHeight(Math.ceil(event.nativeEvent.layout.height))}>
        {!!onFold && <View style={{ width: 46, height: 4, borderRadius: radius.pill, alignSelf: "center", backgroundColor: colors.lineStrong, marginTop: space.sm }} />}
        {onFold && <Tap
          onPress={onFold}
          feel="select"
          sink={1}
          hitSlop={0}
          accessibilityRole="button"
          accessibilityLabel={headerLabel(request, { bot: bot?.name, danger, count })}
          accessibilityHint={foldHint(true)}
          accessibilityState={{ expanded: true }}
          style={{ minHeight: Math.max(52, theme.control.row), flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.lg, paddingRight: space.sm, paddingVertical: space.xs, backgroundColor: danger ? colors.dangerSoft : secure ? colors.infoSoft : undefined }}
        >
          {mark}
          <View style={{ flex: 1 }}>
            <T variant="subhead" weight="600" color={tone} numberOfLines={2}>{title}</T>
            {!!hostName && <T variant="footnote" color="muted">{hostName}</T>}
          </View>
          {!!of && (
            <T variant="footnote" weight="600" color="muted">
              {of}
            </T>
          )}
          <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>
            <X size={18} color={colors.muted} strokeWidth={2.4} />
          </View>
        </Tap>}
        </View>
        <View style={{ flexShrink: 1 }}>
          {request.group ? <GroupCard key={request.id} request={request} group={request.group} room={room} /> : kind === "permission" || kind === "question" ? (
            <A2uiSurface key={request.id} rich chatId={request.chatId} surface={requestSurface({ ...request, kind })}
              decision={{ mode: "direct", request, danger, room, bot: bot?.name, onPrivate: () => setSent("Sent privately"), onSent: () => setSent("Sent") }} />
          ) : kind === "form" ? (
            <Form key={request.id} request={request} room={room} onPrivate={() => setSent("Sent privately")} />
          ) : secure && secureFields.length > 0 ? (
            !folded && <SecureInput request={request} fields={secureFields} bot={bot} room={room} onSent={() => setSent("Sent securely")} />
          ) : (
            <Unknown request={request} room={room} />
          )}
        </View>
      </View>
  );
  if (onFold) return body;
  const headingText = [title, hostName, !privateDraft && shownText(request.title)].filter(Boolean).join(" · ");
  if (close) return <DecisionModal framed title={headingText} close={close}
    actions={(skip || dismissFromInbox) && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      {dismissFromInbox && <Button title="Dismiss from this list" variant="ghost" size="sm" wrapLabel style={{ minHeight: 44 }} onPress={dismissFromInbox} />}
      {skip && <Button title="Skip for now" variant="ghost" size="sm" wrapLabel style={{ minHeight: 44 }} onPress={skip} />}
    </View>}>{body}</DecisionModal>;
  if (privateDraft) return <ReviewSheet title={headingText} framed>{body}</ReviewSheet>;
  return <RequestRow.Provider value={headingText}>{body}</RequestRow.Provider>;
}
