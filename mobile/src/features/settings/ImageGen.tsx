// Settings › Advanced › Image generation, as on the computer (desktop src/ImageGenSettings.tsx): which
// provider makes pictures when a bot is asked for one, its model, a key (in, never out) or a server's
// address, the default shape, and "Make a test image" with the picture or the failure shown in place.
// The words are shared with the desktop app (desktop/src/shared/imageGen.ts). With several computers
// joined, every call here goes to the Settings computer (IMAGE_SETTINGS_METHODS in src/state/unified.ts).
import { Image } from "expo-image";
import { type Href, router } from "expo-router";
import { ImagePlus } from "lucide-react-native";
import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import type { ImageProviderStatus, ImageSettings, ImageSettingsPatch, ImageTestResult } from "../chat/imageGen";
import { useCapability, usePart } from "@/state/hooks";
import { api, attempt } from "@/state/link";
import { useApp } from "@/state/store";
import { brand, Button, EmptyState, Field, Group, IconTile, Label, LoadingGrid, Page, radius, Row, T, useOnShow, useTheme } from "@/ui";
import { IMAGE_ASPECT_NAMES, imageProviderLine, imageTestLine } from "../chat/imageGen";
import { ChoiceRow } from "./shared";

export default function ImageGenScreen() {
  const capable = useCapability("image-gen-v1");
  const shown = useOnShow();
  const revision = useApp((state) => state.parts.revs?.providers);
  const owner = usePart("meta")?.you?.kind !== "member";
  const [status, setStatus] = useState<ImageSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<{ running: boolean; result?: ImageTestResult }>({ running: false });

  useEffect(() => {
    if (shown && capable && owner) void api["images.settings"](false).then(setStatus).catch(() => {});
  }, [shown, capable, owner, revision]);

  if (!owner || !capable)
    return (
      <Page title="Image generation">
        <EmptyState title={owner ? "Update the app on your computer" : "Only the owner sets this"} text={owner ? "Update the app on your computer to choose how it makes pictures." : "The computer's owner chooses how bots make pictures."} />
      </Page>
    );
  if (!status)
    return (
      <Page title="Image generation">
        <LoadingGrid label="Loading image settings" />
      </Page>
    );

  const change = (patch: ImageSettingsPatch) => {
    setBusy(true);
    setTest({ running: false });
    void attempt(api["images.set"](patch))
      .then((next) => next && setStatus(next))
      .finally(() => setBusy(false));
  };
  const saveKey = async (id: ImageProviderStatus["id"], key: string | null) => {
    setBusy(true);
    const next = await attempt(api["images.setKey"](id as "openai", key), key ? "Key saved" : "Key removed");
    if (next) setStatus(next);
    setBusy(false);
    return !!next;
  };
  const runTest = () => {
    setTest({ running: true });
    void api["images.test"]()
      .then((result) => setTest({ running: false, result }))
      .catch((error: unknown) => setTest({ running: false, result: { ok: false, failure: { kind: "provider", message: error instanceof Error ? error.message : "It didn't work." } } }));
  };
  const chosen = status.providers.find((p) => p.id === status.provider);

  return (
    <Page title="Image generation">
      <View>
        <Label>Makes pictures</Label>
        <Group>
          <ChoiceRow title="None" subtitle="Bots can't make pictures." selected={!status.provider} onPress={() => !busy && status.provider && change({ provider: null })} />
          {status.providers.map((p) => (
            <ChoiceRow key={p.id} title={p.name} subtitle={imageProviderLine(p)} warning={!p.ready} selected={status.provider === p.id} onPress={() => !busy && status.provider !== p.id && change({ provider: p.id })} />
          ))}
        </Group>
        <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
          Bots make pictures with this when you ask for one. Each picture shows in the chat where it was made.
        </T>
      </View>

      {chosen && <ProviderPart key={chosen.id} p={chosen} status={status} busy={busy} change={change} saveKey={saveKey} />}

      <View>
        <Label>Default shape</Label>
        <Group>
          {status.aspects.map((aspect) => (
            <ChoiceRow key={aspect} title={IMAGE_ASPECT_NAMES[aspect]} subtitle={aspect} selected={status.aspect === aspect} onPress={() => !busy && status.aspect !== aspect && change({ aspect })} />
          ))}
        </Group>
        <T variant="footnote" color="muted" style={{ marginTop: 8, paddingHorizontal: 4 }}>
          A bot can ask for another.
        </T>
      </View>

      <View style={{ gap: 12 }}>
        <Button title={test.running ? "Making…" : "Make a test image"} variant="secondary" icon={ImagePlus} disabled={busy || test.running || !status.ready} onPress={runTest} />
        {!status.ready && status.needs ? (
          <T variant="footnote" color="warning" style={{ paddingHorizontal: 4 }}>
            {status.needs}
          </T>
        ) : null}
        <TestResult running={test.running} result={test.result} />
      </View>
    </Page>
  );
}

