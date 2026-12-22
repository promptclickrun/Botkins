// A workflow's recent runs: each one's steps in order, with approve or reject, retry and cancel where they apply.
import { ChevronDown, ChevronRight, ExternalLink, KeyRound, TriangleAlert } from "lucide-react-native";
import { A2uiSurface } from "@/features/chat/A2uiSurface";
import { statusSurface } from "../../../../desktop/src/shared/statusSurface";
import { useState } from "react";
import { Alert, Linking, ScrollView, View } from "react-native";
import type { Workflow, WorkflowNode, WorkflowRun, WorkflowStepRun } from "@/link/types";
import { api, attempt } from "@/state/link";
import { Button, Dot, EmptyState, Field, Group, ReviewSheet, radius, Row, space, T, Tap, useShape, useTheme } from "@/ui";
import {
  canShowUncertainRetry,
  findGithubUncertainStep,
  GITHUB_UNCERTAIN_WARNING,
  hasGithubUncertainFailure,
  isGithubUncertainStep,
  resolveGithubUncertainDetails,
  workflowRunStatusLabel,
  workflowStepStatusLabel,
} from "./github";

export function durLabel(start?: number | null, end?: number | null) {
  if (!start) return "";
  const ms = Math.max(0, (end ?? Date.now()) - start);
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

export function statusTone(status: string): "success" | "warning" | "danger" | "accent" | undefined {
  if (status === "completed") return "success";
  if (status === "githubUncertain") return "warning";
  if (status === "failed") return "danger";
  if (status === "waiting_approval") return "warning";
  if (status === "running") return "accent";
  return undefined;
}

/** Steps in the order the workflow draws them, then any the run has that the workflow no longer does. */
function ordered(run: WorkflowRun, nodes: WorkflowNode[]): WorkflowStepRun[] {
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  return Object.values(run.steps).sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || (order.get(a.nodeId) ?? 99) - (order.get(b.nodeId) ?? 99));
}

export function RunsView({ workflow, runs, nodes, canUse, canApprove = canUse, isOwner = true, canManage = isOwner && canUse, runId, inline = false }: {
  workflow: Workflow; runs: WorkflowRun[]; nodes: WorkflowNode[]; canUse: boolean; canApprove?: boolean; isOwner?: boolean; canManage?: boolean; runId?: string;
  /** On the flow's own page, which already scrolls. */
  inline?: boolean;
}) {
  const shape = useShape();
  const [showAll, setShowAll] = useState(false);
  const [open, setOpen] = useState<string | null>(runId ?? runs[0]?.id ?? null);
  // A review link must never substitute the latest approval if its run has dropped out of history.
  const focused = !showAll && runId;
  const visible = focused ? runs.filter((run) => run.id === focused) : runs.slice(0, 30);
  if (focused && !visible.length) return <EmptyState title="Run no longer available" action="See all runs" onAction={() => setShowAll(true)} />;
  if (!runs.length && inline) return <T color="muted">No runs yet.</T>;
  if (!runs.length)
    return (
      <View style={{ flex: 1, padding: space.lg }}>
        <EmptyState title="No runs yet" text={`Tap Run now on Design to test ${workflow.name}, or wait for its trigger.`} />
      </View>
    );
  const list = (
    <>
      {visible.map((run) => (
        <RunCard key={run.id} run={run} nodes={nodes} canUse={canUse} canApprove={canApprove} canManage={canManage} isOwner={isOwner} open={open === run.id} onToggle={() => setOpen(open === run.id ? null : run.id)} />
      ))}
      {!!focused && runs.length > 1 && <Button title="See all runs" variant="ghost" onPress={() => setShowAll(true)} />}
    </>
  );
  if (inline) return <View style={{ gap: space.md }}>{list}</View>;
  return <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md, maxWidth: shape.wide ? 760 : undefined, width: "100%", alignSelf: "center" }}>{list}</ScrollView>;
}

