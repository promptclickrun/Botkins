// How chats show a bot's work and replies on this phone, and the matching choices kept on the computer.
import { MenuView } from "@react-native-menu/menu";
import { ChevronsUpDown } from "lucide-react-native";
import { View } from "react-native";
import { useCan, useOnline, usePart, useSettings, useThreadProjects } from "@/state/hooks";
import { sortedProjects } from "@/features/bots/projectAccess";
import { COMPLETION_POSITIONS } from "@/features/chat/completion";
import { api, attempt } from "@/state/link";
import { BOT_TAPS } from "@/features/chat/habits";
import { type ChatPrefs, useChatPrefs } from "@/state/chatPrefs";
import { type Prefs, usePrefs } from "@/state/prefs";
import { changeAppearance as setPrefs, changeChat as setChatPrefs } from "./changes";
import { type Href, router } from "expo-router";
import { ShieldCheck } from "lucide-react-native";
import { brand, Group, IconTile, Label, Page, Row, space, T, useTheme } from "@/ui";
import { APPROVAL_SHORT } from "./Settings";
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
const THREADS_MENU_MODES: { value: Prefs["threadsMenuMode"]; label: string; subtitle: string }[] = [
  { value: "auto-close", label: "Auto-close", subtitle: "Closes when you pick a chat" },
  { value: "sticky", label: "Sticky", subtitle: "Stays open until you collapse it" },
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
  const threadsMenuMode = usePrefs((state) => state.threadsMenuMode);
  const settings = useSettings();
  const owner = usePart("meta")?.you?.kind !== "member";
  const chatMode = usePart("proactive")?.chatMode;
  // Every bot has a Main chat on a computer that keeps them; the Proactive setting doesn't decide that.
  const mainChats = !!usePart("meta")?.capabilities.includes("main-chat-v1");
  const online = useOnline();
  const canManage = useCan("settings", "manage");
  const canViewAgents = useCan("agents", "view");
  const learning = useLearningPolicy();
  const learningOff = learning.available ? !learning.on : settings?.selfImprovement === false;
  return (
    <Page title="Chat">
      {/* Approvals live here as on the computer, whose Chat settings say when bots ask first. */}
      {owner && (
        <Group>
          <Row leading={<IconTile icon={ShieldCheck} color={brand.fern} />} title="Approvals" subtitle="When bots ask you first" value={settings ? APPROVAL_SHORT[settings.approval] : undefined} chevron onPress={() => router.push("/settings/approvals" as Href)} />
        </Group>
      )}
      <View>
        <Label>What a reply shows</Label>
        <Group>
          <ChoiceMenu title="Work in chat" subtitle={choiceLine(WORK, prefs.work, "How work appears in chat")} value={prefs.work} options={WORK} onChange={(work) => setChatPrefs({ work })} />
          <Row title="Updates" subtitle="Interim assistant messages in the chat" toggled={prefs.updates} onToggle={(updates) => setChatPrefs({ updates })} />
          <Row title="Thinking" subtitle="Chain of thought and reasoning in the chat" toggled={prefs.showThinking} onToggle={(showThinking) => setChatPrefs({ showThinking })} />
          <Row title="Tool calls" subtitle="Tool calls and code steps in the chat" toggled={prefs.tools} onToggle={(tools) => setChatPrefs({ tools })} />
          <Row title="Real-time emoji reactions" subtitle="When off, your bot sees reactions with your next message." subtitleLines={3} toggled={prefs.realtimeReactions} onToggle={(realtimeReactions) => setChatPrefs({ realtimeReactions })} />
          <Row title="Text streaming" subtitle="Show the reply as it's written" toggled={prefs.textStreaming} onToggle={(textStreaming) => setChatPrefs({ textStreaming })} />
          <Row title="Timestamps" toggled={prefs.timestamps} onToggle={(timestamps) => setChatPrefs({ timestamps })} />
          <Row title="Show model used under each turn" titleLines={0} subtitle="Botkins Router always shows its route" subtitleLines={0} toggled={prefs.showModelUsed} onToggle={(showModelUsed) => setChatPrefs({ showModelUsed })} />
          <Row title="Show usage under replies" subtitle="Tokens and cost of each turn, in small text below the reply" subtitleLines={2} toggled={prefs.usageLine} onToggle={(usageLine) => setChatPrefs({ usageLine })} />
          {/* The second row appears only with the switch on, as on the computer. */}
          {prefs.usageLine && <ChoiceMenu title="Show" subtitle="What the line includes" value={prefs.usageLineShows} options={USAGE_LINE} onChange={(usageLineShows) => setChatPrefs({ usageLineShows })} />}
        </Group>
      </View>

      <View>
        <Label>Opening</Label>
        <Group>
          <ChoiceMenu title="When you select a bot" value={!mainChats && prefs.botTap === "main" ? "latest" : prefs.botTap} options={mainChats ? BOT_TAPS : BOT_TAPS.filter(t => t.value !== "main")} onChange={(botTap) => setChatPrefs({ botTap })} stacked />
          <ChoiceMenu title="Default project" value={defaultProject?.ref ?? "none"} stacked
            options={[{ value: "none", label: "No project" }, ...projects.map(p => ({ value: p.ref, label: p.hostName ? p.name + " · " + p.hostName : p.name }))]}
            onChange={value => {
              if (value === "none" || projects.some(p => p.ref === value)) setChatPrefs({ defaultProject: value === "none" ? null : value });
            }} />
          <ChoiceMenu title="Chats in Inbox" value={prefs.inboxPinView} stacked
            options={[{ value: "half", label: "Half chat" }, { value: "full", label: "Full chat" }]}
            onChange={inboxPinView => setChatPrefs({ inboxPinView })} />
          {chatMode && <ChoiceMenu title="Proactive signals" subtitle="Where your bots send alerts delivered to chat." value={chatMode}
            options={[{ value: "main", label: "Main chat" }, { value: "new", label: "New chat every time" }]}
            onChange={mode => void attempt(api.setProactiveChatMode(mode))} />}
          <ChoiceMenu
            title="Threads side menu"
            subtitle={threadsMenuMode === "sticky" ? "Stays open until you collapse it" : "Closes when you pick a chat"}
            value={threadsMenuMode}
            options={THREADS_MENU_MODES}
            onChange={(next) => setPrefs({ threadsMenuMode: next })}
          />
          <Row
            title="Show routine chats"
            subtitle="List chats that routines start"
            subtitleLines={2}
            toggled={!!settings?.showRoutineChats}
            disabled={!online || !canViewAgents}
            onToggle={(showRoutineChats) => void attempt(api.setPreferences({ showRoutineChats }))}
          />
        </Group>
      </View>

      <View>
        <Label>Scrolling</Label>
        <Group>
          <ChoiceMenu
            title="Position after response completes"
            value={prefs.completionPosition}
            options={COMPLETION_POSITIONS}
            onChange={(completionPosition) => setChatPrefs({ completionPosition })}
            stacked
          />
        </Group>
      </View>

      <View>
        <Label>Text</Label>
        <Group>
          <Row title="Markdown" subtitle="Off shows replies as plain text" toggled={prefs.markdown} onToggle={(markdown) => setChatPrefs({ markdown })} />
          <Row title="Color code" toggled={prefs.highlight} onToggle={(highlight) => setChatPrefs({ highlight })} disabled={!prefs.markdown} />
          <Row title="Wrap code" subtitle="Off scrolls long lines sideways" toggled={prefs.wrapCode} onToggle={(wrapCode) => setChatPrefs({ wrapCode })} disabled={!prefs.markdown} />
        </Group>
      </View>

      <View>
        <Label>Typing</Label>
        <Group>
          <ChoiceMenu title="Composer style" value={prefs.composerStyle}
            options={[{ value: "compressed", label: "Compressed" }, { value: "full", label: "Full width" }]}
            onChange={composerStyle => setChatPrefs({ composerStyle })} />
          <ChoiceMenu
            title="When sending during a reply"
            subtitle={choiceLine(BUSY_DELIVERY, prefs.busyDelivery ?? "steer", "Guides the active reply when supported")}
            value={prefs.busyDelivery ?? "steer"}
            options={BUSY_DELIVERY}
            onChange={(busyDelivery) => setChatPrefs({ busyDelivery })}
            stacked
          />
          <Row title="Return sends" subtitle="Off makes Return a new line" toggled={prefs.enterSends} onToggle={(enterSends) => setChatPrefs({ enterSends })} />
          <Row title="Keep keyboard open after send" toggled={prefs.keepKeyboardOpenAfterSend} onToggle={keepKeyboardOpenAfterSend => setChatPrefs({ keepKeyboardOpenAfterSend })} />
        </Group>
      </View>

      <View>
        <Label>Sound</Label>
        <Group>
          <Row title="Read replies aloud" subtitle="In the chat that is open" toggled={prefs.readAloud} onToggle={(readAloud) => setChatPrefs({ readAloud })} />
        </Group>
      </View>

      {settings?.autoSummarize !== undefined && (
        <View>
          <Label>Chat titles</Label>
          <Group>
            {canManage && online ? (
              <ChoiceMenu
                title="Auto-summarize"
                subtitle="Names a chat from what it's about"
                value={String(settings.autoSummarize)}
                options={SUMMARY_TURNS}
                onChange={(turns) => void attempt(api.setPreferences({ autoSummarize: Number(turns) }))}
              />
            ) : (
              <Row title="Auto-summarize" subtitle={canManage ? "Change it when your computer is back" : "The computer's owner changes it"} value={SUMMARY_TURNS.find((option) => option.value === String(settings.autoSummarize))?.label} />
            )}
          </Group>
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, paddingTop: space.sm }}>
            A new chat is named from your first message, then renamed every few turns. It uses the Default routines model. A chat you rename keeps your title.
          </T>
        </View>
      )}

      {settings?.selfImprovement !== undefined && (
        <View>
          {/* With the learning policy, Learn as you go replaces the earlier switch (src/features/settings/Learning.tsx). */}
          <Label>{learning.available || learning.recovery ? LEARNING_COPY.settingsTitle : "Self-improvement"}</Label>
          {learning.available && <LearningSwitches />}
          {!!learning.recovery && (
            <T variant="footnote" color="muted" accessibilityRole="text" accessibilityLiveRegion="polite" style={{ paddingHorizontal: space.xs, paddingBottom: space.sm }}>{learning.recovery}</T>
          )}
          <Group>
            {!learning.available && !learning.recovery && (
              <Row
                title="Bots learn from chats"
                subtitle={canManage && online ? "Each bot's switch is on its page" : canManage ? "Change it when your computer is back" : "The computer's owner changes it"}
                toggled={settings.selfImprovement !== false}
                disabled={!canManage || !online}
                onToggle={(selfImprovement) => void attempt(api.setPreferences({ selfImprovement }))}
              />
            )}
            {settings.upkeep !== undefined && (
              <Row
                title="Background upkeep"
                subtitle={canManage && online ? "Quiet-moment and scheduled upkeep passes" : canManage ? "Change it when your computer is back" : "The computer's owner changes it"}
                toggled={settings.upkeep !== false}
                disabled={!canManage || !online || learningOff}
                onToggle={(upkeep) => void attempt(api.setPreferences({ upkeep }))}
              />
            )}
          </Group>
          {settings.selfImprovementMaxChanges !== undefined && (
            <Group>
              {canManage && online ? (
                <ChoiceMenu
                  title="Changes per review"
                  subtitle="For bots without their own number"
                  value={String(settings.selfImprovementMaxChanges)}
                  options={Array.from({ length: 10 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
                  onChange={(n) => void attempt(api.setPreferences({ selfImprovementMaxChanges: Number(n) }))}
                />
              ) : (
                <Row title="Changes per review" subtitle={canManage ? "Change it when your computer is back" : "The computer's owner changes it"} value={String(settings.selfImprovementMaxChanges)} />
              )}
            </Group>
          )}
          {(settings.continuityShare !== undefined || settings.continuityParts !== undefined) && (
            <Group>
              {settings.continuityShare !== undefined &&
                (canManage && online ? (
                  <ChoiceMenu
                    title="Share memory bank across bots"
                    subtitle="Non-sensitive entries only"
                    value={settings.continuityShare ?? "off"}
                    options={[
                      { value: "off", label: "Off (separate)" },
                      { value: "people", label: "People and groups" },
                      { value: "all", label: "All bots" },
                    ]}
                    onChange={(continuityShare) => void attempt(api.setPreferences({ continuityShare: continuityShare as "off" | "people" | "all" }))}
                  />
                ) : (
                  <Row
                    title="Share memory bank across bots"
                    subtitle={canManage ? "Change it when your computer is back" : "The computer's owner changes it"}
                    value={settings.continuityShare ?? "off"}
                  />
                ))}
              {settings.continuityParts !== undefined && (
                <Row
                  title="Personal continuity context"
                  subtitle={canManage && online ? "Include personal context parts in owner-only chats" : canManage ? "Change it when your computer is back" : "The computer's owner changes it"}
                  toggled={settings.continuityParts !== "off"}
                  disabled={!canManage || !online}
                  onToggle={(on) => void attempt(api.setPreferences({ continuityParts: on ? "on" : "off" }))}
                />
              )}
            </Group>
          )}
          <T variant="footnote" color="muted" style={{ paddingHorizontal: space.xs, paddingTop: space.sm }}>
            {learning.available ? "How often agents review their chats, and quiet background upkeep. Each bot's page has its own switches." : "Bots note your corrections and their own failures, and quietly improve their own memory, instructions and skills."}
          </T>
        </View>
      )}
    </Page>
  );
}
