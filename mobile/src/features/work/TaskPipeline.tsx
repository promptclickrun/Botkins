// A task's pipeline on the phone ("task-pipelines-v1"): the stage strip, the open gate's approve and send back, the
// stage history, and the pipeline picker used on a task, an Epic and a project. The plain logic is shared with the
// desktop app in desktop/src/shared/taskPipelines.ts (re-exported as ./pipelines).
import { Check, CircleDot, GitMerge, Workflow as WorkflowIcon } from "lucide-react-native";
import { useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { openChat } from "@/features/chat/navigate";
import { A2uiSurface } from "@/features/chat/A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import { panelText } from "../../../../desktop/src/shared/legacyCard";
import type { Bot, BotTask } from "@/link/types";
import { useWorkflows } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, Chip, Field, InlineCard, Label, radius, ReviewSheet, space, T, Tap, tint, useTheme } from "@/ui";
import { gateActions, gateLabel, outcomeLabel, pipelinesFor, shortDuration, stageProgress, type TaskPipeline } from "./pipelines";
import { actorDisplayName, type PersonOption } from "./taskViews";

/** The pipeline chips: none, the built-in Software pipeline and the computer's own (a project's own only for it). */
export function PipelineChips({ projectId, value, onChange, none = "None", disabled }: { projectId?: string | null; value: string | null; onChange: (id: string | null) => void; none?: string; disabled?: boolean }) {
  const workflows = useWorkflows();
  const list = pipelinesFor(workflows, projectId ?? null);
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ marginHorizontal: -space.xl }} contentContainerStyle={{ paddingHorizontal: space.xl, gap: space.sm }} pointerEvents={disabled ? "none" : "auto"}>
      <Chip label={none} selected={!value} onPress={() => onChange(null)} />
      {list.map((p) => (
        <Chip key={p.id} label={p.name} icon={WorkflowIcon} selected={value === p.id} onPress={() => onChange(p.id)} />
      ))}
    </ScrollView>
  );
}

