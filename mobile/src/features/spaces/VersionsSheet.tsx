// Saved build versions of a panel, opened one tap deeper from PanelPage's menu (Continuity 13).
import { useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { PanelVersionEntry } from "@/link/types";
import { useCan } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import { Badge, Button, EmptyState, Group, Loading, Row, Sheet, T } from "@/ui";
import { useSpace, useSpaceContent } from "./data";

export default function VersionsSheet() {
  const { spaceId, panelId } = useLocalSearchParams<{ spaceId: string; panelId: string }>();
  const space = useSpace(spaceId);
  const panel = useSpaceContent(spaceId).content?.panels.find((one) => one.id === panelId);
  const canManage = useCan("today", "manage");
  const canRollback = !!space && (space.can === "own" || space.can === "edit") && canManage;

  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [versions, setVersions] = useState<PanelVersionEntry[]>([]);

  const load = useCallback(async () => {
    if (!panelId) return;
    setLoading(true);
    try {
      const res = await api["spaces.versions"](panelId);
      setVersions(res.versions ?? []);
    } finally {
      setLoading(false);
    }
  }, [panelId]);

  useEffect(() => {
    void load().catch(() => {});
  }, [load]);

  if (!space || !panel) {
    return (
      <Sheet title="Versions">
        <EmptyState title="This panel no longer exists." />
      </Sheet>
    );
  }

  const confirmRollback = (entry: PanelVersionEntry) => {
    Alert.alert(
      "Roll back to " + entry.id + "?",
      entry.hasDbSnapshot
        ? "This restores " + entry.id + " and its saved database from before the update."
        : "This restores " + entry.id + " of " + panel.title + ".",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Roll back",
          style: "destructive",
          onPress: () => {
            setBusyId(entry.id);
            void attempt(api["spaces.rollback"](panel.id, entry.id), "Rolled back to " + entry.id)
              .then((done) => {
                if (done) void load().catch(() => {});
              })
              .finally(() => setBusyId(""));
          },
        },
      ],
    );
  };

  return (
    <Sheet title="Versions">
      <View style={{ gap: 2 }}>
        <T variant="headline" numberOfLines={2}>
          {panel.title}
        </T>
        <T variant="footnote" color="muted">
          {versions.length === 1 ? "1 saved version" : versions.length + " saved versions"}
        </T>
      </View>
      {loading ? (
        <Loading />
      ) : versions.length === 0 ? (
        <EmptyState title="No saved versions yet." />
      ) : (
        <Group>
          {versions.map((entry) => {
            const sub = [ago(entry.createdAt), entry.hasDbSnapshot ? "Includes database" : ""].filter(Boolean).join(" · ");
            return (
              <Row
                key={entry.id}
                title={entry.id}
                subtitle={sub}
                trailing={
                  entry.live ? (
                    <Badge label="Live" tone="accent" />
                  ) : canRollback ? (
                    <Button
                      title={busyId === entry.id ? "Rolling back…" : "Rollback"}
                      variant="secondary"
                      size="sm"
                      disabled={!!busyId}
                      onPress={() => confirmRollback(entry)}
                    />
                  ) : undefined
                }
              />
            );
          })}
        </Group>
      )}
    </Sheet>
  );
}
