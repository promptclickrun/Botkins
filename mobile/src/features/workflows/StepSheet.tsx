// Edits one trigger or step of a workflow draft. Changes stay in the draft until the designer saves it.
import * as Clipboard from "expo-clipboard";
import { CheckCircle2, Copy, ExternalLink, KeyRound, Plus, RefreshCw, Trash2, TriangleAlert, X } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Linking, View } from "react-native";
import type { WorkflowGithubCatalog, WorkflowGithubDelivery, WorkflowGithubStatus, WorkflowNode, WorkflowRun, WorkflowTriggerKind } from "@/link/types";
import { useBots, useCapability, useChats, useModelsFor, usePart, useRoutines, useWorkflows } from "@/state/hooks";
import { externalActors, workflowTarget, type ExternalChoice } from "../../../../desktop/src/shared/externalActors";
import type { ExternalPrincipalSummary } from "../../../../desktop/src/shared/externalAgents";
import { useExternalActors } from "../work/useExternalActors";
import { api, attempt } from "@/state/link";
import { showToast } from "@/state/store";
import { Button, Field, Group, IconButton, Label, radius, Row, Segmented, Sheet, space, T, useTheme } from "@/ui";
import type { NodeFieldAnalysis } from "./fields";
import {
  deriveGithubAccessAlerts,
  extractCanonicalEvents,
  extractConfiguredRepos,
  GITHUB_UNCERTAIN_WARNING,
  isIssueOnlyGithubTrigger,
  latestGithubUncertainRunForNode,
  normalizeLabelColor,
  PR_ONLY_ACTIONS,
  resolveGithubUncertainDetails,
  resolveOutputTargetRepos,
  shouldClearLabelsOnRepoChange,
  WORKFLOW_GITHUB_ACTION_OPTIONS,
  WORKFLOW_GITHUB_EVENT_GROUPS,
  type WorkflowGithubAction,
} from "./github";
import {
  GithubAccessAlertsMobile,
  GithubDeliveriesModal,
  GithubDeliveryPreviewCard,
  GithubLabelPickerModal,
  GithubPeoplePickerModal,
  GithubRepoPickerModal,
  SelectedChipRow,
} from "./GithubPickers";
import { CONDITION_OPS, DAYS, DESTINATIONS, GOAL_CATEGORIES, KIND_LABEL, newTrigger, OP_LABEL, OPS_WITHOUT_VALUE, TASK_STATUSES, TRIGGER_KINDS, TRIGGER_LABEL } from "./graph";
import { Choice, TemplateField } from "./parts";
import { CredentialsSection } from "./CredentialsSection";
import { ChannelTargets, useChannelDestinations } from "@/features/work/ChannelTargets";
import { CHANNEL_NOTIFY } from "@/features/work/channelNotify";
import { Modal } from "@/ui/Modal";

type Props = {
  workflowId: string;
  triggerNodes: WorkflowNode[];
  runs?: WorkflowRun[];
  isOwner?: boolean;
  autoOpenCredentials?: boolean;
  onAutoOpenCredentialsHandled?: () => void;
  node: WorkflowNode | null;
  analysis?: NodeFieldAnalysis;
  canRemove: boolean;
  onChange: (node: WorkflowNode) => void;
  onRemove: () => void;
  onClose: () => void;
  onReplayed?: () => void;
};

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ");
const problemsFor = (analysis: NodeFieldAnalysis | undefined, prop: string) => analysis?.problems.filter((p) => p.prop === prop && p.kind === "missing").map((p) => p.field);

export function StepSheet({ workflowId, triggerNodes, runs, isOwner = true, autoOpenCredentials, onAutoOpenCredentialsHandled, node, analysis, canRemove, onChange, onRemove, onClose, onReplayed }: Props) {
  return (
    <Modal visible={!!node} animationType="slide" presentationStyle="pageSheet" supportedOrientations={["portrait", "landscape", "landscape-left", "landscape-right"]} onRequestClose={onClose}>
      {node && (
        <StepBody
          workflowId={workflowId}
          triggerNodes={triggerNodes}
          runs={runs}
          isOwner={isOwner}
          autoOpenCredentials={autoOpenCredentials}
          onAutoOpenCredentialsHandled={onAutoOpenCredentialsHandled}
          node={node}
          analysis={analysis}
          canRemove={canRemove}
          onChange={onChange}
          onRemove={onRemove}
          onClose={onClose}
          onReplayed={onReplayed}
        />
      )}
    </Modal>
  );
}

function StepBody({ workflowId, triggerNodes, runs, isOwner = true, autoOpenCredentials, onAutoOpenCredentialsHandled, node: given, analysis, canRemove, onChange, onRemove, onClose, onReplayed }: Props & { node: WorkflowNode }) {
  const [node, setNode] = useState(given);
  useEffect(() => setNode(given), [given.id]);
  const set = (patch: Partial<WorkflowNode>) => setNode((n) => ({ ...n, ...patch }));
  const cfg = node.config ?? {};
  const setConfig = (patch: Record<string, unknown>) => setNode((n) => ({ ...n, config: { ...n.config, ...patch } }));
  const fields = analysis?.available ?? [];
  const done = () => {
    onChange({ ...node, label: node.label.trim() || (node.kind === "trigger" ? TRIGGER_LABEL[node.triggerKind ?? "manual"] : KIND_LABEL[node.kind]) });
    onClose();
  };
  const title = node.kind === "trigger" ? "Trigger" : KIND_LABEL[node.kind];
  return (
    <Sheet title={title} action="Done" onAction={done} onClose={onClose}>
      <View style={{ gap: space.xl }}>
        <Field label="Name" value={node.label} onChangeText={(label) => set({ label })} maxLength={80} />
        {node.kind === "trigger" && (
          <TriggerEditor
            workflowId={workflowId}
            node={node}
            isOwner={isOwner}
            setConfig={setConfig}
            onReplayed={onReplayed}
            setKind={(triggerKind) =>
              set({
                triggerKind,
                label: node.label === TRIGGER_LABEL[node.triggerKind ?? "manual"] ? TRIGGER_LABEL[triggerKind] : node.label,
                config: newTrigger(triggerKind, node.id).config,
              })
            }
          />
        )}
        {(node.kind === "agent" || node.kind === "model") && (
          <AskEditor
            workflowId={workflowId}
            node={node}
            triggerNodes={triggerNodes}
            isOwner={isOwner}
            autoOpenCredentials={autoOpenCredentials}
            onAutoOpenCredentialsHandled={onAutoOpenCredentialsHandled}
            setConfig={setConfig}
            fields={fields}
            analysis={analysis}
          />
        )}
        {node.kind === "condition" && <ConditionEditor cfg={cfg} setConfig={setConfig} fields={fields.map((f) => f.name)} />}
        {node.kind === "approval" && (
          <>
            <TemplateField label="What to ask" value={cfg.message ?? ""} onChange={(message) => setConfig({ message })} fields={fields} problems={problemsFor(analysis, "message")} placeholder="Okay to post this?" />
            <Field label="Save the reviewer's note as" hint="Later steps can use it as a field." value={cfg.noteField ?? ""} onChangeText={(noteField) => setConfig({ noteField: noteField.replace(/[^a-zA-Z0-9_.-]/g, "") || undefined })} autoCapitalize="none" autoCorrect={false} mono />
            <T variant="footnote" color="muted">
              The run waits on the Approved or Rejected lane. A rejection with nothing on its lane ends the run.
            </T>
          </>
        )}
        {node.kind === "output" && (
          <OutputEditor
            workflowId={workflowId}
            nodeId={node.id}
            triggerNodes={triggerNodes}
            runs={runs}
            isOwner={isOwner}
            onRetried={onReplayed}
            cfg={cfg}
            setConfig={setConfig}
            fields={fields}
            analysis={analysis}
          />
        )}
        {canRemove && <Button title={node.kind === "trigger" ? "Remove trigger" : "Remove step"} variant="danger" icon={Trash2} onPress={() => Alert.alert(`Remove “${node.label || title}”?`,
          node.kind === "trigger" ? "Its settings go with it." : "Its settings go with it. The steps around it stay joined.", [
            { text: "Cancel", style: "cancel" },
            { text: node.kind === "trigger" ? "Remove trigger" : "Remove step", style: "destructive", onPress: () => { onRemove(); onClose(); } },
          ])} />}
      </View>
    </Sheet>
  );
}

