// Generate avatar: it takes over Bot Studio's panel while the big bot stays in view above or beside it.
// The computer draws a character from a description. The person can try again, go back to an earlier
// try and use one, which saves it to their characters. That chooses the new look in the Studio; the
// bot changes only with the Studio's own Save. Nothing here loops or keeps time: the steps follow what
// the computer reports, and each holds until it reports the next.
import { Image } from "expo-image";
import { RotateCcw, Sparkles } from "lucide-react-native";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, ScrollView, TextInput, View, type ViewInstance } from "react-native";
import Animated, { FadeIn, ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { Button, Chip, radius, space, T, Tap, useTheme } from "@/ui";
import { DESCRIPTION_MAX, IDEAS, STEPS, type AvatarInput, type generateAvatar } from "../../../../desktop/src/shared/generatedAvatar";

type AvatarTry = Awaited<ReturnType<typeof generateAvatar>>;
type Generate = (input: AvatarInput, signal: AbortSignal, progress?: (step: number) => void) => Promise<AvatarTry>;
type Save = (token: string) => Promise<string>;

const STEP_FILL = [30, 64, 90];

export type GenerateError = { title: string; text: string };
export type GenerateState = { text: string; running: boolean; refining?: boolean; unchanged?: boolean; step: number; tries: AvatarTry[]; at: number; error?: GenerateError; saving: boolean };
export type Stage = "describe" | "working" | "error" | "result";
export const FRESH: GenerateState = { text: "", running: false, step: 0, tries: [], at: 0, saving: false };

export const stageOf = (state: GenerateState): Stage => (state.running ? "working" : state.tries.length ? "result" : state.error ? "error" : "describe");
export const canGenerate = (state: GenerateState) => !state.running && !state.saving && !!state.text.trim() && state.text.length <= DESCRIPTION_MAX;
const messageOf = (error: unknown) => (error instanceof Error && error.message ? error.message : "That didn't work.");

type Job = { controller: AbortController };
function halt(job: RefObject<Job | null>) {
  const current = job.current;
  job.current = null;
  current?.controller.abort();
}

export type GenerateFlow = ReturnType<typeof useGenerateAvatar>;

/** The generator's state for one Studio. Closing, a lost capability or unmounting stops the request and drops its answer. */
export function useGenerateAvatar({ available, canRefine, scope, generate, save, onSaved }: { available: boolean; canRefine: boolean; scope?: string; generate: Generate; save: Save; onSaved: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(FRESH);
  const [seen, setSeen] = useState(scope);
  const job = useRef<Job | null>(null);
  const previews = useRef(new Set<AvatarTry>());
  const saving = useRef(false);
  // Bumped each time the panel goes away, so a Save that answers late chooses nothing.
  const visit = useRef(0);
  // Tries belong to the computer that drew them: another computer closes the panel.
  if (scope !== seen) {
    setSeen(scope);
    setOpen(false);
  }
  if (open && !available) setOpen(false);
  const shown = open && available;
  useEffect(() => {
    if (!shown) return;
    const held = previews.current;
    return () => {
      visit.current++;
      saving.current = false;
      halt(job);
      for (const preview of held) preview.discard();
      held.clear();
    };
  }, [shown]);

  const begin = () => {
    setState(FRESH);
    setOpen(true);
  };
  const close = () => {
    halt(job);
    if (state.running && state.tries.length) {
      setState(s => ({ ...s, running: false, refining: false }));
      return;
    }
    setOpen(false);
  };
  const setText = (text: string) => setState((s) => ({ ...s, text: text.slice(0, DESCRIPTION_MAX) }));
  const show = (index: number) => setState((s) => ({ ...s, unchanged: false, error: undefined, at: Math.max(0, Math.min(s.tries.length - 1, index)) }));

  const start = (refining: boolean) => {
    const source = state.tries[state.at];
    if (!shown || job.current || saving.current || state.running || (refining ? !source || !canRefine : !canGenerate(state))) return;
    const input = refining ? { refine: source.token } : state.text;
    const mine: Job = { controller: new AbortController() };
    job.current = mine;
    setState((s) => ({ ...s, running: true, refining, unchanged: false, step: 0, error: undefined }));
    const progress = (step: number) => {
      const next = Math.max(0, Math.min(STEPS.length - 1, Math.floor(step)));
      if (job.current === mine) setState((s) => (s.running && next > s.step ? { ...s, step: next } : s));
    };
    const settle = () => {
      if (job.current !== mine) return false;
      job.current = null;
      return true;
    };
    Promise.resolve()
      .then(() => generate(input, mine.controller.signal, progress))
      .then((made) => {
        if (!settle()) return made.discard();
        if (refining && made.id === source.id) {
          made.discard();
          setState(s => ({ ...s, running: false, refining: false, unchanged: true }));
          AccessibilityInfo.announceForAccessibility("The model kept this drawing as it is.");
          return;
        }
        previews.current.add(made);
        setState((s) => ({ ...s, running: false, refining: false, tries: [...s.tries, made], at: s.tries.length, error: undefined }));
        AccessibilityInfo.announceForAccessibility(made.name + " is ready");
      })
      .catch((error: unknown) => {
        if (!settle()) return;
        const text = messageOf(error);
        const title = refining ? "Couldn't refine this avatar" : "Couldn't draw that one";
        setState((s) => ({ ...s, running: false, refining: false, error: { title, text } }));
        AccessibilityInfo.announceForAccessibility(title + ". " + text);
      });
  };

  const keep = () => {
    const pick = state.tries[state.at];
    if (!shown || !pick || job.current || saving.current) return;
    saving.current = true;
    const mine = visit.current;
    setState((s) => ({ ...s, saving: true, error: undefined }));
    Promise.resolve()
      .then(() => save(pick.token))
      .then((id) => {
        if (visit.current !== mine) return;
        saving.current = false;
        setOpen(false);
        onSaved(id);
      }, (error: unknown) => {
        if (visit.current !== mine) return;
        saving.current = false;
        setState((s) => ({ ...s, saving: false, error: { title: "Couldn't save it", text: messageOf(error) } }));
      });
  };

  return { shown, state, stage: stageOf(state), begin, close, setText, run: () => start(false), refine: canRefine ? () => start(true) : undefined, keep, show };
}

/** What the portrait shows while the panel is open: the drawing in progress or the try on show. Undefined keeps the current look. */
export function generatedArt(flow: GenerateFlow, size: number): ReactNode | undefined {
  if (!flow.shown) return undefined;
  if (flow.stage === "working" && !flow.state.refining) return <Drawing size={size} />;
  const pick = flow.state.tries[flow.state.at];
  if (!pick) return undefined;
  return (
    <Animated.View key={pick.token} entering={FadeIn.duration(240).reduceMotion(ReduceMotion.System)}>
      <Image source={{ uri: pick.preview }} style={{ width: size, height: size }} contentFit="contain" accessible accessibilityLabel={pick.name + ", new avatar"} />
    </Animated.View>
  );
}

function Drawing({ size }: { size: number }) {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityLabel="Drawing a new avatar" style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.sunken, borderWidth: 1.5, borderColor: colors.line, alignItems: "center", justifyContent: "center" }}>
      <Sparkles size={30} color={colors.faint} strokeWidth={1.8} />
    </View>
  );
}

