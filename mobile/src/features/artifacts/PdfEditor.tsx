import { Asset } from "expo-asset";
import { Directory, File, FileMode, Paths, type FileHandle } from "expo-file-system";
import { Stack } from "expo-router";
import { CircleAlert, Share } from "lucide-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Alert, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import type { Artifact } from "@/link/types";
import { unb64u } from "@/link/crypto";
import { shareLocalFile } from "@/state/files";
import { cleanFileName } from "@/state/fileText";
import { showToast, useApp } from "@/state/store";
import { Button, EmptyState, IconButton, Loading, Page, T, space, useTheme } from "@/ui";
import { useDraftExit } from "@/ui/useDraftExit";
import { editorMessage, PDF_LIMIT } from "../../../../desktop/src/shared/pdfEditor";
import { savePdfCopy, shareAndroidPdf } from "../../../modules/botkins-export";
import { draftAttachmentTarget } from "../chat/split";
import { toBase64 } from "../chat/uploads";

type Action = "save" | "share" | "draft";
type Props = { artifact: Artifact; uri: string; changed: boolean; onDirty: (dirty: boolean) => void; actions: ReactNode };
type Transfer = { action: Action; dir: Directory; file: File; writer: FileHandle; size: number; offset: number };
const label = (e: unknown) => e instanceof Error ? e.message : "Couldn't finish that PDF action.";
const share = (file: File) => Platform.OS === "android" ? shareAndroidPdf(file.contentUri) : shareLocalFile(file.uri);

async function bundledEditor() {
  const asset = await Asset.fromModule(require("../../../assets/pdf-editor.html")).downloadAsync();
  if (!asset.localUri) throw new Error("The PDF editor isn't installed. Update Botkins and try again.");
  return { html: await new File(asset.localUri).text() };
}

let sequence = 0;
function beginCopy(action: Action, name: string, size: number): Transfer {
  const root = new Directory(Paths.cache, "pdf-copies");
  root.create({ intermediates: true, idempotent: true });
  // Android's chooser returns before its recipient reads the URI. Keep recent copies available.
  const now = Date.now();
  for (const entry of root.list()) {
    if (entry instanceof Directory && /^\d+-\d+$/.test(entry.name) && now - Number(entry.name.split("-")[0]) > 86_400_000) entry.delete();
  }
  const dir = new Directory(root, `${now}-${++sequence}`);
  dir.create();
  try {
    const file = new File(dir, cleanFileName(name).replace(/(?:-signed)?\.pdf$/i, "") + "-signed.pdf");
    file.create();
    return { dir, file, action, size, offset: 0, writer: file.open(FileMode.WriteOnly) };
  } catch (error) {
    dir.delete();
    throw error;
  }
}

