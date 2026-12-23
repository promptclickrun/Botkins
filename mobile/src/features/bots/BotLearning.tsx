// A bot's self-improvement and background upkeep, as on the computer (desktop/src/BotLearning.tsx):
// switches, active pass Stop, today's upkeep spend and what it learned, then under More the changes per
// review, the upkeep passes and runs with Undo behind a confirm, and Reset behind a confirm. The owner's alone.
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import type { BotLearning as Learning, LearningChange, LearningPatch, LearningPattern, LearnedSkill, RepairThread, SkillEvidenceLink, UpkeepRun, UpkeepStopResult, UpkeepUndoResult } from "@/link/types";
import { useBot, useHostCapability, useHostMember, usePart } from "@/state/hooks";
import { changeAgentLearning, learningReady, loadLearning, retryLearning, useLearning } from "@/state/learning";
import { api, attempt, callHost } from "@/state/link";
import { useApp } from "@/state/store";
import { parseScopedId, scopeId } from "@/state/unified";
import { ChoiceMenu } from "@/features/settings/Chat";
import { EmptyState, Group, Label, Loading, More, Page, Row, space, T } from "@/ui";
import { fmtUsd, learningHost, SELF_IMPROVEMENT, UPKEEP, UPKEEP_SPEND_NOTE, UPKEEP_SPEND_TITLE, upkeepSpendToday } from "./upkeep";
import { LEARNING_COPY, LEARNING_POLICY_CAP, policyAvailable, recoveryMessage } from "../../../../desktop/src/shared/learningConsent";

export { SELF_IMPROVEMENT, UPKEEP };
type Detail = "pending" | "open" | "recent" | "skills" | "repairs" | "passes" | "upkeep";
const TITLES: Record<Detail, string> = {
  pending: "Waiting to review",
  open: "Changes being watched",
  recent: "Recently decided",
  skills: "Learned skills",
  repairs: "Repair threads",
  passes: "Upkeep passes",
  upkeep: "Upkeep runs",
};
const FROM = { bot: "This bot's own number", computer: "Same as Settings", default: "The usual number" } as const;
/** How many changes one review may make, as the computer allows them. */
const CHANGES = Array.from({ length: 10 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }));
const KIND: Record<LearningPattern["kind"], string> = { correction: "Correction", preference: "Preference", tool_failure: "Tool failed", error: "Turn failed" };
const VERDICT: Record<LearningChange["verdict"], string> = { keep: "Keep", revert: "Take back", wait: "Watching", kept: "Kept", reverted: "Taken back" };
const UPKEEP_STATUS: Record<string, string> = { promoted: "Applied", undone: "Undone", skipped: "Skipped", rejected: "Rejected" };
const SKILL_STATUS: Record<string, string> = { trial: "Trial", kept: "Kept", retired: "Retired" };
const REPAIR_STATUS: Record<string, string> = { open: "Open", repaired: "Repaired", expired: "Closed" };
const skillStatus = (s: LearnedSkill) => {
  if (s.measure?.status) return SKILL_STATUS[s.measure.status] ?? s.measure.status;
  if (s.verdict) return s.verdict === "watching" ? "Watching" : s.verdict === "kept" ? "Kept" : "Taken back";
  return "Legacy";
};
const fmtDate = (iso?: string | null) => {
  if (!iso) return "";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString() : "";
};
const repairMeta = (r: RepairThread) =>
  [
    REPAIR_STATUS[r.status] ?? r.status,
    "Opened " + new Date(r.openedAt).toLocaleString(),
    r.closedAt ? "Closed " + new Date(r.closedAt).toLocaleString() : "",
    r.source?.length ? r.source.length + (r.source.length === 1 ? " message ref" : " message refs") : "",
  ]
    .filter(Boolean)
    .join(" · ");
const runSummary = (r: UpkeepRun) => {
  if (r.summary) return r.summary;
  if (r.changes?.length) return r.changes.map((c) => c.summary || `${c.op} ${c.target}`).join("; ");
  if (r.targets?.length) return r.targets.map((t) => `${t.op} ${t.path}`).join(", ");
  if (r.reason) return r.reason;
  return r.status === "skipped" ? "Skipped" : "No changes";
};