/** What the panel shows while drawing: the description and ideas, the steps, or the tries. */
export function GenerateBody({ flow, compact }: { flow: GenerateFlow; compact?: boolean }) {
  const { state, stage } = flow;
  const title = useRef<ViewInstance>(null);
  useEffect(() => {
    if (title.current) AccessibilityInfo.sendAccessibilityEvent(title.current, "focus");
  }, []);
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.sm, gap: space.sm }} keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" showsVerticalScrollIndicator={false}>
      {stage === "working" ? (
        <Working step={state.step} text={state.refining ? state.tries[state.at].name : state.text} refining={state.refining} />
      ) : (
        <>
          {/* With the keyboard up the field matters more than the heading. */}
          {!compact && (
            <View ref={title} accessible accessibilityRole="header">
              <T variant="title3">Generate avatar</T>
            </View>
          )}
          {!compact && stage === "describe" && (
            <T variant="footnote" color="muted">Describe one character. Botkins adds the eyes and expressions.</T>
          )}
          {!!state.error && <Notice error={state.error} />}
          <Description flow={flow} />
          {stage === "describe" && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              {IDEAS.map((idea) => (
                <Chip key={idea.name} label={idea.name} selected={state.text === idea.text} onPress={() => flow.setText(idea.text)} accessibilityHint="Fills in the description" />
              ))}
            </View>
          )}
          {stage === "result" && <Tries flow={flow} />}
          {stage === "result" && (
            <T variant="footnote" color="muted">{state.unchanged ? "The model kept this drawing as it is." : "A face you use comes first under Character, here and on paired phones."}</T>
          )}
        </>
      )}
    </ScrollView>
  );
}

/** The generator's buttons, where the Studio's tabs are. */
export function GenerateFooter({ flow }: { flow: GenerateFlow }) {
  const { state, stage } = flow;
  const ready = canGenerate(state);
  let main: ReactNode;
  if (stage === "working") main = <Button title={state.refining ? "Refining" : "Generating"} size="lg" disabled style={{ flex: 1 }} />;
  else if (stage === "result") main = <Button title={state.saving ? "Saving…" : "Use this"} size="lg" disabled={state.saving} onPress={flow.keep} style={{ flex: 1 }} />;
  else if (stage === "error") main = <Button title="Try again" icon={RotateCcw} size="lg" disabled={!ready} onPress={flow.run} style={{ flex: 1 }} />;
  else main = <Button title="Generate" icon={Sparkles} size="lg" disabled={!ready} onPress={flow.run} style={{ flex: 1 }} />;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg }}>
      <Button title={state.running && state.tries.length ? "Stop" : "Cancel"} variant="secondary" size="lg" onPress={flow.close} />
      {stage === "result" && <Button title="Try again" variant="secondary" size="lg" disabled={!ready || state.saving} onPress={flow.run} />}
      {main}
    </View>
  );
}