function TriggerEditor({
  workflowId,
  node,
  isOwner = true,
  setConfig,
  setKind,
  onReplayed,
}: {
  workflowId: string;
  node: WorkflowNode;
  isOwner?: boolean;
  setConfig: (patch: Record<string, unknown>) => void;
  setKind: (kind: WorkflowTriggerKind) => void;
  onReplayed?: () => void;
}) {
  const cfg = node.config ?? {};
  const bots = useBots();
  const routines = useRoutines();
  const owner = usePart("meta")?.you?.kind !== "member";
  const hasGeofences = useCapability("geofences-v1");
  const kind = node.triggerKind ?? "manual";
  const triggerKinds = TRIGGER_KINDS.filter((k) => k !== "geofence" || kind === "geofence" || (owner && hasGeofences));
  const botOptions = [{ value: "", label: "Any bot" }, ...bots.map((b) => ({ value: b.id, label: b.name }))];
  return (
    <View style={{ gap: space.lg }}>
      <Choice label="Starts when" options={triggerKinds.map((k) => ({ value: k, label: TRIGGER_LABEL[k] }))} value={kind} onChange={setKind} />
      {kind === "geofence" && (
        <>
          <Field
            label="Place name"
            hint="Matches a place configured in Settings > Location on your phone (or * for any place)."
            value={cfg.label ?? ""}
            onChangeText={(label) => setConfig({ label })}
            placeholder="Home"
          />
          <Choice
            label="When"
            options={[
              { value: "enter", label: "Arriving (enter)" },
              { value: "exit", label: "Leaving (exit)" },
              { value: "both", label: "Arriving or leaving" },
            ]}
            value={cfg.event ?? "enter"}
            onChange={(event: string) => setConfig({ event })}
          />
        </>
      )}
      {kind === "manual" && <T variant="footnote" color="muted">Runs when someone taps Run now, here or on the computer, even while paused.</T>}
      {kind === "schedule" && (
        <>
          <Choice label="How often" options={(["daily", "weekdays", "weekly", "custom"] as const).map((v) => ({ value: v, label: cap(v) }))} value={cfg.cadence ?? "daily"} onChange={(cadence: string) => setConfig({ cadence })} />
          {cfg.cadence === "custom" ? (
            <Field label="Cron" hint="Five fields, e.g. 0 9 * * 1-5" value={cfg.cron ?? ""} onChangeText={(cron) => setConfig({ cron })} autoCapitalize="none" autoCorrect={false} mono />
          ) : (
            <Field label="Time" hint="24-hour, e.g. 09:00" value={cfg.time ?? "09:00"} onChangeText={(time) => setConfig({ time })} keyboardType="numbers-and-punctuation" maxLength={5} />
          )}
          {cfg.cadence === "weekly" && <Choice label="Days" multi options={DAYS.map((d) => ({ value: d, label: cap(d) }))} value={cfg.days ?? []} onChange={(days: string[]) => setConfig({ days })} />}
          <Field label="Time zone" hint="Leave empty for the computer's." value={cfg.timezone ?? ""} onChangeText={(timezone) => setConfig({ timezone: timezone || undefined })} autoCapitalize="none" autoCorrect={false} placeholder="America/Chicago" />
        </>
      )}
      {kind === "task" && (
        <>
          <Segmented options={[{ value: "status_changed", label: "Moves" }, { value: "created", label: "Is created" }]} value={cfg.event === "created" ? "created" : "status_changed"} onChange={(event) => setConfig({ event })} />
          {cfg.event !== "created" && <Choice label="Moves to" options={[{ value: "", label: "Any status" }, ...TASK_STATUSES.map((s) => ({ value: s, label: cap(s) }))]} value={cfg.toStatus ?? ""} onChange={(toStatus: string) => setConfig({ toStatus: toStatus || undefined })} />}
          <Choice label="Bot" options={botOptions} value={cfg.botId ?? ""} onChange={(botId: string) => setConfig({ botId: botId || undefined, botName: undefined })} />
          <Field label="Title contains" value={cfg.titleContains ?? ""} onChangeText={(titleContains) => setConfig({ titleContains: titleContains || undefined })} />
        </>
      )}
      {kind === "chat" && (
        <>
          <Choice label="Bot" options={botOptions} value={cfg.botId ?? ""} onChange={(botId: string) => setConfig({ botId: botId || undefined })} />
          <Field label="Message contains" value={cfg.textContains ?? ""} onChangeText={(textContains) => setConfig({ textContains: textContains || undefined })} />
          <Group>
            <Row title="Only when a bot is mentioned" toggled={!!cfg.mentionOnly} onToggle={(mentionOnly) => setConfig({ mentionOnly })} />
          </Group>
        </>
      )}
      {kind === "routine" && (
        <>
          <Choice label="Flow" options={[{ value: "", label: "Any flow" }, ...routines.map((r) => ({ value: r.chat.id, label: r.entry.name || r.chat.title || "Flow" }))]} value={cfg.routineChatId ?? ""} onChange={(routineChatId: string) => setConfig({ routineChatId: routineChatId || undefined, routineName: routines.find((r) => r.chat.id === routineChatId)?.entry.name || undefined })} />
          <Choice label="When it" options={[{ value: "any", label: "Finishes" }, { value: "done", label: "Succeeds" }, { value: "failed", label: "Fails" }]} value={cfg.onlyOnStatus ?? "any"} onChange={(onlyOnStatus: string) => setConfig({ onlyOnStatus })} />
        </>
      )}
      {kind === "webhook" && (
        <WebhookTriggerEditor workflowId={workflowId} nodeId={node.id} cfg={cfg} isOwner={isOwner} setConfig={setConfig} />
      )}
      {kind === "github" && <GithubTriggerEditor workflowId={workflowId} nodeId={node.id} cfg={cfg} setConfig={setConfig} onReplayed={onReplayed} />}
    </View>
  );
}

