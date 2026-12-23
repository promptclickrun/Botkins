// Goal workspaces on phone: a short category-grouped Goals list for Today and the Goals space,
// plus a one-tap-deeper Goal Workspace screen with Goal Briefing Letters, study summary, 1-level
// subgoals, progress logs, and collapsible GOAL.md, notes, and files.
import { type Href, router, useLocalSearchParams } from "expo-router";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  FileText,
  FolderOpen,
  Mail,
  MessageCircle,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react-native";
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { discussBoardItem } from "@/features/chat/open";
import type { BoardItem, Bot, GoalWorkspaceDetail } from "@/link/types";
import { useBots, useCan, useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { usePrefs } from "@/state/prefs";
import { ago } from "@/state/time";
import {
  Badge,
  BotAvatar,
  Button,
  EmptyState,
  Field,
  Glass,
  Group,
  Label,
  lift,
  Loading,
  PlainRows,
  radius,
  Row,
  space,
  T,
  Tap,
  tint,
  useTheme,
} from "@/ui";
import { A2uiSurface } from "../chat/A2uiSurface";
import { FacePage, leaveFacePage } from "@/features/face/FacePage";
import { FaceScroll } from "@/features/bots/FaceScroll";
import { colorOf, lookOf } from "@/data/botLook";
import { faceColors } from "../../../../desktop/src/shared/face";
import { panelText } from "../../../../desktop/src/shared/legacyCard";

export const GOAL_CATEGORY_ORDER = [
  { id: "health", label: "Health" },
  { id: "relationships", label: "Relationships" },
  { id: "finance", label: "Finance" },
  { id: "career", label: "Career" },
  { id: "interests", label: "Interests" },
  { id: "productivity", label: "Productivity" },
  { id: "other", label: "Other" },
] as const;

export function categoryLabel(category?: string): string {
  const found = GOAL_CATEGORY_ORDER.find((c) => c.id === category);
  return found ? found.label : "Other";
}

export function openGoal(id: string) {
  router.push({ pathname: "/today/goal", params: { id } } as unknown as Href);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatDate(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts)) return "";
  try {
    return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

function SurfaceCard({ children, accent }: { children: ReactNode; accent?: boolean }) {
  const theme = useTheme();
  const { colors, dark } = theme;
  const hasBackdrop = usePrefs((prefs) => prefs.backdrop !== "clean");
  if (useContext(PlainRows)) return <View style={{ paddingVertical: space.lg, gap: space.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line }}>{children}</View>;
  if (hasBackdrop) {
    return (
      <View style={lift(theme)}>
        <Glass
          tintColor={tint(colors.surface, dark ? 0.32 : 0.48)}
          style={{
            padding: space.lg,
            gap: space.md,
            borderRadius: radius.lg,
            overflow: "hidden",
            ...(accent ? { borderWidth: 1.5, borderColor: colors.accent } : {}),
          }}
        >
          {children}
        </Glass>
      </View>
    );
  }
  return (
    <View
      style={[
        {
          padding: space.lg,
          gap: space.md,
          borderRadius: radius.lg,
          backgroundColor: colors.surface,
          borderWidth: accent ? 1.5 : StyleSheet.hairlineWidth,
          borderColor: accent ? colors.accent : colors.line,
        },
        lift(theme),
      ]}
    >
      {children}
    </View>
  );
}

/**
 * Short category-grouped list of top-level goals with unread Goal Briefing Letter badges.
 * Tapping any row opens the Goal Workspace one level deeper.
 */
export function GoalsList({
  items,
  allGoals,
  bots,
  showFinished = false,
  showHostLabel = false,
  spaceId,
  botId,
  onGoalSeen,
}: {
  items: BoardItem[];
  allGoals?: BoardItem[];
  bots: Map<string, Bot>;
  showFinished?: boolean;
  showHostLabel?: boolean;
  spaceId?: string;
  /** On a bot's page: a goal added here is that bot's. */
  botId?: string;
  onGoalSeen?: (goal: BoardItem) => void;
}) {
  const canCreate = useCan("today", "create");
  const workspacesSupported = useCapability("goal-workspaces-v1");
  const [adding, setAdding] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newCategory, setNewCategory] = useState<string>("other");
  const [saving, setSaving] = useState(false);

  const source = allGoals ?? items;
  const subgoalStats = useMemo(() => {
    const map = new Map<string, { open: number; total: number }>();
    for (const item of source) {
      if (item.kind !== "goal" || !item.parentGoalId) continue;
      const cur = map.get(item.parentGoalId) ?? { open: 0, total: 0 };
      cur.total += 1;
      if (item.status === "open") cur.open += 1;
      map.set(item.parentGoalId, cur);
    }
    return map;
  }, [source]);

  const topLevel = useMemo(() => {
    const seen = new Set<string>();
    const out: BoardItem[] = [];
    for (const item of items) {
      if (item.kind !== "goal") continue;
      if (item.parentGoalId) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    // Unread Goal Briefing Letters rise gently to the top of their category group.
    return out.sort(
      (a, b) =>
        Number((b.latestBrief?.unreadBriefCount ?? 0) > 0) - Number((a.latestBrief?.unreadBriefCount ?? 0) > 0) ||
        (b.lastProgressAt ?? b.updatedAt) - (a.lastProgressAt ?? a.updatedAt),
    );
  }, [items]);

  const groups = useMemo(() => {
    const byCat = new Map<string, BoardItem[]>();
    for (const goal of topLevel) {
      const cat = GOAL_CATEGORY_ORDER.some((c) => c.id === goal.category) ? (goal.category as string) : "other";
      const arr = byCat.get(cat) ?? [];
      arr.push(goal);
      byCat.set(cat, arr);
    }
    return GOAL_CATEGORY_ORDER.filter((c) => (byCat.get(c.id)?.length ?? 0) > 0).map((c) => ({
      id: c.id,
      label: c.label,
      goals: byCat.get(c.id)!,
    }));
  }, [topLevel]);

  const createGoal = async () => {
    const title = newTitle.trim();
    if (!title || saving) return;
    setSaving(true);
    try {
      const created = await attempt(
        api.goalCreate({ title, category: newCategory, ...(botId ? { botId } : spaceId ? { spaceId } : {}) }),
        "Goal added",
      );
      if (created) {
        setNewTitle("");
        setAdding(false);
        openGoal(created.id);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={{ gap: space.lg }}>
      {!showFinished && canCreate && workspacesSupported && (
        <View style={{ gap: space.sm }}>
          {!adding ? (
            <Button
              title="New goal"
              icon={Plus}
              variant="secondary"
              size="sm"
              onPress={() => setAdding(true)}
              style={{ alignSelf: "flex-start" }}
            />
          ) : (
            <SurfaceCard>
              <Field
                label="New goal"
                placeholder="What are you working toward?"
                value={newTitle}
                onChangeText={setNewTitle}
                onSubmitEditing={() => void createGoal()}
                returnKeyType="done"
                autoFocus
              />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {GOAL_CATEGORY_ORDER.map((cat) => (
                  <Button
                    key={cat.id}
                    title={cat.label}
                    size="sm"
                    variant={newCategory === cat.id ? "primary" : "secondary"}
                    onPress={() => setNewCategory(cat.id)}
                  />
                ))}
              </View>
              <View style={{ flexDirection: "row", gap: space.sm }}>
                <Button title="Add goal" size="sm" loading={saving} disabled={!newTitle.trim() || saving} onPress={() => void createGoal()} />
                <Button title="Cancel" variant="ghost" size="sm" onPress={() => { setAdding(false); setNewTitle(""); }} />
              </View>
            </SurfaceCard>
          )}
        </View>
      )}

      {groups.map((group) => (
        <View key={group.id}>
          <Label>{group.label}</Label>
          <Group inset={space.lg + 30 + space.md}>
            {group.goals.map((goal) => {
              const bot = bots.get(goal.botId);
              const sub = subgoalStats.get(goal.id);
              const parts: string[] = [];
              const unreadLetter = (goal.latestBrief?.unreadBriefCount ?? 0) > 0;
              if (unreadLetter && goal.latestBrief) {
                parts.push(`Unread letter (${goal.latestBrief.latestBriefDate})`);
              } else if (goal.latestBrief) {
                parts.push(`Letter ${goal.latestBrief.latestBriefDate}`);
              }
              if (sub && sub.total > 0) {
                parts.push(sub.open === sub.total ? `${sub.total} subgoal${sub.total === 1 ? "" : "s"}` : `${sub.open}/${sub.total} open`);
              }
              if ((goal.progressCount ?? 0) > 0) {
                parts.push(`${goal.progressCount} log${goal.progressCount === 1 ? "" : "s"}`);
              }
              if (showHostLabel && goal.hostName) {
                parts.push(goal.hostName);
              }
              if (!parts.length && goal.body?.trim()) {
                parts.push(goal.body.trim().replace(/\s+/g, " "));
              }
              return (
                <Row
                  key={goal.id}
                  leading={<BotAvatar bot={bot} size={30} badge={false} />}
                  title={goal.title}
                  titleLines={2}
                  subtitle={parts.join(" · ") || undefined}
                  subtitleLines={1}
                  trailing={unreadLetter ? <Badge label="Letter" tone="accent" /> : undefined}
                  chevron
                  onPress={() => {
                    onGoalSeen?.(goal);
                    openGoal(goal.id);
                  }}
                />
              );
            })}
          </Group>
        </View>
      ))}
    </View>
  );
}

/** One-tap-deeper Goal Workspace screen (`/today/goal?id=...`). */
export default function GoalWorkspaceScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const goalId = typeof id === "string" ? id : "";
  const { colors } = useTheme();
  const allBots = useBots();
  const board = usePart("board");
  const canUse = useCan("today", "use");
  const canCreate = useCan("today", "create");
  const canDelete = useCan("today", "delete");
  const canChat = useCan("agents", "chat");

  const bots = useMemo(() => new Map(allBots.map((b) => [b.id, b])), [allBots]);
  const boardItem = useMemo(() => (board ?? []).find((b) => b.id === goalId), [board, goalId]);

  const [detail, setDetail] = useState<GoalWorkspaceDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedBriefIdx, setSelectedBriefIdx] = useState(0);

  // Inline forms
  const [subgoalTitle, setSubgoalTitle] = useState("");
  const [addingSubgoal, setAddingSubgoal] = useState(false);
  const [progressText, setProgressText] = useState("");
  const [savingProgress, setSavingProgress] = useState(false);

  // Collapsible workspace files
  const [docOpen, setDocOpen] = useState(false);
  const [editingDoc, setEditingDoc] = useState(false);
  const [docDraft, setDocDraft] = useState("");
  const [savingDoc, setSavingDoc] = useState(false);

  const [notesOpen, setNotesOpen] = useState(false);
  const [addingNote, setAddingNote] = useState(false);
  const [noteFilename, setNoteFilename] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);

  const load = useCallback(
    async (silent = false) => {
      if (!goalId) {
        setLoading(false);
        setError("Goal not found.");
        return;
      }
      if (!silent) setLoading(true);
      setError(null);
      try {
        const res = await api.goalRead(goalId, {
          includeBriefContent: true,
          includeNoteContent: true,
          progressLimit: 50,
          notesLimit: 30,
          filesLimit: 30,
        });
        setDetail(res);
        setDocDraft(res.goalMd ?? "");
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load this goal.");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [goalId],
  );

  useEffect(() => {
    void load(false);
  }, [load, boardItem?.updatedAt, boardItem?.progressCount, boardItem?.latestBrief?.latestBriefDate, boardItem?.latestBrief?.latestBriefRead]);

  const goal = detail?.goal ?? boardItem;
  const bot = goal ? bots.get(goal.botId) : undefined;
  const briefs = detail?.briefs ?? [];
  const activeBrief = briefs[Math.min(selectedBriefIdx, Math.max(0, briefs.length - 1))];
  const subgoals = detail?.subgoals ?? [];
  const progressEntries = useMemo(
    () => [...(detail?.progress?.entries ?? [])].sort((a, b) => (b.observedAt ?? b.createdAt ?? 0) - (a.observedAt ?? a.createdAt ?? 0)),
    [detail?.progress?.entries],
  );
  const noteFiles = detail?.notes?.files ?? [];
  const binaryFiles = detail?.files?.files ?? [];
  const isTopLevel = !goal?.parentGoalId;

  const confirmDeleteGoal = (target: { id: string; title: string }, subgoalCount: number, navigateBack: boolean) => {
    const message =
      subgoalCount > 0
        ? `Deleting "${target.title}" removes its ${subgoalCount} subgoal${subgoalCount === 1 ? "" : "s"}, progress logs, and workspace files. This cannot be undone.`
        : `Deleting "${target.title}" removes its progress logs and workspace files. This cannot be undone.`;
    Alert.alert("Delete goal?", message, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => {
          void (async () => {
            const ok = await attempt(api.boardAct(target.id, "delete").then(() => true), "Goal deleted");
            if (ok) {
              if (navigateBack) router.back();
              else void load(true);
            }
          })();
        },
      },
    ]);
  };

  const toggleBriefRead = async () => {
    if (!goal || !activeBrief) return;
    const nextRead = !activeBrief.read;
    const res = await attempt(
      api.goalLetterRead(goal.id, activeBrief.date, nextRead),
      nextRead ? "Marked read" : "Marked unread",
    );
    if (res) void load(true);
  };

  const createSubgoal = async () => {
    if (!goal || !subgoalTitle.trim() || addingSubgoal) return;
    setAddingSubgoal(true);
    try {
      const created = await attempt(
        api.goalCreate({
          title: subgoalTitle.trim(),
          parentGoalId: goal.id,
          category: goal.category,
          ...(goal.spaceId ? { spaceId: goal.spaceId } : {}),
        }),
        "Subgoal added",
      );
      if (created) {
        setSubgoalTitle("");
        void load(true);
      }
    } finally {
      setAddingSubgoal(false);
    }
  };

  const addProgress = async () => {
    if (!goal || !progressText.trim() || savingProgress) return;
    setSavingProgress(true);
    try {
      const res = await attempt(
        api.goalProgressAdd(goal.id, { text: progressText.trim() }),
        "Progress logged",
      );
      if (res) {
        setProgressText("");
        void load(true);
      }
    } finally {
      setSavingProgress(false);
    }
  };

  const saveGoalDoc = async () => {
    if (!goal || savingDoc) return;
    setSavingDoc(true);
    try {
      const res = await attempt(api.goalDocSave(goal.id, docDraft), "GOAL.md saved");
      if (res) {
        setEditingDoc(false);
        void load(true);
      }
    } finally {
      setSavingDoc(false);
    }
  };

  const saveNote = async () => {
    if (!goal || !noteFilename.trim() || !noteDraft.trim() || savingNote) return;
    setSavingNote(true);
    try {
      const safeName = noteFilename.trim().endsWith(".md") ? noteFilename.trim() : `${noteFilename.trim()}.md`;
      const res = await attempt(
        api.goalNoteSave(goal.id, safeName, noteDraft.trim()),
        "Note saved",
      );
      if (res) {
        setNoteFilename("");
        setNoteDraft("");
        setAddingNote(false);
        void load(true);
      }
    } finally {
      setSavingNote(false);
    }
  };

  if (loading && !detail && !goal) {
    return (
      <FacePage title="Goal">
        <Loading />
      </FacePage>
    );
  }

  if (!goal) {
    return (
      <FacePage title="Goal">
        <EmptyState title={error ?? "This goal is no longer available."} action="Go back" onAction={leaveFacePage} />
      </FacePage>
    );
  }

  const finished = goal.status !== "open";

  return (
    <FacePage title={goal.title} scroll={false} accent={bot && faceColors(lookOf(bot), colorOf(bot)).fill}>
      <FaceScroll
        refreshing={refreshing}
        onRefresh={() => {
          setRefreshing(true);
          void load(true);
        }}
      >
      <T variant="subhead" color="muted">{[categoryLabel(goal.category), finished ? "Finished" : "Active", bot?.name].filter(Boolean).join(" · ")}</T>
      <View style={{ gap: space.lg }}>
        {/* Summary and primary actions */}
        <SurfaceCard>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <BotAvatar bot={bot} size={28} badge={false} />
            <T variant="footnote" weight="600" color="ink2" style={{ flex: 1 }} numberOfLines={1}>
              {bot?.name ?? "Botkins"}
            </T>
            <Badge label={categoryLabel(goal.category)} tone="neutral" />
            {finished && <Badge label="Done" tone="success" />}
          </View>
          {!!goal.body?.trim() && <A2uiSurface chatId="" rich panel="markdown" surface={panelText(goal.body, "body")} />}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            {canUse &&
              (finished ? (
                <Button
                  title="Reopen"
                  variant="secondary"
                  size="sm"
                  onPress={() => void attempt(api.boardAct(goal.id, "reopen"), "Reopened").then(() => load(true))}
                />
              ) : (
                <>
                  <Button
                    title="Mark done"
                    size="sm"
                    onPress={() => void attempt(api.boardAct(goal.id, "done"), "Goal done").then(() => load(true))}
                  />
                  <Button
                    title="Not today"
                    variant="secondary"
                    size="sm"
                    onPress={() =>
                      void attempt(api.boardAct(goal.id, "notToday").then(() => true), "Back tomorrow").then((ok) => {
                        if (ok) router.back();
                      })
                    }
                  />
                </>
              ))}
            {canChat && (
              <Button
                title="Discuss"
                icon={MessageCircle}
                variant="secondary"
                size="sm"
                onPress={() => void discussBoardItem(goal)}
              />
            )}
            {canDelete && (
              <Button
                title="Delete"
                icon={Trash2}
                variant="danger"
                size="sm"
                onPress={() => confirmDeleteGoal(goal, subgoals.length, true)}
              />
            )}
          </View>
        </SurfaceCard>

        {/* Goal Briefing Letter */}
        {activeBrief && (
          <SurfaceCard accent={!activeBrief.read}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Mail size={18} color={activeBrief.read ? colors.muted : colors.accentText} strokeWidth={2.2} />
              <T variant="headline" style={{ flex: 1 }} numberOfLines={1}>
                Goal Briefing Letter
              </T>
              <T variant="footnote" color="muted">
                {activeBrief.date}
              </T>
              {!activeBrief.read && <Badge label="New" tone="accent" />}
            </View>
            <A2uiSurface chatId="" rich panel="markdown" surface={panelText(activeBrief.content || activeBrief.preview, "body")} />
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
              {canUse && (
                <Button
                  title={activeBrief.read ? "Mark unread" : "Mark read"}
                  icon={Check}
                  variant={activeBrief.read ? "secondary" : "primary"}
                  size="sm"
                  onPress={() => void toggleBriefRead()}
                />
              )}
              {briefs.length > 1 && (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                  {briefs.slice(0, 5).map((b, idx) => (
                    <Button
                      key={b.date}
                      title={b.date}
                      size="sm"
                      variant={idx === selectedBriefIdx ? "accent" : "ghost"}
                      onPress={() => setSelectedBriefIdx(idx)}
                    />
                  ))}
                </View>
              )}
            </View>
          </SurfaceCard>
        )}

        {/* Overnight study summary */}
        {detail?.study && (
          <SurfaceCard>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Sparkles size={17} color={colors.accentText} strokeWidth={2.2} />
              <T variant="headline" style={{ flex: 1 }}>
                Current study
              </T>
              {!!detail.study.nextReviewAt && (
                <T variant="footnote" color="muted">
                  Next review {formatDate(detail.study.nextReviewAt)}
                </T>
              )}
            </View>
            {!!detail.study.standing && (
              <T variant="subhead" color="ink2">
                {detail.study.standing}
              </T>
            )}
            {!!detail.study.nextStep && (
              <View style={{ padding: space.md, borderRadius: radius.md, backgroundColor: colors.sunken, gap: 2 }}>
                <T variant="caption" weight="600" color="muted">
                  NEXT CONCRETE STEP
                </T>
                <T variant="callout" weight="500">
                  {detail.study.nextStep}
                </T>
              </View>
            )}
          </SurfaceCard>
        )}

        {/* 1-level Subgoals (only shown on top-level goals) */}
        {isTopLevel && (
          <View style={{ gap: space.sm }}>
            <Label>{`Subgoals${subgoals.length ? ` (${subgoals.length})` : ""}`}</Label>
            {subgoals.length > 0 && (
              <Group>
                {subgoals.map((sub) => {
                  const subDone = sub.status !== "open";
                  return (
                    <Row
                      key={sub.id}
                      leadingAction={
                        canUse ? (
                          <Tap
                            onPress={() =>
                              void attempt(api.boardAct(sub.id, subDone ? "reopen" : "done")).then(() => load(true))
                            }
                            accessibilityLabel={subDone ? `Reopen ${sub.title}` : `Complete ${sub.title}`}
                            style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
                          >
                            {subDone ? (
                              <CheckCircle2 size={20} color={colors.success} strokeWidth={2.2} />
                            ) : (
                              <Circle size={20} color={colors.muted} strokeWidth={2.2} />
                            )}
                          </Tap>
                        ) : undefined
                      }
                      title={sub.title}
                      titleLines={2}
                      subtitle={
                        (sub.progressCount ?? 0) > 0
                          ? `${sub.progressCount} log${sub.progressCount === 1 ? "" : "s"}`
                          : subDone
                            ? "Done"
                            : undefined
                      }
                      action={
                        canDelete ? (
                          <Tap
                            onPress={() => confirmDeleteGoal(sub, 0, false)}
                            accessibilityLabel={`Delete ${sub.title}`}
                            style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
                          >
                            <Trash2 size={16} color={colors.muted} strokeWidth={2.1} />
                          </Tap>
                        ) : undefined
                      }
                      chevron
                      onPress={() => openGoal(sub.id)}
                    />
                  );
                })}
              </Group>
            )}
            {canCreate && !finished && (
              <SurfaceCard>
                <Field
                  placeholder="Add a subgoal..."
                  value={subgoalTitle}
                  onChangeText={setSubgoalTitle}
                  onSubmitEditing={() => void createSubgoal()}
                  returnKeyType="done"
                />
                <Button
                  title="Add subgoal"
                  icon={Plus}
                  variant="secondary"
                  size="sm"
                  loading={addingSubgoal}
                  disabled={!subgoalTitle.trim() || addingSubgoal}
                  onPress={() => void createSubgoal()}
                  style={{ alignSelf: "flex-start" }}
                />
              </SurfaceCard>
            )}
          </View>
        )}

        {/* Progress log */}
        <View style={{ gap: space.sm }}>
          <Label>{`Progress log${progressEntries.length ? ` (${detail?.progress?.total ?? progressEntries.length})` : ""}`}</Label>
          {canUse && !finished && (
            <SurfaceCard>
              <Field
                placeholder="Log a concrete update..."
                value={progressText}
                onChangeText={setProgressText}
                onSubmitEditing={() => void addProgress()}
                returnKeyType="done"
              />
              <Button
                title="Log progress"
                size="sm"
                loading={savingProgress}
                disabled={!progressText.trim() || savingProgress}
                onPress={() => void addProgress()}
                style={{ alignSelf: "flex-start" }}
              />
            </SurfaceCard>
          )}
          {progressEntries.length > 0 ? (
            <Group>
              {progressEntries.slice(0, 20).map((entry) => (
                <Row
                  key={entry.id}
                  title={entry.text}
                  titleLines={4}
                  subtitle={[ago(entry.observedAt ?? entry.createdAt), entry.kind === "progress" ? undefined : entry.kind].filter(Boolean).join(" · ")}
                />
              ))}
            </Group>
          ) : (
            <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs }}>
              No progress entries logged yet.
            </T>
          )}
        </View>

        {/* Workspace files (collapsed by default so main view stays calm) */}
        <View style={{ gap: space.sm }}>
          <Label>Workspace</Label>
          <Group>
            <Row
              leading={<FileText size={18} color={colors.muted} strokeWidth={2.1} />}
              title="GOAL.md"
              value={detail?.goalMd ? `${detail.goalMd.length} chars` : "Empty"}
              trailing={docOpen ? <ChevronDown size={18} color={colors.muted} /> : <ChevronRight size={18} color={colors.muted} />}
              onPress={() => setDocOpen((o) => !o)}
            />
            <Row
              leading={<FileText size={18} color={colors.muted} strokeWidth={2.1} />}
              title="Notes"
              value={`${noteFiles.length}`}
              trailing={notesOpen ? <ChevronDown size={18} color={colors.muted} /> : <ChevronRight size={18} color={colors.muted} />}
              onPress={() => setNotesOpen((o) => !o)}
            />
            <Row
              leading={<FolderOpen size={18} color={colors.muted} strokeWidth={2.1} />}
              title="Files"
              value={`${binaryFiles.length}`}
              trailing={filesOpen ? <ChevronDown size={18} color={colors.muted} /> : <ChevronRight size={18} color={colors.muted} />}
              onPress={() => setFilesOpen((o) => !o)}
            />
          </Group>

          {docOpen && (
            <SurfaceCard>
              {editingDoc ? (
                <>
                  <Field area value={docDraft} onChangeText={setDocDraft} placeholder="Write the goal overview in Markdown..." />
                  <View style={{ flexDirection: "row", gap: space.sm }}>
                    <Button title="Save" size="sm" loading={savingDoc} onPress={() => void saveGoalDoc()} />
                    <Button
                      title="Cancel"
                      variant="ghost"
                      size="sm"
                      onPress={() => {
                        setEditingDoc(false);
                        setDocDraft(detail?.goalMd ?? "");
                      }}
                    />
                  </View>
                </>
              ) : (
                <>
                  {detail?.goalMd?.trim() ? (
                    <A2uiSurface chatId="" rich panel="markdown" surface={panelText(detail.goalMd, "body")} />
                  ) : (
                    <T variant="footnote" color="muted">
                      GOAL.md is empty.
                    </T>
                  )}
                  {canUse && (
                    <Button
                      title="Edit GOAL.md"
                      variant="secondary"
                      size="sm"
                      onPress={() => setEditingDoc(true)}
                      style={{ alignSelf: "flex-start" }}
                    />
                  )}
                </>
              )}
            </SurfaceCard>
          )}

          {notesOpen && (
            <SurfaceCard>
              {noteFiles.map((note) => (
                <View key={note.path} style={{ gap: space.xs }}>
                  <T variant="subhead" weight="600">
                    {note.path}
                  </T>
                  {!!note.content && <A2uiSurface chatId="" rich panel="markdown" surface={panelText(note.content, "body")} />}
                </View>
              ))}
              {!noteFiles.length && (
                <T variant="footnote" color="muted">
                  No notes yet.
                </T>
              )}
              {canUse &&
                (addingNote ? (
                  <View style={{ gap: space.sm }}>
                    <Field placeholder="note-name.md" value={noteFilename} onChangeText={setNoteFilename} autoCapitalize="none" />
                    <Field area placeholder="Write note..." value={noteDraft} onChangeText={setNoteDraft} />
                    <View style={{ flexDirection: "row", gap: space.sm }}>
                      <Button
                        title="Save note"
                        size="sm"
                        loading={savingNote}
                        disabled={!noteFilename.trim() || !noteDraft.trim() || savingNote}
                        onPress={() => void saveNote()}
                      />
                      <Button title="Cancel" variant="ghost" size="sm" onPress={() => setAddingNote(false)} />
                    </View>
                  </View>
                ) : (
                  <Button
                    title="Add note"
                    icon={Plus}
                    variant="secondary"
                    size="sm"
                    onPress={() => setAddingNote(true)}
                    style={{ alignSelf: "flex-start" }}
                  />
                ))}
            </SurfaceCard>
          )}

          {filesOpen && (
            <SurfaceCard>
              {binaryFiles.length > 0 ? (
                binaryFiles.map((file) => (
                  <View key={file.path} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                    <T variant="subhead" numberOfLines={1} style={{ flex: 1 }}>
                      {file.path}
                    </T>
                    <T variant="footnote" color="muted">
                      {formatBytes(file.bytes)}
                    </T>
                  </View>
                ))
              ) : (
                <T variant="footnote" color="muted">
                  No attached files yet.
                </T>
              )}
            </SurfaceCard>
          )}
        </View>
      </View>
      </FaceScroll>
    </FacePage>
  );
}
