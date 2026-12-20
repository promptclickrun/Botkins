// Signing a model provider in, or installing its command-line tool, from the phone
// ("provider-signin-v1"; route /models/signin). The computer runs the provider's own sign-in or
// install, with no browser of its own, and this sheet shows what it says as it goes: the page to
// open here and the code to type there, the tool's lines, and a question it waits on. A token
// pasted here is the other way in: it is typed only in its field, sent once, and cleared.
import * as Clipboard from "expo-clipboard";
import { router, useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { CircleCheck, ExternalLink } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { CredentialPicker, PickedCredential } from "@/features/credentials/CredentialPicker";
import { LinkError } from "@/link/client";
import type { Calls, CredentialRef } from "@/link/types";
import { refresh, useHostCapability, useHostMember, useProviders } from "@/state/hooks";
import { callHost } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { Button, Field, Group, haptic, Loading, radius, Sheet, space, T, useTheme } from "@/ui";
import { KEYED_CAPABILITY, keyedWords, keyPage } from "./keyed";
import { PROVIDER_CLI_CAPABILITY } from "./providerCli";
import { applyView, codeInLines, finishedLine, pageHost, type RunState, SIGNIN_CAPABILITY, startState } from "./signin";

type Mode = "signin" | "install" | "token" | "key";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default function SignInSheet() {
  // Keep the whole exchange, including cancellation, on the computer that opened the sheet.
  const current = useApp((s) => s.unified ? s.settingsHostId ?? s.pairing?.serverId : s.pairing?.serverId);
  const [host] = useState(current);
  const member = useHostMember(host);
  // Opened for a named computer (guided setup's bot target): never run it on another one.
  const { mode, hostId: wanted } = useLocalSearchParams<{ mode?: string; hostId?: string }>();
  const supported = useHostCapability(mode === "key" ? KEYED_CAPABILITY : SIGNIN_CAPABILITY, host);
  const synced = useApp((s) => s.synced);
  if (wanted && wanted !== host) return <Sheet title="Sign in"><T>This sign-in is for another computer. Go back and try again.</T></Sheet>;
  if (!host || current !== host || member) return <Sheet title="Sign in"><T>Reopen this provider in the owner's Settings.</T></Sheet>;
  if (!synced || !supported) return <Sheet title="Sign in"><T>{!synced ? "Reconnect to your computer to sign in." : "Update Botkins on your computer to sign in."}</T></Sheet>;
  return <SignIn host={host} />;
}

function SignIn({ host }: { host: string }) {
  const params = useLocalSearchParams<{ id: string; mode?: string; service?: string; method?: string; label?: string }>();
  const provider = useProviders()?.find((entry) => entry.id === params.id);
  const name = params.label || provider?.name || "this provider";
  const [mode, setMode] = useState<Mode>(params.mode === "install" ? "install" : params.mode === "token" ? "token" : params.mode === "key" ? "key" : "signin");
  const [round, setRound] = useState(0);
  const [run, setRun] = useState<RunState>(startState);
  const [failed, setFailed] = useState<string>();
  const session = useRef<string | undefined>(undefined);

  // The run on the computer: started once per round, read until it ends, and cancelled when the sheet goes.
  useEffect(() => {
    if (mode === "token" || mode === "key") return;
    let live = true;
    let id: string | undefined;
    setRun(startState());
    setFailed(undefined);
    void (async () => {
      try {
        const options = { ...(params.service && { service: params.service }), ...(params.method && { method: params.method }) };
        const started = mode === "install" ? await callHost<{ session: string }>(host, "installProvider", params.id) : await callHost<{ session: string }>(host, "providerSignInStart", params.id, options);
        id = started.session;
        if (!live) {
          await callHost(host, "providerSignInCancel", id);
          return;
        }
        session.current = id;
        let state = startState();
        while (live) {
          let view;
          try {
            view = await callHost<ReturnType<Calls["providerSignInRead"]>>(host, "providerSignInRead", id, state.next);
          } catch (error) {
            // The computer's own answer ("That sign-in is over.") ends it; a dropped link is tried again.
            if (error instanceof LinkError && error.code === "remote") throw error;
            await pause(2000);
            continue;
          }
          if (!live) return;
          state = applyView(state, view);
          setRun(state);
          if (state.done) {
            session.current = undefined;
            if (state.error) haptic.warn();
            else {
              haptic.success();
              await refresh("providers", host);
            }
            return;
          }
        }
      } catch {
        if (live) {
          session.current = undefined;
          setFailed("Couldn't reach the provider. Check your connection and try again.");
        }
      }
    })();
    return () => {
      live = false;
      if (id && session.current === id) {
        session.current = undefined;
        void callHost(host, "providerSignInCancel", id).catch(() => showToast("Couldn't confirm cancellation on your computer.", "error"));
      }
    };
  }, [host, mode, round, params.id, params.service, params.method]);

  // "provider-cli-setup-v1": before installing again, the computer looks for the command. A copy
  // that is there now ends the sheet; a copy that doesn't run goes back to the page's choices.
  const cliCapable = useHostCapability(PROVIDER_CLI_CAPABILITY, host);
  const [found, setFound] = useState<string>();
  const [checking, setChecking] = useState(false);
  const again = async () => {
    if (mode === "install" && cliCapable) {
      setChecking(true);
      try {
        const scan = await callHost<ReturnType<Calls["providerCliSetup"]>>(host, "providerCliSetup", params.id, { action: "scan" });
        if (scan && scan.state !== "missing") {
          await refresh("providers", host);
          return setFound(scan.state === "ready" ? name + " is on your computer." : name + " is on your computer but doesn't run. Choose a copy on its page.");
        }
      } catch {
        // The install checks again on the computer before it starts.
      } finally {
        setChecking(false);
      }
    }
    setRound((value) => value + 1);
  };
  const title = mode === "install" ? "Install " + name : "Sign in to " + name;

  if (mode === "key" && !provider?.keyed)
    return (
      <Sheet title="Add your key">
        <Loading />
      </Sheet>
    );
  if (mode === "key" && provider?.keyed) {
    const words = keyedWords(provider.id, provider.keyed);
    const page = keyPage(provider.keyed);
    return (
      <TokenSignIn
        host={host}
        title={(provider.keyed.hasKey ? "Replace the " : "Add your ") + words.keyName}
        name={name}
        providerId={params.id}
        words={{ label: words.keyLabel, hint: words.keyHint ?? "Botkins keeps it on your computer. It isn't shown again.", button: "Save key", done: "Key saved." }}
        onGetKey={page ? () => void WebBrowser.openBrowserAsync(page) : undefined}
      />
    );
  }
  if (mode === "token") return <TokenSignIn host={host} title={title} name={name} providerId={params.id} service={params.service} onGuided={provider?.signInWays?.guided && !params.service ? () => setMode("signin") : undefined} />;

  const finished = run.done && !run.error;
  const problem = failed ?? (run.done && run.error ? (mode === "install" ? "Installation didn't finish. Check the tool and try again." : "Sign-in didn't finish. Try again.") : undefined);
  return (
    <Sheet title={title}>
      {found ? (
        <Finished line={found} />
      ) : problem ? (
        <View style={{ gap: space.md }}>
          <T variant="callout" color="danger">
            {problem}
          </T>
          <Button title="Try again" size="lg" wide loading={checking} disabled={checking} onPress={() => void again()} />
        </View>
      ) : finished ? (
        <Finished
          line={finishedLine(run.result, name)}
          next={mode === "install" && provider?.signInWays?.guided && !provider.connected ? { title: "Sign in", onPress: () => setMode("signin") } : undefined}
        />
      ) : (
        <Running host={host} run={run} mode={mode} session={session} />
      )}
      {mode === "signin" && !finished && provider?.signInWays?.token && !params.service && <Button title="Use a token instead" variant="ghost" wide onPress={() => setMode("token")} />}
      {run.lines.length > 0 && <Lines lines={mode === "install" ? run.lines : run.lines.slice(-8)} />}
    </Sheet>
  );
}

/** What the run asks of the person now: a page and its code, a page, a question, or a wait. */
function Running({ host, run, mode, session }: { host: string; run: RunState; mode: Mode; session: { current: string | undefined } }) {
  const { colors } = useTheme();
  const [typed, setTyped] = useState("");
  const [sending, setSending] = useState(false);
  const page = run.code?.url ?? run.page;
  const code = run.code?.code ?? (page ? codeInLines(run.lines) : null);

  const open = async () => {
    if (!page) return;
    if (code) {
      await Clipboard.setStringAsync(code);
      showToast("Code copied", "success");
    }
    await WebBrowser.openBrowserAsync(page);
  };
  const send = async () => {
    const id = session.current;
    const text = typed.trim();
    if (!id || !text) return;
    setSending(true);
    try {
      await callHost(host, "providerSignInInput", id, text);
      setTyped("");
    } catch {
      showToast("Couldn't send the answer. Try again.", "error");
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={{ gap: space.lg }}>
      {!!code && (
        <View style={{ alignItems: "center", gap: space.sm, padding: space.lg, borderRadius: radius.lg, backgroundColor: colors.surface }}>
          <T variant="label" color="muted">
            Your code
          </T>
          <T variant="title1" selectable style={{ letterSpacing: 2 }} accessibilityLabel={"Code " + code.split("").join(" ")}>
            {code}
          </T>
        </View>
      )}
      {!!page && <Button title={code ? "Copy code and open " + pageHost(page) : "Open " + pageHost(page)} icon={ExternalLink} size="lg" wide onPress={() => void open()} />}
      {run.prompt !== undefined && (
        <View style={{ gap: space.sm }}>
          <Field
            label={run.prompt || "Code from the page"}
            placeholder="Paste it here"
            value={typed}
            onChangeText={setTyped}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            returnKeyType="send"
            onSubmitEditing={() => void send()}
            editable={!sending}
          />
          <Button title="Send" wide loading={sending} disabled={!typed.trim()} onPress={() => void send()} />
        </View>
      )}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
        <ActivityIndicator color={colors.muted} />
        <T variant="subhead" color="muted" style={{ flex: 1 }}>
          {mode === "install" ? "Installing on your computer…" : run.prompt !== undefined ? "Waiting for the code" : page ? "Waiting for you to finish on the page" : "Starting the sign-in on your computer…"}
        </T>
      </View>
    </View>
  );
}

function Finished({ line, next }: { line: string; next?: { title: string; onPress: () => void } }) {
  const { colors } = useTheme();
  return (
    <View style={{ alignItems: "center", gap: space.md, paddingVertical: space.lg }}>
      <CircleCheck size={48} color={colors.success} strokeWidth={1.8} />
      <T variant="title3" center>
        {line}
      </T>
      {next ? <Button title={next.title} size="lg" wide onPress={next.onPress} /> : <Button title="Done" size="lg" wide onPress={() => router.back()} />}
    </View>
  );
}

/** The tool's own lines, as it printed them. */
function Lines({ lines }: { lines: string[] }) {
  return (
    <Group>
      <View style={{ padding: space.lg, gap: 2 }}>
        {lines.map((line, index) => (
          <T key={index} variant="mono" color="muted" selectable>
            {line}
          </T>
        ))}
      </View>
    </Group>
  );
}

/** A token or key pasted on the phone, or a saved credential: sent once, and the field is cleared. */
function TokenSignIn({
  host,
  title,
  name,
  providerId,
  service,
  onGuided,
  words,
  onGetKey,
}: {
  host: string;
  title: string;
  name: string;
  providerId: string;
  service?: string;
  onGuided?: () => void;
  /** A keyed provider's words: its key's name, a line under the field, the button and the line when it is saved. */
  words?: { label: string; hint: string; button: string; done: string };
  onGetKey?: () => void;
}) {
  const [token, setToken] = useState("");
  const [picked, setPicked] = useState<{ ref: CredentialRef; name: string }>();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string>();
  const [problem, setProblem] = useState<string>();

  const submit = async () => {
    const value = picked ? picked.ref : token.trim();
    if (!value) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const result = await callHost<ReturnType<Calls["providerUseToken"]>>(host, "providerUseToken", providerId, value, service ? { service } : undefined);
      haptic.success();
      await refresh("providers", host);
      setDone(words ? words.done : finishedLine({ connected: result.connected, account: result.account }, name));
    } catch {
      haptic.warn();
      setProblem("Sign-in didn't finish. Check your key or token and try again.");
    } finally {
      // The token leaves the phone's memory whether or not it worked.
      setToken("");
      setPicked(undefined);
      setBusy(false);
    }
  };

  return (
    <Sheet title={title}>
      {done ? (
        <Finished line={done} />
      ) : (
        <>
          {picked ? (
            <PickedCredential name={picked.name} onClear={() => setPicked(undefined)} />
          ) : (
            <View style={{ gap: space.xs }}>
              <Field
                label={words?.label ?? "Token or API key"}
                hint={words?.hint}
                placeholder="Paste it here"
                value={token}
                onChangeText={setToken}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                returnKeyType="done"
                onSubmitEditing={() => void submit()}
                editable={!busy}
                error={problem}
                autoFocus
              />
              <CredentialPicker
                onPick={(ref, label) => {
                  setToken("");
                  setPicked({ ref, name: label });
                }}
              />
            </View>
          )}
          {!!problem && picked && (
            <T variant="footnote" color="danger">
              {problem}
            </T>
          )}
          <Button title={words?.button ?? "Sign in"} size="lg" wide loading={busy} disabled={!picked && !token.trim()} onPress={() => void submit()} />
          {onGetKey && <Button title="Get a key" icon={ExternalLink} variant="ghost" wide onPress={onGetKey} />}
          {onGuided && <Button title={"Sign in with " + name + "'s page instead"} variant="ghost" wide onPress={onGuided} />}
        </>
      )}
    </Sheet>
  );
}
