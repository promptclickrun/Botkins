// Marketplace › Flows: ready-made flows, the same ones as in the desktop app. The person picks the
// bot. One that still needs a choice is added paused.
import { type Href, router } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useCan, useOnline } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, Chip, EmptyState, Group, Label, Page, space, T } from "@/ui";
import { type FlowTemplate, flowTemplates } from "../../../../desktop/src/shared/flowTemplates";
import { useAddonBots } from "./addons";

export default function Flows() {
  const bots = useAddonBots().filter((bot) => !bot.hidden);
  const online = useOnline();
  const canCreate = useCan("workflows", "create");
  const [picked, setPicked] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const bot = bots.find((item) => item.id === picked) ?? bots[0];
  if (!bot) return <Page title="Flows"><EmptyState title="Add a bot first" text="A flow needs a bot to do its work." /></Page>;
  const add = async (template: FlowTemplate) => {
    setBusy(template.id);
    const made = await attempt(api.workflowCreate({ ...template.build(), enabled: !template.setUp }), template.setUp ? "Added, paused. Choose " + template.setUp + " to start it." : "Added and on");
    setBusy(undefined);
    if (made) router.push(("/workflow/" + encodeURIComponent(made.id)) as Href);
  };
  return (
    <Page title="Flows">
      <View>
        <Label>Who runs it</Label>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm }}>
          {bots.map((item) => <Chip key={item.id} label={item.name} selected={item.id === bot.id} onPress={() => setPicked(item.id)} />)}
        </ScrollView>
      </View>
      {flowTemplates([bot]).map((template) => (
        <Group key={template.id}>
          <View style={{ padding: space.lg, gap: space.md }}>
            <T variant="title3" accessibilityRole="header">{template.name}</T>
            <T color="ink2">{template.description}</T>
            <T variant="footnote" color="muted">{template.flow.map((step, index) => index + 1 + ". " + step).join("\n")}</T>
            {!!template.setUp && <T variant="footnote" color="muted">{"Starts paused. You choose " + template.setUp + " first."}</T>}
            {canCreate && <Button title="Add" variant="secondary" loading={busy === template.id} disabled={!online || !!busy} accessibilityLabel={"Add " + template.name} onPress={() => void add(template)} />}
          </View>
        </Group>
      ))}
    </Page>
  );
}