/** The stage strip, the gate's controls and the stage history of a task in a pipeline. */
export function TaskPipelinePanel({ task, pipeline, bots, people, readOnly, onApproved }: { task: BotTask; pipeline: TaskPipeline; bots: readonly Bot[]; people: readonly PersonOption[]; readOnly: boolean; onApproved: () => void }) {
  const { colors } = useTheme();
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const strip = stageProgress(task, pipeline);
  const words = gateActions(task);
  const text = task.result || task.body;
  const result = text && <A2uiSurface rich panel="markdown" chatId="" surface={panelText(text, "body")} />;
  const gateContext = task.gate && words && <A2uiSurface rich chatId="" surface={statusSurface({
    id: `gate-${task.id}-${task.stageId}`, title: task.title,
    caption: task.gate.waitingOn.length ? `Waiting on ${task.gate.waitingOn.map((a) => actorDisplayName(a, bots, people)).join(", ")}.` : undefined,
    summary: words.prompt,
  })} />;
  const decide = async (decision: "approve" | "send_back") => {
    if (busy) return;
    setBusy(true);
    const ok = await attempt(api.taskStageGate(task.id, decision, note.trim()), decision === "approve" ? words?.approve ?? "Approved" : "Sent back");
    setBusy(false);
    if (ok !== undefined) {
      setSending(false);
      setNote("");
      if (decision === "approve") onApproved();
    }
  };
  const history = [...(task.stageHistory ?? [])].reverse();
  return (
    <View style={{ gap: space.md }}>
      <View style={{ padding: space.md, gap: space.sm, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.line }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <WorkflowIcon size={14} color={colors.accentText} />
          <T variant="caption" weight="600" color="accentText" style={{ flex: 1 }}>
            {pipeline.name + " pipeline"}
          </T>
          {!!task.branch && (
            <Tap onPress={() => task.threadChatId && openChat(task.threadChatId)} feel="select" accessibilityLabel={"Open the worktree thread on " + task.branch} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <GitMerge size={12} color={colors.muted} />
              <T variant="caption" color="muted" numberOfLines={1} style={{ maxWidth: 160, fontFamily: "Menlo" }}>
                {task.branch}
              </T>
            </Tap>
          )}
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View accessibilityRole="list" style={{ flexDirection: "row", gap: 4 }}>
            {strip.map((s) => {
              const tone = s.state === "done" ? colors.accent : s.state === "waiting" ? colors.warning : s.state === "current" ? colors.accent : colors.line;
              return (
                <View
                  key={s.id}
                  accessibilityLabel={s.name + ", " + (s.state === "waiting" ? "waiting at its gate" : s.state) + ". Gate: " + s.gateLabel}
                  style={{ minWidth: 70, paddingHorizontal: space.sm, paddingVertical: 6, gap: 2, borderTopWidth: 3, borderTopColor: tone, borderRadius: radius.sm, backgroundColor: s.state === "waiting" ? colors.warningSoft : s.state === "current" ? tint(colors.accent, 0.08) : "transparent" }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    {s.state === "done" ? <Check size={11} color={colors.accentText} /> : s.state !== "upcoming" ? <CircleDot size={11} color={s.state === "waiting" ? colors.warning : colors.accentText} /> : null}
                    <T variant="caption" weight="600" numberOfLines={1}>
                      {s.name}
                    </T>
                  </View>
                  <T variant="caption" color="muted" numberOfLines={1}>
                    {s.state === "waiting" ? "Waiting" : s.state === "current" && s.forMs !== undefined ? shortDuration(s.forMs) : s.state === "done" ? " " : gateLabel(s.gate)}
                  </T>
                </View>
              );
            })}
          </View>
        </ScrollView>
        {task.gate && words && (
          <View style={{ gap: space.sm }}>
            {readOnly ? gateContext : <ReviewSheet title={task.title} bodyHasTitle preview={result}
              choices={words.sendBack ? [words.approve, words.sendBack] : [words.approve]} actions={sending ? <>
              <Button title={words.sendBack ?? "Send back"} disabled={busy || !note.trim()} loading={busy} onPress={() => void decide("send_back")} />
              <Button title="Cancel" variant="secondary" disabled={busy} onPress={() => setSending(false)} />
            </> : <>
              <Button title={words.approve} icon={task.gate.reason === "bring_in" ? GitMerge : Check} loading={busy} disabled={busy} onPress={() => void decide("approve")} />
              {words.sendBack && <Button title={words.sendBack} variant="secondary" disabled={busy} onPress={() => setSending(true)} />}
            </>}>
              {gateContext}
              {result}
              {sending && <Field label="Note" placeholder="What should change? Its bot continues in the same chat or worktree." value={note} onChangeText={setNote} area />}
            </ReviewSheet>}
          </View>
        )}
      </View>
      {history.length > 0 && (
        <View style={{ gap: space.xs }}>
          <Label>{"Stage history · " + (task.stageHistory?.length ?? 0)}</Label>
          <InlineCard>
            {history.map((h, i) => (
              <View key={`${h.stageId}:${h.enteredAt}:${i}`} style={{ gap: space.xs, borderTopWidth: i ? StyleSheet.hairlineWidth : 0, borderColor: colors.lineStrong, paddingTop: i ? space.md : 0 }}>
                <T variant="subhead" color="accentText" weight="600">{outcomeLabel(h.outcome)}</T>
                <T variant="headline">{h.name}</T>
                <T variant="footnote" color="muted">{[h.exitedAt ? shortDuration(h.exitedAt - h.enteredAt) : "In it now", h.byName].filter(Boolean).join(" · ")}</T>
                {!!h.note && <T selectable>{h.note}</T>}
              </View>
            ))}
          </InlineCard>
        </View>
      )}
    </View>
  );
}
