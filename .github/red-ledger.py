# red-ledger.py <rust folder>: takes each part of the fix out once and expects its test to fail. Restores the files.
import subprocess, sys, re
base = sys.argv[1] + '/crates/bk-upkeep/src/staging/'
parts = [
    ('nothing is made ready', 'ready.rs', '        // An erase goes by how the name ends.\n', '        if self.count == 0 { return; }\n', 'nothing_slow'),
    ('names without endings', 'ready.rs', 'format!("{}-{name}", self.count)', 'format!("{}-{}", self.count, name.len())', 'an_erase'),
    ('a touched file is moved', 'ready.rs', 'Stamp::of(&made.file) == Some(made.stamp) && ', '', 'an_erase'),
    ('the ledger is not looked at again', 'ready.rs', 'if Stamp::of(&ledger_file(self.dir, scope, false)?) != made.ledger {', 'if false && made.ledger.is_none() {', 'what_changes'),
    ('the stores are not read again', 'validate.rs', '        self.stores.refresh();\n', '', 'what_changes'),
    ('the staged files are not read again', 'validate.rs', 'if self.own.seen.iter().any(|(file, stamp)| Stamp::of(file) != *stamp) {', 'if self.own.seen.is_empty() {', 'an_erase'),
    ('the runs are not read again', 'promote.rs', '        promoted.refresh()?;\n', '', 'what_changes'),
    ('a full ledger is not kept', 'ledger.rs', '            safe_rename(dir, &file, &rotated)?;', '            safe_rm(dir, &file)?;', 'a_full_ledger'),
    ('the journal comes last', 'promote.rs', '        ready.write(&self.journal_path, journal_text(&self.journal).as_bytes())?;\n        crash(options, "after-promote-journal")?;', '        crash(options, "after-promote-journal")?;', 'a_save_that'),
]
if len(sys.argv) > 2: parts = [part for part in parts if part[0] in sys.argv[2:]]
bad = 0
for name, file, old, new, test in parts:
    text = open(base + file).read()
    assert text.count(old) == 1, (name, text.count(old))
    open(base + file, 'w').write(text.replace(old, new))
    try:
        ran = subprocess.run(['cargo', 'test', '-p', 'bk-upkeep', '--locked', '--test', 'held'], cwd=sys.argv[1], capture_output=True, text=True)
    finally:
        open(base + file, 'w').write(text)
    out = ran.stdout + ran.stderr
    failed = re.findall(r'^test (\S+) \.\.\. FAILED$', out, re.M)
    ok = any(f.startswith(test) for f in failed)
    if not ok: bad += 1
    print(('red   ' if ok else 'NOT RED ') + name + ': ' + (', '.join(failed) or 'nothing failed, exit %s' % ran.returncode), flush=True)
    if 'error[' in out or 'could not compile' in out: print(out[-1500:], flush=True)
sys.exit(bad)
