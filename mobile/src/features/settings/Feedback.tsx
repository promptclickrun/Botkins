import * as Application from "expo-application";
import Constants from "expo-constants";
import { Check } from "lucide-react-native";
import {BugReplay,useLocalClip,publicConfirmation} from './BugReplay';
import { useState } from "react";
import { Linking, Platform, View } from "react-native";
import { useOnline, usePart } from "@/state/hooks";
import { api } from "@/state/link";
import { showToast } from "@/state/store";
import { feature, useTelemetry } from "@/state/telemetry";
import { Button, Field, Group, Page, Row, Segmented, space, T, Tap, useTheme } from "@/ui";

type Kind = "bug" | "feature";

/**
 * Settings › Send feedback: a bug report or a feature request, sent through the computer in use
 * ("feedback-v1"), which signs it and the relay opens an issue on the public Botkins repo. Only what
 * the person writes goes and, with "You agree to include app analytics for diagnostics" checked (the
 * default), the app's version, the platform, the Object ID and this phone's Device ID. Unchecked, none of
 * those four go. Nothing from chats, logs or names.
 */
export default function Feedback() {
  const meta = usePart("meta");
  const online = useOnline();
  const supported = !!meta?.capabilities.includes("feedback-v1");
  const [kind, setKind] = useState<Kind>("bug");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<{ number: number; url: string } | null>(null);
  const [diagnostics, setDiagnostics] = useState(true);
  const {clip,select}=useLocalClip();
  const canClip=Platform.OS==='ios' && meta?.capabilities.includes('feedback-clips-v1') && meta?.you?.kind!=='member';
  const ids = useTelemetry();
  const { colors } = useTheme();

  const version = Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? "";
  const build = Application.nativeBuildVersion;
  const ready = title.trim().length >= 4 && body.trim().length >= 4 && online && supported && !busy;

  async function send() {
    if(busy)return;
    setBusy(true);
    try {
      const publicClip=clip ? await publicConfirmation(clip,title,body) : undefined;
      if(clip && (!publicClip || kind!=='bug' || !canClip))return;
      const answer = await api["link.feedback.send"]({
        ...(publicClip && {publicClip}),
        kind,
        title: title.trim(),
        body: body.trim(),
        diagnostics,
        ...(diagnostics && {
          app: Platform.OS === "ios" ? "Botkins iOS" : "Botkins Android",
          version: build && build !== version ? version + " (" + build + ")" : version,
          platform: (Platform.OS === "ios" ? "iOS " : "Android ") + String(Platform.Version),
          ...(!clip && ids.objectId && { objectId: ids.objectId }),
          ...(!clip && ids.deviceId && { deviceId: ids.deviceId }),
        }),
      });
      feature("feedback_sent");
      select(null);
      setSent(answer);
      setTitle("");
      setBody("");
    } catch (error) {
      showToast(error instanceof Error && error.message ? error.message : "The report couldn't be sent.", "error");
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <Page title="Send feedback">
        <View style={{ gap: space.md, paddingVertical: space.lg }}>
          <T variant="headline" center>Thanks. It's issue #{sent.number}.</T>
          <T variant="callout" color="muted" center>You can follow it, and add to it, on GitHub.</T>
        </View>
        <Group>
          <Row title="Open on GitHub" tone="accent" onPress={() => void Linking.openURL(sent.url)} />
          <Row title="Send another" onPress={() => setSent(null)} />
        </Group>
      </Page>
    );
  }

  return (
    <Page title="Send feedback">
      <View style={{ gap: space.lg }}>
        <Segmented
          options={[
            { value: "bug", label: "Bug report" },
            { value: "feature", label: "Feature request" },
          ]}
          value={kind}
          onChange={k=>{if(!busy){select(null);setKind(k);}}}
        />
        <Field label="Title" placeholder={kind === "bug" ? "What went wrong, in a few words" : "What you'd like, in a few words"} value={title} onChangeText={setTitle} maxLength={120} returnKeyType="next" />
        <Field
          label={kind === "bug" ? "What happened" : "Details"}
          placeholder={kind === "bug" ? "What you did, what you expected, and what happened instead." : "What it would let you do"}
          value={body}
          onChangeText={setBody}
          maxLength={8000}
          area
        />
        {canClip && kind==='bug' && <BugReplay clip={clip} select={select} busy={busy}/>}
        <Tap
          onPress={() => setDiagnostics((on) => !on)}
          feel="select"
          sink={1}
          hitSlop={0}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: diagnostics }}
          accessibilityLabel="You agree to include app analytics for diagnostics"
          style={{ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44 }}
        >
          <View
            style={{
              width: 22,
              height: 22,
              borderRadius: 6,
              borderWidth: 2,
              borderColor: diagnostics ? colors.accent : colors.lineStrong,
              backgroundColor: diagnostics ? colors.accent : "transparent",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {diagnostics && <Check size={14} color={colors.surface} strokeWidth={3} />}
          </View>
          <T variant="callout" style={{ flex: 1 }}>You agree to include app analytics for diagnostics</T>
        </Tap>
        <T variant="footnote" color="muted">
          {clip ? (diagnostics?'Public report with app version and platform.':'Public report without diagnostics.') : diagnostics
            ? "Posts a public GitHub issue with this text, the app version (" + (version || "unknown") + "), your platform, your Object ID and this phone's Device ID. Leave out anything private."
            : "Posts a public GitHub issue with this text only. Leave out anything private."}
        </T>
        {!supported && !!meta && <T variant="footnote" color="danger">Update Botkins on your computer to send feedback from here.</T>}
        {!online && <T variant="footnote" color="danger">Connect to your computer to send feedback.</T>}
        <Button title={clip ? "Review public submission" : kind === "bug" ? "Report bug" : "Send request"} onPress={() => void send()} loading={busy} disabled={!ready} wide />
      </View>
    </Page>
  );
}
