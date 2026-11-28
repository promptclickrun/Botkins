// Presentation only. A PR file's patch starts at a unified hunk header, not necessarily line 1.
export function patchRows(text) {
  if (!text) return [];
  let from = null, to = null;
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map(text => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (match) {
      from = Number(match[1]); to = Number(match[2]);
      return { kind: 'hunk', old: null, next: null, text };
    }
    if (from !== null && to !== null) {
      if (text.startsWith('+')) return { kind: 'add', old: null, next: to++, text };
      if (text.startsWith('-')) return { kind: 'del', old: from++, next: null, text };
      if (text.startsWith(' ')) return { kind: 'context', old: from++, next: to++, text };
    }
    return { kind: 'meta', old: null, next: null, text };
  });
}

export function diffTotals(files) {
  return files.reduce((sum, f) => ({ additions: sum.additions + f.additions, deletions: sum.deletions + f.deletions }), { additions: 0, deletions: 0 });
}

export function statusTone(label) {
  switch (label.toLowerCase()) {
    case 'open': case 'approved': case 'passing': case 'success': return 'success';
    case 'closed': case 'changes requested': case 'failing': case 'failure': case 'error': case 'timed out': case 'stale': case 'action required': case 'startup failure': case 'cancelled': return 'danger';
    case 'review required': case 'in progress': case 'queued': case 'requested': case 'waiting': case 'pending': return 'warning';
    case 'merged': return 'info';
    default: return 'neutral';
  }
}
