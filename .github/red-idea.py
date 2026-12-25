"""Takes one thing away at a time and says which test notices. Usage: red-idea.py (in the rust folder)."""
import re, subprocess, sys
p = 'crates/bk-upkeep/src/feed/undo.rs'
parts = [
    ('nothing is made ready', '            back.ready.make_row(&bot, &row);', '            let _ = (bot, row);'),
    ('the ledger is not looked at again', 'if entry.bot == bot && entry.ledger == Stamp::of(&ledger_file(&self.dir, bot, false)?) => entry', 'if entry.bot == bot && (true || entry.ledger.is_none()) => entry'),
    ('a later change is not seen', "if !op.at(\"promotedUpdatedAt\").is_null() && item", "if false && item"),
    ('a failed row is passed over', 'self.ready.append(&bot, &row)?;', 'let _ = self.ready.append(&bot, &row);'),
]
bad = 0
text = open(p).read()
for name, old, new in parts:
    assert text.count(old) == 1, (name, text.count(old))
    open(p, 'w').write(text.replace(old, new))
    ran = subprocess.run(['cargo', 'test', '-p', 'bk-upkeep', '--locked', '--test', 'held', 'idea'], capture_output=True, text=True)
    open(p, 'w').write(text)
    out = ran.stdout + ran.stderr
    failed = re.findall(r'^test (\S+) \.\.\. FAILED$', out, re.M)
    bad += not failed
    print(('red   ' if failed else 'NOT RED ') + name + ': ' + (', '.join(failed) or 'nothing failed, exit %s' % ran.returncode), flush=True)
    if 'could not compile' in out: print(out[-1500:], flush=True)
sys.exit(bad)
