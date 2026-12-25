"""Takes one thing away at a time and says whether the test of the groups notices. In the rust folder."""
import re, subprocess, sys
p = 'crates/bk-care/src/prune.rs'
parts = [
    ('no limit for the text', 'text <= TEXT_AT_ONCE', 'text <= TEXT_AT_ONCE * 1000'),
    ('what stays is not counted', 'text += entry.whole;', 'text += entry.bytes;'),
    ('a large one is left out', '.count().max(1).min(left.len())', '.count().min(left.len())'),
    ('no limit for the turns', 'left.iter().take(AT_ONCE)', 'left.iter().take(AT_ONCE * 1000)'),
]
bad = 0
text = open(p).read()
for name, old, new in parts:
    assert text.count(old) == 1, (name, text.count(old))
    open(p, 'w').write(text.replace(old, new))
    ran = subprocess.run(['cargo', 'test', '-p', 'bk-care', '--locked', '--test', 'prune'], capture_output=True, text=True)
    open(p, 'w').write(text)
    out = ran.stdout + ran.stderr
    failed = re.findall(r'^test (\S+) \.\.\. FAILED$', out, re.M)
    bad += not failed
    print(('red   ' if failed else 'NOT RED ') + name + ': ' + (', '.join(failed) or 'nothing failed, exit %s' % ran.returncode), flush=True)
    if 'could not compile' in out: print(out[-1500:], flush=True)
sys.exit(bad)
