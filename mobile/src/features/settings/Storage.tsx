// Settings › Storage: the workspace's size and cleaning up old runs (previewed as you choose, backed up
// before anything goes), then the browser cache and the faces downloaded to this phone.
import { DownloadStorage } from "@/features/bots/FaceMarket";
import { useCallback, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { WorkspacePruneMode, WorkspacePruneResult, WorkspaceStats } from "@/link/types";
import { useCapability, useOnline, usePart, useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, EmptyState, Field, Group, Label, Page, Row, Segmented, space, T } from "@/ui";
import { formatStorageBytes, megabytes, parseCustomDays, presetForDays, type DayPreset } from "./storageLogic";

const DAY_OPTIONS: { value: DayPreset; label: string }[] = [
  { value: "7", label: "7d" },
  { value: "14", label: "14d" },
  { value: "30", label: "30d" },
  { value: "90", label: "90d" },
  { value: "custom", label: "Custom" },
];

const MODE_OPTIONS: { value: WorkspacePruneMode; label: string }[] = [
  { value: "trim", label: "Trim tool output" },
  { value: "delete", label: "Delete" },
];

export default function Storage() {
  const online = useOnline();
  const meta = usePart("meta");
  const settings = useSettings();
  const owner = meta?.you?.kind !== "member";
  const canPruneCap = useCapability("workspace-prune-v1");
  const canClear = useCapability("maintenance-v1");

  const pref = settings?.workspacePrune ?? { auto: false, keepDays: 30, mode: "trim" as WorkspacePruneMode };
  const [stats, setStats] = useState<WorkspaceStats | null>();
  const [cache, setCache] = useState<{ bytes: number; catalogs: number } | null>();
  const [preset, setPreset] = useState<DayPreset>(() => presetForDays(pref.keepDays));
  const [customDays, setCustomDays] = useState<string>(() => String(pref.keepDays));
  const [mode, setMode] = useState<WorkspacePruneMode>(pref.mode);
  const [preview, setPreview] = useState<WorkspacePruneResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [problem, setProblem] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    setPreset(presetForDays(pref.keepDays));
    setCustomDays(String(pref.keepDays));
    setMode(pref.mode);
  }, [pref.keepDays, pref.mode]);

  const effectiveDays = preset === "custom" ? parseCustomDays(customDays) : Number(preset);

  const loadStats = useCallback(async () => {
    if (!online || !owner) return;
    if (canPruneCap) {
      await api.workspaceStats().then(setStats, () => setStats((was) => was ?? null));
    }
    await api.cacheInfo().then(setCache, () => setCache((was) => was ?? null));
  }, [online, owner, canPruneCap]);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  const runPreview = useCallback(
    async (keepDays: number, nextMode: WorkspacePruneMode) => {
      if (!online || !owner || !canPruneCap) return;
      setPreviewing(true);
      setProblem(false);
      try {
        const res = await api.workspacePrune({ keepDays, mode: nextMode, dryRun: true });
        setPreview(res);
      } catch {
        setPreview(null);
        setProblem(true);
      } finally {
        setPreviewing(false);
      }
    },
    [online, owner, canPruneCap],
  );

  useEffect(() => {
    if (!online || !owner || !canPruneCap || effectiveDays === null) {
      setPreview(null);
      return;
    }
    const timer = setTimeout(() => void runPreview(effectiveDays, mode), 150);
    return () => clearTimeout(timer);
  }, [online, owner, canPruneCap, effectiveDays, mode, runPreview]);

  if (!owner) {
    return (
      <Page title="Storage">
        <EmptyState title="Only the owner can clean up the computer" />
        <DownloadStorage />
      </Page>
    );
  }

  const savePref = (patch: Partial<typeof pref>) => {
    void attempt(api.setPreferences({ workspacePrune: { ...pref, ...patch } }));
  };

  const onSelectPreset = (next: DayPreset) => {
    setPreset(next);
    if (next !== "custom") {
      const days = Number(next);
      setCustomDays(String(days));
      if (days !== pref.keepDays) savePref({ keepDays: days });
    }
  };

  const onSelectMode = (next: WorkspacePruneMode) => {
    setMode(next);
    if (next !== pref.mode) savePref({ mode: next });
  };

  const confirmAndPrune = async () => {
    if (effectiveDays === null || !online || !canPruneCap) return;
    setPreviewing(true);
    let fresh: WorkspacePruneResult | undefined;
    try {
      fresh = await attempt(api.workspacePrune({ keepDays: effectiveDays, mode, dryRun: true }));
    } finally {
      setPreviewing(false);
    }
    if (!fresh) return;
    setPreview(fresh);
    if (fresh.affectedCount === 0) {
      Alert.alert("Nothing to clean up");
      return;
    }
    const count = `${fresh.affectedCount.toLocaleString()} run${fresh.affectedCount === 1 ? "" : "s"}`;
    const archive = fresh.archivePath ?? stats?.archiveDir ?? "data/archive/";
    const details =
      (fresh.mode === "delete" ? `Deletes ${count}` : `Drops tool inputs and outputs, reasoning, teammate replies and helper results from ${count}. Steps, summaries and usage stay`) +
      `. Frees ${formatStorageBytes(fresh.savedBytes)} (${formatStorageBytes(fresh.beforeBytes)} → ${formatStorageBytes(fresh.afterBytes)}).\n\n` +
      `A backup is saved first to:\n${archive}`;
    Alert.alert(fresh.mode === "delete" ? "Delete old runs?" : "Trim old tool output?", details, [
      { text: "Cancel", style: "cancel" },
      {
        text: fresh.mode === "delete" ? "Delete runs" : "Trim tool output",
        style: fresh.mode === "delete" ? "destructive" : "default",
        onPress: () => {
          void (async () => {
            setPruning(true);
            const result = await attempt(
              api.workspacePrune({ keepDays: effectiveDays, mode, dryRun: false }),
              `Freed ${formatStorageBytes(fresh.savedBytes)}.`,
            );
            setPruning(false);
            if (result) {
              await loadStats();
              await runPreview(effectiveDays, mode);
            }
          })();
        },
      },
    ]);
  };

  const clearCache = async () => {
    setClearing(true);
    await attempt(api.clearCache(), "Cache cleared.");
    await api.cacheInfo().then(setCache, () => {});
    setClearing(false);
  };

  const found = preview?.affectedCount ?? 0;
  const result = !online
    ? "Your computer is offline"
    : effectiveDays === null
      ? "Enter 1 to 3650 days"
      : pruning
        ? "Cleaning up…"
        : problem
          ? "Couldn't work out what to clean up"
          : !preview || previewing
            ? "Checking…"
            : found === 0
              ? "Nothing to clean up"
              : `${found.toLocaleString()} run${found === 1 ? "" : "s"} · frees ${formatStorageBytes(preview.savedBytes)}`;

  return (
    <Page title="Storage" keyboard>
      <View style={{ gap: space.md }}>
        <Group>
          <Row
            title="Workspace size"
            subtitle={
              stats
                ? `${stats.runCount.toLocaleString()} saved run${stats.runCount === 1 ? "" : "s"} in ${stats.chatCount.toLocaleString()} chat${stats.chatCount === 1 ? "" : "s"}, ${formatStorageBytes(stats.runsBytes)}` +
                  (stats.trimmedRuns > 0 ? ` · ${stats.trimmedRuns.toLocaleString()} already trimmed` : "")
                : canPruneCap
                  ? undefined
                  : "Update the app on your computer"
            }
            subtitleLines={2}
            value={stats ? formatStorageBytes(stats.bytes) : canPruneCap && online && stats === undefined ? "Measuring…" : "Not available"}
          />
        </Group>

        {canPruneCap && (
          <>
            <View style={{ gap: space.sm }}>
              <Label>Keep the last</Label>
              <Segmented options={DAY_OPTIONS} value={preset} onChange={onSelectPreset} />
              {preset === "custom" && (
                <Field
                  label="Custom days (1 to 3650)"
                  value={customDays}
                  onChangeText={setCustomDays}
                  onBlur={() => {
                    if (effectiveDays !== null && effectiveDays !== pref.keepDays) savePref({ keepDays: effectiveDays });
                  }}
                  keyboardType="number-pad"
                  placeholder="30"
                />
              )}
            </View>

            <View style={{ gap: space.sm }}>
              <Label>Older runs</Label>
              <Segmented options={MODE_OPTIONS} value={mode} onChange={onSelectMode} />
              <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
                {mode === "trim" ? "Keeps summaries and usage. Drops tool inputs and outputs, reasoning, teammate replies and helper results." : "Deletes them. A backup is saved first."}
              </T>
            </View>

            <View style={{ gap: space.sm }}>
              <Group>
                <Row title="Clean up automatically" subtitle="Once a day and at startup" toggled={pref.auto} disabled={!online || pruning} onToggle={(auto) => savePref({ auto })} />
                <Row
                  title={result}
                  titleLines={2}
                  trailing={
                    online && effectiveDays !== null && !pruning ? (
                      problem ? (
                        <Button title="Try again" variant="secondary" size="sm" disabled={previewing} onPress={() => void runPreview(effectiveDays, mode)} />
                      ) : found > 0 ? (
                        <Button title="Clean up…" variant="secondary" size="sm" disabled={previewing} onPress={() => void confirmAndPrune()} />
                      ) : undefined
                    ) : undefined
                  }
                />
              </Group>
              <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
                Active and open work is never touched. The newest 200 runs stay.
              </T>
            </View>
          </>
        )}
      </View>

      <View style={{ gap: space.md }}>
        <View>
          <Label>Downloads and cache</Label>
          <Group>
            <Row title="Browser cache" value={cache ? megabytes(cache.bytes) : online && cache === undefined ? "Measuring…" : "Not available"} />
            <Row
              title="Clear cache"
              subtitle={canClear ? "Keeps your chats, bots, panels and flows" : "Update the app on your computer"}
              subtitleLines={2}
              disabled={!canClear || !online || clearing}
              onPress={() => Alert.alert("Clear cache?", "Your computer will rebuild the cache as needed.", [
                { text: "Cancel", style: "cancel" },
                { text: "Clear cache", style: "destructive", onPress: () => void clearCache() },
              ])}
            />
          </Group>
        </View>
        <DownloadStorage />
      </View>
    </Page>
  );
}
