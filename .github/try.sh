set -euo pipefail
T=crates/bk-codex/tests/codex.rs
cargo fmt -p bk-codex -- --check
cargo clippy --locked -p bk-codex --all-targets -- -D warnings
for i in 1 2 3; do cargo test --locked -p bk-codex --test codex 2>&1 | grep -E '^test |panicked'; done
# A first answer that comes after a chat has stopped waiting, as on the busy Mac: green now, red with the check from before.
python3 - <<'P'
t='crates/bk-codex/tests/codex.rs'; s=open(t).read()
a='''    world.plan_on_disk();
    let agent = world.agent();
    answers(&agent).await;
'''
assert s.count(a)==1
s=s.replace(a,a.replace('    let agent','    world.mode("slow");\n    let agent')); open(t,'w').write(s)
P
echo "== late, now"; cargo test --locked -p bk-codex --test codex -- a_kept_answer 2>&1 | grep -E '^test |panicked'
python3 - <<'P'
t='crates/bk-codex/tests/codex.rs'; s=open(t).read()
a='''    let agent = world.agent();
    answers(&agent).await;
    agent.stop().await;
    world.mode("slow");
'''
assert s.count(a)==1
s=s.replace(a,'''    assert!(after_a_start(&world).await.0, "Codex answers");
    world.mode("slow");
'''); open(t,'w').write(s)
P
echo "== late, before"; if cargo test --locked -p bk-codex --test codex -- a_kept_answer > /tmp/red.txt 2>&1; then echo NOT RED; exit 1; fi; grep -E '^test |panicked|Codex answers' /tmp/red.txt