export default function BotLearning() {
  const params = useLocalSearchParams<{ id?: string | string[]; show?: string | string[] }>();
  const id = Array.isArray(params.id) ? params.id[0] : params.id;
  const rawShow = Array.isArray(params.show) ? params.show[0] : params.show;
  const show = rawShow && Object.hasOwn(TITLES, rawShow) ? (rawShow as keyof typeof TITLES) : undefined;
  const bot = useBot(id);
  const synced = useApp((state) => state.synced);
  const primaryHostId = useApp((state) => state.pairing?.serverId ?? null);
  const botHostId = learningHost(bot, primaryHostId);
  const member = useHostMember(botHostId);
  const supported = useHostCapability(SELF_IMPROVEMENT, botHostId);
  const policy = useHostCapability(LEARNING_POLICY_CAP, botHostId);
  const upkeepSupported = useHostCapability(UPKEEP, botHostId);
  const needsUpkeep = show === "upkeep" || show === "passes";
  const canLoad = !!bot && !member && supported && (!needsUpkeep || upkeepSupported);
  const runs = usePart("runs");
  const [loaded, setLoaded] = useState<{ id: string; view: Learning | null }>();
  const [busyId, setBusyId] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const saveSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeBotIdRef = useRef<string | undefined>(bot?.id);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    activeBotIdRef.current = bot?.id;
  }, [bot?.id]);
  const botId = bot?.id;
  const rpcTarget = botId ? { hostId: botHostId, rawBotId: parseScopedId(botId)?.rawId ?? botId } : null;
  const ownerHost = policy && canLoad ? botHostId : null;
  const learning = useLearning((s) => ownerHost ? s.hosts[ownerHost] : undefined);
  const ready = useApp(() => !!ownerHost && learningReady(ownerHost));
  useEffect(() => {
    if (ownerHost && ready) void loadLearning(ownerHost);
  }, [ownerHost, ready, botId]);
  const policyView = learning?.view;
  const agent = policyAvailable(policyView) ? policyView.agents.find((a) => a.id === rpcTarget?.rawBotId) : undefined;
  const waiting = learning?.queue.findLast((i) => i.change.agent?.botId === rpcTarget?.rawBotId)?.change.agent;
  const readLearning = useCallback(() => {
    if (!rpcTarget) return Promise.reject(new Error("This bot is gone."));
    return rpcTarget.hostId
      ? callHost<Learning>(rpcTarget.hostId, "botLearning", rpcTarget.rawBotId)
      : api.botLearning(rpcTarget.rawBotId);
  }, [rpcTarget?.hostId, rpcTarget?.rawBotId]);
  const writeLearning = useCallback(
    (patch: LearningPatch) => {
      if (!rpcTarget) return Promise.reject(new Error("This bot is gone."));
      return rpcTarget.hostId
        ? callHost<Learning>(rpcTarget.hostId, "setBotLearning", rpcTarget.rawBotId, patch)
        : api.setBotLearning(rpcTarget.rawBotId, patch);
    },
    [rpcTarget?.hostId, rpcTarget?.rawBotId],
  );
  // Read again after each turn: a turn adds signals, and a review changes things.
  const turns = (runs ?? []).filter((r) => r.status !== "Working").length;
  const reload = useCallback(() => {
    if (!canLoad || !botId) return () => {};
    let live = true;
    const seq = saveSeqRef.current;
    void attempt(readLearning()).then((v) => {
      if (!live || saveSeqRef.current !== seq) return;
      setLoaded({ id: botId, view: v ?? null });
    });
    return () => {
      live = false;
    };
  }, [botId, canLoad, readLearning]);
  useEffect(() => reload(), [reload, turns, policy]);
  const current = loaded?.id === botId ? loaded?.view : undefined;
  const view = current && policy ? { ...current, on: waiting?.on ?? agent?.on ?? false, hostOn: policyAvailable(policyView) && policyView.on } : current;
  const set = (patch: LearningPatch) => {
    if (!canLoad || !botId) return;
    const seq = ++saveSeqRef.current;
    if (view && !patch.keepSkill && !patch.retireSkill && !patch.restoreSkill) {
      setLoaded({ id: botId, view: {
        ...view,
        ...(patch.on !== undefined && { on: patch.on }),
        ...(patch.report !== undefined && { report: patch.report }),
        ...(patch.upkeep !== undefined && { upkeep: patch.upkeep }),
        ...(patch.passes && view.upkeepPasses && {
          upkeepPasses: view.upkeepPasses.map((p) => (p.id in patch.passes! ? { ...p, enabled: patch.passes![p.id] !== false } : p)),
        }),
        ...(typeof patch.maxChanges === "number" && { maxChanges: patch.maxChanges, maxChangesFrom: "bot" }),
        ...(patch.forgetSkill && { learnedSkills: view.learnedSkills?.filter((s) => s.name !== patch.forgetSkill) }),
      } });
    }
    const toast = patch.reset
      ? "Reset"
      : patch.forgetSkill
        ? "Skill removed"
        : patch.keepSkill
          ? "Skill kept"
          : patch.retireSkill
            ? "Skill retired"
            : patch.restoreSkill
              ? "Skill restored"
              : undefined;
    void attempt(writeLearning(patch), toast).then(async (v) => {
      if (!mountedRef.current || activeBotIdRef.current !== botId || seq !== saveSeqRef.current) return;
      // Read back on failure: an earlier, rapid change may already have succeeded.
      const saved = v ?? await attempt(readLearning());
      if (!mountedRef.current || activeBotIdRef.current !== botId || seq !== saveSeqRef.current) return;
      saveSeqRef.current++;
      setLoaded({ id: botId, view: saved ?? view ?? null });
    });
  };
  const openEvidenceChat = (link: Extract<SkillEvidenceLink, { type: "chat" }>) => {
    const scoped = parseScopedId(botId ?? id ?? "");
    const chatId = scoped ? scopeId(scoped.hostId, link.chatId) : link.chatId;
    openChat(chatId, typeof link.message === "number" ? { at: String(link.message) } : undefined);
  };
  const stopUpkeep = () => {
    if (!canLoad || !botId || !rpcTarget) return;
    setStopping(true);
    const stopReq: Promise<UpkeepStopResult> = rpcTarget.hostId
      ? callHost<UpkeepStopResult>(rpcTarget.hostId, "upkeepStop", rpcTarget.rawBotId)
      : api.upkeepStop(rpcTarget.rawBotId);
    void attempt(stopReq, "Stopped")
      .then(() => attempt(readLearning()))
      .then((v) => {
        if (mountedRef.current && activeBotIdRef.current === botId) {
          if (v) setLoaded({ id: botId, view: v });
        }
      })
      .finally(() => mountedRef.current && setStopping(false));
  };
  const undoRun = (run: UpkeepRun) => {
    if (!canLoad || !botId || !rpcTarget) return;
    const what = runSummary(run);
    Alert.alert(
      "Undo " + run.passId + "?",
      "This restores the previous files and records from " + new Date(run.at).toLocaleString() + (what ? ": " + what : "."),
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Undo",
          style: "destructive",
          onPress: () => {
            setBusyId(run.promoteId);
            const req: Promise<UpkeepUndoResult> = rpcTarget.hostId
              ? callHost<UpkeepUndoResult>(rpcTarget.hostId, "upkeepUndo", run.promoteId)
              : api.upkeepUndo(run.promoteId);
            void attempt(req)
              .then((res) => {
                if (res && !res.ok) Alert.alert("Can't undo", res.reason || "Could not undo this upkeep run.");
                return attempt(readLearning());
              })
              .then((v) => {
                if (mountedRef.current && activeBotIdRef.current === botId) {
                  if (v) setLoaded({ id: botId, view: v });
                }
              })
              .finally(() => mountedRef.current && setBusyId(undefined));
          },
        },
      ],
    );
  };
  const keep = (name: string) => set({ keepSkill: name });
  const retire = (name: string) =>
    Alert.alert("Retire the skill " + name + "?", (bot?.name ?? "This bot") + " stops loading this skill in new sessions, while keeping its record and measurement history so you can restore it later.", [
      { text: "Cancel", style: "cancel" },
      { text: "Retire", style: "destructive", onPress: () => set({ retireSkill: name }) },
    ]);
  const restore = (name: string) => set({ restoreSkill: name });
  const forget = (name: string) =>
    Alert.alert("Remove the skill " + name + "?", (bot?.name ?? "This bot") + " stops using what it learned here. Its other skills, memory and profile stay as they are.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => set({ forgetSkill: name }) },
    ]);
  const reset = () =>
    Alert.alert("Reset what " + (bot?.name ?? "this bot") + " noted?", "This forgets every correction, failure, change and count it kept for self-improvement. Its memory and profile stay as they are.", [
      { text: "Cancel", style: "cancel" },
      { text: "Reset", style: "destructive", onPress: () => set({ reset: true }) },
    ]);
  const title = show ? TITLES[show] : "Self-improvement";
  if (!bot) return <Page title={title}>{synced ? <EmptyState title="This bot is gone" /> : <Loading />}</Page>;
  if (member)
    return (
      <Page title={title}>
        <Group>
          <Row title={title} subtitle="Only the computer's owner can change this" disabled />
        </Group>
      </Page>
    );
  if (!supported || (needsUpkeep && !upkeepSupported))
    return (
      <Page title={title}>
        <Group>
          <Row title={title} subtitle="Update the app on your computer" disabled />
        </Group>
      </Page>
    );
  if (view === undefined) return <Page title={title}><Loading /></Page>;
  if (view === null)
    return (
      <Page title={title}>
        <EmptyState title={title + " didn't load"} action="Try again" onAction={reload} />
      </Page>
    );
  const upkeepEnabled = view.on && view.hostOn && view.upkeep !== false && view.upkeepHostOn !== false;
  if (show)
    return (
      <Page title={title}>
        <DetailList
          view={view}
          detail={show}
          busyId={busyId}
          upkeepEnabled={upkeepEnabled}
          togglePass={(passId, enabled) => set({ passes: { [passId]: enabled } })}
          keep={keep}
          retire={retire}
          restore={restore}
          forget={forget}
          openEvidenceChat={openEvidenceChat}
          undoRun={undoRun}
        />
      </Page>
    );
  const repairs = view.repairs ?? view.openRepairs ?? [];
  const upkeepRuns = view.upkeepRuns ?? [];
  const upkeepPasses = view.upkeepPasses ?? [];
  // What it learned, and any repair still open, stays in sight. The rest is for looking into, under More. An empty list is left out.
  const some = (list: [Detail, number][]) => list.filter(([, count]) => count > 0);
  const rows = some([["repairs", repairs.length], ["pending", view.pending.length], ["open", view.open.length], ["recent", view.recent.length], ["skills", view.learnedSkills?.length ?? 0]]);
  const moreRows = some([["passes", upkeepSupported ? upkeepPasses.length : 0], ["upkeep", upkeepSupported ? upkeepRuns.length : 0]]);
  const listRow = ([key, count]: [Detail, number]) => (
    <Row key={key} title={TITLES[key]} value={String(count)} chevron onPress={() => router.push({ pathname: "/bot/[id]/learning", params: { id: bot.id, show: key } })} />
  );
  const max = view.maxChanges;
  const upkeepStatusLine = view.upkeepHostOn === false ? "Off on this computer: Settings › Chat"
    : view.upkeepOnBattery && !view.upkeepRunning ? "Paused while on battery" : "Tidies memory and checks changes when the computer is quiet";
  const spentToday = upkeepSpendToday(view);
  return (
    <Page title="Self-improvement" caption={bot.name + " learns from corrections and failures, and changes its own memory and instructions. Changes that don't help are taken back."}>
      <Group>
        {policy && !agent ? (
          <Row title="Learn from chats" disabled subtitle={recoveryMessage(policyView) ?? (policyView ? LEARNING_COPY.agentUnavailable : "Loading…")} />
        ) : <Row
          title="Learn from chats"
          subtitle={!view.hostOn ? "Off on this computer: Settings › Chat" : view.running ? "Reviewing now" : view.lastRetro ? "Last review " + new Date(view.lastRetro.at).toLocaleString() : "No review yet"}
          toggled={view.on}
          disabled={!view.hostOn || !synced || (policy && !ready)}
          onToggle={(on) => {
            if (!policy) set({ on });
            else if (ownerHost && rpcTarget && ready && policyAvailable(policyView)) void changeAgentLearning(ownerHost, rpcTarget.rawBotId, on, policyView.revision);
          }}
        />}
        {!policy && <Row title="Tell me in Feed" subtitle="One post when a review changes something" toggled={view.report} disabled={!view.on || !view.hostOn} onToggle={(report) => set({ report })} />}
        {upkeepSupported && view.upkeep !== undefined && (
          <Row
            title="Background upkeep"
            subtitle={upkeepStatusLine}
            subtitleLines={0}
            toggled={view.upkeep}
            disabled={!view.on || !view.hostOn || view.upkeepHostOn === false}
            onToggle={(upkeep) => set({ upkeep })}
          />
        )}
        {upkeepSupported && view.upkeep !== undefined && spentToday !== undefined && <Row title={UPKEEP_SPEND_TITLE} subtitle={UPKEEP_SPEND_NOTE} subtitleLines={0} value={spentToday} />}
      </Group>
      {ownerHost && learning && !recoveryMessage(policyView) && (waiting || learning.message) && (
        <T variant="footnote" color={learning.message ? "danger" : "muted"} accessibilityLiveRegion="polite">
          {learning.message || (ready ? "Saving…" : LEARNING_COPY.notSavedYet)}
        </T>
      )}
      {ownerHost && ready && (learning?.held || (!policyView && learning?.message)) && !recoveryMessage(policyView) && (
        <Row title="Try again" tone="accent" onPress={() => void retryLearning(ownerHost)} />
      )}
      {upkeepSupported && view.upkeepRunning && (
        <Group>
          <Row
            title="Running now"
            subtitle={view.upkeepActivePass?.startedAt ? "Started " + new Date(view.upkeepActivePass.startedAt).toLocaleTimeString() : "In progress"}
          />
          <Row title={stopping ? "Stopping…" : "Stop upkeep"} tone="danger" disabled={stopping} onPress={stopUpkeep} />
        </Group>
      )}
      {rows.length ? <Group>{rows.map(listRow)}</Group> : <T color="muted" style={{ paddingHorizontal: space.xs }}>Nothing learned yet.</T>}
      <More>
        <Group>
          {max !== undefined && (view.on
            ? <ChoiceMenu title="Changes per review" subtitle={FROM[view.maxChangesFrom ?? "default"]} value={String(max)} options={CHANGES} onChange={(next) => set({ maxChanges: Number(next) })} />
            : <Row title="Changes per review" subtitle={FROM[view.maxChangesFrom ?? "default"]} value={String(max)} disabled />)}
          {moreRows.map(listRow)}
          <Row title="Reset…" tone="danger" disabled={!rows.some(([key]) => key !== "repairs")} onPress={reset} />
        </Group>
      </More>
    </Page>
  );
}

