// How chats show a bot's work and replies on this phone, and the matching choices kept on the computer.
import { MenuView } from "@react-native-menu/menu";
import { ChevronsUpDown } from "lucide-react-native";
import { View } from "react-native";
import { useCan, useCapability, useOnline, usePart, useSettings, useThreadProjects } from "@/state/hooks";
import { SHARE_ITEMS, SHARING_HELP } from "@/features/people/sharing";
import { sortedProjects } from "@/features/bots/projectAccess";
import { COMPLETION_POSITIONS } from "@/features/chat/completion";
import { api, attempt } from "@/state/link";
import { type ChatPrefs, useChatPrefs } from "@/state/chatPrefs";
import { changeChat as setChatPrefs } from "./changes";
import { Group, Label, More, Page, Row, space, T, useTheme } from "@/ui";
import { LearningSwitches, useLearningPolicy } from "./Learning";
import { LEARNING_COPY } from "../../../../desktop/src/shared/learningConsent";

const USAGE_LINE: { value: ChatPrefs["usageLineShows"]; label: string }[] = [
  { value: "tokens", label: "Tokens" },
  { value: "cost", label: "Tokens + cost" },
];
const BUSY_DELIVERY: { value: ChatPrefs["busyDelivery"]; label: string; subtitle: string }[] = [
  { value: "steer", label: "Steer", subtitle: "Guides the active reply when supported; queues otherwise" },
  { value: "queue", label: "Queue", subtitle: "Waits and sends after the current reply finishes" },
  { value: "interrupt", label: "Interrupt & send", subtitle: "Stops the current reply and sends right away" },
];
// Work in chat (src/features/chat/fold.ts; the words are the desktop app's too). Controls live work and the summary above a reply.
const WORK: { value: ChatPrefs["work"]; label: string; subtitle: string }[] = [
  { value: "off", label: "Off", subtitle: "Show only typing dots while the bot works" },
  { value: "lines", label: "Lines", subtitle: "Show what the bot says. Tap the typing bubble to see its work." },
  { value: "full", label: "Full", subtitle: "Show the work as it happens. Fold it when the turn ends." },
];
/** Under the row's title: what the choice made does. */
const choiceLine = (options: { value: string; label: string; subtitle: string }[], value: string, fallback: string) => options.find((entry) => entry.value === value)?.subtitle ?? fallback;

/** Auto-summarize: off, or every 5 to 30 turns (the computer's desktop/summaries.mjs). */
const SUMMARY_TURNS = [0, ...Array.from({ length: 26 }, (_, i) => i + 5)].map((turns) => ({
  value: String(turns),
  label: turns ? "Every " + turns + " turns" : "Off",
  subtitle: turns ? undefined : "Chats keep your first message as their title",
}));

/** A row whose value opens a short list of choices. `stacked` puts a long choice under the title instead of beside it. */
export function ChoiceMenu<V extends string>({ title, subtitle, value, options, onChange, stacked, subtitleLines = 2 }: { title: string; subtitle?: string; value: V; options: { value: V; label: string; subtitle?: string }[]; onChange: (value: V) => void; stacked?: boolean; /** Lines the subtitle may take before it is cut (default 2). */ subtitleLines?: number }) {
  const { colors } = useTheme();
  const current = options.find((option) => option.value === value) ?? options[0];
  return (
    <MenuView
      title={title}
      actions={options.map((option) => ({ id: option.value, title: option.label, subtitle: option.subtitle, state: option.value === value ? "on" : "off" }))}
      onPressAction={({ nativeEvent }) => onChange(nativeEvent.event as V)}
      isAnchoredToRight
    >
      <View accessible accessibilityRole="button" accessibilityLabel={title + ", " + current.label} accessibilityHint="Opens the choices">
        <Row title={title} subtitle={stacked ? current.label : subtitle} subtitleLines={subtitleLines} value={stacked ? undefined : current.label} trailing={<ChevronsUpDown size={16} color={colors.faint} strokeWidth={2.2} />} />
      </View>
    </MenuView>
  );
}

