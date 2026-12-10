// A file's text as code in the artifact preview (ArtifactView.tsx): line numbers beside it and colors
// from the theme by its language (src/ui/highlight.ts, the same as Markdown's code blocks). Long lines
// scroll sideways, so the numbers stay beside their lines. A file too long to color quickly shows plain.
import { memo, useMemo } from "react";
import { ScrollView, Text, View } from "react-native";
import { codePalette, type CodeRun, highlightCode } from "@/ui/highlight";
import { radius, space, useTheme } from "@/ui";
import { codeLanguage } from "./tree";

export const CodeView = memo(function CodeView({ text, name }: { text: string; name: string }) {
  const { colors, type } = useTheme();
  const clean = useMemo(() => text.replace(/\r\n?/g, "\n").replace(/\n$/, ""), [text]);
  const runs = useMemo<CodeRun[] | null>(() => highlightCode(clean, codeLanguage(name)), [clean, name]);
  const numbers = useMemo(() => {
    const count = clean.split("\n").length;
    return Array.from({ length: count }, (_, index) => String(index + 1)).join("\n");
  }, [clean]);
  const style = useMemo(() => codePalette(colors), [colors]);
  const mono = type.mono;
  return (
    <View style={{ flexDirection: "row", borderRadius: radius.md, backgroundColor: colors.sunken, overflow: "hidden", paddingVertical: space.md }}>
      <Text style={[mono, { color: colors.faint, textAlign: "right", paddingLeft: space.sm, paddingRight: space.sm }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" selectable={false}>
        {numbers}
      </Text>
      <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ paddingRight: space.md }}>
        <Text selectable style={[mono, { color: colors.ink }]}>
          {runs
            ? runs.map((run, index) =>
                run.scope ? (
                  <Text key={index} style={style(run.scope)}>
                    {run.text}
                  </Text>
                ) : (
                  run.text
                ),
              )
            : clean}
        </Text>
      </ScrollView>
    </View>
  );
});