function ProviderPart({ p, status, busy, change, saveKey }: { p: ImageProviderStatus; status: ImageSettings; busy: boolean; change: (patch: ImageSettingsPatch) => void; saveKey: (id: ImageProviderStatus["id"], key: string | null) => Promise<boolean> }) {
  const [key, setKey] = useState("");
  const [server, setServer] = useState(p.server ?? "");
  const [model, setModel] = useState(p.model);
  const modelLabel = p.id === "foundry" ? "Deployment" : p.id === "comfyui" ? "Checkpoint" : "Model";
  const removeKey = () =>
    Alert.alert("Remove the " + p.name + " key?", "Bots can't make pictures with " + p.name + " until you add one again.", [
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => void saveKey(p.id, null) },
    ]);
  const saveServer = () => {
    const next = server.trim();
    if (next === (p.server ?? "")) return;
    const go = () => change({ servers: { [p.id]: next || null } as ImageSettingsPatch["servers"] });
    if (p.hasKey) Alert.alert("Change the address?", "The key saved for the old address is removed.", [{ text: "Cancel", style: "cancel" }, { text: "Change", style: "destructive", onPress: go }]);
    else go();
  };
  return (
    <View style={{ gap: 12 }}>
      <Label>{p.name}</Label>
      {p.reuses === "codex" && (
        <Group>
          <Row leading={<IconTile icon={ImagePlus} color={brand.tide} />} title="ChatGPT sign-in" subtitle={p.ready ? "Signed in. Pictures use your plan's limits." : (p.needs ?? "")} chevron={!p.ready} onPress={p.ready ? undefined : () => router.push("/models" as Href)} />
        </Group>
      )}
      {p.reuses === "foundry" && (
        <Group>
          <Row leading={<IconTile icon={ImagePlus} color={brand.tide} />} title="Azure resource" subtitle="Uses the endpoint and key of your Azure Foundry provider." chevron onPress={() => router.push("/models" as Href)} />
        </Group>
      )}
      {(p.key === "own" || p.key === "optional") &&
        (p.hasKey ? (
          <Group>
            <Row title={p.id === "compatible" ? "Server key" : p.name + " key"} subtitle="Kept on your computer. Botkins never shows it again." value="Saved" />
            <Row title="Remove key" tone="danger" disabled={busy} onPress={removeKey} />
          </Group>
        ) : (
          <View style={{ gap: 8 }}>
            <Field label={p.id === "compatible" ? "Server key" : p.name + " key"} value={key} onChangeText={setKey} secureTextEntry autoCapitalize="none" autoCorrect={false} placeholder="Paste the key" hint={p.key === "optional" ? "Only if your server asks for one." : p.keyUrl ? "Make one at " + p.keyUrl.replace(/^https:\/\//, "") + "." : undefined} />
            <Button title="Save key" size="sm" disabled={busy || !key.trim()} onPress={() => void saveKey(p.id, key.trim()).then((ok) => ok && setKey(""))} />
          </View>
        ))}
      {p.server !== undefined && (
        <View style={{ gap: 8 }}>
          <Field label="Server address" value={server} onChangeText={setServer} autoCapitalize="none" autoCorrect={false} keyboardType="url" placeholder={p.serverDefault || "https://"} hint={p.hasKey ? "Changing it removes the saved key." : p.serverDefault ? "Empty uses " + p.serverDefault + "." : "Its API's root, like http://localhost:8080/v1."} />
          <Button title="Save address" size="sm" variant="secondary" disabled={busy || server.trim() === (p.server ?? "")} onPress={saveServer} />
        </View>
      )}
      {!p.fixedModel && (
        <View style={{ gap: 8 }}>
          <Field label={modelLabel} value={model} onChangeText={setModel} autoCapitalize="none" autoCorrect={false} placeholder={p.models[0] ?? ""} hint={p.id === "foundry" ? "The name you gave the image model in your Azure resource." : p.id === "comfyui" ? "A file in ComfyUI's models/checkpoints folder." : p.models.length ? "For example " + p.models.slice(0, 2).join(" or ") + "." : undefined} />
          <Button title={"Save " + modelLabel.toLowerCase()} size="sm" variant="secondary" disabled={busy || model.trim() === p.model} onPress={() => change({ models: { [p.id]: model.trim() || null } })} />
        </View>
      )}
      {p.id === "foundry" && (
        <Group>
          {([["auto", "Auto", "Tells MAI image models by their name"], ["images", "GPT Image or FLUX", "The Image API"], ["mai", "MAI image model", "Its own route"]] as const).map(([id, title, subtitle]) => (
            <ChoiceRow key={id} title={title} subtitle={subtitle} selected={status.foundryRoute === id} onPress={() => !busy && status.foundryRoute !== id && change({ foundryRoute: id })} />
          ))}
        </Group>
      )}
    </View>
  );
}

/** The test picture, or the failure, in place: the loading grid while it is made. */
function TestResult({ running, result }: { running: boolean; result?: ImageTestResult }) {
  const { colors } = useTheme();
  if (running)
    return (
      <View style={{ width: 220, height: 220, borderRadius: radius.md, backgroundColor: colors.sunken, alignItems: "center", justifyContent: "center" }}>
        <LoadingGrid delay={0} label="Making a test image" />
      </View>
    );
  if (!result) return null;
  if (!result.ok)
    return (
      <View accessibilityRole="alert" style={{ gap: 4, paddingHorizontal: 4 }}>
        <T variant="subhead" weight="600" color="danger">
          It didn't work.
        </T>
        <T variant="footnote" color="muted">
          {imageTestLine(result)}
        </T>
      </View>
    );
  return (
    <View style={{ gap: 6 }}>
      {result.image.base64 ? <Image source={{ uri: "data:" + result.image.mime + ";base64," + result.image.base64 }} style={{ width: 220, height: 220, borderRadius: radius.md }} contentFit="cover" accessibilityLabel="The test picture" /> : null}
      <T variant="footnote" color="muted" style={{ paddingHorizontal: 4 }}>
        {imageTestLine(result)}
      </T>
    </View>
  );
}