function WebhookTriggerEditor({
  workflowId,
  nodeId,
  cfg,
  isOwner,
  setConfig,
}: {
  workflowId: string;
  nodeId: string;
  cfg: Record<string, any>;
  isOwner: boolean;
  setConfig: (patch: Record<string, unknown>) => void;
}) {
  const { colors } = useTheme();
  const [freshSecret, setFreshSecret] = useState<string | null>(null);
  const [settingSecret, setSettingSecret] = useState(false);
  const [secretDraft, setSecretDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const authMode = (cfg.authMode as string) || "standard";
  const routeId = typeof cfg.routeId === "string" ? cfg.routeId : "";
  const webhookPath = `/botkins/v1/webhooks/${routeId || "pending"}`;

  const copyPath = async () => {
    if (!routeId) return;
    await Clipboard.setStringAsync(webhookPath);
    showToast("Webhook path copied");
  };

  const handleRotate = async () => {
    if (!workflowId || !routeId) return;
    setBusy(true);
    try {
      const res = await attempt(api.workflowRotateWebhookSecret(workflowId, nodeId), "Webhook secret rotated");
      if (res) {
        setFreshSecret(res.secret);
        setSettingSecret(false);
        setSecretDraft("");
        setConfig({ routeId: res.routeId, hasSecret: true });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSetSecret = async () => {
    const trimmed = secretDraft.trim();
    if (!workflowId || !routeId || !trimmed) {
      showToast("Paste a webhook secret first", "error");
      return;
    }
    setBusy(true);
    try {
      const res = await attempt(api.workflowSetWebhookSecret(workflowId, nodeId, trimmed), "Webhook secret saved");
      if (res) {
        setSecretDraft("");
        setSettingSecret(false);
        setFreshSecret(null);
        setConfig({ routeId: res.routeId, hasSecret: true });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: space.md }}>
      <View style={{ gap: space.xs }}>
        <Label>Webhook path</Label>
        <Group>
          <View style={{ padding: space.md, gap: space.sm }}>
            <T variant="mono">{webhookPath}</T>
            {routeId ? (
              <Button title="Copy path" variant="secondary" icon={Copy} onPress={() => void copyPath()} />
            ) : (
              <T variant="footnote" color="muted">The computer generates the webhook route when you save.</T>
            )}
          </View>
        </Group>
        <T variant="footnote" color="muted">
          Public webhook delivery needs a tunnel pointing to this path on your host. Max body 64 KB.
        </T>
      </View>

      <Choice
        label="Authentication"
        options={[
          { value: "standard", label: "Standard Webhooks (recommended)" },
          { value: "none", label: "None (URL only)" },
          { value: "legacy", label: "Legacy (Bearer / X-Botkins-Secret / SHA-256)" },
        ]}
        value={authMode}
        onChange={(next: string) => {
          setFreshSecret(null);
          setSettingSecret(false);
          setConfig({ authMode: next });
        }}
      />

      {authMode === "none" ? (
        <View
          style={{
            padding: space.md,
            borderRadius: radius.md,
            backgroundColor: colors.dangerSoft,
            borderWidth: 1,
            borderColor: colors.danger,
            gap: space.xs,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <TriangleAlert size={15} color={colors.danger} />
            <T variant="subhead" color="danger">No authentication enabled</T>
          </View>
          <T variant="footnote" color="muted">
            Anyone with this webhook URL can start this workflow. Keep the URL private and delete or replace this trigger if it leaks.
          </T>
        </View>
      ) : (
        <View style={{ gap: space.sm }}>
          <Label>{`Secret (${cfg.hasSecret ? "stored in vault" : "not set"})`}</Label>
          {isOwner && routeId ? (
            <View style={{ gap: space.sm }}>
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <View style={{ flex: 1 }}>
                  <Button
                    title={settingSecret ? "Cancel" : "Set secret"}
                    variant="secondary"
                    disabled={busy}
                    onPress={() => {
                      setSettingSecret((v) => !v);
                      setSecretDraft("");
                    }}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Button
                    title={cfg.hasSecret ? "Rotate" : "Generate"}
                    variant="secondary"
                    icon={KeyRound}
                    disabled={busy}
                    onPress={() => void handleRotate()}
                  />
                </View>
              </View>
              {settingSecret && (
                <View style={{ gap: space.sm }}>
                  <Field
                    label="Provider secret"
                    value={secretDraft}
                    onChangeText={setSecretDraft}
                    placeholder="whsec_... or provider secret"
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                    mono
                  />
                  <Button title="Save secret" disabled={busy} onPress={() => void handleSetSecret()} />
                </View>
              )}
              {freshSecret && (
                <Group>
                  <View style={{ padding: space.md, gap: space.sm }}>
                    <T variant="mono">{freshSecret}</T>
                    <T variant="footnote" color="muted">Shown once. Copy it now.</T>
                    <View style={{ flexDirection: "row", gap: space.sm }}>
                      <View style={{ flex: 1 }}>
                        <Button
                          title="Copy secret"
                          icon={Copy}
                          onPress={() => {
                            void Clipboard.setStringAsync(freshSecret);
                            showToast("Webhook secret copied");
                          }}
                        />
                      </View>
                      <Button title="Hide" variant="secondary" onPress={() => setFreshSecret(null)} />
                    </View>
                  </View>
                </Group>
              )}
            </View>
          ) : null}
          <T variant="footnote" color="muted">
            {authMode === "standard"
              ? "Verifies Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature) with a 5-minute window and 24-hour duplicate protection."
              : "Accepts Authorization: Bearer, X-Botkins-Secret, or HMAC X-Hub-Signature-256 / X-Botkins-Signature."}
          </T>
        </View>
      )}
    </View>
  );
}

function useMobileGithubStatus(key: string) {
  const [status, setStatus] = useState<WorkflowGithubStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async (includeRepos = true) => {
    try {
      const next = await api.workflowGithubStatus({ includeRepos });
      setStatus(next);
      setError(null);
      return next;
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Could not check GitHub connection on your computer.");
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    void loadStatus(true);
  }, [key, loadStatus]);

  // Poll ONLY while an interactive device-code sign-in is actively pending (never ungated polling).
  const waiting = status?.signIn?.status === "waiting" || status?.signIn?.status === "starting";
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      void loadStatus(true);
    }, 2500);
    return () => clearInterval(timer);
  }, [waiting, loadStatus]);

  const startSignIn = async () => {
    setBusy(true);
    setError(null);
    try {
      const signIn = await api.workflowGithubSignInStart();
      setStatus((prev) =>
        prev
          ? { ...prev, signIn }
          : { installed: true, authenticated: false, login: null, scopes: [], repos: [], installUrl: "https://cli.github.com/", signIn },
      );
      if (signIn.status === "done") await loadStatus(true);
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : "Could not start GitHub sign-in.";
      setError(msg);
      showToast(msg, "error");
    } finally {
      setBusy(false);
    }
  };

  const cancelSignIn = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.workflowGithubSignInCancel();
      setStatus(next);
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : "Could not cancel GitHub sign-in.";
      setError(msg);
      showToast(msg, "error");
    } finally {
      setBusy(false);
    }
  };

  const copyAndOpen = async () => {
    const code = status?.signIn?.code;
    const url = status?.signIn?.url || "https://github.com/login/device";
    if (code) {
      await Clipboard.setStringAsync(code);
      showToast("Code copied. Paste it on GitHub.", "success");
    }
    void Linking.openURL(url).catch(() => showToast("Couldn't open GitHub.", "error"));
  };

  return { status, loading, busy, error, loadStatus, startSignIn, cancelSignIn, copyAndOpen };
}