function DetailList({
  view,
  detail,
  busyId,
  upkeepEnabled,
  togglePass,
  keep,
  retire,
  restore,
  forget,
  openEvidenceChat,
  undoRun,
}: {
  view: Learning;
  detail: Detail;
  busyId?: string;
  upkeepEnabled: boolean;
  togglePass: (passId: string, enabled: boolean) => void;
  keep: (name: string) => void;
  retire: (name: string) => void;
  restore: (name: string) => void;
  forget: (name: string) => void;
  openEvidenceChat: (link: Extract<SkillEvidenceLink, { type: "chat" }>) => void;
  undoRun: (run: UpkeepRun) => void;
}) {
  if (detail === "passes")
    return (
      <Group>
        {(view.upkeepPasses ?? []).map((p) => (
          <Row
            key={p.id}
            title={p.id}
            subtitle={p.cadence + (p.lastRun ? " · Last " + new Date(p.lastRun).toLocaleString() : "")}
            toggled={p.enabled}
            disabled={!upkeepEnabled}
            onToggle={(enabled) => togglePass(p.id, enabled)}
          />
        ))}
      </Group>
    );
  if (detail === "repairs")
    return (
      <Group>
        {(view.repairs ?? view.openRepairs ?? []).map((r) => (
          <Row
            key={r.id}
            title={r.label}
            subtitle={[r.changed, repairMeta(r)].filter(Boolean).join("\n")}
            subtitleLines={4}
          />
        ))}
      </Group>
    );
  if (detail === "upkeep")
    return (
      <View style={{ gap: space.md }}>
        {(view.upkeepRuns ?? []).map((r) => (
          <View key={r.promoteId || r.runId + r.at}>
            <Label>
              {new Date(r.at).toLocaleString() + " · " + (UPKEEP_STATUS[r.status] ?? r.status) + (r.cost > 0 ? " · " + fmtUsd(r.cost) : "") + (r.recovered ? " · Recovered" : "")}
            </Label>
            <Group>
              <Row
                title={runSummary(r)}
                titleLines={4}
                subtitle={[
                  r.changes?.length > 1 ? r.changes.map((c) => `${c.target}: ${c.summary || c.op}`).join(" · ") : "",
                  [r.passId, r.model].filter(Boolean).join(" · "),
                ].filter(Boolean).join("\n")}
                subtitleLines={5}
              />
              {r.canUndo && !r.undone && (
                <Row
                  title={busyId === r.promoteId ? "Undoing…" : "Undo…"}
                  tone="danger"
                  disabled={busyId === r.promoteId}
                  onPress={() => undoRun(r)}
                />
              )}
            </Group>
          </View>
        ))}
      </View>
    );
  if (detail === "skills")
    return (
      <View style={{ gap: space.md }}>
        {(view.learnedSkills ?? []).map((s) => <SkillCard key={s.name} skill={s} keep={keep} retire={retire} restore={restore} forget={forget} openEvidenceChat={openEvidenceChat} />)}
      </View>
    );
  if (detail === "pending")
    return (
      <Group>
        {view.pending.map((p) => (
          <Row key={p.key} title={KIND[p.kind] + " · " + p.count + "× in " + p.chats.length + (p.chats.length === 1 ? " chat" : " chats")} subtitle={p.samples[0]} subtitleLines={3} />
        ))}
      </Group>
    );
  const list = detail === "open" ? view.open : view.recent;
  return (
    <View style={{ gap: space.md }}>
      {list.map((c) => (
        <View key={c.id}>
          <Label>{VERDICT[c.verdict] + " · " + c.target}</Label>
          <Group>
            <Row title={c.change} titleLines={3} subtitle={[c.reason ?? c.note, c.undo && "Undo: " + c.undo].filter(Boolean).join("\n")} subtitleLines={4} />
          </Group>
        </View>
      ))}
    </View>
  );
}

