// A provider's or harness's own command on the Settings computer ("provider-cli-setup-v1"; see
// docs/link-contract.md "Provider commands"). The computer scans before the page offers Install,
// and again after a failed change and each time the page shows. The phone shows the selected copy,
// the others found, a typed absolute path, automatic selection and outside access. Every request
// and confirmation stays on the computer the page opened on. The desktop twin is
// desktop/src/ProviderCommand.tsx; the words are shared in desktop/src/shared/providerCli.ts.
import { RefreshCw } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import { LinkError } from "@/link/client";
import type { ProviderCliAccess, ProviderCliRequest, ProviderCliScan } from "@/link/types";
import { useHostCapability, useHostMember } from "@/state/hooks";
import { callHost } from "@/state/link";
import { showToast, useApp } from "@/state/store";
import { Button, Field, Group, Label, Loading, Row, space, T, useOnShow } from "@/ui";
import {
  ACCESS_LABEL,
  accessConfirmation,
  accessLine,
  alternatives,
  candidateLine,
  CLI_STATE_LABEL,
  PROVIDER_CLI_CAPABILITY,
  typedCommandPath,
} from "./providerCli";

const plain = (error: unknown) => (error instanceof LinkError && error.code === "remote" && error.message ? error.message : "Couldn't reach your computer. Try again.");

/**
 * The command scan of one provider or harness on `host`. `scan` is undefined until the first
 * answer, and null for a provider without a separate command, an older computer or a member.
 */
export function useProviderCli(host: string | null | undefined, id: string) {
  const supported = useHostCapability(PROVIDER_CLI_CAPABILITY, host);
  const member = useHostMember(host);
  const shown = useOnShow();
  const synced = useApp(s => s.synced);
  const available = !!host && supported && !member && synced;
  const [scan, setScan] = useState<ProviderCliScan | null>();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState<ProviderCliRequest["action"]>();
  const alive = useRef(true);
  // The computer this view is bound to now; a confirmation made for another one is dropped.
  const bound = useRef(host);
  // Only the newest answer is shown.
  const latest = useRef(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    bound.current = host;
    setScan(undefined);
    setProblem(undefined);
  }, [host, id]);

  /** Sends one request to `target` and shows its answer. A failed change shows why and scans again. */
  const send = async (request: ProviderCliRequest, target = host): Promise<boolean> => {
    if (!available || !target || !alive.current || bound.current !== target) return false;
    const turn = ++latest.current;
    const current = () => alive.current && turn === latest.current && bound.current === target;
    setBusy(request.action);
    setProblem(undefined);
    try {
      const next = await callHost<ProviderCliScan | null>(target, "providerCliSetup", id, request);
      if (current()) setScan(next);
      return current();
    } catch (error) {
      if (!current()) return false;
      setProblem(plain(error));
      if (request.action !== "scan") {
        const fresh = await callHost<ProviderCliScan | null>(target, "providerCliSetup", id, { action: "scan" }).catch(() => undefined);
        if (fresh !== undefined && current()) setScan(fresh);
      }
      return false;
    } finally {
      if (current()) setBusy(undefined);
    }
  };
  const rescan = () => send({ action: "scan" });

  useEffect(() => {
    if (available && shown) void rescan();
  }, [available, shown, host, id]);
  return { available, host, scan: !synced ? undefined : available ? scan : null, problem, busy, send, rescan, bound, alive };
}
export type ProviderCli = ReturnType<typeof useProviderCli>;