function GithubTriggerEditor({
  workflowId,
  nodeId,
  cfg,
  setConfig,
  onReplayed,
}: {
  workflowId: string;
  nodeId: string;
  cfg: Record<string, any>;
  setConfig: (patch: Record<string, unknown>) => void;
  onReplayed?: () => void;
}) {
  const { colors } = useTheme();
  const { status, loading, busy, error, loadStatus, startSignIn, cancelSignIn, copyAndOpen } = useMobileGithubStatus(nodeId);
  const [catalog, setCatalog] = useState<WorkflowGithubCatalog>({ repos: [], labels: [], assignees: [] });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [deliveries, setDeliveries] = useState<WorkflowGithubDelivery[]>([]);
  const [deliveriesLoading, setDeliveriesLoading] = useState(false);
  const [replaying, setReplaying] = useState(false);

  const [repoModal, setRepoModal] = useState(false);
  const [labelModal, setLabelModal] = useState(false);
  const [deliveryModal, setDeliveryModal] = useState(false);

  const selectedRepos = useMemo(() => extractConfiguredRepos(cfg), [cfg]);
  const selectedEvents = useMemo(() => extractCanonicalEvents(cfg.events), [cfg.events]);
  const selectedLabels: string[] = useMemo(
    () => (Array.isArray(cfg.labels) ? cfg.labels.map((s: unknown) => String(s)).filter(Boolean) : []),
    [cfg.labels],
  );
  const repoKey = selectedRepos.join("|");

  useEffect(() => {
    if (!status?.authenticated || !selectedRepos.length) {
      setCatalog({ repos: [], labels: [], assignees: [] });
      return;
    }
    let live = true;
    setCatalogLoading(true);
    void api
      .workflowGithubCatalog({ repos: selectedRepos, includeLabels: true, includeAssignees: false })
      .then((res) => {
        if (live && res) setCatalog(res);
      })
      .catch(() => {})
      .finally(() => {
        if (live) setCatalogLoading(false);
      });
    return () => {
      live = false;
    };
  }, [status?.authenticated, repoKey]);

  const loadDeliveries = useCallback(async () => {
    if (!workflowId) return;
    setDeliveriesLoading(true);
    try {
      const list = await api.workflowGithubDeliveries(workflowId, nodeId);
      setDeliveries(Array.isArray(list) ? list : []);
    } catch {
      setDeliveries([]);
    } finally {
      setDeliveriesLoading(false);
    }
  }, [workflowId, nodeId]);

  useEffect(() => {
    void loadDeliveries();
  }, [loadDeliveries]);

  const handleReplayLast = async () => {
    setReplaying(true);
    try {
      const run = await attempt(api.workflowGithubReplayLast(workflowId, nodeId), "Replayed last GitHub event");
      if (run) {
        await loadDeliveries();
        onReplayed?.();
      }
    } finally {
      setReplaying(false);
    }
  };

  const accessAlerts = useMemo(
    () => deriveGithubAccessAlerts({ role: "trigger", selectedRepos, status }),
    [selectedRepos, status],
  );

  const handleReposChange = (nextRepos: string[]) => {
    const patch: Record<string, unknown> = {
      repos: nextRepos,
      repo: nextRepos[0] || "",
    };
    if (shouldClearLabelsOnRepoChange(selectedRepos, nextRepos)) {
      patch.labels = [];
    }
    setConfig(patch);
  };

  const toggleGroupEvents = (groupValues: string[], nextForGroup: string[]) => {
    const groupSet = new Set(groupValues);
    const others = selectedEvents.filter((e) => !groupSet.has(e));
    const merged = [...others, ...nextForGroup];
    const patch: Record<string, unknown> = { events: merged.length ? merged : ["issue.opened"] };
    if (merged.includes("mention") && !cfg.mentionHandle && !cfg.mentionHandles?.length) {
      patch.mentionHandle = "@botkins-agent";
    }
    setConfig(patch);
  };

  const hasPrEvent = selectedEvents.some((e) => e.startsWith("pr."));
  const signIn = status?.signIn;
  const labelColorFor = (name: string) => {
    const match = catalog.labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
    return normalizeLabelColor(match?.color);
  };

  return (
    <View style={{ gap: space.lg }}>
      <View>
        <Label>GitHub connection</Label>
        <Group>
          <View style={{ padding: space.md, gap: space.sm }}>
            {loading && !status ? (
              <T variant="footnote" color="muted">Checking GitHub CLI on your computer…</T>
            ) : !status?.installed ? (
              <>
                <T variant="footnote" color="muted">
                  Install the GitHub CLI (gh) on your computer so Botkins can connect GitHub and watch events.
                </T>
                <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
                  <Button
                    title="Install GitHub CLI"
                    size="sm"
                    icon={ExternalLink}
                    onPress={() => void Linking.openURL(status?.installUrl || "https://cli.github.com/").catch(() => showToast("Couldn't open that page.", "error"))}
                  />
                  <Button title="Refresh" size="sm" variant="secondary" icon={RefreshCw} disabled={loading} onPress={() => void loadStatus(true)} />
                </View>
              </>
            ) : signIn?.status === "waiting" && signIn.code ? (
              <>
                <T variant="footnote" color="muted">Copy this one-time code and enter it on GitHub to connect:</T>
                <View style={{ paddingVertical: space.sm, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: colors.sunken, alignSelf: "flex-start" }}>
                  <T variant="mono" weight="700" style={{ fontSize: 18, letterSpacing: 1.5 }}>{signIn.code}</T>
                </View>
                <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
                  <Button title="Copy code & open GitHub" size="sm" icon={Copy} onPress={() => void copyAndOpen()} />
                  <Button title="Cancel" size="sm" variant="secondary" disabled={busy} onPress={() => void cancelSignIn()} />
                </View>
                <T variant="caption" color="muted">Waiting for GitHub sign-in to complete…</T>
              </>
            ) : status.authenticated ? (
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, flexWrap: "wrap" }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <CheckCircle2 size={16} color={colors.success} />
                  <T variant="subhead">Connected{status.login ? ` as @${status.login}` : ""}</T>
                </View>
                <View style={{ flexDirection: "row", gap: space.xs }}>
                  <Button title="Refresh" size="sm" variant="secondary" disabled={loading || busy} onPress={() => void loadStatus(true)} />
                  <Button title="Reconnect" size="sm" variant="secondary" disabled={busy} onPress={() => void startSignIn()} />
                </View>
              </View>
            ) : (
              <>
                <T variant="footnote" color="muted">
                  Sign in once with your GitHub account so your computer can watch issues, PRs, comments, and @mentions.
                </T>
                <View style={{ flexDirection: "row", gap: space.sm }}>
                  <Button title={busy ? "Starting…" : "Connect GitHub"} size="sm" icon={KeyRound} disabled={busy} onPress={() => void startSignIn()} />
                  <Button title="Refresh" size="sm" variant="secondary" disabled={loading || busy} onPress={() => void loadStatus(true)} />
                </View>
              </>
            )}
            {(error || signIn?.status === "failed") && (
              <T variant="footnote" color="danger">{error || signIn?.error}</T>
            )}
          </View>
        </Group>
      </View>

      <GithubAccessAlertsMobile
        alerts={accessAlerts}
        onConnect={() => void startSignIn()}
        onOpenGithub={() => void Linking.openURL("https://github.com/settings/installations").catch(() => showToast("Couldn't open GitHub.", "error"))}
      />

      <View style={{ gap: space.sm }}>
        <Label>Repositories</Label>
        <Group>
          <Row
            title={selectedRepos.length ? `${selectedRepos.length} selected` : "Choose repositories"}
            subtitle={selectedRepos.length ? selectedRepos.join(", ") : "Grouped by owner"}
            subtitleLines={2}
            chevron
            onPress={() => setRepoModal(true)}
          />
        </Group>
        <SelectedChipRow
          items={selectedRepos}
          onRemove={(repo) => handleReposChange(selectedRepos.filter((r) => r.toLowerCase() !== repo.toLowerCase()))}
        />
      </View>

      <View style={{ gap: space.md }}>
        {WORKFLOW_GITHUB_EVENT_GROUPS.map((grp) => {
          const groupVals = grp.events.map((e) => e.value);
          const activeInGroup = selectedEvents.filter((e) => groupVals.includes(e));
          return (
            <Choice
              key={grp.group}
              label={`Events · ${grp.group}`}
              multi
              options={grp.events.map((e) => ({ value: e.value, label: e.label }))}
              value={activeInGroup}
              onChange={(next: string[]) => toggleGroupEvents(groupVals, next)}
            />
          );
        })}
      </View>

      <View style={{ gap: space.sm }}>
        <Label>Label filter (optional)</Label>
        <Group>
          <Row
            title={selectedLabels.length ? `${selectedLabels.length} label${selectedLabels.length === 1 ? "" : "s"}` : "Any label"}
            subtitle={catalogLoading ? "Loading repository labels…" : selectedLabels.length ? selectedLabels.join(", ") : "Pick color-coded labels from your repo"}
            subtitleLines={2}
            chevron
            onPress={() => setLabelModal(true)}
          />
        </Group>
        <SelectedChipRow
          items={selectedLabels}
          colorFor={labelColorFor}
          onRemove={(lbl) => setConfig({ labels: selectedLabels.filter((l) => l.toLowerCase() !== lbl.toLowerCase()) })}
        />
      </View>

      {selectedEvents.includes("mention") && (
        <Field
          label="Mention handle(s)"
          hint="Default @botkins-agent. Separate multiple handles with commas."
          placeholder="@botkins-agent"
          value={
            Array.isArray(cfg.mentionHandles) && cfg.mentionHandles.length
              ? cfg.mentionHandles.map((h: string) => `@${h.replace(/^@/, "")}`).join(", ")
              : cfg.mentionHandle ?? "@botkins-agent"
          }
          onChangeText={(mentionHandle) => setConfig({ mentionHandle, mentionHandles: undefined })}
          autoCapitalize="none"
          autoCorrect={false}
        />
      )}

      <View style={{ gap: space.sm }}>
        <Label>Filters</Label>
        <Group>
          <Row title="Ignore bot accounts" toggled={cfg.notBot !== false} onToggle={(notBot) => setConfig({ notBot })} />
          <Row title="First-time contributors only" toggled={cfg.firstTime === true} onToggle={(firstTime) => setConfig({ firstTime: firstTime ? true : undefined })} />
        </Group>
        <Field label="Title contains" placeholder="Optional, e.g. [RFC]" value={cfg.titleContains ?? ""} onChangeText={(titleContains) => setConfig({ titleContains: titleContains.trim() || undefined })} autoCapitalize="none" autoCorrect={false} />
        {hasPrEvent && (
          <Field label="Base branch (PR target)" placeholder="Optional, e.g. main" value={cfg.baseBranch ?? ""} onChangeText={(baseBranch) => setConfig({ baseBranch: baseBranch.trim() || undefined })} autoCapitalize="none" autoCorrect={false} />
        )}
      </View>

      <Field
        label="Fallback poll interval (minutes)"
        keyboardType="number-pad"
        value={String(cfg.pollMinutes ?? 5)}
        onChangeText={(text) => {
          const n = Number(text.replace(/[^0-9]/g, ""));
          setConfig({ pollMinutes: n >= 1 ? Math.min(120, n) : 5 });
        }}
      />

      <GithubDeliveryPreviewCard
        deliveries={deliveries}
        replaying={replaying}
        onOpenAll={() => setDeliveryModal(true)}
        onReplayLast={() => void handleReplayLast()}
      />

      <GithubRepoPickerModal
        visible={repoModal}
        selected={selectedRepos}
        available={status?.repos ?? []}
        multi
        onChange={handleReposChange}
        onClose={() => setRepoModal(false)}
      />
      <GithubLabelPickerModal
        visible={labelModal}
        title="Trigger labels"
        selected={selectedLabels}
        catalog={catalog.labels}
        loading={catalogLoading}
        onChange={(labels) => setConfig({ labels })}
        onClose={() => setLabelModal(false)}
      />
      <GithubDeliveriesModal
        visible={deliveryModal}
        deliveries={deliveries}
        loading={deliveriesLoading}
        replaying={replaying}
        onRefresh={() => void loadDeliveries()}
        onReplayLast={() => void handleReplayLast()}
        onClose={() => setDeliveryModal(false)}
      />
    </View>
  );
}

