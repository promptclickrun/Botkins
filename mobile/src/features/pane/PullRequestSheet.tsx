import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react-native";
import type { Calls, PullRequestDetail } from "@/link/types";
import { api } from "@/state/link";
import { Badge, Button, Group, Markdown, Row, Segmented, Sheet, T, Tap, radius, space, useTheme } from "@/ui";
import { openLink } from "@/ui/LinkHold";
import { diffTotals, patchRows, statusTone } from "../../../link-host/pr-review.mjs";
import { pullRequestUrl } from "../../../link-host/pr-url.mjs";

function Counts({ additions, deletions }: { additions: number; deletions: number }) {
  return <View style={{ flexDirection: 'row', gap: space.xs }}><T variant="caption" color="success">+{additions}</T><T variant="caption" color="danger">−{deletions}</T></View>;
}
function State({ label }: { label: string }) { return <Badge label={label} tone={statusTone(label)} />; }
function FilePatch({ url, path }: { url: string; path: string }) {
  const { colors, type } = useTheme();
  const [answer, setAnswer] = useState<ReturnType<Calls["link.pullRequestDiff"]>>();
  const [limit, setLimit] = useState(100);
  useEffect(() => {
    let live = true;
    api["link.pullRequestDiff"]({ url, path }).then(result => live && setAnswer(result), () => live && setAnswer({ available: false, reason: "Couldn't load the diff." }));
    return () => { live = false; };
  }, [url, path]);
  if (!answer?.available || !answer.text) return <T variant="footnote" color="muted">{answer?.available ? 'No text changes.' : answer?.reason ?? 'Loading diff…'}</T>;
  const rows = patchRows(answer.text);
  const digits = String(Math.max(1, ...rows.map(row => Math.max(row.old || 0, row.next || 0)))).length;
  return <View style={{ gap: space.xs }}><ScrollView horizontal style={{ backgroundColor: colors.sunken, borderRadius: radius.sm }} contentContainerStyle={{ flexGrow: 1 }}><View style={{ flexGrow: 1 }}>{rows.slice(0, limit).map((row, i) => {
    const bg = row.kind === 'add' ? colors.successSoft : row.kind === 'del' ? colors.dangerSoft : row.kind === 'hunk' ? colors.infoSoft : 'transparent';
    const fg = row.kind === 'add' ? colors.success : row.kind === 'del' ? colors.danger : row.kind === 'hunk' ? colors.info : colors.ink;
    return <Text key={i} selectable style={[type.mono, { paddingHorizontal: space.xs, backgroundColor: bg, color: fg }]}>{row.old !== null || row.next !== null ? <Text style={{ color: colors.muted }}>{String(row.old ?? '').padStart(digits)} {String(row.next ?? '').padStart(digits)}　</Text> : null}{row.text}</Text>;
  })}</View></ScrollView>{limit < rows.length && <Button variant="secondary" title={`Show ${Math.min(rows.length - limit, 100)} more lines`} onPress={() => setLimit(limit + 100)} />}</View>;
}
function Review({ pr }: { pr: PullRequestDetail }) {
  const { colors } = useTheme();
  const [tab, setTab] = useState<'code' | 'summary' | 'checks'>('code');
  const [path, setPath] = useState<string | undefined>(pr.files[0]?.path);
  return <View style={{ gap: space.md }}>
    <T variant="footnote" color="muted">{pr.repository || pullRequestUrl(pr.url)?.repository} / #{pr.number}</T><T variant="title2">{pr.title}</T>
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: space.sm }}><State label={pr.state === 'open' && pr.draft ? 'draft' : pr.state} />{!!pr.author && <T variant="footnote">@{pr.author}</T>}{!!pr.updatedAt && <T variant="footnote" color="muted">Updated {new Date(pr.updatedAt).toLocaleDateString()}</T>}</View>
    {!!pr.head && !!pr.base && <T variant="mono" color="muted">{pr.base} ← {pr.head}</T>}
    <View style={{ flexDirection: 'row', gap: space.md, alignItems: 'center' }}><T variant="footnote">{pr.files.length} files</T><Counts {...diffTotals(pr.files)} /></View>
    <Segmented value={tab} onChange={setTab} options={[{ value: 'summary', label: 'Summary' },{ value: 'code', label: 'Code' },{ value: 'checks', label: `Checks · ${pr.checks.length}` }]} />
    {tab === 'summary' && <><View style={{ flexDirection: 'row', gap: space.sm, flexWrap: 'wrap' }}><State label={pr.summary} /><State label={pr.review} /></View><T variant="headline">Description</T><Markdown text={pr.body || 'No description.'} />{!!pr.createdAt && <T variant="footnote" color="muted">Created {new Date(pr.createdAt).toLocaleString()}</T>}<T variant="headline">Changed files</T></>}
    {tab !== 'checks' && (pr.files.length ? pr.files.map(f => {
      const expanded = tab === 'code' && path === f.path;
      const Icon = expanded ? ChevronDown : ChevronRight;
      return <View key={f.path} style={{ borderTopWidth: 1, borderColor: colors.line }}><Tap accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => { setPath(expanded ? undefined : f.path); setTab('code'); }} style={{ flexDirection: 'row', minHeight: 46, gap: space.sm, alignItems: 'center' }}><Icon size={16} color={colors.muted} /><T variant="mono" style={{ flex: 1 }}>{f.path}</T><Counts {...f} /></Tap>{expanded && <FilePatch key={f.path} url={pr.url} path={f.path} />}</View>;
    }) : <T color="muted">No changed files.</T>)}
    {tab === 'checks' && <><T variant="headline">{pr.summary}</T>{pr.checks.length > 0 && <Group>{pr.checks.map((c,i) => <Row key={i} title={c.name} titleLines={2} trailing={<State label={c.result} />} />)}</Group>}</>}
  </View>;
}
export function PullRequestSheet({ url }: { url: string }) {
  const [answer, setAnswer] = useState<ReturnType<Calls["link.pullRequest"]>>();
  useEffect(() => {
    let live = true;
    api["link.pullRequest"]({ url }).then(result => live && setAnswer(result), () => live && setAnswer({ available: false, reason: "Couldn't load the pull request." }));
    return () => { live = false; };
  }, [url]);
  return <Sheet title="Pull request"><Row title="Open on GitHub" trailing={<ExternalLink size={16} />} onPress={() => openLink(url)} />{answer?.available ? <Review key={answer.pull.url} pr={answer.pull} /> : <T>{answer?.reason ?? 'Loading pull request…'}</T>}</Sheet>;
}
