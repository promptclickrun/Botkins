import { ChevronRight, Circle, CircleCheck, MessageCircleQuestion, Plus } from "lucide-react-native";
import { View } from "react-native";
import { router } from "expo-router";
import { STATUS_LABEL } from "@/features/work/bits";
import type { Bot, BotTask, Project } from "@/link/types";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import { BotAvatar, IconButton, radius, space, T, Tap, useTextPrompt, useTheme } from "@/ui";
import { orderedTodos } from "./logic";
import type { StudioDecision } from "./studio";
import { StudioPages } from "./StudioPages";

function Decision({ item, bot }: { item: StudioDecision; bot?: Bot }) {
  const { colors } = useTheme();
  const { request, todo } = item;
  const question = request.title || "Open request";
  const title = todo?.text || question;
  const subtitle = todo ? "Needs you · " + question : [bot?.name, "Needs you"].filter(Boolean).join(" · ");
  return (
    <Tap
      onPress={() => router.push({ pathname: "/chat/request", params: { id: request.id, chatId: request.chatId } })}
      accessibilityLabel={["Needs you", bot?.name, todo?.text, question].filter(Boolean).join(", ")}
      accessibilityHint="Opens this request"
      sink={1}
      hitSlop={0}
      style={{
        flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 64,
        paddingHorizontal: space.sm, paddingVertical: space.md, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: colors.warningSoft,
      }}
    >
      <MessageCircleQuestion size={22} color={colors.warning} strokeWidth={2.2} />
      <View style={{ flex: 1, gap: 2 }}>
        <T variant="headline" numberOfLines={2}>{title}</T>
        <T variant="footnote" weight="600" color="warning" numberOfLines={2}>{subtitle}</T>
      </View>
      {bot && <BotAvatar bot={bot} size={32} still />}
      <ChevronRight size={17} color={colors.warning} strokeWidth={2.2} />
    </Tap>
  );
}

type PlanProps = {
  project: Project;
  bots: Bot[];
  tasks: BotTask[];
  waiting: StudioDecision[];
  synced: boolean;
  onTodos: () => void;
};

export function StudioPlan({ project, bots, tasks, waiting, synced, onTodos }: PlanProps) {
  const { colors, control } = useTheme();
  const prompt = useTextPrompt();
  const { open, done } = orderedTodos(project.todos);
  const linked = new Set(waiting.map(({ todo }) => todo?.id));
  const preview = (open.length ? open : done).filter((todo) => !linked.has(todo.id)).slice(0, 5);
  const add = () => prompt.ask({
    title: "Add a to-do", max: 500, confirm: "Add",
    onSubmit: (text) => void attempt(api.addTodo(project.id, text)),
  });
  return (
    <View>
      {prompt.node}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <T variant="title3" accessibilityRole="header" style={{ flex: 1 }}>{open.length || waiting.length ? "Up next" : done.length ? "Completed" : "To-dos"}</T>
        <IconButton icon={Plus} label="Add a to-do" size={44} color={colors.accentText} disabled={!synced} onPress={add} />
      </View>
      {waiting.length > 0 && (
        <StudioPages items={waiting} size={3}>
          {(page) => page.map((item) => <Decision key={item.request.id} item={item} bot={bots.find((bot) => bot.id === item.request.botId)} />)}
        </StudioPages>
      )}
      {preview.map((todo) => {
        const Icon = todo.done ? CircleCheck : Circle;
        const task = todo.done ? undefined : tasks.find((candidate) => candidate.todoId === todo.id);
        const bot = task ? bots.find((item) => item.id === task.botId && !item.hidden) : undefined;
        const detail = task
          ? [bot?.name, STATUS_LABEL[task.status]].filter(Boolean).join(" · ")
          : todo.done && todo.doneAt ? "Done · " + ago(todo.doneAt) : undefined;
        return (
          <Tap
            key={todo.id}
            accessibilityRole="checkbox"
            accessibilityLabel={[todo.text, detail].filter(Boolean).join(", ")}
            accessibilityState={{ checked: todo.done, disabled: !synced }}
            onPress={() => void attempt(api.updateTodo(project.id, todo.id, { done: !todo.done }))}
            disabled={!synced}
            sink={1}
            hitSlop={0}
            feel="select"
            style={{ minHeight: Math.max(52, control.row), flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm }}
          >
            <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: todo.done ? colors.successSoft : colors.surface, alignItems: "center", justifyContent: "center" }}>
              <Icon size={20} strokeWidth={2.2} color={todo.done ? colors.success : colors.accentText} />
            </View>
            <View style={{ flex: 1 }}>
              <T variant="callout" weight="600" color={todo.done ? "muted" : "ink"} numberOfLines={3}>{todo.text}</T>
              {!!detail && <T variant="footnote" color="muted" numberOfLines={1}>{detail}</T>}
            </View>
            {bot && <BotAvatar bot={bot} size={32} still />}
          </Tap>
        );
      })}
      <Tap
        onPress={onTodos} sink={1} hitSlop={0}
        style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 48, borderTopWidth: 1, borderColor: colors.line, marginTop: space.sm }}
      >
        <T variant="headline" color="accentText" style={{ flex: 1 }}>{project.todos.length ? "All to-dos" : "Start a list"}</T>
        {!!done.length && <T variant="footnote" color="muted">{done.length + " done"}</T>}
        <ChevronRight size={17} color={colors.muted} strokeWidth={2.2} />
      </Tap>
    </View>
  );
}
