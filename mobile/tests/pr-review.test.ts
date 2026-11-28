import assert from 'node:assert/strict';
import test from 'node:test';
import { diffTotals, patchRows, statusTone } from '../link-host/pr-review.mjs';

test('patch gutters follow each hunk and ignore missing-newline markers', () => {
  const rows = patchRows('@@ -20,2 +31,2 @@ f\n a\n---old\n+++new\n\\ No newline at end of file\n@@ -0,0 +1 @@\n+x\n');
  assert.deepEqual(rows.map(r => [r.kind, r.old, r.next]), [['hunk',null,null],['context',20,31],['del',21,null],['add',null,32],['meta',null,null],['hunk',null,null],['add',null,1]]);
  assert.equal(rows[2].text, '---old');
  assert.deepEqual(patchRows(''), []);
});
test('states, checks, reviews and churn are data-driven', () => {
  assert.deepEqual(['open','draft','merged','closed','failing','in progress','success','changes requested','neutral','unknown'].map(statusTone), ['success','neutral','info','danger','danger','warning','success','danger','neutral','neutral']);
  assert.deepEqual(diffTotals([{ additions: 2, deletions: 4 },{ additions: 9, deletions: 0 }]), { additions: 11, deletions: 4 });
});