function Description({ flow }: { flow: GenerateFlow }) {
  const { colors, dark, type } = useTheme();
  const count = flow.state.text.length;
  return (
    <View style={{ backgroundColor: colors.sunken, borderRadius: radius.lg, paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
        <T variant="subhead" weight="700">Description</T>
        <T variant="footnote" color="muted" accessibilityLabel={count + " of " + DESCRIPTION_MAX + " characters"}>
          {count + " / " + DESCRIPTION_MAX}
        </T>
      </View>
      <TextInput
        value={flow.state.text}
        onChangeText={flow.setText}
        maxLength={DESCRIPTION_MAX}
        multiline
        editable={!flow.state.saving}
        placeholder="A sleepy ginger kitten with a curled tail"
        placeholderTextColor={colors.faint}
        selectionColor={colors.accent}
        keyboardAppearance={dark ? "dark" : "light"}
        returnKeyType="go"
        submitBehavior="blurAndSubmit"
        onSubmitEditing={flow.run}
        accessibilityLabel="Description"
        accessibilityHint={"Up to " + DESCRIPTION_MAX + " characters"}
        maxFontSizeMultiplier={1.6}
        textAlignVertical="top"
        style={[type.callout, { color: colors.ink, minHeight: 52, paddingTop: space.sm, paddingBottom: space.sm, paddingHorizontal: 0 }]}
      />
    </View>
  );
}

function Working({ step, text, refining }: { step: number; text: string; refining?: boolean }) {
  const { colors } = useTheme();
  const fill = useSharedValue(8);
  useEffect(() => {
    fill.value = withTiming(STEP_FILL[step] ?? 90, { duration: 600, reduceMotion: ReduceMotion.System });
  }, [step, fill]);
  const bar = useAnimatedStyle(() => ({ width: `${fill.value}%` }));
  const of = "Step " + (step + 1) + " of " + STEPS.length;
  const label = refining && !step ? "Refining the drawing" : STEPS[step];
  return (
    <View style={{ gap: space.md, paddingTop: space.xs }}>
      <View accessible accessibilityRole="progressbar" accessibilityLiveRegion="polite" accessibilityLabel={label} accessibilityValue={{ min: 1, max: STEPS.length, now: step + 1, text: of }} style={{ gap: space.md }}>
        <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.line, overflow: "hidden" }}>
          <Animated.View style={[{ height: "100%", borderRadius: 3, backgroundColor: colors.ink }, bar]} />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
          <T variant="headline" style={{ flexShrink: 1 }}>{label}</T>
          <T variant="footnote" color="muted">{of}</T>
        </View>
      </View>
      <T variant="subhead" color="muted" style={{ fontStyle: "italic" }}>{text}</T>
    </View>
  );
}

function Notice({ error }: { error: GenerateError }) {
  const { colors } = useTheme();
  return (
    <View accessible accessibilityRole="alert" accessibilityLiveRegion="assertive" style={{ backgroundColor: colors.dangerSoft, borderRadius: radius.md, padding: space.md, gap: 2 }}>
      <T variant="subhead" weight="700" color="danger">{error.title}</T>
      <T variant="subhead" color="danger">{error.text}</T>
    </View>
  );
}

function Tries({ flow }: { flow: GenerateFlow }) {
  const { colors } = useTheme();
  const { tries, at, saving } = flow.state;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
      {tries.length > 1 ? (
        tries.map((made, index) => (
          <Tap
            key={made.token}
            onPress={() => flow.show(index)}
            disabled={saving}
            feel="select"
            accessibilityRole="radio"
            accessibilityLabel={"Try " + (index + 1) + " of " + tries.length + ", " + made.name}
            accessibilityState={{ selected: index === at, checked: index === at }}
            style={{ padding: 2, borderRadius: radius.md, borderWidth: 3, borderColor: index === at ? colors.ink : "transparent" }}
          >
            <Image source={{ uri: made.preview }} style={{ width: 52, height: 52 }} contentFit="contain" />
          </Tap>
        ))
      ) : (
        <T variant="footnote" color="muted">You can change its colors and eyes next.</T>
      )}
      {flow.refine && <Button title="Refine" icon={Sparkles} variant="secondary" size="sm" disabled={saving} onPress={flow.refine} />}
    </View>
  );
}