/** The selected copy, the other copies, a typed path, Find automatically, Check again and outside access. */
export function ProviderCommand({ cli, computer, onChanged }: { cli: ProviderCli; computer: string; onChanged: () => Promise<unknown> }) {
  const [typed, setTyped] = useState("");
  const [typedProblem, setTypedProblem] = useState<string>();
  const { scan, busy, problem } = cli;
  if (!cli.available || scan === null) return null;
  const working = !!busy;
  const checkAgain = (
    <Button title={busy === "scan" ? "Checking…" : "Check again"} icon={RefreshCw} variant="ghost" wide loading={busy === "scan"} disabled={working} onPress={() => void cli.rescan().then(ok => ok && onChanged())} />
  );
  if (scan === undefined)
    return (
      <View style={{ gap: space.sm }}>
        <Label>Command</Label>
        {problem ? (
          <>
            <T variant="footnote" color="danger" style={{ paddingHorizontal: space.lg }}>
              {problem}
            </T>
            {checkAgain}
          </>
        ) : (
          <Group>
            <Loading />
          </Group>
        )}
      </View>
    );

  const select = async (path: string | null) => {
    if (await cli.send({ action: "select", path })) {
      setTyped("");
      await onChanged();
    }
  };
  const submitTyped = () => {
    const checked = typedCommandPath(typed);
    if ("problem" in checked) return setTypedProblem(checked.problem);
    setTypedProblem(undefined);
    void select(checked.path);
  };
  const confirmAccess = (access: ProviderCliAccess) => {
    // Bound to the computer the page shows now: a different one later gets nothing.
    const target = cli.host;
    const words = accessConfirmation(scan, access, computer);
    Alert.alert(words.title, words.body, [
      { text: "Cancel", style: "cancel" },
      {
        text: words.confirm,
        style: access.enabled ? "destructive" : "default",
        onPress: () => {
          if (!cli.alive.current || cli.bound.current !== target) return showToast("The computer changed. Choose again.", "error");
          void cli
            .send({ action: access.enabled ? "disable" : "enable", scope: access.scope, revision: access.revision, confirmed: true }, target)
            .then((ok) => ok && onChanged());
        },
      },
    ]);
  };
  const others = alternatives(scan);
  const { selected } = scan;
  return (
    <View style={{ gap: space.md }}>
      <View>
        <Label>Command</Label>
        <Group>
          <Row
            title={scan.command}
            value={CLI_STATE_LABEL[scan.state] ?? scan.state}
            subtitle={selected ? (scan.explicit ? "Path you chose" : "Found automatically") : undefined}
          />
          {selected && <Row title={selected.path} subtitle={candidateLine(selected) || undefined} titleLines={0} subtitleLines={0} />}
        </Group>
      </View>
      {others.length > 0 && (
        <View>
          <Label>Other copies found</Label>
          <Group>
            {others.map((candidate) => (
              <Row
                key={candidate.path}
                title={candidate.path}
                subtitle={candidateLine(candidate) || undefined}
                titleLines={0}
                subtitleLines={0}
                value={candidate.state === "ready" ? "Use" : undefined}
                disabled={working || candidate.state !== "ready"}
                onPress={candidate.state === "ready" ? () => void select(candidate.path) : undefined}
              />
            ))}
          </Group>
        </View>
      )}
      <View style={{ gap: space.sm }}>
        <Field
          label="Use another path"
          placeholder={"/usr/local/bin/" + scan.command}
          value={typed}
          onChangeText={setTyped}
          mono
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          returnKeyType="done"
          onSubmitEditing={submitTyped}
          editable={!working}
          error={typedProblem}
        />
        <Button title="Use path" variant="secondary" wide loading={busy === "select"} disabled={working || !typed.trim()} onPress={submitTyped} />
        {scan.explicit && <Button title="Find automatically" variant="secondary" wide disabled={working} onPress={() => void select(null)} />}
        {checkAgain}
      </View>
      {scan.access.length > 0 && (
        <View>
          <Label>Use outside Botkins</Label>
          <Group>
            {scan.access.map((access) => (
              <Row
                key={access.scope}
                title={ACCESS_LABEL[access.scope]}
                subtitle={accessLine(access)}
                subtitleLines={0}
                toggled={access.enabled}
                disabled={working || !access.available}
                onToggle={() => confirmAccess(access)}
              />
            ))}
          </Group>
        </View>
      )}
      {!!problem && (
        <T variant="footnote" color="danger" style={{ paddingHorizontal: space.lg }}>
          {problem}
        </T>
      )}
    </View>
  );
}