export default function Chat() {
  const prefs = useChatPrefs();
  const projects = sortedProjects(useThreadProjects());
  const defaultProject = projects.find(p => p.ref === prefs.defaultProject);
  const settings = useSettings();
  const owner = usePart("meta")?.you?.kind !== "member";
  const chatMode = usePart("proactive")?.chatMode;
  const online = useOnline();
  const canManage = useCan("settings", "manage");
  const canViewAgents = useCan("agents", "view");
  const hasPeople = useCapability("people-graph-v1");
  const learning = useLearningPolicy();
  const learningOff = learning.available ? !learning.on : settings?.selfImprovement === false;
  const learns = settings?.selfImprovement !== undefined;
  /** Why one of the computer's choices can't change right now. */
  const locked = canManage && online ? undefined : canManage ? "Change it when your computer is back" : "The computer's owner changes it";
  return (
    <Page title="Chat">
      <Group>
        <ChoiceMenu title="Work in chat" subtitle={choiceLine(WORK, prefs.work, "How work appears in chat")} value={prefs.work} options={WORK} onChange={(work) => setChatPrefs({ work })} />
        <ChoiceMenu title="When sending during a reply" value={prefs.busyDelivery ?? "steer"} options={BUSY_DELIVERY} onChange={(busyDelivery) => setChatPrefs({ busyDelivery })} />
        <ChoiceMenu title="When a reply finishes" value={prefs.completionPosition} options={COMPLETION_POSITIONS} onChange={(completionPosition) => setChatPrefs({ completionPosition })} />
        <ChoiceMenu stacked title="Default project" value={defaultProject?.ref ?? "none"}
          options={[{ value: "none", label: "No project" }, ...projects.map(p => ({ value: p.ref, label: p.hostName ? p.name + " · " + p.hostName : p.name }))]}
          onChange={value => {
            if (value === "none" || projects.some(p => p.ref === value)) setChatPrefs({ defaultProject: value === "none" ? null : value });
          }} />
      </Group>

      <View>
        <Label>What shows</Label>
        <Group>
          <Row title="Show name and role" subtitle="With the bot’s avatar in the chat header" toggled={prefs.showNameAndRole} onToggle={(showNameAndRole) => setChatPrefs({ showNameAndRole })} />
          <Row title="Show recent threads" subtitle="Expand recent threads on Bots and in the chat menu. Each bot shows up to 10 from the last 30 days." subtitleLines={0}
            toggled={prefs.showRecentThreads} onToggle={(showRecentThreads) => setChatPrefs({ showRecentThreads })} />
          <Row title="Updates" subtitle="What a bot says while it works" toggled={prefs.updates} onToggle={(updates) => setChatPrefs({ updates })} />
          <Row title="Thinking" toggled={prefs.showThinking} onToggle={(showThinking) => setChatPrefs({ showThinking })} />
          <Row title="Tool calls" toggled={prefs.tools} onToggle={(tools) => setChatPrefs({ tools })} />
          <Row title="Show usage under replies" subtitle="Tokens and cost. Never sent to the model or kept in exports." toggled={prefs.usageLine} onToggle={(usageLine) => setChatPrefs({ usageLine })} />
          {/* The second row appears only with the switch on, as on the computer. */}
          {prefs.usageLine && <ChoiceMenu title="Usage shows" value={prefs.usageLineShows} options={USAGE_LINE} onChange={(usageLineShows) => setChatPrefs({ usageLineShows })} />}
          {/* The computer loads the previews, so it keeps the choice for every device. */}
          {canManage && settings?.linkPreviews !== undefined && (
            <Row title="Show link previews" subtitle="Your computer loads public links and photos in replies." toggled={settings.linkPreviews} disabled={!online} onToggle={(linkPreviews) => void attempt(api.setPreferences({ linkPreviews }))} />
          )}
          {/* Its home is Voice, which only the computer's owner opens. */}
          {!owner && <Row title="Read replies aloud" subtitle="In the chat that is open" toggled={prefs.readAloud} onToggle={(readAloud) => setChatPrefs({ readAloud })} />}
          <Row title="Show routine chats" toggled={!!settings?.showRoutineChats} disabled={!online || !canViewAgents} onToggle={(showRoutineChats) => void attempt(api.setPreferences({ showRoutineChats }))} />
        </Group>
      </View>

      <View>
        <Label>Typing</Label>
        <Group>
          <Row title="Return sends" subtitle="Off makes Return a new line" toggled={prefs.enterSends} onToggle={(enterSends) => setChatPrefs({ enterSends })} />
          <Row title="Keep keyboard open after send" toggled={prefs.keepKeyboardOpenAfterSend} onToggle={keepKeyboardOpenAfterSend => setChatPrefs({ keepKeyboardOpenAfterSend })} />
          <ChoiceMenu title="Composer style" value={prefs.composerStyle}
            options={[{ value: "compressed", label: "Compressed" }, { value: "full", label: "Full width" }]}
            onChange={composerStyle => setChatPrefs({ composerStyle })} />
        </Group>
      </View>

      {/* With the learning policy, Learn as you go replaces the earlier switch (src/features/settings/Learning.tsx). */}
      {learns && (
        <View>
          <Label>{LEARNING_COPY.settingsTitle}</Label>
          {learning.available && <LearningSwitches />}
          {!!learning.recovery && (
            <T variant="footnote" color="muted" accessibilityRole="text" accessibilityLiveRegion="polite" style={{ paddingHorizontal: space.xs }}>{learning.recovery}</T>
          )}
          {!learning.available && !learning.recovery && (
            <Group>
              <Row title="Bots learn from chats" subtitle={locked ?? "From your corrections and their own failures. Each bot has its own switch too."} subtitleLines={3} toggled={settings.selfImprovement !== false} disabled={!!locked}
                onToggle={(selfImprovement) => void attempt(api.setPreferences({ selfImprovement }))} />
            </Group>
          )}
        </View>
      )}

      {/* It uses the person's plan, so it stays in sight. */}
      {learns && settings.upkeep !== undefined && (
        <Group>
          <Row title="Background upkeep" subtitle={locked ?? "Tidies memory and skills in quiet moments. Uses your AI plan."} subtitleLines={3} toggled={settings.upkeep !== false} disabled={!!locked || learningOff}
            onToggle={(upkeep) => void attempt(api.setPreferences({ upkeep }))} />
        </Group>
      )}

      <More>
        <Group>
          <Row title="Real-time emoji reactions" subtitle="When off, your bot sees reactions with your next message." toggled={prefs.realtimeReactions} onToggle={(realtimeReactions) => setChatPrefs({ realtimeReactions })} />
          <Row title="Text streaming" subtitle="Show the reply as it's written" toggled={prefs.textStreaming} onToggle={(textStreaming) => setChatPrefs({ textStreaming })} />
          <Row title="Animate replies" subtitle="Words fade in as a reply is written" toggled={prefs.animateReplies} onToggle={(animateReplies) => setChatPrefs({ animateReplies })} />
          <Row title="Timestamps" toggled={prefs.timestamps} onToggle={(timestamps) => setChatPrefs({ timestamps })} />
          <Row title="Show model used under each turn" titleLines={0} subtitle="Botkins Router always shows its route" subtitleLines={0} toggled={prefs.showModelUsed} onToggle={(showModelUsed) => setChatPrefs({ showModelUsed })} />
          <Row title="Markdown" subtitle="Off shows replies as plain text" toggled={prefs.markdown} onToggle={(markdown) => setChatPrefs({ markdown })} />
          <Row title="Color code" toggled={prefs.highlight} onToggle={(highlight) => setChatPrefs({ highlight })} disabled={!prefs.markdown} />
          <Row title="Wrap code" subtitle="Off scrolls long lines sideways" toggled={prefs.wrapCode} onToggle={(wrapCode) => setChatPrefs({ wrapCode })} disabled={!prefs.markdown} />
        </Group>
        {/* What the computer keeps for every device. One too old to keep any of it leaves the card out. */}
        {(!!chatMode || learns || settings?.autoSummarize !== undefined) && <Group>
          {chatMode && <ChoiceMenu title="Send bot alerts to" value={chatMode}
            options={[{ value: "main", label: "Main chat" }, { value: "new", label: "A new chat" }]}
            onChange={mode => void attempt(api.setProactiveChatMode(mode))} />}
          {settings?.autoSummarize !== undefined && (locked ? (
            <Row title="Name chats automatically" subtitle={locked} value={SUMMARY_TURNS.find((option) => option.value === String(settings.autoSummarize))?.label} />
          ) : (
            <ChoiceMenu title="Name chats automatically" subtitle="Uses the routines model. Chats you rename keep your title." subtitleLines={3} value={String(settings.autoSummarize)} options={SUMMARY_TURNS}
              onChange={(turns) => void attempt(api.setPreferences({ autoSummarize: Number(turns) }))} />
          ))}
          {learns && settings.selfImprovementMaxChanges !== undefined && (locked ? (
            <Row title="Changes per review" subtitle={locked} value={String(settings.selfImprovementMaxChanges)} />
          ) : (
            <ChoiceMenu title="Changes per review" subtitle="The most a bot changes after it looks back at a chat" value={String(settings.selfImprovementMaxChanges)}
              options={Array.from({ length: 10 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
              onChange={(n) => void attempt(api.setPreferences({ selfImprovementMaxChanges: Number(n) }))} />
          ))}
          {learns && settings.continuityParts !== undefined && (
            <Row title="Use what bots know about you" subtitle={locked ?? "Your preferences, people and memory, in your own chats only."} toggled={settings.continuityParts !== "off"} disabled={!!locked}
              onToggle={(on) => void attempt(api.setPreferences({ continuityParts: on ? "on" : "off" }))} />
          )}
          {/* People holds this, except on a computer too old to have People. */}
          {learns && !hasPeople && settings.continuityShare !== undefined && (locked ? (
            <Row title="Share across your bots" subtitle={locked} value={SHARE_ITEMS.find((option) => option.value === settings.continuityShare)?.label ?? "Off"} />
          ) : (
            <ChoiceMenu title="Share across your bots" subtitle={SHARING_HELP} subtitleLines={4} value={settings.continuityShare ?? "off"} options={SHARE_ITEMS}
              onChange={(continuityShare) => void attempt(api.setPreferences({ continuityShare }))} />
          ))}
        </Group>}
      </More>
    </Page>
  );
}
