import { requireNativeView, requireOptionalNativeModule } from "expo";
import { type ComponentRef, type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ScrollView, StyleSheet, TextInput, View, type TextInputProps, type ViewProps } from "react-native";
import { Glass, T, Tap, useShape, useTheme } from "@/ui";
import {
  actions,
  atomicEdit,
  repairDeletion,
  decorate,
  format,
  History,
  visibleText,
  type Action,
  type DraftRange,
  type Span,
} from "../../../../desktop/src/shared/authoring";

const noTokens: string[] = [];
type Selection = { start: number; end: number };
type NativeProps = ViewProps & {
  decoration: { source: string; runs: Span[]; ink: string };
  onFormat: (event: { nativeEvent: Selection & { action: Action } }) => void;
};
// Old app binaries keep the ordinary source field and all editing commands.
const Surface = requireOptionalNativeModule("BotkinsMarkdown") ? requireNativeView<NativeProps>("BotkinsMarkdown") : null;
type Input = ComponentRef<typeof TextInput>;

export function useMessageEditor(
  value: string,
  change: (text: string) => void,
  input: RefObject<Input | null>,
  tokens: string[] = noTokens,
  maxLength?: number,
  initialSource = false,
  // The chat owns its attributed children, native tag deletion and clear guard.
  // Smaller fields use the hook's uncontrolled field and imperative restores.
  applyRange?: (range: DraftRange) => void,
) {
  const { colors } = useTheme();
  const shape = useShape();
  const [source, setSource] = useState(!Surface || initialSource);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(false);
  const selection = useRef<Selection>({ start: value.length, end: value.length });
  const history = useRef(new History());
  const shown = useRef(value);
  const request = useRef<DraftRange | null>(null);
  const pushed = useRef<string | undefined>(undefined);
  const runs = useMemo(() => (source ? [] : decorate(value, tokens)), [source, value, tokens]);

  const decoration = useMemo(() => ({ source: value, runs, ink: colors.ink }), [value, runs, colors.ink]);
  const measure = useMemo(() => (runs.length ? visibleText(value, runs) : value), [value, runs]);

  // Uncontrolled. Never write ordinary keystrokes back to RN (autocorrect,
  // predictive typing and marked text all live in the native field).
  useLayoutEffect(() => {
    const wanted = request.current;
    request.current = null;
    if (shown.current === value && !wanted) return;
    if (!wanted && !value) history.current = new History();
    shown.current = value;
    const range = wanted?.text === value ? wanted : { start: value.length, end: value.length };
    selection.current = { start: range.start, end: range.end };
    setSelected(range.start !== range.end);
    if (applyRange) return;
    const field = input.current;
    if (!field) return;
    if (!value) field.clear();
    else {
      if (pushed.current === value) field.setNativeProps({ text: value + " " });
      field.setNativeProps({ text: value });
      pushed.current = value;
    }
    if (wanted) field.focus();
    const frame = requestAnimationFrame(() => {
      if (shown.current === value && field === input.current) field.setSelection(range.start, range.end);
    });
    return () => cancelAnimationFrame(frame);
  }, [value, input]);

  function replace(next: DraftRange, remember = true) {
    if (maxLength && next.text.length > maxLength) return;
    if (remember) history.current.record({ text: shown.current, ...selection.current });
    if (next.text === value && shown.current === value) {
      input.current?.setSelection(next.start, next.end);
      return;
    }
    request.current = next;
    if (applyRange) return applyRange(next);
    change(next.text);
  }

  function run(action: Action, range = selection.current) {
    if (action === "source") {
      setSource((v) => !v);
      return;
    }
    const current = { text: shown.current, ...range };
    const undo = action === "undo" || action === "redo";
    const next = undo ? history.current[action](current) : format(current, action, tokens);
    if (next && next !== current) {
      // A new link's destination is selected for typing. Reveal it first.
      if (action === "link" && next.text.length > current.text.length) setSource(true);
      replace(next, !undo);
    }
  }

  const field = {
    defaultValue: useRef(value).current,
    onSelectionChange: ({ nativeEvent: { selection: range } }) => {
      selection.current = range;
      setSelected(range.start !== range.end);
    },
    onChangeText: (text: string) => {
      const before = { text: shown.current, ...selection.current };
      if (text === before.text) return;
      history.current.record(before);
      shown.current = text;
      const edit =
        (!applyRange ? atomicEdit(before, text, tokens) : undefined) ??
        (!source && before.start === before.end ? repairDeletion(before.text, text, before.end) : undefined);
      if (edit) replace(edit, false);
      else change(text);
    },
  } satisfies TextInputProps;
  const decorateField = (child: ReactNode, style?: ViewProps["style"]) =>
    Surface ? (
      <Surface style={style} decoration={decoration} onFormat={({ nativeEvent: { action, start, end } }) => run(action, { start, end })}>
        {child}
      </Surface>
    ) : (
      child
    );

  const toggle = (
    <Tap
      accessibilityRole="button"
      accessibilityLabel="Format message"
      accessibilityState={{ expanded: open }}
      onPress={() => {
        setOpen((v) => !v);
        input.current?.focus();
      }}
      hitSlop={4}
      style={{
        width: 44,
        height: 44,
        borderRadius: 18,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: open ? colors.accentSoft : "transparent",
      }}
    >
      <T variant="subhead" weight="600" color={open ? "accentText" : "ink2"}>
        {source && Surface ? "M↓" : "Aa"}
      </T>
    </Tap>
  );
  const contextual = selected && (shape.wide || shape.rail || shape.pose !== "flat");
  const palette = (open || contextual) && (
    <View style={{ alignSelf: "center", maxWidth: "100%" }}>
      <View style={StyleSheet.absoluteFill} pointerEvents="none">
        <Glass style={{ flex: 1, borderRadius: 22 }} />
      </View>
      <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false}>
        {actions.map(([id, glyph, label]) => {
          if (id === "source" && !Surface) return null;
          const active =
            id === "source"
              ? source
              : runs.some((s) => s.kind === id && s.start <= selection.current.start && s.end >= selection.current.end);
          return (
            <Tap
              key={id}
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityState={{ selected: active }}
              onPress={() => run(id)}
              style={{
                minWidth: 44,
                minHeight: 44,
                borderRadius: 22,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: active ? colors.accentSoft : "transparent",
              }}
            >
              <T
                variant="callout"
                color={active ? "accentText" : "ink"}
                weight={id === "bold" ? "700" : "500"}
                style={{ fontStyle: id === "italic" ? "italic" : "normal", textDecorationLine: id === "strike" ? "line-through" : "none" }}
              >
                {glyph}
              </T>
            </Tap>
          );
        })}
      </ScrollView>
    </View>
  );
  return {
    source,
    field,
    decorateField,
    toggle,
    palette,
    replace,
    shown,
    measure,
    remember: (before: DraftRange) => history.current.record(before),
    close: () => setOpen(false),
  };
}

// For smaller message composers without the chat's attachments and pickers.
export function MessageEditor({ value, onChangeText, ...props }: TextInputProps & { value: string; onChangeText: (s: string) => void }) {
  const ref = useRef<Input>(null);
  const { type, colors } = useTheme();
  const editor = useMessageEditor(value, onChangeText, ref, noTokens, props.maxLength);
  return (
    <View>
      {editor.palette}
      <View style={{ flexDirection: "row", alignItems: "flex-end" }}>
        <View style={{ flex: 1 }}>
          {editor.decorateField(
            <TextInput
              ref={ref}
              {...props}
              multiline
              {...editor.field}
              accessibilityLabel={props.accessibilityLabel ?? props.placeholder}
              placeholderTextColor={colors.faint}
              style={[type.body, { color: colors.ink, minHeight: 76, maxHeight: 220, textAlignVertical: "top" }, props.style]}
            />,
          )}
        </View>
        {props.editable !== false && editor.toggle}
      </View>
    </View>
  );
}
