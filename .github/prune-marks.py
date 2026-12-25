"""Adds what each part of `apply` takes to the output. For the try branch alone."""
import re, sys
p = 'rust/crates/bk-care/src/prune.rs'; s = open(p).read()
a = s.index('    fn apply(&self'); b = s.index('\n    }\n', a)
body = s[a:b]
marks = [('let mut state = self.ws.write();', 'locked'), ('.ids;\n        let planned', None)]
body = body.replace('let mut state = self.ws.write();', 'let mut marks = vec![("", Instant::now())];\n        let mut state = self.ws.write();\n        marks.push(("wait", Instant::now()));', 1)
body = body.replace('        let planned: HashMap', '        marks.push(("protected", Instant::now()));\n        let planned: HashMap', 1)
body = body.replace('        if fits.is_empty() {', '        marks.push(("compare", Instant::now()));\n        if fits.is_empty() {', 1)
i = body.rindex('        fits.into_iter().collect()')
body = body[:i] + '''        marks.push(("change", Instant::now()));
        drop(state);
        marks.push(("save", Instant::now()));
        println!("  {}", marks.windows(2).map(|pair| format!("{} {:.1}", pair[1].0, (pair[1].1 - pair[0].1).as_secs_f64() * 1000.0)).collect::<Vec<_>>().join(", "));
''' + body[i:]
open(p, 'w').write(s[:a] + body + s[b:])
