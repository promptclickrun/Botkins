# The new tests on the reading of answers as it was: every value counts as taken, and the driver's words go on as they are.
set -e
python3 - <<'P'
def edit(p, a, b):
    s = open(p).read(); assert s.count(a) == 1, (p, a); open(p, "w").write(s.replace(a, b))
edit("crates/bk-computer/src/tree.rs", "pub fn taken(data: &Value) -> Taken {\n", "pub fn taken(data: &Value) -> Taken {\n    if data.is_object() {\n        return Taken::Yes;\n    }\n")
edit("crates/bk-computer/src/computer.rs", ' || self.driver.one_way("set_value")', "")
edit("crates/bk-computer/src/computer.rs", "Some(at) => format!", "Some(at) if at == usize::MAX => format!")
edit("crates/bk-computer/src/computer.rs", "                None => text,\n", "                _ => text,\n")
edit("crates/bk-secure/src/outcome.rs", 'result.text("applied") == Some("unproven")', 'result.text("applied") == Some("never")')
P
cargo test --locked --no-fail-fast -p bk-computer --test values -p bk-secure --test credential_choices
