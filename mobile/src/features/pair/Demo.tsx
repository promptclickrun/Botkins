import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { startHostedDemo } from "@/state/link";
import { useProfile } from "@/state/profile";
import { Button, Field, Sheet, T } from "@/ui";
import { demoCode, DemoStartError } from "@/state/hostedDemo";
import { demoIntent } from "./demoIntent";

const invalid = "Enter the 12-character demo code.";

export default function Demo() {
  const { request } = useLocalSearchParams<{ request?: string }>();
  return <DemoEntry key={request} request={request} />;
}

function DemoEntry({ request }: { request?: string }) {
  const navigation = useNavigation();
  const loaded = useProfile(state => state.loaded);
  const account = useProfile(state => !!(state.session || state.attempt || state.busy));
  const [intent] = useState(() => demoIntent(request));
  const consentCode = useRef(intent.code);
  const [consent, setConsent] = useState(!!intent.code);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState(request && !intent.code ? invalid : undefined);
  const [busy, setBusy] = useState(false);
  const closed = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    intent.clear();
    closed.current = false;
    const stop = navigation.addListener("blur", () => {
      generation.current++;
      consentCode.current = null;
      setConsent(false);
      setDraft("");
      setBusy(false);
    });
    return () => { closed.current = true; stop(); };
  }, [intent, navigation]);

  const cancel = () => {
    closed.current = true;
    consentCode.current = null;
    setDraft("");
    if (router.canGoBack()) router.back();
    else router.replace("/welcome");
  };
  const next = () => {
    const code = demoCode(draft);
    if (!code) return setError(invalid);
    consentCode.current = code;
    setDraft("");
    setError(undefined);
    setConsent(true);
  };
  const start = async () => {
    const code = consentCode.current;
    const started = generation.current;
    const current = () => {
      const profile = useProfile.getState();
      return !closed.current && started === generation.current && intent.current() && navigation.isFocused() &&
        profile.loaded && !profile.session && !profile.attempt && !profile.busy;
    };
    if (!code || !current()) return;
    consentCode.current = null;
    setBusy(true);
    try {
      await startHostedDemo(code, current);
    } catch (error) {
      if (!current()) return;
      setConsent(false);
      setBusy(false);
      setError(error instanceof DemoStartError ? error.message : "Couldn't start the demo. Check your connection and try again.");
    }
  };
  return <Sheet title={consent ? "Try Botkins" : "Enter demo code"} onClose={cancel}>
    {account ? <T>Use a phone without a Botkins profile or a pending sign-in to try the demo.</T> : consent ? <>
      <T>This demo runs on a hosted computer. Messages you send go to OpenRouter and its AI provider. Use sample information only.</T>
      <Button title="Agree and start demo" wide size="lg" wrapLabel disabled={!loaded} loading={busy} onPress={start} />
    </> : <>
      <Field label="Demo code" placeholder="12 characters" value={draft} autoFocus autoCapitalize="characters" autoCorrect={false}
        autoComplete="off" returnKeyType="done" onChangeText={value => { setDraft(value); setError(undefined); }} onSubmitEditing={next} error={error} />
      <Button title="Continue" wide size="lg" onPress={next} />
    </>}
    <Button title="Cancel" wide variant="ghost" onPress={cancel} />
  </Sheet>;
}