function GithubOutputEditor({
  nodeId,
  triggerNodes,
  runs,
  isOwner = true,
  onRetried,
  cfg,
  setConfig,
  fields,
  analysis,
}: {
  nodeId: string;
  triggerNodes: WorkflowNode[];
  runs?: WorkflowRun[];
  isOwner?: boolean;
  onRetried?: () => void;
  cfg: Record<string, any>;
  setConfig: (patch: Record<string, unknown>) => void;
  fields: NodeFieldAnalysis["available"];
  analysis?: NodeFieldAnalysis;
}) {
  const { colors } = useTheme();
  const { status, startSignIn } = useMobileGithubStatus(`out:${nodeId}`);
  const [catalog, setCatalog] = useState<WorkflowGithubCatalog>({ repos: [], labels: [], assignees: [] });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [repoModal, setRepoModal] = useState(false);
  const [labelModal, setLabelModal] = useState(false);
  const [peopleModal, setPeopleModal] = useState(false);
  const [retryingUncertain, setRetryingUncertain] = useState(false);
  const uncertainRun = useMemo(() => latestGithubUncertainRunForNode(runs, nodeId), [runs, nodeId]);
  const uncertainDetails = useMemo(
    () => (uncertainRun ? resolveGithubUncertainDetails(uncertainRun, [{ id: nodeId, kind: "output", config: cfg }]) : null),
    [uncertainRun, nodeId, cfg],
  );

  const issueOnly = useMemo(() => isIssueOnlyGithubTrigger(triggerNodes), [triggerNodes]);
  const targetRepos = useMemo(() => resolveOutputTargetRepos(cfg, triggerNodes), [cfg, triggerNodes]);
  const targetKey = targetRepos.join("|");

  const action = (cfg.action || "comment") as WorkflowGithubAction;
  const actionMeta = WORKFLOW_GITHUB_ACTION_OPTIONS.find((a) => a.value === action) ?? WORKFLOW_GITHUB_ACTION_OPTIONS[0];
  const sameRepo = cfg.sameRepository !== false && (!cfg.repository || cfg.repository === "trigger");
  const sameItem = cfg.sameItem !== false && (!cfg.item || cfg.item === "event");

  const accessAlerts = useMemo(
    () => deriveGithubAccessAlerts({ role: "output", selectedRepos: targetRepos, status }),
    [targetRepos, status],
  );

  useEffect(() => {
    if (!status?.authenticated || !targetRepos.length) {
      setCatalog({ repos: [], labels: [], assignees: [] });
      return;
    }
    let live = true;
    setCatalogLoading(true);
    void api
      .workflowGithubCatalog({ repos: targetRepos.slice(0, 3), includeLabels: true, includeAssignees: true })
      .then((res) => {
        if (live && res) setCatalog(res);
      })
      .catch(() => {})
      .finally(() => {
        if (live) setCatalogLoading(false);
      });
    return () => {
      live = false;
    };
  }, [status?.authenticated, targetKey]);

  const labelsFromAgent = cfg.labelsFrom === "agent";
  const selectedLabels: string[] = useMemo(
    () => (Array.isArray(cfg.labels) ? cfg.labels.map((l: unknown) => String(l)).filter(Boolean) : []),
    [cfg.labels],
  );

  const isReviewRequest = action === "review.request";
  const peopleField = isReviewRequest ? "reviewers" : "assignees";
  const peopleFromAgent = cfg.person === "agent" || (isReviewRequest ? cfg.reviewersFrom === "agent" : cfg.assigneesFrom === "agent");
  const selectedPeople: string[] = useMemo(() => {
    const raw = isReviewRequest ? cfg.reviewers : cfg.assignees;
    return Array.isArray(raw) ? raw.map((p: unknown) => String(p).replace(/^@/, "")).filter(Boolean) : [];
  }, [cfg.reviewers, cfg.assignees, isReviewRequest]);

  const allowedActions = WORKFLOW_GITHUB_ACTION_OPTIONS.filter((opt) => !issueOnly || !opt.prOnly || opt.value === action);
  const labelColorFor = (name: string) => {
    const match = catalog.labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
    return normalizeLabelColor(match?.color);
  };

  return (
    <View style={{ gap: space.lg }}>
      {uncertainRun && uncertainDetails && (
        <View style={{ padding: space.md, borderRadius: radius.md, backgroundColor: colors.warningSoft, gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
            <TriangleAlert size={16} color={colors.warning} />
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
                onPress={() => void Linking.openURL(uncertainDetails.url!).catch(() => showToast("Couldn't open GitHub.", "error"))}
              />
            )}
            {isOwner && (
              <Button
                title="Retry anyway"
                variant="danger"
                size="sm"
                loading={retryingUncertain}
                onPress={() => {
                  Alert.alert(uncertainDetails.confirmTitle, uncertainDetails.confirmMessage, [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Retry anyway",
                      style: "destructive",
                      onPress: () => {
                        setRetryingUncertain(true);
                        void attempt(api.workflowRetryRun(uncertainRun.id, nodeId, { allowUncertainRetry: true }), "Retrying")
                          .then((r) => {
                            if (r) onRetried?.();
                          })
                          .finally(() => setRetryingUncertain(false));
                      },
                    },
                  ]);
                }}
              />
            )}
          </View>
        </View>
      )}

      <GithubAccessAlertsMobile
        alerts={accessAlerts}
        onConnect={() => void startSignIn()}
        onOpenGithub={() => void Linking.openURL("https://github.com/settings/installations").catch(() => showToast("Couldn't open GitHub.", "error"))}
      />

      <Choice
        label="GitHub action"
        options={allowedActions.map((a) => ({ value: a.value, label: a.prOnly ? `${a.label} (PR)` : a.label }))}
        value={action}
        onChange={(nextAction: WorkflowGithubAction) => setConfig({ action: nextAction })}
      />
      {issueOnly && PR_ONLY_ACTIONS.has(action) && (
        <T variant="footnote" color="danger">
          This action only runs on pull requests, but the trigger only watches issues.
        </T>
      )}

      <View style={{ gap: space.sm }}>
        <Label>Target</Label>
        <Group>
          <Row
            title="Same repository as trigger"
            toggled={sameRepo}
            onToggle={(on) => setConfig(on ? { sameRepository: true, repository: "trigger" } : { sameRepository: false, repository: targetRepos[0] || "" })}
          />
          {!sameRepo && (
            <Row
              title="Repository"
              subtitle={cfg.repository && cfg.repository !== "trigger" ? cfg.repository : "Choose owner/repo"}
              chevron
              onPress={() => setRepoModal(true)}
            />
          )}
          {action !== "issue.create" && (
            <Row
              title="Same issue or PR as trigger"
              toggled={sameItem}
              onToggle={(on) => setConfig(on ? { sameItem: true, item: "event" } : { sameItem: false, item: "" })}
            />
          )}
        </Group>
        {action !== "issue.create" && !sameItem && (
          <TemplateField
            label="Issue or PR number / URL"
            area={false}
            value={cfg.item && cfg.item !== "event" ? cfg.item : ""}
            onChange={(item) => setConfig({ sameItem: false, item })}
            fields={fields}
            problems={problemsFor(analysis, "item")}
            placeholder="#123, URL, or {{number}}"
          />
        )}
      </View>

      {actionMeta.needsTitle && (
        <TemplateField
          label="Issue title"
          area={false}
          value={cfg.title ?? ""}
          onChange={(title) => setConfig({ title })}
          fields={fields}
          problems={problemsFor(analysis, "title")}
          placeholder="Title for the new issue"
        />
      )}

      {(actionMeta.needsBody || actionMeta.optionalBody) && (
        <TemplateField
          label={actionMeta.needsBody ? "Body" : "Body (optional)"}
          value={cfg.body ?? cfg.template ?? ""}
          onChange={(body) => setConfig({ body, template: body })}
          fields={fields}
          problems={problemsFor(analysis, "body") ?? problemsFor(analysis, "template")}
          placeholder="Comment or review body using {{agent_reply}}"
        />
      )}

      {actionMeta.usesCloseReason && (
        <Choice
          label="Close reason"
          options={[
            { value: "completed", label: "Completed" },
            { value: "not_planned", label: "Not planned" },
          ]}
          value={cfg.stateReason ?? "completed"}
          onChange={(stateReason: string) => setConfig({ stateReason })}
        />
      )}

      {actionMeta.usesLabels && (
        <View style={{ gap: space.sm }}>
          <Label>Catalog labels</Label>
          <Group>
            <Row
              title="Let agent pick from repo catalog"
              toggled={labelsFromAgent}
              onToggle={(on) => setConfig({ labelsFrom: on ? "agent" : undefined })}
            />
            {!labelsFromAgent && (
              <Row
                title={selectedLabels.length ? `${selectedLabels.length} selected` : "Choose labels"}
                subtitle={catalogLoading ? "Loading labels…" : selectedLabels.join(", ") || "Pick from repository catalog"}
                subtitleLines={2}
                chevron
                onPress={() => setLabelModal(true)}
              />
            )}
          </Group>
          {!labelsFromAgent && (
            <SelectedChipRow
              items={selectedLabels}
              colorFor={labelColorFor}
              onRemove={(lbl) => setConfig({ labels: selectedLabels.filter((l) => l.toLowerCase() !== lbl.toLowerCase()) })}
            />
          )}
        </View>
      )}

      {(actionMeta.usesAssignees || actionMeta.usesReviewers) && (
        <View style={{ gap: space.sm }}>
          <Label>{isReviewRequest ? "Reviewers" : "Assignees"}</Label>
          <Group>
            <Row
              title="Let agent pick from collaborators"
              toggled={peopleFromAgent}
              onToggle={(on) => setConfig({ person: on ? "agent" : undefined })}
            />
            {!peopleFromAgent && (
              <Row
                title={selectedPeople.length ? `${selectedPeople.length} selected` : `Choose ${isReviewRequest ? "reviewers" : "assignees"}`}
                subtitle={catalogLoading ? "Loading collaborators…" : selectedPeople.map((p) => `@${p}`).join(", ") || "Pick from repository collaborators"}
                subtitleLines={2}
                chevron
                onPress={() => setPeopleModal(true)}
              />
            )}
          </Group>
          {!peopleFromAgent && (
            <SelectedChipRow
              items={selectedPeople.map((p) => `@${p}`)}
              onRemove={(handle) => {
                const clean = handle.replace(/^@/, "").toLowerCase();
                setConfig({ [peopleField]: selectedPeople.filter((p) => p.toLowerCase() !== clean), person: undefined });
              }}
            />
          )}
        </View>
      )}

      <GithubRepoPickerModal
        visible={repoModal}
        selected={cfg.repository && cfg.repository !== "trigger" ? [cfg.repository] : []}
        available={status?.repos ?? []}
        multi={false}
        onChange={(next) => setConfig({ sameRepository: false, repository: next[0] || "" })}
        onClose={() => setRepoModal(false)}
      />
      <GithubLabelPickerModal
        visible={labelModal}
        title="Output labels"
        selected={selectedLabels}
        catalog={catalog.labels}
        loading={catalogLoading}
        onChange={(labels) => setConfig({ labels })}
        onClose={() => setLabelModal(false)}
      />
      <GithubPeoplePickerModal
        visible={peopleModal}
        title={isReviewRequest ? "Reviewers" : "Assignees"}
        selected={selectedPeople}
        catalog={catalog.assignees}
        loading={catalogLoading}
        onChange={(people) => setConfig({ [peopleField]: people, person: undefined })}
        onClose={() => setPeopleModal(false)}
      />
    </View>
  );
}

