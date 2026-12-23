// What a channel has to do next: decisions waiting for the person, then its first open to-dos, each with the bot on it.
import { ChevronRight, Circle, CircleCheck, Plus } from "lucide-react-native";
import { View } from "react-native";
import { Dismissed, DismissButton } from "@/features/face/Dismissed";
import { NeedsYou } from "@/features/home/NeedsYou";
import { STATUS_LABEL } from "@/features/work/bits";
import type { Bot, BotTask, Project } from "@/link/types";
import { api, attempt } from "@/state/link";
import { ago } from "@/state/time";
import { BotAvatar, IconButton, space, T, Tap, useTextPrompt, useTheme } from "@/ui";
import { orderedTodos } from "@/features/projects/logic";
import { Section } from "./bits";
import { Pages } from "./Pages";
import type { ChannelDecision } from "./work";

type UpNextProps = {
  project: Project;
  bots: Bot[];
  tasks: BotTask[];
  waiting: ChannelDecision[];
  dismissed: ChannelDecision[];
  synced: boolean;
  onTodos: () => void;
};

export function UpNext({ project, bots, tasks, waiting, dismissed, synced, onTodos }: UpNextProps) {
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
    <Section title={open.length || waiting.length ? "Up next" : done.length ? "Completed" : "To-dos"} style={{ gap: 0 }}
      action={<IconButton icon={Plus} label="Add a to-do" size={48} color={colors.accentText} disabled={!synced} onPress={add} />}>
      {prompt.node}
      {waiting.length > 0 && (
        <Pages items={waiting} size={3}>
          {(page) => page.map(({ request, todo, ref }) => <NeedsYou key={request.id} request={request} todo={todo?.text} dismiss={<DismissButton item={{ ref }} title="this request" />} bot={bots.find((bot) => bot.id === request.botId)} />)}
        </Pages>
      )}
      <Dismissed items={dismissed} />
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
    </Section>
  );
}
