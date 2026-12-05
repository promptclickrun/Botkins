// Settings › About › Energy readout: the switch, what the resource ledger has counted since it was
// turned on, and MetricKit's latest daily figures. Copy and Share export the same redacted JSON
// (src/state/energyReport.ts).
import * as Clipboard from "expo-clipboard";
import { useEffect, useState } from "react";
import { Share, View } from "react-native";
import { bytesText, type EnergyReport, secondsText } from "@/state/energyReport";
import { currentEnergyReport, metricKitAvailable, setEnergySwitch, useEnergySwitch } from "@/state/energy";
import { resetLedger, trackResource } from "@/state/ledger";
import { showToast } from "@/state/store";
import { Button, Group, Label, Page, Row, space, T } from "@/ui";

const REFRESH_MS = 2000;

const METRIC_ROWS: { key: keyof EnergyReport["ledger"]["metrics"]; title: string; shown: (value: number) => string }[] = [
  { key: "linkMessages", title: "Link messages", shown: String },
  { key: "linkBytes", title: "Link bytes", shown: bytesText },
  { key: "decryptMs", title: "Decrypting", shown: (ms) => Math.round(ms) + " ms" },
  { key: "parseMs", title: "Reading JSON", shown: (ms) => Math.round(ms) + " ms" },
  { key: "storeCommits", title: "Store commits", shown: String },
  { key: "liveActivityUpdates", title: "Live Activity updates", shown: String },
  { key: "watchSnapshots", title: "Watch snapshots", shown: String },
  { key: "widgetReloads", title: "Widget reloads", shown: String },
];

export default function Energy() {
  const on = useEnergySwitch((state) => state.on);
  const [report, setReport] = useState(currentEnergyReport);
  useEffect(() => {
    setReport(currentEnergyReport());
    if (!on) return;
    const entry = trackResource("timer", "EnergyReadout", "refresh");
    const timer = setInterval(() => {
      entry.bump();
      setReport(currentEnergyReport());
    }, REFRESH_MS);
    return () => {
      clearInterval(timer);
      entry.release();
    };
  }, [on]);
  const json = () => JSON.stringify(currentEnergyReport(), null, 2);
  const { ledger, metricKit } = report;
  const active = ledger.entries.filter((entry) => !entry.stopped);
  const kinds = (Object.keys(ledger.activeByKind) as (keyof typeof ledger.activeByKind)[]).filter((kind) => ledger.activeByKind[kind] || ledger.started[kind]);
  return (
    <Page title="Energy readout">
      <Group>
        <Row title="Energy readout" subtitle="Counts what the app keeps running and what the link costs" toggled={on} onToggle={setEnergySwitch} />
      </Group>
      <T variant="footnote" color="muted">
        Off by default. On, the app counts its timers, animations, link traffic and updates to the Lock Screen, Watch and widgets, and asks iOS for its daily energy report. It counts, it never keeps message text. Turning it off clears the counts.
      </T>
      {ledger.enabled && (
        <>
          <View>
            <Label>{"Since " + new Date(ledger.since).toLocaleTimeString()}</Label>
            <Group>
              {METRIC_ROWS.map((row) => (
                <Row key={row.key} title={row.title} value={row.shown(ledger.metrics[row.key])} />
              ))}
            </Group>
          </View>
          <View>
            <Label>{"Running now · " + ledger.totalActive}</Label>
            <Group>
              {kinds.length ? (
                kinds.map((kind) => <Row key={kind} title={kind} value={ledger.activeByKind[kind] + " now · " + ledger.started[kind] + " started"} />)
              ) : (
                <Row title="Nothing started yet" />
              )}
              {active.slice(0, 30).map((entry, index) => (
                <Row key={"a" + index} title={entry.owner} subtitle={entry.reason + (entry.computer ? " · " + entry.computer : "")} value={secondsText(entry.seconds) + (entry.ticks ? " · " + entry.ticks + " ticks" : "")} />
              ))}
            </Group>
          </View>
        </>
      )}
      {metricKitAvailable() && (
        <View>
          <Label>Daily report from iOS</Label>
          <Group>
            {metricKit ? (
              <>
                <Row title="Day" value={new Date(metricKit.begin).toLocaleDateString()} />
                {metricKit.cpuSeconds !== undefined && <Row title="CPU time" value={secondsText(metricKit.cpuSeconds)} />}
                {metricKit.gpuSeconds !== undefined && <Row title="GPU time" value={secondsText(metricKit.gpuSeconds)} />}
                {metricKit.displayLuminance !== undefined && <Row title="Screen brightness" value={Math.round(metricKit.displayLuminance) + " APL"} />}
                {metricKit.foregroundSeconds !== undefined && <Row title="In front" value={secondsText(metricKit.foregroundSeconds)} />}
                {metricKit.backgroundSeconds !== undefined && <Row title="In the background" value={secondsText(metricKit.backgroundSeconds)} />}
                {metricKit.wifiDownBytes !== undefined && <Row title="Wi-Fi" value={bytesText(metricKit.wifiDownBytes) + " in · " + bytesText(metricKit.wifiUpBytes ?? 0) + " out"} />}
                {metricKit.cellDownBytes !== undefined && <Row title="Cellular" value={bytesText(metricKit.cellDownBytes) + " in · " + bytesText(metricKit.cellUpBytes ?? 0) + " out"} />}
                {!!metricKit.cellBars?.length && <Row title="Signal" value={metricKit.cellBars.map((bucket) => bucket.bars + " bars: " + bucket.count).join(", ")} />}
              </>
            ) : (
              <Row title="No report yet" subtitle={on ? "iOS sends one about once a day" : "Turn on Energy readout to get one"} />
            )}
          </Group>
        </View>
      )}
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Button title="Copy JSON" variant="secondary" style={{ flex: 1 }} onPress={() => void Clipboard.setStringAsync(json()).then(() => showToast("Copied", "success"))} />
        <Button title="Share" variant="secondary" style={{ flex: 1 }} onPress={() => void Share.share({ message: json() }).catch(() => {})} />
      </View>
      {ledger.enabled && (
        <Button
          title="Start counting again"
          variant="secondary"
          onPress={() => {
            resetLedger();
            setReport(currentEnergyReport());
          }}
        />
      )}
    </Page>
  );
}