export type WorkflowExternalFallback = {
  id: string;
  value: string;
  name: string;
  label: string;
  revoked: boolean;
};

/** Fallback choice when a workflow agent step references an external actor no longer eligible for this workflow. */
export function unavailableWorkflowExternalActor(
  externalId: string | undefined,
  savedName: unknown,
  targets: readonly ExternalChoice[],
  directory: readonly ExternalPrincipalSummary[],
): WorkflowExternalFallback | null {
  if (!externalId || targets.some((agent) => agent.id === externalId)) return null;
  const entry = directory.find((p) => p.id === externalId);
  const revoked = entry?.status === "revoked";
  const saved = typeof savedName === "string" ? savedName.trim() : "";
  const name = entry?.profile.name?.trim() || saved;
  const label = name
    ? `${name} (${revoked ? "revoked" : "unavailable"})`
    : "External agent unavailable";
  return {
    id: externalId,
    value: `external:${externalId}`,
    name: name || "This external agent",
    label,
    revoked,
  };
}

function AskEditor({
  workflowId,
  node,
  triggerNodes,
  isOwner,
  autoOpenCredentials,
  onAutoOpenCredentialsHandled,
  setConfig,
  fields,
  analysis,
}: {
  workflowId: string;
  node: WorkflowNode;
  triggerNodes: WorkflowNode[];
  isOwner: boolean;
  autoOpenCredentials?: boolean;
  onAutoOpenCredentialsHandled?: () => void;
  setConfig: (patch: Record<string, unknown>) => void;
  fields: NodeFieldAnalysis["available"];
  analysis?: NodeFieldAnalysis;
}) {
  const cfg = node.config ?? {};
  const bots = useBots();
  // The step's bot runs it on its own computer, with that computer's models.
  const workflow = useWorkflows().find((w) => w.id === workflowId);
  const externalId = cfg.actor?.kind === "external" ? cfg.actor.id : undefined;
  const hasCredentials = Array.isArray(cfg.credentials) && cfg.credentials.length > 0;
  const directory = useExternalActors(isOwner && node.kind === "agent" && (!hasCredentials || !!externalId));
  const targets = hasCredentials ? [] : externalActors(directory, bots, "workflows", workflowId, workflow?.projectId);
  const unavailableExternal = unavailableWorkflowExternalActor(externalId, cfg.externalAgentName, targets, directory);
  const { value: models } = useModelsFor(bots.find((b) => b.id === cfg.botId)?.hostId);
  const outputs: { name: string; type?: string; choices?: string[] }[] = Array.isArray(cfg.outputFields) ? cfg.outputFields : [];
  const setOutputs = (next: typeof outputs) => setConfig({ outputFields: next });
  return (
    <View style={{ gap: space.lg }}>
      {node.kind === "agent" ? (
        <View style={{ gap: space.xs }}>
          <Choice
            label="Bot"
            options={[
              ...bots.map((b) => ({ value: b.id, label: b.name })),
              ...(unavailableExternal ? [{ value: unavailableExternal.value, label: unavailableExternal.label }] : []),
              ...targets.map((a) => ({ value: `external:${a.id}`, label: `${a.name} (external)` })),
            ]}
            value={externalId ? `external:${externalId}` : cfg.botId ?? bots.find((b) => b.name === cfg.botName)?.id}
            onChange={(value: string) => {
              if (unavailableExternal && value === unavailableExternal.value) return;
              setConfig({ ...workflowTarget(value, targets), botName: bots.find((b) => b.id === value)?.name });
            }}
          />
          {unavailableExternal && (
            <T variant="footnote" color="danger">
              {unavailableExternal.revoked
                ? `${unavailableExternal.name} is revoked and can no longer run this step. Choose another teammate.`
                : `${unavailableExternal.name} is unavailable for this workflow. Choose another teammate.`}
            </T>
          )}
        </View>
      ) : (() => {
        const rawModel =
          typeof cfg.model === "string"
            ? cfg.model
            : cfg.model && typeof cfg.model === "object" && typeof (cfg.model as { model?: unknown }).model === "string"
              ? ((cfg.model as { provider?: string; model: string }).provider
                  ? `${(cfg.model as { provider?: string; model: string }).provider}/${(cfg.model as { model: string }).model}`
                  : (cfg.model as { model: string }).model)
              : "";
        const availableModels = (models ?? []).filter((m) => m.available !== false);
        const optionValue = (m: (typeof availableModels)[number]) => (m.provider ? `${m.provider}/${m.id}` : m.id);
        const idCounts = new Map<string, number>();
        for (const m of availableModels) idCounts.set(m.id, (idCounts.get(m.id) ?? 0) + 1);
        const matched = rawModel
          ? availableModels.find((m) => optionValue(m) === rawModel) ?? availableModels.find((m) => m.id === rawModel)
          : undefined;
        const selectedValue = matched ? optionValue(matched) : rawModel;
        const shown = availableModels.slice(0, 24);
        if (matched && !shown.includes(matched)) shown.unshift(matched);
        const options = [
          { value: "", label: "Routines model from Settings" },
          ...(selectedValue && !matched ? [{ value: selectedValue, label: selectedValue }] : []),
          ...shown.map((m) => {
            const value = optionValue(m);
            const suffix = (idCounts.get(m.id) ?? 0) > 1 && (m.providerName || m.provider) ? ` (${m.providerName || m.provider})` : "";
            return { value, label: (m.name || m.id) + suffix };
          }),
        ];
        return <Choice label="Model" options={options} value={selectedValue} onChange={(model: string) => setConfig({ model: model || undefined })} />;
      })()}
      <TemplateField label="Prompt" value={cfg.prompt ?? ""} onChange={(prompt) => setConfig({ prompt })} fields={fields} problems={problemsFor(analysis, "prompt")} placeholder={node.kind === "agent" ? "What should the bot do?" : "What should the model answer?"} />
      {node.kind === "agent" && !externalId && (
        <CredentialsSection
          triggerNodes={triggerNodes}
          credentials={Array.isArray(cfg.credentials) ? cfg.credentials : []}
          allowExternalCredentials={cfg.allowExternalCredentials === true}
          isOwner={isOwner}
          autoOpen={autoOpenCredentials}
          onAutoOpenHandled={onAutoOpenCredentialsHandled}
          onChange={(patch) => setConfig(patch)}
        />
      )}
      {node.kind === "agent" && (
        <Group>
          <Row
            title="Quiet (don't notify)"
            subtitle="No alert when this step finishes. You still hear if it fails."
            subtitleLines={2}
            toggled={cfg.quiet === true}
            onToggle={(quiet) => setConfig({ quiet: quiet ? true : undefined })}
          />
          <Row
            title="Skip when nothing needs doing"
            subtitle="A Decision model checks first. Choose one in Settings."
            subtitleLines={2}
            toggled={!!cfg.gate}
            onToggle={(on) => setConfig({ gate: on ? {} : undefined })}
          />
        </Group>
      )}
      <View style={{ gap: space.sm }}>
        <T variant="footnote" color="muted" weight="600">
          Answer fields
        </T>
        <T variant="caption" color="muted">
          {`Named fields later steps can use. Without any, the reply is {{${node.kind === "agent" ? "agent_reply" : "model_reply"}}}.`}
        </T>
        {outputs.map((f, i) => (
          <View key={i} style={{ flexDirection: "row", gap: space.sm, alignItems: "flex-start" }}>
            <View style={{ flex: 1, gap: space.xs }}>
              <Field value={f.name} placeholder="field_name" onChangeText={(name) => setOutputs(outputs.map((x, j) => (j === i ? { ...x, name: name.replace(/[^a-zA-Z0-9_.-]/g, "") } : x)))} autoCapitalize="none" autoCorrect={false} mono />
              <Segmented options={[{ value: "string", label: "Text" }, { value: "number", label: "Number" }, { value: "boolean", label: "Yes/No" }]} value={(f.type as "string") ?? "string"} onChange={(type) => setOutputs(outputs.map((x, j) => (j === i ? { ...x, type } : x)))} />
            </View>
            <IconButton icon={X} label={`Remove ${f.name || "field"}`} onPress={() => setOutputs(outputs.filter((_, j) => j !== i))} />
          </View>
        ))}
        <Button title="Add a field" variant="secondary" size="sm" icon={Plus} onPress={() => setOutputs([...outputs, { name: "", type: "string" }])} />
      </View>
    </View>
  );
}