function RunCard({ run, nodes, canUse, canApprove, canManage, isOwner, open, onToggle }: { run: WorkflowRun; nodes: WorkflowNode[]; canUse: boolean; canApprove: boolean; canManage: boolean; isOwner: boolean; open: boolean; onToggle: () => void }) {
  const { colors } = useTheme();
  const [note, setNote] = useState("");
  const Chevron = open ? ChevronDown : ChevronRight;
  const steps = ordered(run, nodes);
  const failed = steps.find((s) => s.status === "failed");
  const uncertain = hasGithubUncertainFailure(run);
  const uncertainStep = findGithubUncertainStep(run);
  const uncertainDetails = uncertain ? resolveGithubUncertainDetails(run, nodes) : null;
  const showUncertainRetry = canShowUncertainRetry({ run, isOwner, canUse });
  const pendingApproval = run.pendingApproval;
  const respond = (decision: "approved" | "rejected") => {
    if (!pendingApproval) return;
    void attempt(api.workflowRespondApproval(run.id, pendingApproval.nodeId, decision, note.trim() || undefined), decision === "approved" ? "Approved" : "Rejected").then(() => setNote(""));
  };
  const confirmUncertainRetry = (targetNodeId?: string | null) => {
    if (!uncertainDetails) return;
    Alert.alert(uncertainDetails.confirmTitle, uncertainDetails.confirmMessage, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Retry anyway",
        style: "destructive",
        onPress: () =>
          void attempt(
            api.workflowRetryRun(run.id, targetNodeId ?? uncertainDetails.nodeId ?? null, { allowUncertainRetry: true }),
            "Retrying",
          ),
      },
    ]);
  };
  return (
    <Group>
      <Tap onPress={onToggle} accessibilityRole="button" accessibilityState={{ expanded: open }} style={{ flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md }}>
        <Dot tone={statusTone(uncertain ? "githubUncertain" : run.status)} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T variant="callout" weight="700">
            {workflowRunStatusLabel(run)}
          </T>
          <T variant="footnote" color="muted" numberOfLines={1}>
            {[
              uncertainDetails?.summary,
              run.replay ? "Replayed event" : run.manual ? "Run by hand" : run.triggerKind || "Event",
              new Date(run.startedAt).toLocaleString(),
              durLabel(run.startedAt, run.finishedAt),
            ]
              .filter(Boolean)
              .join(" · ")}
          </T>
        </View>
        <Chevron size={18} color={colors.muted} />
      </Tap>

      {run.status === "waiting_approval" && pendingApproval && canApprove && (
        <ReviewSheet key={pendingApproval.nodeId} title={pendingApproval.label} bodyHasTitle
          preview={<T variant="subhead">{pendingApproval.message}</T>} choices={["Approve", "Reject"]} actions={
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <Button title="Approve" onPress={() => respond("approved")} />
            <Button title="Reject" variant="secondary" onPress={() => respond("rejected")} />
          </View>
        }>
          <A2uiSurface rich chatId="" surface={statusSurface({ id: `workflow-${run.id}`, title: pendingApproval.label, caption: run.workflowName, summary: pendingApproval.message })} />
          {!!pendingApproval.noteField && <Field placeholder="Add a note (optional)" value={note} onChangeText={setNote} />}
        </ReviewSheet>
      )}

      {open && (
        <View style={{ paddingHorizontal: space.md, paddingBottom: space.md }}>
          {uncertainDetails && (
            <View style={{ padding: space.sm, borderRadius: radius.sm, backgroundColor: colors.warningSoft, marginBottom: space.sm, gap: space.xs }}>
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                <TriangleAlert size={14} color={colors.warning} />
                <T variant="footnote" style={{ flex: 1, color: colors.warning }} weight="700">
                  {uncertainDetails.statusLabel}
                </T>
              </View>
              <T variant="footnote">
                {uncertainDetails.summary} — {GITHUB_UNCERTAIN_WARNING}
              </T>
              <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
                {!!uncertainDetails.url && (
                  <Button
                    title={uncertainDetails.target ? `Open ${uncertainDetails.target}` : "Open on GitHub"}
                    icon={ExternalLink}
                    variant="secondary"
                    size="sm"
                    onPress={() => void Linking.openURL(uncertainDetails.url!).catch(() => {})}
                  />
                )}
                {showUncertainRetry && (
                  <Button
                    title="Retry anyway"
                    variant="danger"
                    size="sm"
                    onPress={() => confirmUncertainRetry(uncertainDetails.nodeId)}
                  />
                )}
              </View>
            </View>
          )}
          {!!run.error && !uncertainDetails && (
            <View style={{ padding: space.sm, borderRadius: radius.sm, backgroundColor: colors.dangerSoft, marginBottom: space.sm }}>
              <T variant="footnote" color="danger">
                {run.error}
              </T>
            </View>
          )}
          {steps.map((step, i) => {
            const stepUncertain = isGithubUncertainStep(step) || uncertainStep?.nodeId === step.nodeId;
            return (
              <View key={step.nodeId} style={{ flexDirection: "row", gap: space.md }}>
                <View style={{ alignItems: "center", width: 12 }}>
                  <View style={{ marginTop: 6 }}>
                    <Dot tone={statusTone(stepUncertain ? "githubUncertain" : step.status)} />
                  </View>
                  {i < steps.length - 1 && <View style={{ flex: 1, width: 2, backgroundColor: colors.line, marginTop: 4 }} />}
                </View>
                <View style={{ flex: 1, paddingBottom: space.md, gap: space.xs }}>
                  <T variant="footnote" weight="700">
                    {step.label}
                  </T>
                  <T variant="caption" color="muted">
                    {[workflowStepStatusLabel(step, run), step.branch ? `took ${step.branch}` : "", durLabel(step.startedAt, step.finishedAt)].filter(Boolean).join(" · ")}
                  </T>
                  {!!(step.error || step.summary) && (
                    <T variant="footnote" color={step.error ? "danger" : "ink2"} numberOfLines={6} selectable>
                      {step.error || step.summary}
                    </T>
                  )}
                  {Array.isArray(step.credentialUses) && step.credentialUses.length > 0 && (
                    <View style={{ gap: 4, paddingTop: 4, borderTopWidth: 1, borderTopColor: colors.line }}>
                      {step.credentialUses.map((use, idx) => (
                        <View key={use.id || `${use.credentialId}-${idx}`} style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                          <KeyRound size={11} color={colors.warning} />
                          <T variant="caption" weight="700">
                            {use.credentialName}
                          </T>
                          {!!use.destination && (
                            <T variant="caption" color="muted" numberOfLines={1}>
                              {use.destination}
                            </T>
                          )}
                          <T variant="caption" color="muted">
                            {use.operationLabel || use.operation}
                          </T>
                          <T variant="caption" weight="700" color={use.outcome === "allowed" ? "success" : "danger"}>
                            {use.outcome}
                          </T>
                          {!!use.reason && (
                            <T variant="caption" color="muted">
                              {use.reason}
                            </T>
                          )}
                        </View>
                      ))}
                    </View>
                  )}
                </View>
              </View>
            );
          })}
          {(canUse || canManage) && (
            <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
              {canUse && run.status === "failed" && <Button title={failed ? `Retry ${failed.label}` : "Retry"} size="sm" onPress={() => void attempt(api.workflowRetryRun(run.id, failed?.nodeId), "Retrying")} />}
              {canManage && (run.status === "running" || run.status === "waiting_approval") && <Button title="Cancel run" variant="danger" size="sm" onPress={() => void attempt(api.workflowCancelRun(run.id), "Run cancelled")} />}
            </View>
          )}
        </View>
      )}
      {!open && run.status === "failed" && failed && (
        <Row
          title={uncertainDetails ? uncertainDetails.statusLabel : failed.label}
          subtitle={uncertainDetails ? uncertainDetails.summary : failed.error}
          subtitleLines={2}
          tone={uncertainDetails ? undefined : "danger"}
        />
      )}
    </Group>
  );
}
