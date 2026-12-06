// Usage › Prices ("usage-cost-v2"), one level down from Usage as the Channels pattern has it: where
// the prices come from and when, a model's price, and the person's overrides, each set and taken
// away. The same view as the computer's (desktop/src/Usage.tsx Prices); the words and checks are
// shared (desktop/src/shared/usageView.ts).
import { Trash2 } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { useCapability, useOnline, useSettings } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { Button, EmptyState, Field, Group, IconButton, Label, Loading, Page, Row, space, T } from "@/ui";
import { checkOverride, perMillion, type PriceInfo, priceSource } from "./view";

export default function Prices() {
  const online = useOnline();
  const supported = useCapability("usage-cost-v2");
  const settings = useSettings();
  const [info, setInfo] = useState<PriceInfo>();
  const [lookup, setLookup] = useState("");
  const [found, setFound] = useState<PriceInfo>();
  const [form, setForm] = useState({ model: "", input: "", output: "", cacheRead: "", cacheWrite: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => attempt(api.usagePrices()).then((next) => next && setInfo(next));
  useEffect(() => {
    if (supported && online) void load();
  }, [supported, online, settings?.pricing]);
  if (!supported)
    return (
      <Page title="Prices">
        <EmptyState title="Update the app on your computer" text="Prices and overrides need a newer Botkins there." />
      </Page>
    );
  const overrides = info?.overrides ?? [];
  const save = async (next: PriceInfo["overrides"]) => {
    setBusy(true);
    await attempt(api.setPreferences({ pricing: { overrides: Object.fromEntries(next.map(({ model, ...prices }) => [model, prices])) } }), "Saved");
    await load();
    if (found?.model) {
      const updated = await attempt(api.usagePrices(found.model));
      if (updated) setFound(updated);
    }
    setBusy(false);
  };
  const add = async () => {
    const checked = checkOverride(form);
    if (typeof checked === "string") return setError(checked);
    setError("");
    await save([...overrides.filter((row) => row.model !== checked.model), { model: checked.model, ...checked.prices }]);
    setForm({ model: "", input: "", output: "", cacheRead: "", cacheWrite: "" });
  };
  const remove = (model: string) =>
    Alert.alert("Remove the price for " + model + "?", "Its turns are priced from the price list again.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => void save(overrides.filter((row) => row.model !== model)) },
    ]);
  const price = found?.price;
  return (
    <Page title="Prices">
      <View>
        <Label>Source</Label>
        <Group>{info ? <Row title={priceSource(info)} subtitleLines={2} /> : <Loading />}</Group>
      </View>
      <View style={{ gap: space.sm }}>
        <Label>Look up a model</Label>
        <Field label="Model" value={lookup} onChangeText={setLookup} autoCapitalize="none" autoCorrect={false} placeholder="claude-opus-5-5" returnKeyType="search" onSubmitEditing={() => lookup.trim() && void attempt(api.usagePrices(lookup.trim())).then((next) => next && setFound(next))} />
        {found?.model && (
          <Group>
            {price ? (
              <>
                <Row title={found.model} subtitle={price.override ? "Your override" : "As " + price.key} />
                <Row title="Input" value={perMillion(price.input)} />
                <Row title="Output" value={perMillion(price.output)} />
                <Row title="Cache read" value={perMillion(price.cacheRead)} />
                <Row title="Cache write" value={perMillion(price.cacheWrite)} />
                {price.fast && <Row title="Fast mode" value={perMillion(price.fast.input) + " / " + perMillion(price.fast.output)} />}
                {!!price.tiers?.length && <Row title={"Above " + price.tiers[0].above.toLocaleString("en-US") + " tokens"} value={perMillion(price.tiers[0].input) + " / " + perMillion(price.tiers[0].output)} />}
              </>
            ) : (
              <Row title={found.model} subtitle="No known price. Add an override below." />
            )}
          </Group>
        )}
      </View>
      <View>
        <Label>Your overrides</Label>
        <Group>
          {overrides.length ? (
            overrides.map((row) => (
              <Row
                key={row.model}
                title={row.model}
                subtitle={perMillion(row.input) + " in · " + perMillion(row.output) + " out · " + perMillion(row.cacheRead ?? row.input) + " cached"}
                trailing={<IconButton icon={Trash2} label={"Remove the price for " + row.model} disabled={busy || !online} onPress={() => remove(row.model)} />}
              />
            ))
          ) : (
            <Row title="No overrides" subtitle="Every model is priced from the list." />
          )}
        </Group>
      </View>
      <View style={{ gap: space.sm }}>
        <Label>Set a price</Label>
        <Field label="Model" value={form.model} onChangeText={(model) => setForm({ ...form, model })} autoCapitalize="none" autoCorrect={false} placeholder="As a turn records it" />
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Field label="Input $" value={form.input} onChangeText={(input) => setForm({ ...form, input })} keyboardType="decimal-pad" containerStyle={{ flex: 1 }} />
          <Field label="Output $" value={form.output} onChangeText={(output) => setForm({ ...form, output })} keyboardType="decimal-pad" containerStyle={{ flex: 1 }} />
        </View>
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Field label="Cache read $" value={form.cacheRead} onChangeText={(cacheRead) => setForm({ ...form, cacheRead })} keyboardType="decimal-pad" containerStyle={{ flex: 1 }} />
          <Field label="Cache write $" value={form.cacheWrite} onChangeText={(cacheWrite) => setForm({ ...form, cacheWrite })} keyboardType="decimal-pad" containerStyle={{ flex: 1 }} />
        </View>
        {!!error && (
          <T variant="footnote" color="danger">
            {error}
          </T>
        )}
        <Button title="Set price" loading={busy} disabled={!online} onPress={() => void add()} wide />
        <T variant="footnote" color="muted">
          USD per 1M tokens. Cache prices left empty follow the input price. A price applies to turns from now on.
        </T>
      </View>
    </Page>
  );
}
