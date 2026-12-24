set -uo pipefail
bad=0
# red <name> <file> <from> <to> <cargo test args…>: the test must fail without the fix
red() {
  local name=$1 f=$2 a=$3 b=$4; shift 4; cp "$f" kept.rs; echo "== without: $name"
  A="$a" B="$b" F="$f" python3 -c "import os; p=os.environ['F']; s=open(p).read(); a=os.environ['A']; assert s.count(a)==1,s.count(a); open(p,'w').write(s.replace(a,os.environ['B']))" || { bad=1; echo "##[error] $name: the place isn't there"; return; }
  if timeout 1200 cargo test "$@" > red.txt 2>&1; then tail -5 red.txt; echo "##[error] $name: the test passes without the fix"; bad=1
  else grep -E "panicked|^test result: F|^error" red.txt | cut -c1-260 | head -5; grep -q "test result: FAILED" red.txt || { tail -30 red.txt; echo "##[error] $name: it did not run"; bad=1; }; fi
  cp kept.rs "$f"; touch "$f"
}
C=crates
red "a connection for long queries" $C/bk-state/src/store.rs 'work(&mut self.database.long.lock())' 'work(&mut self.database.connection.lock())' -p bk-state --test store a_table_is_read
red "reading ahead" $C/bk-state/src/store.rs 'chat.messages.adopt(rows);' 'let _ = rows;' -p bk-state --test store what_is_read_ahead
red "asked once an hour" $C/bk-upkeep/src/runner/schedule.rs 'const NOTHING_TO_DO_MS: i64 = HOUR_MS;' 'const NOTHING_TO_DO_MS: i64 = HOUR_MS / 60;' -p bk-upkeep --test runner a_pass_that_has_nothing
red "the talk of posts" $C/bk-upkeep/src/feed/taste.rs 'Ok(with_env(upkeep, |env| Ok(Self::of(env, bot_id)))?.discussed())' 'with_env(upkeep, |env| Ok(Self::of(env, bot_id).discussed()))' -p bk-upkeep --test scenarios the_past_is
red "the dream's look back" $C/bk-upkeep/src/dreaming/days.rs 'Some(lines) if lines.rows.version() == chat.messages.version() => lines.clone(),' 'Some(lines) if lines.rows.version() == u64::MAX => lines.clone(),' -p bk-upkeep --test scenarios the_past_is
red "people on a copy" $C/bk-upkeep/src/people/people_pass.rs 'with_copy(&ctx.upkeep, |env| plan(env, &review, ctx.now))' 'crate::memory::with_env(&ctx.upkeep, |env| plan(env, &review, ctx.now))' -p bk-upkeep --test scenarios the_past_is
red "quoted messages ahead" $C/bk-upkeep/src/staging/promote.rs 'cx.ws.store().read_ahead(|_| said);' 'drop(said);' -p bk-upkeep --test scenarios the_past_is
red "proactive reads ahead" $C/bk-proactive/src/check.rs 'read_ahead(ws, &*self.around, bot, person, false);' 'let _ = read_ahead;' -p bk-proactive --test bounded
red "a prompt after a removal" $C/bk-engine/src/session.rs 'if held.outdated() == outdated {' 'if held.outdated() >= outdated {' -p bk-engine --test turns memory_removed_while
red "the steps of the first list" $C/bk-teamwork/src/rows.rs 'pub fn child_work_ready(&self, ws: &Workspace, now: i64) {' 'pub fn child_work_ready(&self, ws: &Workspace, now: i64) { if now > 0 { return; }' -p bk-teamwork --test child_work the_steps_of
red "the first parts in pieces" $C/bk-linksync/src/parts.rs 'if held.elapsed() >= self.at_once {' 'if held.elapsed() > Duration::from_secs(60) + self.at_once {' -p bk-linksync --test parts the_state_is_free_in_between
red "the end of a long turn" $C/bk-host/src/link/push.rs 'run.finished.unwrap_or(run.time)' 'run.extra.whole("finished").unwrap_or(run.time)' -p bk-host --lib a_turn_that_took_an_hour
red "the phones' look" $C/bk-host/src/link/push.rs '.map(|chat| (chat.id.clone(), TakenChat::of(chat)))' '.map(|chat| { _ = chat.messages.iter().count(); (chat.id.clone(), TakenChat::of(chat)) })' -p bk-host --lib a_look_for_the_phones
exit $bad
