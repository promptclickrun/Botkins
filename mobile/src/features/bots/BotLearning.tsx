// A bot's self-improvement and background upkeep, as on the computer (desktop/src/BotLearning.tsx):
// switches, daily upkeep limit, active pass Stop, open repairs, recent upkeep runs with Undo behind a confirm,
// and Reset behind a confirm. The owner's alone.
import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { BotLearning as Learning, LearningChange, LearningPatch, LearningPattern, LearnedSkill, RepairThread, SkillEvidenceLink, UpkeepRun, UpkeepUndoResult } from "@/link/types";
import { ChoiceMenu } from "@/features/settings/Chat";
import { useBot, useCapability, usePart } from "@/state/hooks";
import { api, attempt, callHost } from "@/state/link";
import { parseScopedId, scopeId } from "@/state/unified";
import { EmptyState, Group, Label, Loading, Page, Row, space, T } from "@/ui";

export const SELF_IMPROVEMENT = "self-improvement-v1";
export const UPKEEP = "upkeep-v1";
type Detail = "pending" | "open" | "recent" | "skills" | "repairs" | "passes" | "upkeep";
const TITLES: Record<Detail, string> = {
  pending: "Waiting to review",
  open: "Changes being watched",
  recent: "Recently decided",
  skills: "Learned skills",
  repairs: "Repair threads",
  passes: "Upkeep passes",
  upkeep: "Recent upkeep runs",
};
const FROM = { bot: "This bot's own number", computer: "The computer's default", default: "The default" } as const;
const KIND: Record<LearningPattern["kind"], string> = { correction: "Correction", preference: "Preference", tool_failure: "Tool failed", error: "Turn failed" };
const VERDICT: Record<LearningChange["verdict"], string> = { keep: "Keep", revert: "Take back", wait: "Watching", kept: "Kept", reverted: "Taken back" };
const UPKEEP_STATUS: Record<string, string> = { promoted: "Promoted", undone: "Undone", skipped: "Skipped", rejected: "Rejected" };
const SKILL_STATUS: Record<string, string> = { trial: "Trial", kept: "Kept", retired: "Retired" };
const REPAIR_STATUS: Record<string, string> = { open: "Open", repaired: "Repaired", expired: "Closed" };
const LIMIT_CHOICES = [0.1, 0.25, 0.5, 1, 2, 5];
const fmtUsd = (n: number) => "$" + (Number.isFinite(n) ? n : 0).toFixed(2);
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
  const { id, show } = useLocalSearchParams<{ id: string; show?: Detail }>();
  const bot = useBot(id);
  const supported = useCapability(SELF_IMPROVEMENT);
  const upkeepSupported = useCapability(UPKEEP);
  const runs = usePart("runs");
  const [view, setView] = useState<Learning | null>();
  const [busyId, setBusyId] = useState<string>();
  const [stopping, setStopping] = useState(false);
  // Read again after each turn: a turn adds signals, and a review changes things.
  const turns = (runs ?? []).filter((r) => r.status !== "Working").length;
  const reload = useCallback(() => {
    if (!supported) return () => {};
    let live = true;
    void attempt(api.botLearning(id)).then((v) => live && setView(v ?? null));
    return () => {
      live = false;
    };
  }, [id, supported]);
  useEffect(() => reload(), [reload, turns]);
  const set = (patch: LearningPatch) => {
    // The control moves at once; the computer's answer then replaces it.
    if (view && !patch.keepSkill && !patch.retireSkill && !patch.restoreSkill)
      setView({
        ...view,
        ...(patch.on !== undefined && { on: patch.on }),
        ...(patch.report !== undefined && { report: patch.report }),
        ...(patch.upkeep !== undefined && { upkeep: patch.upkeep }),
        ...(patch.upkeepLimit === null && { upkeepLimit: null, upkeepDailyCap: 0.25, upkeepLimitFrom: "default" as const }),
        ...(typeof patch.upkeepLimit === "number" && { upkeepLimit: patch.upkeepLimit, upkeepDailyCap: patch.upkeepLimit, upkeepLimitFrom: "bot" as const }),
        ...(patch.passes && view.upkeepPasses && {
          upkeepPasses: view.upkeepPasses.map((p) => (p.id in patch.passes! ? { ...p, enabled: patch.passes![p.id] !== false } : p)),
        }),
        ...(typeof patch.maxChanges === "number" && { maxChanges: patch.maxChanges, maxChangesFrom: "bot" as const }),
        ...(patch.forgetSkill && { learnedSkills: view.learnedSkills?.filter((s) => s.name !== patch.forgetSkill) }),
      });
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
    void attempt(api.setBotLearning(id, patch), toast).then((v) => v && setView(v));
  };
  const openEvidenceChat = (link: Extract<SkillEvidenceLink, { type: "chat" }>) => {
    const scoped = parseScopedId(id);
    const chatId = scoped ? scopeId(scoped.hostId, link.chatId) : link.chatId;
    router.push({
      pathname: "/chat/[id]",
      params: { id: chatId, ...(typeof link.message === "number" ? { at: String(link.message) } : {}) },
    });
  };
  const stopUpkeep = () => {
    setStopping(true);
    void attempt(api.upkeepStop(id), "Stopped")
      .then(() => attempt(api.botLearning(id)))
      .then((v) => v && setView(v))
      .finally(() => setStopping(false));
  };
  const undoRun = (run: UpkeepRun) => {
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
            const scoped = parseScopedId(id);
            const req: Promise<UpkeepUndoResult> = scoped
              ? callHost<UpkeepUndoResult>(scoped.hostId, "upkeepUndo", run.promoteId)
              : api.upkeepUndo(run.promoteId);
            void attempt(req)
              .then((res) => {
                if (res && !res.ok) Alert.alert("Can't undo", res.reason || "Could not undo this upkeep run.");
                return attempt(api.botLearning(id));
              })
              .then((v) => v && setView(v))
              .finally(() => setBusyId(undefined));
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
  if (!bot) return <Page title={title}><EmptyState title="This bot is gone" /></Page>;
  if (!supported)
    return (
      <Page title={title}>
        <Group>
          <Row title="Self-improvement" subtitle="Update the app on your computer" disabled />
        </Group>
      </Page>
    );
  if (view === undefined) return <Page title={title}><Loading /></Page>;
  if (view === null) return <Page title={title}><EmptyState title="Self-improvement didn't load" /></Page>;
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
  const rows: [Detail, number][] = [
    ...(repairs.length > 0 || upkeepSupported ? [["repairs", repairs.length] as [Detail, number]] : []),
    ["pending", view.pending.length],
    ["open", view.open.length],
    ["recent", view.recent.length],
    ...(view.learnedSkills ? [["skills", view.learnedSkills.length] as [Detail, number]] : []),
    ...(upkeepSupported && upkeepPasses.length > 0 ? [["passes", upkeepPasses.length] as [Detail, number]] : []),
    ...(upkeepSupported ? [["upkeep", upkeepRuns.length] as [Detail, number]] : []),
  ];
  const max = view.maxChanges;
  const dailyCap = view.upkeepDailyCap ?? 0.25;
  const spendToday = view.upkeepSpendToday ?? 0;
  const limitChoices = LIMIT_CHOICES.includes(dailyCap) ? LIMIT_CHOICES : [...LIMIT_CHOICES, dailyCap].sort((a, b) => a - b);
  const limitOptions = [
    { value: "default", label: "$0.25 (default)" },
    ...limitChoices.map((n) => ({ value: String(n), label: fmtUsd(n) })),
  ];
  const upkeepStatusLine =
    view.upkeepHostOn === false
      ? "Off on this computer: Settings › Chat"
      : view.upkeepRunning && view.upkeepActivePass
        ? "Running " + view.upkeepActivePass.passId + " now"
        : view.upkeepOnBattery
          ? "Paused while on battery"
          : view.upkeepBudgetReached
            ? "Daily upkeep limit reached until midnight"
            : "Quiet-moment and scheduled upkeep passes";
  return (
    <Page title="Self-improvement">
      <T color="muted" style={{ paddingHorizontal: space.xs }}>
        {bot.name} notes when you correct it, state a rule, or a tool fails, then quietly improves its own memory and instructions. Each change is measured and taken back if it didn't help.
      </T>
      <Group>
        <Row
          title="Learn from chats"
          subtitle={!view.hostOn ? "Off on this computer: Settings › Chat" : view.running ? "Reviewing now" : view.lastRetro ? "Last review " + new Date(view.lastRetro.at).toLocaleString() : "No review yet"}
          toggled={view.on}
          disabled={!view.hostOn}
          onToggle={(on) => set({ on })}
        />
        <Row title="Tell me in Feed" subtitle="One post when a review changes something" toggled={view.report} disabled={!view.on || !view.hostOn} onToggle={(report) => set({ report })} />
        {upkeepSupported && view.upkeep !== undefined && (
          <Row
            title="Background upkeep"
            subtitle={upkeepStatusLine}
            toggled={view.upkeep}
            disabled={!view.on || !view.hostOn || view.upkeepHostOn === false}
            onToggle={(upkeep) => set({ upkeep })}
          />
        )}
      </Group>
      {upkeepSupported && view.upkeepRunning && (
        <Group>
          <Row
            title={view.upkeepActivePass ? "Running " + view.upkeepActivePass.passId : "Upkeep running"}
            subtitle={view.upkeepActivePass?.startedAt ? "Started " + new Date(view.upkeepActivePass.startedAt).toLocaleTimeString() : "In progress"}
          />
          <Row title={stopping ? "Stopping…" : "Stop upkeep"} tone="danger" disabled={stopping} onPress={stopUpkeep} />
        </Group>
      )}
      {upkeepSupported && view.upkeep !== undefined && (
        <Group>
          {upkeepEnabled ? (
            <ChoiceMenu
              title="Daily upkeep limit"
              subtitle={fmtUsd(spendToday) + " / " + fmtUsd(dailyCap) + " today" + (view.upkeepBudgetReached ? " · Paused until midnight" : "")}
              value={view.upkeepLimit === null || view.upkeepLimit === undefined ? "default" : String(view.upkeepLimit)}
              options={limitOptions}
              onChange={(raw) => set({ upkeepLimit: raw === "default" ? null : Number(raw) })}
            />
          ) : (
            <Row
              title="Daily upkeep limit"
              subtitle={fmtUsd(spendToday) + " / " + fmtUsd(dailyCap) + " today"}
              value={view.upkeepLimit === null || view.upkeepLimit === undefined ? "$0.25" : fmtUsd(view.upkeepLimit)}
            />
          )}
        </Group>
      )}
      {max !== undefined && (
        <Group>
          <Row title="Changes per review" subtitle={FROM[view.maxChangesFrom ?? "default"]} value={String(max)} />
          <Row title="Fewer" tone="accent" disabled={max <= 1 || !view.on} onPress={() => set({ maxChanges: max - 1 })} />
          <Row title="More" tone="accent" disabled={max >= 10 || !view.on} onPress={() => set({ maxChanges: max + 1 })} />
        </Group>
      )}
      <Group>
        {rows.map(([key, count]) => (
          <Row key={key} title={TITLES[key]} value={String(count)} chevron={!!count} disabled={!count} onPress={() => router.push({ pathname: "/bot/[id]/learning", params: { id: bot.id, show: key } })} />
        ))}
      </Group>
      <Group>
        <Row title="Reset…" tone="danger" disabled={!rows.some(([k, count]) => k !== "upkeep" && k !== "repairs" && k !== "passes" && count)} onPress={reset} />
      </Group>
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
              {r.passId + " · " + (UPKEEP_STATUS[r.status] ?? r.status) + (r.cost > 0 ? " · " + fmtUsd(r.cost) : "") + (r.recovered ? " · Recovered" : "")}
            </Label>
            <Group>
              <Row
                title={runSummary(r)}
                titleLines={4}
                subtitle={[
                  r.changes?.length > 1 ? r.changes.map((c) => `${c.target}: ${c.summary || c.op}`).join(" · ") : "",
                  new Date(r.at).toLocaleString() + (r.model ? " · " + r.model : ""),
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
        {(view.learnedSkills ?? []).map((s) => {
          const status = s.measure?.status;
          const isRetired = status === "retired";
          const nextReviewText = fmtDate(s.nextReview);
          const metaLines = [
            !isRetired && nextReviewText ? "Next review: " + nextReviewText : isRetired ? "Retired (not loaded in sessions)" : "",
            s.measure?.proxy ? "Proxy: " + s.measure.proxy : "",
            s.measure?.successCriterion ? "Criterion: " + s.measure.successCriterion : "",
            s.measure?.rationale ? "Note: " + s.measure.rationale : "",
          ].filter(Boolean);
          const links = s.evidenceLinks ?? [];
          return (
            <View key={s.name}>
              <Label>{s.name + " · " + skillStatus(s)}</Label>
              <Group>
                <Row title={s.description} titleLines={3} subtitle={s.instructions} subtitleLines={12} />
                {(s.trend || metaLines.length > 0) && (
                  <Row
                    title={s.trend ? "Trend: " + s.trend.summary : "Measurement"}
                    titleLines={2}
                    subtitle={metaLines.join("\n") || undefined}
                    subtitleLines={6}
                  />
                )}
                {links.map((ev, idx) =>
                  ev.type === "chat" && ev.available ? (
                    <Row
                      key={ev.chatId + ":" + ev.message + ":" + idx}
                      title={"Evidence: " + (ev.chatTitle || "Chat")}
                      subtitle={ev.messageTime ? new Date(ev.messageTime).toLocaleDateString() : undefined}
                      chevron
                      onPress={() => openEvidenceChat(ev)}
                    />
                  ) : (
                    <Row
                      key={idx}
                      title={"Evidence: " + (ev.type === "chat" ? (ev.chatTitle || "Chat") : ev.label)}
                      subtitle={ev.type === "chat" ? (ev.status || "no longer in the chat") : undefined}
                      disabled
                    />
                  ),
                )}
                {isRetired ? (
                  <>
                    <Row title="Restore" tone="accent" onPress={() => restore(s.name)} />
                    <Row title="Keep" tone="accent" onPress={() => keep(s.name)} />
                  </>
                ) : (
                  <>
                    {status !== "kept" && <Row title="Keep" tone="accent" onPress={() => keep(s.name)} />}
                    <Row title="Retire…" tone="danger" onPress={() => retire(s.name)} />
                  </>
                )}
                <Row title="Remove…" tone="danger" onPress={() => forget(s.name)} />
              </Group>
            </View>
          );
        })}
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
