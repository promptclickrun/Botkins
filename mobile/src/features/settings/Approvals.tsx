import { CircleHelp, GitPullRequestArrow, History, ListChecks, TriangleAlert } from "lucide-react-native";
import { useState } from "react";
import { Alert, View } from "react-native";
import type { Preferences } from "@/link/types";
import { useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { brand, Button, Field, Group, IconTile, Label, Loading, Page, Row, space, useTheme } from "@/ui";
import { ChoiceRow } from "./shared";

const MODES: { value: Preferences["approval"]; title: string; subtitle: string }[] = [
  { value: "ask", title: "Ask every time", subtitle: "You review each request in the chat" },
  { value: "read", title: "Allow reading", subtitle: "File reads and read-only tools run. Everything else asks." },
  { value: "assisted", title: "Let the model decide", subtitle: "Your model provider asks you only when it needs a decision" },
  { value: "all", title: "Approve all", subtitle: "Bots act without asking: commands, files, email and messages, scripts, flows and plugins. Payments, saved credentials and managed policies keep their own rules." },
];

const CLARIFY = [
  { value: "missing", title: "Something is missing", icon: CircleHelp },
  { value: "choices", title: "There are choices to make", icon: ListChecks },
  { value: "changes", title: "It would be hard to undo", icon: GitPullRequestArrow },
] as const;

const MAX_INSTRUCTIONS = 4000;

/** Chats and approvals › Custom question instructions: added for every bot, saved with its own button. */
function QuestionInstructions({ saved }: { saved: string }) {
  const [draft, setDraft] = useState(saved);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    await attempt(api.setPreferences({ clarificationInstructions: draft }), "Question instructions saved");
    setSaving(false);
  };
  return (
    <View style={{ gap: space.md }}>
      <Field
        label="Custom question instructions"
        hint="Added for every bot. Each bot can add its own."
        placeholder="Ask about the audience before drafting a report."
        value={draft}
        onChangeText={setDraft}
        maxLength={MAX_INSTRUCTIONS}
        area
      />
      {draft.trim() !== saved && <Button title="Save instructions" loading={saving} onPress={() => void save()} />}
    </View>
  );
}

/** What bots may do without asking, and when they ask before they start. */
export default function Approvals() {
  const { colors } = useTheme();
  const settings = useSettings();
  if (!settings)
    return (
      <Page title="Approvals">
        <Loading />
      </Page>
    );

  const clarify = settings.clarify;
  const toggle = (value: string, on: boolean) => {
    const next = on ? [...clarify.filter((item) => item !== value), value] : clarify.filter((item) => item !== value);
    void attempt(api.setPreferences({ clarify: next }));
  };
  const forget = () =>
    Alert.alert("Forget remembered approvals?", "Bots will ask again before using tools.", [
      { text: "Cancel", style: "cancel" },
      { text: "Forget", style: "destructive", onPress: () => void attempt(api.clearApprovals(), "Forgotten") },
    ]);

  return (
    <Page title="Approvals" keyboard>
      <View>
        <Label>When a bot wants to act</Label>
        <Group>
          {MODES.map((mode) => (
            <ChoiceRow
              key={mode.value}
              title={mode.title}
              subtitle={mode.subtitle}
              warning={mode.value === "all"}
              icon={mode.value === "all" ? TriangleAlert : undefined}
              selected={settings.approval === mode.value}
              onPress={() => settings.approval !== mode.value && void attempt(api.setPreferences({ approval: mode.value }))}
            />
          ))}
        </Group>
      </View>

      <View>
        <Label>Ask me first when</Label>
        <Group>
          {CLARIFY.map((item) => (
            <Row key={item.value} leading={<IconTile icon={item.icon} color={brand.fern} />} title={item.title} toggled={clarify.includes(item.value)} onToggle={(on) => toggle(item.value, on)} />
          ))}
        </Group>
      </View>

      <QuestionInstructions key={settings.clarificationInstructions} saved={settings.clarificationInstructions ?? ""} />

      <Group>
        <Row leading={<IconTile icon={History} color={colors.ink2} />} title="Forget remembered approvals" onPress={forget} />
      </Group>
    </Page>
  );
}