function ConditionEditor({ cfg, setConfig, fields }: { cfg: Record<string, any>; setConfig: (patch: Record<string, unknown>) => void; fields: string[] }) {
  const { colors } = useTheme();
  const rules: { field: string; op: string; value?: string }[] = Array.isArray(cfg.rules) ? cfg.rules : [];
  const setRules = (next: typeof rules) => setConfig({ rules: next, expression: undefined });
  const names = useMemo(() => [...new Set(fields)], [fields]);
  return (
    <View style={{ gap: space.lg }}>
      <Segmented options={[{ value: "all", label: "All rules" }, { value: "any", label: "Any rule" }]} value={cfg.match === "any" ? "any" : "all"} onChange={(match) => setConfig({ match })} />
      {rules.map((r, i) => (
        <View key={i} style={{ gap: space.sm, padding: space.md, borderRadius: 14, borderWidth: 1, borderColor: colors.line }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <T variant="footnote" weight="600" style={{ flex: 1 }}>{`Rule ${i + 1}`}</T>
            <IconButton icon={X} label={`Remove rule ${i + 1}`} onPress={() => setRules(rules.filter((_, j) => j !== i))} />
          </View>
          <Field label="Field" value={r.field} onChangeText={(field) => setRules(rules.map((x, j) => (j === i ? { ...x, field: field.replace(/[{}\s]/g, "") } : x)))} autoCapitalize="none" autoCorrect={false} mono />
          {names.length > 0 && <Choice options={names.map((n) => ({ value: n, label: n }))} value={r.field} onChange={(field: string) => setRules(rules.map((x, j) => (j === i ? { ...x, field } : x)))} />}
          <Choice label="Check" options={CONDITION_OPS.map((op) => ({ value: op, label: OP_LABEL[op] }))} value={r.op} onChange={(op: string) => setRules(rules.map((x, j) => (j === i ? { ...x, op } : x)))} />
          {!OPS_WITHOUT_VALUE.includes(r.op) && <Field label="Value" hint={r.op === "in" ? "Separate choices with commas." : undefined} value={r.value ?? ""} onChangeText={(value) => setRules(rules.map((x, j) => (j === i ? { ...x, value } : x)))} autoCapitalize="none" />}
        </View>
      ))}
      <Button title="Add a rule" variant="secondary" size="sm" icon={Plus} onPress={() => setRules([...rules, { field: names[0] ?? "", op: "equals", value: "" }])} />
      {!rules.length && <T variant="footnote" color="warning">With no rules the check is always No.</T>}
    </View>
  );
}

function OutputEditor({
  workflowId,
  nodeId,
  triggerNodes,
  runs,
  isOwner = true,
  onRetried,
  cfg,
  setConfig,
  fields,
  analysis,
}: {
  workflowId?: string;
  nodeId: string;
  triggerNodes: WorkflowNode[];
  runs?: WorkflowRun[];
  isOwner?: boolean;
  onRetried?: () => void;
  cfg: Record<string, any>;
  setConfig: (patch: Record<string, unknown>) => void;
  fields: NodeFieldAnalysis["available"];
  analysis?: NodeFieldAnalysis;
}) {
  const bots = useBots();
  const chats = useChats();
  const { colors } = useTheme();
  const dest = cfg.destination ?? "chat";
  // A Notification step's channel destinations ("channel-notify-v1"): the owner's to choose.
  const capabilities = usePart("meta")?.capabilities;
  const savedChannels = Array.isArray(cfg.channels) ? cfg.channels : [];
  const showChannels = dest === "notification" && !!capabilities?.includes(CHANNEL_NOTIFY) && (isOwner || savedChannels.length > 0);
  const channelDestinations = useChannelDestinations(showChannels && isOwner, workflowId);
  const label = (d: string) => (d === "chat" ? "Chat" : d === "feed" ? "Feed" : d === "idea" ? "Ideas" : d === "goal" ? "Goals" : d === "github" ? "GitHub" : "Notification");
  const visible = chats.filter((c) => !c.archived).slice(0, 20);
  const card = dest === "chat" && cfg.card && typeof cfg.card === "object" ? cfg.card : null;
  const a2ui = dest === "chat" && cfg.a2ui !== undefined && cfg.a2ui !== null ? cfg.a2ui : null;
  const a2uiObj = a2ui && typeof a2ui === "object" && !Array.isArray(a2ui) ? a2ui : null;
  const a2uiOnAction: string = typeof a2uiObj?.onAction === "string" ? a2uiObj.onAction : "bot";
  const a2uiText: string =
    typeof a2ui === "string"
      ? a2ui
      : typeof a2uiObj?.messages === "string"
        ? a2uiObj.messages
        : a2ui
          ? JSON.stringify(Array.isArray(a2uiObj?.messages) ? a2uiObj.messages : a2ui, null, 2)
          : "";
  const updateA2ui = (nextText: string, nextOnAction: string) => {
    let messagesVal: unknown = nextText;
    try {
      const parsed = JSON.parse(nextText);
      if (Array.isArray(parsed)) messagesVal = parsed;
    } catch {
      // Keep string while typing JSON
    }
    setConfig({ a2ui: { ...(a2uiObj ?? {}), messages: messagesVal, onAction: nextOnAction } });
  };
  const setCard = (patch: Record<string, unknown>) => setConfig({ card: { ...(card ?? {}), ...patch } });
  const dispatch = card?.dispatch && typeof card.dispatch === "object" ? card.dispatch : null;
  const setDispatch = (patch: Record<string, unknown>) => setCard({ dispatch: { ...(dispatch ?? {}), ...patch } });
  const cardFields: { label: string; value: string; tone?: string }[] = Array.isArray(card?.fields) ? card.fields : [];
  const hasMessageOrCard = dest === "github" || !!String(cfg.template ?? "").trim() || !!(card && String(card.title ?? "").trim()) || !!a2uiText.trim();
  return (
    <View style={{ gap: space.lg }}>
      <Choice
        label="Send to"
        options={DESTINATIONS.map((d) => ({ value: d, label: label(d) }))}
        value={dest}
        onChange={(destination: string) => {
          if (destination === "github") {
            setConfig({
              destination: "github",
              action: cfg.action || "comment",
              sameRepository: cfg.sameRepository ?? true,
              sameItem: cfg.sameItem ?? true,
              card: undefined,
              a2ui: undefined,
            });
          } else {
            setConfig({ destination, ...(destination !== "chat" ? { card: undefined, a2ui: undefined } : {}), ...(destination !== "notification" ? { channels: undefined } : {}) });
          }
        }}
      />
      {dest === "github" ? (
        <GithubOutputEditor
          nodeId={nodeId}
          triggerNodes={triggerNodes}
          runs={runs}
          isOwner={isOwner}
          onRetried={onRetried}
          cfg={cfg}
          setConfig={setConfig}
          fields={fields}
          analysis={analysis}
        />
      ) : (
        <>
          <Choice label="As" options={[{ value: "", label: "First bot" }, ...bots.map((b) => ({ value: b.name, label: b.name }))]} value={cfg.botName ?? ""} onChange={(botName: string) => setConfig({ botName: botName || undefined, botId: undefined })} />
          {showChannels && (
            <View style={{ gap: space.sm }}>
              <Label>Also send to channels</Label>
              <ChannelTargets
                destinations={channelDestinations.list}
                loaded={channelDestinations.loaded || !isOwner}
                value={savedChannels}
                disabled={!isOwner}
                onChange={(next) => setConfig({ channels: next.length ? next : undefined })}
                note="Approved Telegram, iMessage, Slack or Discord chats. Only the owner picks them."
              />
            </View>
          )}
          {dest === "chat" && <Choice label="Chat" options={[{ value: "", label: "The bot's main chat" }, ...visible.map((c) => ({ value: c.id, label: c.title || "Chat" }))]} value={cfg.chatId ?? ""} onChange={(chatId: string) => setConfig({ chatId: chatId || undefined })} />}
      {dest === "chat" && (
        <Segmented
          options={[
            { value: "text", label: "Text" },
            { value: "card", label: "Action card" },
            { value: "a2ui", label: "A2UI" },
          ]}
          value={a2ui ? "a2ui" : card ? "card" : "text"}
          onChange={(mode) => {
            if (mode === "card") {
              setConfig({
                a2ui: undefined,
                card: card ?? {
                  title: cfg.title || "{{title}}",
                  needsYou: "{{needs_you}}",
                  body: cfg.template || "",
                  fields: [],
                },
              });
            } else if (mode === "a2ui") {
              const starter = [
                {
                  version: "1.0",
                  createSurface: {
                    surfaceId: "wf-surface",
                    sendDataModel: true,
                    components: [
                      { id: "root", component: "Column", children: ["heading", "ok_btn"] },
                      { id: "heading", component: "Text", text: "{{title?}}" },
                      { id: "ok_btn", component: "Button", child: "ok_label", variant: "primary", action: { event: { name: "acknowledge" } } },
                      { id: "ok_label", component: "Text", text: "Acknowledge" },
                    ],
                    dataModel: {},
                  },
                },
              ];
              setConfig({
                card: undefined,
                a2ui: a2ui ?? { messages: JSON.stringify(starter, null, 2), onAction: "bot" },
              });
            } else {
              setConfig({ card: undefined, a2ui: undefined });
            }
          }}
        />
      )}
      {dest === "chat" && card && (
        <View style={{ gap: space.md, padding: space.md, borderRadius: radius.lg, backgroundColor: colors.sunken, borderWidth: 1, borderColor: colors.line }}>
          <TemplateField label="Card title" area={false} value={card.title ?? ""} onChange={(title) => setCard({ title })} fields={fields} problems={problemsFor(analysis, "card.title")} placeholder="Botkins #{{number}}: {{title}}" />
          <TemplateField label="Subtitle (optional)" area={false} value={card.subtitle ?? ""} onChange={(subtitle) => setCard({ subtitle: subtitle || undefined })} fields={fields} problems={problemsFor(analysis, "card.subtitle")} placeholder="[{{repo}}#{{number}}]({{url}})" />
          <TemplateField label="Needs your direction" area={false} value={typeof card.needsYou === "boolean" ? String(card.needsYou) : (card.needsYou ?? "")} onChange={(needsYou) => setCard({ needsYou })} fields={fields} problems={problemsFor(analysis, "card.needsYou")} placeholder="{{needs_you}} (yes/true or no/false)" />
          <TemplateField label="Card body (Markdown)" value={card.body ?? ""} onChange={(body) => setCard({ body })} fields={fields} problems={problemsFor(analysis, "card.body")} placeholder="Short summary shown inside the card." />
          <View style={{ gap: space.sm }}>
            <T variant="footnote" color="muted" weight="600">
              Metadata badges
            </T>
            {cardFields.map((f, i) => (
              <View key={i} style={{ flexDirection: "row", gap: space.sm, alignItems: "flex-start" }}>
                <View style={{ flex: 1, gap: space.xs }}>
                  <Field value={f.label ?? ""} placeholder="Label" onChangeText={(lbl) => setCard({ fields: cardFields.map((x, j) => (j === i ? { ...x, label: lbl } : x)) })} />
                  <Field value={f.value ?? ""} placeholder="Value or {{field}}" onChangeText={(val) => setCard({ fields: cardFields.map((x, j) => (j === i ? { ...x, value: val } : x)) })} />
                </View>
                <IconButton icon={X} label={`Remove badge ${i + 1}`} onPress={() => setCard({ fields: cardFields.filter((_, j) => j !== i) })} />
              </View>
            ))}
            <Button title="Add badge" variant="secondary" size="sm" icon={Plus} onPress={() => setCard({ fields: [...cardFields, { label: "", value: "" }] })} />
          </View>
          <TemplateField label="Link label (optional)" area={false} value={card.link?.label ?? ""} onChange={(lbl) => setCard({ link: lbl || card.link?.url ? { ...(card.link ?? {}), label: lbl } : undefined })} fields={fields} problems={problemsFor(analysis, "card.link.label")} placeholder="View GitHub comment" />
          <TemplateField label="Link URL (optional)" area={false} value={card.link?.url ?? ""} onChange={(url) => setCard({ link: url || card.link?.label ? { ...(card.link ?? {}), url } : undefined })} fields={fields} problems={problemsFor(analysis, "card.link.url")} placeholder="{{comment_url}}" />
          <Segmented
            options={[
              { value: "off", label: "Dismiss only" },
              { value: "on", label: "Dispatch + Dismiss" },
            ]}
            value={dispatch ? "on" : "off"}
            onChange={(mode) => {
              if (mode === "on") {
                setCard({ dispatch: dispatch ?? { botName: cfg.botName || bots[0]?.name || "", prompt: "" } });
              } else {
                setCard({ dispatch: undefined });
              }
            }}
          />
          {dispatch && (
            <View style={{ gap: space.md }}>
              <Choice
                label="Dispatch bot"
                options={[{ value: "", label: "Same as output bot" }, ...bots.map((b) => ({ value: b.name, label: b.name }))]}
                value={dispatch.botName ?? bots.find((b) => b.id === dispatch.botId)?.name ?? ""}
                onChange={(botName: string) => setDispatch({ botName: botName || undefined, botId: undefined })}
              />
              <TemplateField label="Dispatch chat title (optional)" area={false} value={dispatch.chatTitle ?? ""} onChange={(chatTitle) => setDispatch({ chatTitle: chatTitle || undefined })} fields={fields} problems={problemsFor(analysis, "card.dispatch.chatTitle")} placeholder="Defaults to the card title" />
              <TemplateField label="Dispatch prompt" value={dispatch.prompt ?? ""} onChange={(prompt) => setDispatch({ prompt })} fields={fields} problems={problemsFor(analysis, "card.dispatch.prompt")} placeholder="First user message sent to the new chat." />
            </View>
          )}
        </View>
      )}
      {dest === "chat" && a2ui && (
        <View style={{ gap: space.md, padding: space.md, borderRadius: radius.lg, backgroundColor: colors.sunken, borderWidth: 1, borderColor: colors.line }}>
          <Choice
            label="When someone presses a button on it"
            options={[
              { value: "bot", label: "Tell the bot in its chat" },
              { value: "resume", label: "Answer a waiting approval, or start the flow" },
              { value: "trigger", label: "Start this flow with the answer" },
            ]}
            value={a2uiOnAction}
            onChange={(nextAction: string) => updateA2ui(a2uiText, nextAction)}
          />
          <TemplateField
            label="A2UI messages (JSON)"
            value={a2uiText}
            onChange={(val) => updateA2ui(val, a2uiOnAction)}
            fields={fields}
            problems={problemsFor(analysis, "a2ui")}
            placeholder='[{"version":"1.0","createSurface":{"surfaceId":"s1","components":[{"id":"root","component":"Text","text":"{{title}}"}]}}]'
          />
        </View>
      )}
      {dest !== "chat" && <TemplateField label="Title" area={false} value={cfg.title ?? ""} onChange={(title) => setConfig({ title: title || undefined })} fields={fields} problems={problemsFor(analysis, "title")} placeholder="The workflow's name" />}
      {dest === "goal" && <Choice label="Category" options={GOAL_CATEGORIES.map((c) => ({ value: c, label: cap(c) }))} value={cfg.category ?? "other"} onChange={(category: string) => setConfig({ category })} />}
      <TemplateField label={card || a2ui ? "Plain-text fallback (optional)" : "Message"} value={cfg.template ?? ""} onChange={(template) => setConfig({ template })} fields={fields} problems={problemsFor(analysis, "template")} placeholder={card || a2ui ? "Auto-generated from the UI when blank." : "What to send. Tap a field to put it in."} />
      {!hasMessageOrCard && <T variant="footnote" style={{ color: colors.warning }}>An empty message fails the run.</T>}
        </>
      )}
    </View>
  );
}
