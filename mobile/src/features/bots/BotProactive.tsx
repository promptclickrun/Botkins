// A bot's Proactive agent (experimental), as on the computer (desktop/src/BotProactive.tsx). One bot looks out for
// several people ("proactive-team-v1"): each has their own alerts, and nobody sees another person's. Nothing runs
// until the setup steps are finished ("Set up"). The owner changes everything; a member whose role manages the bot
// changes what its people share; any other member the bot looks out for changes only their own alerts. The computer
// checks the same, and its switch (Settings › Experimental) pauses every bot.
import DateTimePicker from "@react-native-community/datetimepicker";
import { type Href, router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Alert, Platform, View } from "react-native";
import { detectClientTimeZone } from "@/state/timezones";
import { myself } from "@/features/chat/people";
import { ChoiceMenu } from "@/features/settings/Chat";
import type { ProactivePatch } from "@/link/types";
import { useBot, useCan, useCapability, useChats, useHostCapability, useHostMember, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { Button, Chip, EmptyState, Field, Group, Label, Loading, Page, Row, space, T, useTheme } from "@/ui";
import { clockToDate, dateToClock } from "../settings/computer";
import { ACTIVE_HOURS_CAPABILITY, ACTIVE_HOURS_HELP, activeHoursOf, activeHoursPatch, activeHoursWords, alertsTodayWords, CAP, checkNowState, checkStatusOf, checkStatusWords, DAY_LABELS, EVERY, isBudgetHold, logWords, minutes, personLine, PREFERENCES_HELP, PREFERENCES_TITLE, proactiveOf, proactiveRules, proactiveStanding, PROACTIVE_CAPABILITY, PROACTIVE_TEAM, recentLog, SWEEP, toggleDay, WIZARD, type ProactiveActiveHours } from "./proactive";
import { ProfileFileField } from "./ProfileFiles";
import { PROFILE_FILES_CAPABILITY } from "./profileFileTabs";
import { learningHost, SELF_IMPROVEMENT, UPKEEP, upkeepLimitHref } from "./upkeepLimit";

const everyOptions = EVERY.map((m) => ({ value: String(m), label: "Every " + minutes(m) }));
const sweepOptions = SWEEP.map((h) => ({ value: String(h), label: h ? "Every " + minutes(h * 60) : "Never" }));
const capOptions = CAP.map((n) => ({ value: String(n), label: String(n) }));
/** One person's row for the owner: on and notified, on and quiet, off, or taken out. */
const PERSON_CHOICES = [
  { value: "notified", label: "On · notified" },
  { value: "quiet", label: "On · not notified" },
  { value: "off", label: "Off" },
  { value: "remove", label: "Remove" },
];

export default function BotProactive() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const bot = useBot(id);
  const part = usePart("proactive");
  const team = usePart("team");
  const meta = usePart("meta");
  const chats = useChats();
  const synced = useApp((state) => state.synced);
  const primaryHostId = useApp((state) => state.pairing?.serverId ?? null);
  const botHostId = learningHost(bot, primaryHostId);
  const hostMember = useHostMember(botHostId);
  const learning = useCapability("proactive-learning-v1");
  const supported = useCapability(PROACTIVE_CAPABILITY);
  const teams = useCapability(PROACTIVE_TEAM);
  const learningSupported = useHostCapability(SELF_IMPROVEMENT, botHostId);
  const upkeepSupported = useHostCapability(UPKEEP, botHostId);
  const canOpenUpkeepLimit = !hostMember && learningSupported && upkeepSupported;
  // The rules are the bot's PROACTIVE_PREFERENCES.md, which only the owner edits whole. A computer from before it keeps the rules box.
  const preferences = useCapability(PROFILE_FILES_CAPABILITY);
  const manages = useCan("agents", "manage");
  const hoursSupported = useHostCapability(ACTIVE_HOURS_CAPABILITY, botHostId);
  const theme = useTheme();
  const [draft, setDraft] = useState<string>();
  const [picking, setPicking] = useState<"from" | "to">();
  if (!bot) return <Page title="Proactive">{synced ? <EmptyState title="This bot is gone" action="Go back" onAction={() => router.back()} /> : <Loading />}</Page>;
  const me = myself(meta);
  const entry = part?.bots?.[bot.id];
  const p = proactiveOf(entry);
  const rules = proactiveRules(entry, { id: me, manages }, learning);
  if (!supported || !teams || !rules.any)
    return (
      <Page title="Proactive">
        <Group>
          <Row title="Proactive" subtitle={supported && teams ? "Your team role can't change this" : "Update the app on your computer"} disabled />
        </Group>
      </Page>
    );
  const standing = proactiveStanding(part, entry, me);
  const watched = p.watch.filter((w) => learning || w !== "context");
  const description = learning
    ? bot.name + " uses your goals and previous conversations" + (rules.lookAround ? " and its saved memory" : "") + " to find what you could do next, and offers to take care of it. Rate an alert in your Feed or react with 👍 or 👎 in chat to teach it what helps."
    : bot.name + " checks for changes and tells you what needs your attention.";
  const set = (patch: ProactivePatch | null) => void attempt(api.setBotProactive(bot.id, patch));
  const setUp = () => router.push(("/bot/" + encodeURIComponent(bot.id) + "/proactive-setup") as Href);
  const forget = () =>
    Alert.alert("Forget " + bot.name + "'s Proactive settings?", "This removes everyone's alerts, planned follow-ups and everything it learned from ratings.", [
      { text: "Cancel", style: "cancel" },
      { text: "Forget", style: "destructive", onPress: () => set(null) },
    ]);
  if (standing === "setup")
    return (
      <Page title="Proactive">
        <T variant="footnote" color="muted">{description}</T>
        <Group>
          <Row title={bot.name + " looks out"} subtitle={rules.shared ? WIZARD.waiting : "The owner hasn't set this up yet"} subtitleLines={2} disabled />
        </Group>
        {rules.shared && <Button title={WIZARD.setUp} onPress={setUp} />}
        {rules.all && entry && <Button title="Forget settings" variant="secondary" onPress={forget} />}
      </Page>
    );
  const names = new Map((team?.people ?? []).map((person) => [person.id, person.name]));
  const nameOf = (person: string) => (person === me ? "You" : (names.get(person) ?? (person === "owner" ? "Owner" : "A member")));
  const others = Object.entries(p.people ?? {}).filter(([person]) => person !== me);
  const apply = (person: string, value: string) => set({ people: { [person]: value === "remove" ? null : { on: value !== "off", ...(value !== "off" && { notify: value === "notified" }) } } });
  const choose = (person: string, value: string) => {
    if (value !== "remove") return apply(person, value);
    Alert.alert("Stop looking out for " + nameOf(person) + "?", "Their alerts stop, and what " + bot.name + " learned for them is removed.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => apply(person, value) },
    ]);
  };
  const routine = p.chatId ? chats.find((chat) => chat.id === p.chatId) : undefined;
  const log = recentLog(entry);
  const instructions = draft ?? p.instructions;
  const paused = standing === "paused";
  // Active hours and the next check ("proactive-active-hours-v1"). An older computer neither saves nor sends them.
  const hours = activeHoursOf(p.activeHours);
  const status = hoursSupported ? checkStatusOf(p.checkStatus) : undefined;
  const now = Date.now();
  const next = checkStatusWords(status, now, detectClientTimeZone());
  const alerts = alertsTodayWords(p.pings, p.maxPerDay);
  const checkNow = checkNowState(standing, hoursSupported ? hours : undefined, status, now);
  const setHours = (change: Partial<ProactiveActiveHours>) => {
    const patch = activeHoursPatch(hours, change);
    if ("error" in patch) return showToast(patch.error, "error");
    set(patch);
  };
  const timeRow = (which: "from" | "to") => {
    const open = picking === which;
    return (
      <View key={which}>
        <Row title={which === "from" ? "From" : "To"} subtitle={which === "to" && hours.to < hours.from ? "Next day" : undefined} value={hours[which]} onPress={() => setPicking(open ? undefined : which)} />
        {open && (
          <View style={{ alignItems: "center", paddingHorizontal: space.sm, paddingBottom: space.sm }}>
            <DateTimePicker
              value={clockToDate(hours[which])}
              mode="time"
              is24Hour
              display={Platform.OS === "ios" ? "spinner" : "default"}
              themeVariant={theme.dark ? "dark" : "light"}
              textColor={theme.colors.ink}
              accentColor={theme.colors.accent}
              onValueChange={(_event, date) => {
                if (Platform.OS !== "ios") setPicking(undefined);
                if (date && dateToClock(date) !== hours[which]) setHours({ [which]: dateToClock(date) });
              }}
              onDismiss={() => setPicking(undefined)}
            />
          </View>
        )}
      </View>
    );
  };
  return (
    <Page title="Proactive" keyboard>
      <T variant="footnote" color="muted">{description}</T>
      {(routine || (rules.mine && status)) && (
        <Group>
          <Row title="Alerts today" value={alerts.value} subtitle={hoursSupported && standing === "on" && !status?.paused ? alerts.note : undefined} subtitleLines={0} />
          {next && <Row title={next.title} value={next.time} subtitle={next.reason && next.reason[0].toUpperCase() + next.reason.slice(1)} subtitleLines={0} />}
        </Group>
      )}
      <Group>
        {rules.all && <Row title={bot.name + " looks out"} subtitle={paused ? "Paused: Proactive is off on this computer" : "For everyone below"} subtitleLines={2} toggled={p.enabled} onToggle={(enabled) => set({ enabled })} />}
        {!rules.all && (paused || standing === "off") && <Row title={bot.name + " looks out"} subtitle="Paused by the owner" disabled />}
        {rules.mine ? (
          <>
            <Row title="My alerts" subtitle={"What " + bot.name + " finds for you"} toggled={rules.mine.on} onToggle={(on) => set({ people: { [me]: { on } } })} />
            <Row title="Notify me" subtitle="Off still delivers alerts, quietly" toggled={rules.mine.notify} disabled={!rules.mine.on} onToggle={(notify) => set({ people: { [me]: { notify } } })} />
          </>
        ) : (
          rules.shared && <Row title="Look out for me" subtitle="Your own alerts. Nobody else sees them" toggled={false} onToggle={() => set({ people: { [me]: { on: true } } })} />
        )}
      </Group>
      {rules.all && (
        <View>
          <Label>Who it looks out for</Label>
          <Group>
            {others.map(([person, own]) => (
              <ChoiceMenu key={person} title={nameOf(person)} subtitle={personLine(own)} value={!own.on ? "off" : own.notify ? "notified" : "quiet"} options={PERSON_CHOICES} onChange={(value) => choose(person, value)} />
            ))}
            <Row title="Add or remove people" chevron onPress={setUp} />
          </Group>
          <T variant="footnote" color="muted">
            Each person gets their own alerts. Nobody sees another person's.
          </T>
        </View>
      )}
      {rules.shared ? (
        <>
          <Group>
            <ChoiceMenu title="Check for changes" subtitle="A check with nothing new uses no model" value={String(p.every)} options={everyOptions} onChange={(v) => set({ every: Number(v) })} />
            {rules.lookAround && <ChoiceMenu title="Look around" subtitle={WIZARD.lookAroundNote} value={String(p.sweepHours)} options={sweepOptions} onChange={(v) => set({ sweepHours: Number(v) })} />}
            <ChoiceMenu title="Most alerts a day" subtitle={hoursSupported ? "For each person. Checks continue after the limit" : "For each person"} value={String(p.maxPerDay)} options={capOptions} onChange={(v) => set({ maxPerDay: Number(v) })} />
            <ChoiceMenu
              title="Alerts go to"
              value={p.deliver}
              options={[
                { value: "chat", label: "Chat with " + bot.name },
                { value: "feed", label: "Each person's Feed" },
              ]}
              onChange={(deliver) => set({ deliver })}
            />
          </Group>
          <T variant="footnote" color="muted">
            {learning && p.deliver === "feed" ? "If your Feed is shared, alerts go to private chat." : "Quiet hours pause automatic checks."}
          </T>
          {hoursSupported && (
            <View>
              <Label>Active hours</Label>
              <Group>
                <Row
                  title="Only check in active hours"
                  subtitle={hours.enabled ? activeHoursWords(hours) : ACTIVE_HOURS_HELP}
                  subtitleLines={0}
                  toggled={hours.enabled}
                  onToggle={(enabled) => {
                    setPicking(undefined);
                    setHours({ enabled });
                  }}
                />
                {hours.enabled && timeRow("from")}
                {hours.enabled && timeRow("to")}
              </Group>
              {hours.enabled && (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, marginTop: space.sm }}>
                  {DAY_LABELS.map((day, i) => (
                    <Chip key={day} label={day.slice(0, 2)} accessibilityLabel={day} selected={!hours.days || hours.days.includes(i)} onPress={() => setHours({ days: toggleDay(hours.days, i) })} />
                  ))}
                </View>
              )}
              {hours.enabled && (
                <T variant="footnote" color="muted">
                  {ACTIVE_HOURS_HELP}
                </T>
              )}
            </View>
          )}
          <View>
            <Label>What Botkins watches</Label>
            <Group>
              {rules.watches.map((w) => (
                <Row key={w.id} title={w.title} subtitle={w.subtitle} subtitleLines={2} toggled={watched.includes(w.id)} onToggle={(on) => set({ watch: on ? [...watched, w.id] : watched.filter((x) => x !== w.id) })} />
              ))}
            </Group>
          </View>
          {rules.all && preferences ? (
            <View style={{ gap: space.md }}>
              <Label>{PREFERENCES_TITLE}</Label>
              <ProfileFileField botId={bot.id} file="PROACTIVE_PREFERENCES.md" help={PREFERENCES_HELP} minHeight={220} />
            </View>
          ) : (
            <View style={{ gap: space.md }}>
              <Field label="Rules" hint={preferences ? "Your words under Tell me about in " + bot.name + "'s proactive preferences." : "What is worth telling people, and what isn't."} placeholder={WIZARD.rulesPlaceholder} value={instructions} onChangeText={setDraft} maxLength={2000} area />
              <Button title="Save rules" variant="secondary" disabled={instructions.trim() === p.instructions} onPress={() => (set({ instructions }), setDraft(undefined))} />
            </View>
          )}
        </>
      ) : (
        <View>
          <Label>Set by the owner</Label>
          <Group>
            <Row title="Check for changes" value={"Every " + minutes(p.every)} />
            <Row title="Most alerts a day" value={String(p.maxPerDay)} />
            <Row title="Alerts go to" value={p.deliver === "feed" ? "Your Feed" : "Your chat"} />
            {hoursSupported && <Row title="Active hours" subtitle={activeHoursWords(hours)} subtitleLines={0} />}
          </Group>
        </View>
      )}
      {!!p.nextReviewAt && <Row title="Planned follow-up" value={new Date(p.nextReviewAt).toLocaleString()} />}
      {!!p.learning?.rated && (
        <View>
          <Label>What helped</Label>
          <Group>
            <Row title="Rated suggestions" value={String(p.learning.rated)} subtitle="Ratings guide future suggestions. To silence a topic, add it to Never tell me about." />
            {!!p.learning.preferred.length && <Row title="Preferred approaches" subtitle={p.learning.preferred.join(", ")} />}
            {!!p.learning.retired.length && <Row title="Less helpful" subtitle={p.learning.retired.join(", ")} />}
          </Group>
        </View>
      )}
      {routine && (
        <View>
          <Label>Recent</Label>
          <Group>
            {log.length ? log.map((line) => {
              const { title, detail } = logWords(line);
              const time = new Date(line.at).toLocaleString();
              if (line.outcome === "held") {
                const linkLimit = canOpenUpkeepLimit && isBudgetHold(line);
                return (
                  <Row
                    key={line.runId}
                    title={title}
                    subtitle={detail + "\n" + time}
                    subtitleLines={0}
                    value={linkLimit ? "Daily limit" : undefined}
                    chevron={linkLimit}
                    onPress={linkLimit ? () => router.push(upkeepLimitHref(bot.id)) : undefined}
                  />
                );
              }
              if (line.decision) return <Row key={line.runId} title={title} subtitle={[detail, line.said, time].filter(Boolean).join("\n")} subtitleLines={0} />;
              return <Row key={line.runId} title={title} subtitle={line.said ?? time} value={detail} />;
            }) : <Row title="Nothing yet" />}
            <Row title="Check now" subtitle={checkNow.note} disabled={!checkNow.enabled} onPress={() => void attempt(api.runRoutine(routine.id))} />
          </Group>
        </View>
      )}
      {rules.all ? <Button title="Forget settings" variant="secondary" onPress={forget} /> : rules.mine && (
        <Button
          title="Stop looking out for me"
          variant="secondary"
          onPress={() =>
            Alert.alert("Stop " + bot.name + " looking out for you?", "Your alerts stop, and what it learned for you is removed.", [
              { text: "Cancel", style: "cancel" },
              { text: "Stop", style: "destructive", onPress: () => set(null) },
            ])
          }
        />
      )}
    </Page>
  );
}
