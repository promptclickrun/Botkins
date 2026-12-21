import { ChevronDown, ChevronRight, Search, X } from "lucide-react-native";
import { type ReactNode, useDeferredValue, useMemo, useState } from "react";
import { View } from "react-native";
import type { Bot, BotTask, Project } from "@/link/types";
import { Button, Field, Group, IconButton, space, T, Tap, useTheme } from "@/ui";
import { PRIORITY_LABEL, STATUS_LABEL } from "./bits";
import {
  actorDisplayName,
  effectiveAssignee,
  effectiveOrchestrator,
  effectiveReviewers,
  PRIORITY_ORDER,
  STATUS_ORDER,
  taskShortKey,
  type PersonOption,
} from "./taskViews";
import { TaskRow } from "./Work";

type ListProps = {
  tasks: BotTask[];
  bots: Map<string, Bot>;
  people: PersonOption[];
  projects: Map<string, Project>;
  epics: Map<string, BotTask>;
  pickers: ReactNode;
  clearFilters?: () => void;
};
type Item = { task: BotTask; bot?: Bot; detail: string; search: string };

// Index only the short, visible fields. A task's full instructions can be 100,000 characters.
function listItems({ tasks, bots, people, projects, epics }: Omit<ListProps, "pickers" | "clearFilters">): Item[] {
  const allBots = [...bots.values()];
  return [...tasks].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
    || PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || b.updatedAt - a.updatedAt)
    .map(task => {
      const assignee = effectiveAssignee(task);
      const lead = effectiveOrchestrator(task);
      const parent = task.parentId ? epics.get(task.parentId) : undefined;
      const reviewers = effectiveReviewers(task, parent);
      const defaultReview = reviewers.length === 1 && reviewers[0].kind === "person" && reviewers[0].id === "owner";
      const reviewBy = reviewers.map(r => actorDisplayName(r, allBots, people)).join(", ");
      const detail = [
        actorDisplayName(assignee, allBots, people),
        task.projectId && projects.get(task.projectId)?.name,
        task.priority !== "normal" && PRIORITY_LABEL[task.priority] + " priority",
        lead && "Led by " + actorDisplayName(lead, allBots, people),
        reviewBy && (!defaultReview || task.status === "review") && "Review by " + reviewBy,
      ].filter(Boolean).join(" · ");
      return {
        task, bot: assignee?.kind === "bot" ? bots.get(assignee.id) : undefined, detail,
        search: [task.title, taskShortKey(task), detail, reviewBy, parent?.title, STATUS_LABEL[task.status]].join(" ").toLowerCase(),
      };
    });
}

const PAGE_SIZE = 12;

function TaskGroup({ rows, folded, toggle }: { rows: Item[]; folded: boolean; toggle: () => void }) {
  const { colors } = useTheme();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const title = STATUS_LABEL[rows[0].task.status];
  const Chevron = folded ? ChevronRight : ChevronDown;
  return (
    <View>
      <Tap
        accessibilityLabel={title + ", " + rows.length}
        accessibilityState={{ expanded: !folded }}
        onPress={toggle}
        feel="select"
        hitSlop={0}
        style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm }}
      >
        <T variant="callout" color="muted">{title + " · " + rows.length}</T>
        <Chevron size={16} color={colors.muted} strokeWidth={2.2} />
      </Tap>
      {!folded && (
        <>
          <Group flat flush>
            {rows.slice(0, limit).map(({ task, bot, detail }) => (
              <TaskRow key={task.id} task={task} bot={bot} detail={detail} />
            ))}
          </Group>
          {rows.length > limit && (
            <Button title={`Show more (${rows.length - limit} left)`} variant="ghost" onPress={() => setLimit(n => n + PAGE_SIZE)} />
          )}
        </>
      )}
    </View>
  );
}

export function TaskList({ tasks, bots, people, projects, epics, pickers, clearFilters }: ListProps) {
  const [search, setSearch] = useState<string | null>(null);
  const query = useDeferredValue(search?.trim().toLowerCase() ?? "");
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  const [searchFolds, setSearchFolds] = useState<Record<string, boolean>>({});
  const items = useMemo(() => listItems({ tasks, bots, people, projects, epics }), [tasks, bots, people, projects, epics]);
  const groups = useMemo(() => {
    const result = new Map<BotTask["status"], Item[]>();
    for (const item of items) {
      if (query && !item.search.includes(query)) continue;
      const key = item.task.status;
      const group = result.get(key);
      if (group) group.push(item);
      else result.set(key, [item]);
    }
    return [...result.entries()];
  }, [items, query]);

  return (
    <View style={{ gap: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: space.sm }}>{pickers}</View>
        {search === null
          ? <IconButton icon={Search} label="Search tasks" onPress={() => setSearch("")} />
          : <IconButton icon={X} label="Close search" onPress={() => setSearch(null)} />}
      </View>
      {search !== null && (
        <Field
          autoFocus autoCapitalize="none" autoCorrect={false} returnKeyType="search"
          placeholder="Task, project or name" accessibilityLabel="Search tasks"
          value={search} onChangeText={text => { setSearch(text); setSearchFolds({}); }}
        />
      )}
      {groups.map(([status, rows]) => {
        // Search through closed sections too. Leave the person's folds intact after a search.
        const closed = query ? !!searchFolds[status] : folded[status] ?? (status === "done" && groups.length > 1);
        const saveFold = query ? setSearchFolds : setFolded;
        return (
          <TaskGroup
            key={status} rows={rows} folded={closed}
            toggle={() => saveFold(prev => ({ ...prev, [status]: !closed }))}
          />
        );
      })}
      {!groups.length && (
        <View style={{ alignItems: "center", gap: space.sm, paddingVertical: space.lg }}>
          <T variant="callout" color="muted">{query || clearFilters ? "No matching tasks" : "No tasks yet"}</T>
          {!!query && <Button title="Clear search" variant="ghost" onPress={() => setSearch("")} />}
          {!!clearFilters && <Button title="Clear filters" variant="ghost" onPress={clearFilters} />}
        </View>
      )}
    </View>
  );
}