type SkillActions = Record<"keep" | "retire" | "restore" | "forget", (name: string) => void> & { openEvidenceChat: (link: Extract<SkillEvidenceLink, { type: "chat" }>) => void };

/** One learned skill: what it does and what to do with it. How it was learned and measured is under Details. */
function SkillCard({ skill: s, keep, retire, restore, forget, openEvidenceChat }: { skill: LearnedSkill } & SkillActions) {
  const [open, setOpen] = useState(false);
  const status = s.measure?.status;
  const isRetired = status === "retired";
  const nextReviewText = fmtDate(s.nextReview);
  const metaLines = [
    !isRetired && nextReviewText ? "Next review: " + nextReviewText : "",
    s.measure?.proxy ? "Measured by: " + s.measure.proxy : "",
    s.measure?.successCriterion ? "Works when: " + s.measure.successCriterion : "",
    s.measure?.rationale ? "Note: " + s.measure.rationale : "",
  ].filter(Boolean);
  return (
    <View>
      <Label>{s.name + " · " + skillStatus(s)}</Label>
      <Group>
        <Row title={s.description} titleLines={3} subtitle={isRetired ? "Not loaded in sessions" : undefined} />
        <Row title={open ? "Hide details" : "Details"} expanded={open} onPress={() => setOpen(!open)} />
        {open && <Row title="Instructions" subtitle={s.instructions} subtitleLines={0} />}
        {open && (s.trend || metaLines.length > 0) && (
          <Row title={s.trend ? "Trend: " + s.trend.summary : "Measurement"} titleLines={2} subtitle={metaLines.join("\n") || undefined} subtitleLines={0} />
        )}
        {open && (s.evidenceLinks ?? []).map((ev, idx) =>
          ev.type === "chat" && ev.available ? (
            <Row
              key={ev.chatId + ":" + ev.message + ":" + idx}
              title={"Learned from " + (ev.chatTitle || "Chat")}
              subtitle={ev.messageTime ? new Date(ev.messageTime).toLocaleDateString() : undefined}
              chevron
              onPress={() => openEvidenceChat(ev)}
            />
          ) : (
            <Row
              key={idx}
              title={"Learned from " + (ev.type === "chat" ? (ev.chatTitle || "Chat") : ev.label)}
              subtitle={ev.type === "chat" ? (ev.status || "no longer in the chat") : undefined}
              disabled
            />
          ),
        )}
        {isRetired && <Row title="Restore" tone="accent" onPress={() => restore(s.name)} />}
        {status !== "kept" && <Row title="Keep" tone="accent" onPress={() => keep(s.name)} />}
        {!isRetired && <Row title="Retire…" tone="danger" onPress={() => retire(s.name)} />}
        <Row title="Remove…" tone="danger" onPress={() => forget(s.name)} />
      </Group>
    </View>
  );
}
