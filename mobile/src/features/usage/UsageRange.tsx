// Usage › Custom range: quick spans back from now, or a start and an end picked with the system's
// date and time pickers (inline on iOS, the system dialogs on Android), then "Filter".
import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import { router } from "expo-router";
import { useState } from "react";
import { Platform, ScrollView, View } from "react-native";
import { Chip, Group, Label, Row, Sheet, space, T, useTheme } from "@/ui";
import { useUsageRange } from "./rangeStore";
import { QUICK_SPANS, rangeProblem } from "./view";

const HOUR = 3_600_000;
type Edit = "fromDate" | "fromTime" | "toDate" | "toTime" | null;
const dateText = (t: number) => new Date(t).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const timeText = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
/** Keeps the date of `base` and puts in the time of `picked`, or the other way round. */
const withDate = (base: number, picked: Date) => {
  const d = new Date(base);
  d.setFullYear(picked.getFullYear(), picked.getMonth(), picked.getDate());
  return d.getTime();
};
const withTime = (base: number, picked: Date) => {
  const d = new Date(base);
  d.setHours(picked.getHours(), picked.getMinutes(), 0, 0);
  return d.getTime();
};

export default function UsageRange() {
  const theme = useTheme();
  const { range, set } = useUsageRange();
  const now = Date.now();
  const [from, setFrom] = useState(range?.from ?? now - 24 * HOUR);
  const [to, setTo] = useState(range?.to ?? now);
  const [editing, setEditing] = useState<Edit>(null);
  const problem = rangeProblem({ from, to });

  const done = (next: { from: number; to: number }, last: number | null = null) => {
    set(next, last);
    router.back();
  };
  // A row opens its picker: inline under it on iOS, the system dialog on Android.
  const open = (which: Exclude<Edit, null>) => {
    const isFrom = which.startsWith("from");
    const mode = which.endsWith("Date") ? "date" : "time";
    const value = new Date(isFrom ? from : to);
    if (Platform.OS === "android") {
      DateTimePickerAndroid.open({
        value,
        mode,
        maximumDate: new Date(),
        onValueChange: (_event, date) => {
          const apply = mode === "date" ? withDate : withTime;
          if (isFrom) setFrom((t) => apply(t, date));
          else setTo((t) => apply(t, date));
        },
      });
      return;
    }
    setEditing((e) => (e === which ? null : which));
  };
  const picker = (which: Exclude<Edit, null>) => {
    if (Platform.OS !== "ios" || editing !== which) return null;
    const isFrom = which.startsWith("from");
    const mode = which.endsWith("Date") ? "date" : "time";
    return (
      <View style={{ alignItems: "center", paddingHorizontal: space.sm, paddingBottom: space.sm }}>
        <DateTimePicker
          value={new Date(isFrom ? from : to)}
          mode={mode}
          display={mode === "time" ? "spinner" : "inline"}
          maximumDate={new Date()}
          themeVariant={theme.dark ? "dark" : "light"}
          textColor={theme.colors.ink}
          accentColor={theme.colors.accent}
          onValueChange={(_event, date) => {
            const apply = mode === "date" ? withDate : withTime;
            if (isFrom) setFrom((t) => apply(t, date));
            else setTo((t) => apply(t, date));
          }}
        />
      </View>
    );
  };

  return (
    <Sheet title="Custom range" action="Filter" onAction={() => done({ from, to })} actionDisabled={!!problem}>
      <View style={{ gap: space.sm }}>
        <Label>Quick</Label>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm }}>
          {QUICK_SPANS.map((q) => (
            <Chip
              key={q.ms}
              label={q.label}
              onPress={() => {
                const end = Date.now();
                done({ from: end - q.ms, to: end }, q.ms);
              }}
            />
          ))}
        </ScrollView>
      </View>
      <View>
        <Label>Start</Label>
        <Group>
          <Row title="Date" value={dateText(from)} onPress={() => open("fromDate")} />
          {picker("fromDate")}
          <Row title="Time" value={timeText(from)} onPress={() => open("fromTime")} />
          {picker("fromTime")}
        </Group>
      </View>
      <View>
        <Label>End</Label>
        <Group>
          <Row title="Date" value={dateText(to)} onPress={() => open("toDate")} />
          {picker("toDate")}
          <Row title="Time" value={timeText(to)} onPress={() => open("toTime")} />
          {picker("toTime")}
        </Group>
      </View>
      <T variant="footnote" color={problem ? "danger" : "muted"} center accessibilityLiveRegion={problem ? "polite" : "none"}>
        {problem || "Five minutes to 90 days. Two days or less is charted by hour."}
      </T>
    </Sheet>
  );
}
