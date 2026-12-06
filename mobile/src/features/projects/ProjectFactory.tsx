// A project's Board summary on the phone ("task-factory-v1"): throughput this week, the median time in each stage
// of the project's pipeline, and the tasks that are stuck. A stuck task opens; "Show on Board" opens Tasks filtered
// to this project's stuck tasks. The same as the computer's Board card (desktop/src/TaskFactory.tsx FactorySummary).
import { router } from "expo-router";
import { AlertTriangle } from "lucide-react-native";
import { useMemo } from "react";
import { View } from "react-native";
import { factoryStats, shortSpan, stuckLabel, throughputLabel } from "@/features/work/factory";
import { findPipeline } from "@/features/work/pipelines";
import type { BotTask, Project } from "@/link/types";
import { useWorkflows } from "@/state/hooks";
import { Group, Label, Row, space, T, Tap, useTheme } from "@/ui";

export function ProjectFactory({ project, tasks }: { project: Project; tasks: readonly BotTask[] }) {
  const { colors } = useTheme();
  const workflows = useWorkflows();
  const pipeline = findPipeline(workflows, project.defaultPipelineId);
  const stats = useMemo(() => factoryStats(tasks, { stageOrder: pipeline?.stages ?? [] }), [tasks, pipeline]);
  if (!stats.open && !stats.throughput.done && !stats.stages.length) return null;
  const slowest = Math.max(1, ...stats.stages.map((s) => s.medianMs));
  return (
    <View style={{ gap: space.sm }}>
      <Label style={{ marginBottom: 0 }}>Board</Label>
      <T variant="footnote" color="muted">
        {throughputLabel(stats.throughput)}
      </T>
      {stats.stages.length > 0 && (
        <View accessibilityLabel="Median time in each stage" style={{ gap: 6 }}>
          {stats.stages.map((s) => (
            <View key={s.stageId} accessible accessibilityLabel={s.name + ", median " + shortSpan(s.medianMs)} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <T variant="footnote" style={{ width: 72 }} numberOfLines={1}>
                {s.name}
              </T>
              <View style={{ flex: 1, height: 6, borderRadius: 999, backgroundColor: colors.sunken, overflow: "hidden" }}>
                <View style={{ width: `${Math.max(6, Math.round((s.medianMs / slowest) * 100))}%`, height: 6, borderRadius: 999, backgroundColor: colors.accent }} />
              </View>
              <T variant="footnote" color="muted" style={{ minWidth: 44, textAlign: "right" }}>
                {shortSpan(s.medianMs)}
              </T>
            </View>
          ))}
        </View>
      )}
      {stats.stuck.length > 0 && (
        <>
          <Tap
            onPress={() => router.push({ pathname: "/work/tasks", params: { project: project.id, stuck: "1", view: "board" } })}
            feel="select"
            accessibilityRole="button"
            accessibilityLabel={stats.stuck.length + " stuck. Show on Board"}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingTop: space.xs }}
          >
            <AlertTriangle size={14} color={colors.warning} />
            <T variant="footnote" weight="600" color="warning" style={{ flex: 1 }}>
              {stats.stuck.length + " stuck"}
            </T>
            <T variant="footnote" weight="600" color="accentText">
              Show on Board
            </T>
          </Tap>
          <Group inset={space.lg}>
            {stats.stuck.slice(0, 3).map((s) => (
              <Row key={s.task.id} title={s.task.title} subtitle={stuckLabel(s)} chevron onPress={() => router.push({ pathname: "/task/[id]", params: { id: s.task.id } })} />
            ))}
          </Group>
        </>
      )}
    </View>
  );
}