export function PdfEditor({ artifact, uri, changed, onDirty, actions }: Props) {
  const { dark, colors } = useTheme();
  const insets = useSafeAreaInsets();
  const web = useRef<WebView<object>>(null);
  const [source, setSource] = useState<{ html: string }>();
  const [issue, setIssue] = useState<string>();
  const [loaded, setLoaded] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [working, setWorking] = useState(false);
  const pending = useRef<Action | null>(null);
  const transfer = useRef<Transfer | null>(null);
  const connection = useApp(s => s.pairing?.serverId);
  const [computer] = useState(connection);
  const active = computer === connection && !issue;
  useDraftExit(active && (dirty || working));

  const partial = () => {
    const job = transfer.current;
    transfer.current = null;
    if (job) {
      try { job.writer.close(); }
      finally { job.dir.delete(); }
    }
  };
  useEffect(() => {
    if (active) return;
    setLoaded(false);
    setWorking(false);
    setSource(undefined);
    if (dirty) {
      setDirty(false);
      onDirty(false);
    }
  }, [active, dirty, onDirty]);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void bundledEditor().then(value => { if (live) setSource(value); }, error => { if (live) setIssue(label(error)); });
    return () => {
      live = false;
      pending.current = null;
      partial();
    };
  }, [active]);

  function post(message: object) {
    web.current?.injectJavaScript(`window.pdfEditor(${JSON.stringify(message)});true;`);
  }
  async function open() {
    const file = new File(uri);
    if (!file.size || file.size > PDF_LIMIT) throw new Error("Open a PDF up to 128 MB in Botkins, or share the original.");
    const input = file.open(FileMode.ReadOnly);
    try {
      const size = file.size;
      post({ type: "open", size, mobile: true, dark });
      for (let offset = 0; offset < size && web.current;) {
        const chunk = await input.readBytes(Math.min(96 * 1024, size - offset));
        if (!chunk.length) throw new Error("The PDF download is incomplete.");
        post({ type: "chunk", data: toBase64(chunk) });
        offset += chunk.length;
      }
      post({ type: "end" });
    } finally { input.close(); }
  }
  function request(action: Action) {
    if (!web.current || !loaded || pending.current || computer !== useApp.getState().pairing?.serverId) return;
    pending.current = action;
    setWorking(true);
    post({ type: "export" });
  }
  function problem(error: unknown) {
    pending.current = null;
    partial();
    if (!web.current) return;
    setWorking(false);
    if (loaded) showToast(label(error), "error");
    else setIssue(label(error));
  }

  async function finish(job: Transfer) {
    if (job.offset !== job.size || job.file.size !== job.size) throw new Error("The editor didn't finish writing the PDF.");
    transfer.current = null;
    const { file, action } = job;
    let keep = false;
    try {
      job.writer.close();
      if (action === "save") {
        const saved = await savePdfCopy(file.uri);
        if (web.current && saved) {
          post({ type: "saved" });
          showToast("Copy saved", "success");
        }
      } else if (action === "share") {
        await share(file);
        keep = Platform.OS === "android";
      } else {
        const target = draftAttachmentTarget(artifact.chatId);
        if (!target || computer !== useApp.getState().pairing?.serverId || !useApp.getState().synced) throw new Error("Reopen the chat to attach this PDF.");
        target({ uri: file.uri, size: file.size, name: file.name, kind: "file" });
        keep = true;
        showToast("Added to draft", "success");
      }
    } finally {
      if (!keep) job.dir.delete();
    }
    pending.current = null;
    if (web.current) setWorking(false);
  }

  function receive(text: string) {
    if (!web.current || computer !== useApp.getState().pairing?.serverId) return;
    try {
      const msg = editorMessage(JSON.parse(text));
      if (!msg) throw new Error("Couldn't read the PDF editor's response.");
      switch (msg.type) {
        case "ready": void open().catch(problem); break;
        case "loaded": setLoaded(true); setReadOnly(msg.readOnly); break;
        case "dirty": setDirty(msg.dirty); onDirty(msg.dirty); break;
        case "error": problem(new Error(msg.message)); break;
        case "start":
          if (!pending.current || transfer.current) throw new Error("Unexpected PDF export.");
          transfer.current = beginCopy(pending.current, artifact.name, msg.size);
          break;
        case "chunk": {
          const job = transfer.current;
          if (!job) throw new Error("Unexpected PDF data.");
          const bytes = unb64u(msg.data);
          if (!bytes.length || job.offset + bytes.length > job.size) throw new Error("Invalid PDF length.");
          job.writer.writeBytesSync(bytes);
          job.offset += bytes.length;
          break;
        }
        case "end":
          if (!transfer.current) throw new Error("The editor sent no PDF.");
          void finish(transfer.current).catch(problem);
          break;
      }
    } catch (error) { problem(error); }
  }

  const original = () => void share(new File(uri)).catch(error => showToast(label(error), "error"));
  function chooseShare() {
    if (readOnly || issue) return original();
    if (!draftAttachmentTarget(artifact.chatId)) return request("share");
    Alert.alert("Share a copy", "Includes your latest edits.", [
      { text: "Share with another app", onPress: () => request("share") },
      { text: "Add to draft", onPress: () => request("draft") },
      { text: "Cancel", style: "cancel" },
    ]);
  }
  if (computer !== connection) return (
    <Page title="PDF">
      <Stack.Screen options={{ headerTitle: "PDF", headerRight: () => null }} />
      <EmptyState title="Computer changed" text="Reopen the PDF on its original computer." />
    </Page>
  );
  return (
    <View style={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right, paddingBottom: insets.bottom + space.sm, backgroundColor: colors.canvas }}>
      <Stack.Screen options={{
        headerTitle: artifact.name, headerTransparent: false, headerShadowVisible: false,
        headerRight: () => <View style={{ flexDirection: "row", alignItems: "center" }}>
          {actions}
          <IconButton icon={Share} size={44} disabled={working || (!loaded && !issue)} label={readOnly || issue ? "Share original" : "Share a copy"} onPress={chooseShare} />
        </View>,
      }} />
      {!issue && (dirty || changed || readOnly) && <T variant="subhead" color="muted" style={{ textAlign: "center", paddingBottom: space.xs }}>
        {changed ? "File changed. Your edits are kept here." : dirty ? "Unsaved changes" : "Read only"}
      </T>}
      {issue ? <EmptyState icon={CircleAlert} title="Couldn't open this PDF" text={issue} action="Share original" onAction={original} /> : !source ? <Loading label="Opening PDF" /> : (
        <WebView<object> ref={web} source={source} originWhitelist={["*"]} incognito={Platform.OS === "ios"} allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
          cacheEnabled={false} domStorageEnabled={false} thirdPartyCookiesEnabled={false} allowsLinkPreview={false} dataDetectorTypes={["none"]} geolocationEnabled={false}
          mixedContentMode="never" javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows onOpenWindow={() => showToast("Open the link outside the PDF editor.", "error")}
          onShouldStartLoadWithRequest={({ url }) => url === "about:blank" || url.startsWith("data:text/html,")}
          style={{ flex: 1, backgroundColor: colors.canvas }} onMessage={event => receive(event.nativeEvent.data)}
          onError={() => setIssue("The PDF editor couldn't load.")} onContentProcessDidTerminate={() => setIssue("The PDF editor stopped. Reopen the original to continue.")}
          onRenderProcessGone={() => setIssue("The PDF editor stopped. Reopen the original to continue.")} />
      )}
      {!issue && !readOnly && <View style={{ paddingHorizontal: space.lg, paddingTop: space.xs }}>
        <Button title="Save a copy" wide disabled={!loaded || working} loading={working} onPress={() => request("save")} />
      </View>}
    </View>
  );
}
