//! What waits to be written to the database.
//!
//! Only the newest version of a row waits: one that comes later takes the place of the one before
//! it. So however long the disk is slow or full, what waits is no more than what changed.

use std::{collections::HashMap, sync::Arc};

use rusqlite::{Connection, params_from_iter, types::Value as Sql};

use crate::{model::Step, schema};

/// Which row a statement writes. A row that belongs to a chat or a run names it as its owner, and
/// its place among the owner's rows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Row {
    pub table: &'static str,
    pub owner: String,
    pub id: Id,
    pub seq: i64,
}

/// The chat a row belongs to: its messages, their words, its routines, its runs and their steps.
pub(crate) type Unit = Option<String>;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Id {
    Name(String),
    Number(i64),
}

impl Row {
    /// A row that belongs to nothing else.
    pub fn own(table: &'static str, id: &str) -> Self {
        Self { table, owner: String::new(), id: Id::Name(id.to_owned()), seq: 0 }
    }

    /// One of the rows of a chat or a run, which its place tells apart.
    pub fn numbered(table: &'static str, owner: &str, seq: i64) -> Self {
        Self { table, owner: owner.to_owned(), id: Id::Number(seq), seq }
    }

    /// One of the rows of a chat or a run, which has a name of its own.
    pub fn named(table: &'static str, owner: &str, id: &str, seq: i64) -> Self {
        Self { table, owner: owner.to_owned(), id: Id::Name(id.to_owned()), seq }
    }
}

/// The tables whose rows go with a chat or a run that is deleted.
const OWNED: [(&str, &[&str]); 2] = [("chats", &["messages", WORDS, "routines"]), ("runs", &["run_steps"])];
/// The words of messages, for searching.
pub(crate) const WORDS: &str = "messages_fts";

#[derive(Debug)]
pub(crate) enum Statement {
    /// Writes a row, or takes away one that nothing belongs to. The last word on a row counts.
    Row { row: Row, unit: Unit, sql: &'static str, values: Vec<Sql> },
    /// A step's row whose words still have secrets to be taken out. That can take long, so the thread that writes does
    /// it, with the state long let go: [`Waiting::clean`] makes it a [`Statement::Row`] before anything is written.
    Step { row: Row, unit: Unit, step: Arc<Step> },
    /// The words of a message for the search index: none to take them out.
    Words { chat: String, seq: i64, text: Option<String> },
    /// Takes away a chat or a run with everything that belongs to it.
    Drop { table: &'static str, unit: Unit, id: String },
    /// Takes away the rows of a chat or a run from a place on.
    Clear { table: &'static str, unit: Unit, owner: String, from: i64 },
}

impl Statement {
    /// The chat it is of.
    pub fn unit(&self) -> Option<&str> {
        match self {
            Self::Row { unit, .. } | Self::Step { unit, .. } | Self::Drop { unit, .. } | Self::Clear { unit, .. } => unit.as_deref(),
            Self::Words { chat, .. } => Some(chat),
        }
    }

    fn size(&self) -> usize {
        let text = |value: &Sql| match value {
            Sql::Text(text) => text.len(),
            Sql::Blob(blob) => blob.len(),
            _ => 0,
        };
        128 + match self {
            Self::Row { row, values, .. } => row.owner.len() + values.iter().map(text).sum::<usize>(),
            Self::Step { row, step, .. } => {
                let columns = [&step.input, &step.output, &step.label].into_iter().flatten().map(String::len).sum::<usize>();
                row.owner.len() + columns + step.extra.get("progress").and_then(|progress| progress.as_str()).map_or(0, str::len)
            }
            Self::Words { chat, text, .. } => chat.len() + text.as_ref().map_or(0, String::len),
            Self::Drop { id, .. } => id.len(),
            Self::Clear { owner, .. } => owner.len(),
        }
    }

    pub fn run(&self, connection: &Connection) -> rusqlite::Result<()> {
        match self {
            Self::Row { sql, values, .. } => connection.prepare_cached(sql)?.execute(params_from_iter(values)).map(drop),
            Self::Step { .. } => unreachable!("a step is cleaned before it is written"),
            Self::Words { chat, seq, text } => schema::index_message(connection, chat, *seq, text.as_deref()),
            Self::Drop { table: "chats", id, .. } => {
                connection.prepare_cached("DELETE FROM chats WHERE id = ?1")?.execute([id])?;
                connection.prepare_cached("DELETE FROM messages_fts WHERE rowid IN (SELECT doc_id FROM messages_fts_doc WHERE chat_id = ?1)")?.execute([id])?;
                connection.prepare_cached("DELETE FROM messages_fts_doc WHERE chat_id = ?1")?.execute([id]).map(drop)
            }
            Self::Drop { id, .. } => connection.prepare_cached("DELETE FROM runs WHERE id = ?1")?.execute([id]).map(drop),
            Self::Clear { table: "messages", owner, from, .. } => {
                connection.prepare_cached("DELETE FROM messages WHERE chat_id = ?1 AND seq >= ?2")?.execute((owner, from))?;
                connection
                    .prepare_cached("DELETE FROM messages_fts WHERE rowid IN (SELECT doc_id FROM messages_fts_doc WHERE chat_id = ?1 AND seq >= ?2)")?
                    .execute((owner, from))?;
                connection.prepare_cached("DELETE FROM messages_fts_doc WHERE chat_id = ?1 AND seq >= ?2")?.execute((owner, from)).map(drop)
            }
            Self::Clear { table: "routines", owner, from, .. } => {
                connection.prepare_cached("DELETE FROM routines WHERE chat_id = ?1 AND seq >= ?2")?.execute((owner, from)).map(drop)
            }
            Self::Clear { owner, from, .. } => {
                connection.prepare_cached("DELETE FROM run_steps WHERE run_id = ?1 AND seq >= ?2")?.execute((owner, from)).map(drop)
            }
        }
    }
}

/// The rows of one owner in one table that wait.
#[derive(Debug, Default)]
struct Group {
    /// Where the newest version of each row is among the statements, and its place with its owner.
    rows: HashMap<Id, (usize, i64)>,
    /// Where rows are taken away, and from which place on.
    clears: Vec<(usize, i64)>,
}

/// Statements in the order they have to run, without the ones that a later one makes needless.
#[derive(Debug, Default)]
pub(crate) struct Waiting {
    statements: Vec<Option<Statement>>,
    groups: HashMap<(&'static str, String), Group>,
    live: usize,
    bytes: usize,
    /// The last change that is among them.
    pub latest: u64,
}

impl Waiting {
    pub fn is_empty(&self) -> bool {
        self.live == 0
    }

    /// About how much memory they take.
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    pub fn iter(&self) -> impl Iterator<Item = &Statement> {
        self.statements.iter().flatten()
    }

    /// Makes each step that waits as it came into the row that is written, with `row`.
    pub fn clean(&mut self, row: impl Fn(&Row, &Unit, &Step) -> Statement) {
        for held in self.statements.iter_mut().flatten() {
            let Statement::Step { row: of, unit, step } = held else { continue };
            let made = row(of, unit, step);
            self.bytes = self.bytes + made.size() - held.size();
            *held = made;
        }
    }

    /// Adds everything that was changed after what is here.
    pub fn append(&mut self, later: Self) {
        self.latest = self.latest.max(later.latest);
        for statement in later.statements.into_iter().flatten() {
            self.push(statement);
        }
    }

    pub fn push(&mut self, statement: Statement) {
        match &statement {
            Statement::Row { row, .. } | Statement::Step { row, .. } => {
                let row = row.clone();
                self.write(row, statement);
            }
            Statement::Words { chat, seq, .. } => {
                let row = Row::numbered(WORDS, chat, *seq);
                self.write(row, statement);
            }
            Statement::Drop { table, id, .. } => {
                let owned = OWNED.iter().find(|(of, _)| of == table).map_or(&[] as &[_], |(_, owned)| *owned);
                let mut gone: Vec<usize> = Vec::new();
                if let Some(group) = self.groups.get_mut(&(*table, String::new())) {
                    gone.extend(group.rows.remove(&Id::Name(id.clone())).map(|(at, _)| at));
                }
                for table in owned {
                    if let Some(group) = self.groups.remove(&(*table, id.clone())) {
                        gone.extend(group.rows.into_values().chain(group.clears).map(|(at, _)| at));
                    }
                }
                self.forget(gone);
                self.add(statement);
            }
            Statement::Clear { table, owner, from, .. } => {
                let (table, from) = (*table, *from);
                let tables: &[&'static str] = if table == "messages" { &["messages", WORDS] } else { &[table] };
                let keys: Vec<_> = tables.iter().map(|table| (*table, owner.clone())).collect();
                let place = self.statements.len();
                let mut gone: Vec<usize> = Vec::new();
                for key in keys {
                    let group = self.groups.entry(key).or_default();
                    group.rows.retain(|_, (at, seq)| {
                        *seq < from || {
                            gone.push(*at);
                            false
                        }
                    });
                    group.clears.retain(|(at, since)| {
                        *since < from || {
                            gone.push(*at);
                            false
                        }
                    });
                    group.clears.push((place, from));
                }
                self.forget(gone);
                self.add(statement);
            }
        }
        // Places that were given up are only cleared away when they are most of them.
        if self.statements.len() > 256 && self.live * 4 < self.statements.len() {
            let latest = self.latest;
            let all = std::mem::take(self);
            self.latest = latest;
            for statement in all.statements.into_iter().flatten() {
                self.push(statement);
            }
        }
    }

    fn write(&mut self, row: Row, statement: Statement) {
        let Row { table, owner, id, seq } = row;
        let place = self.statements.len();
        let group = self.groups.entry((table, owner)).or_default();
        let held = group.rows.get(&id).map(|(at, _)| *at);
        // It can't go before something that would take it away.
        let stays = held.filter(|at| !group.clears.iter().any(|(clear, from)| clear > at && *from <= seq));
        group.rows.insert(id, (stays.unwrap_or(place), seq));
        match stays {
            Some(at) => {
                self.bytes += statement.size();
                let before = self.statements[at].replace(statement);
                self.bytes -= before.map_or(0, |before| before.size());
            }
            None => {
                self.forget(held);
                self.add(statement);
            }
        }
    }

    fn add(&mut self, statement: Statement) {
        self.bytes += statement.size();
        self.live += 1;
        self.statements.push(Some(statement));
    }

    fn forget(&mut self, places: impl IntoIterator<Item = usize>) {
        for at in places {
            if let Some(statement) = self.statements.get_mut(at).and_then(Option::take) {
                self.bytes -= statement.size();
                self.live -= 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small generator, so a failure can be had again.
    struct Dice(u64);
    impl Dice {
        fn roll(&mut self, sides: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % sides
        }
    }

    const CHAT: &str = "INSERT INTO chats (id, sort_order, data) VALUES (?1, 0, ?2) ON CONFLICT(id) DO UPDATE SET data=excluded.data";
    const MESSAGE: &str = "INSERT INTO messages (chat_id, seq, data) VALUES (?1, ?2, ?3) ON CONFLICT(chat_id, seq) DO UPDATE SET data=excluded.data";
    const RUN: &str = "INSERT INTO runs (id, sort_order, data) VALUES (?1, 0, ?2) ON CONFLICT(id) DO UPDATE SET data=excluded.data";
    const STEP: &str =
        "INSERT INTO run_steps (run_id, id, seq, data) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(run_id, id) DO UPDATE SET seq=excluded.seq, data=excluded.data";
    const KEY: &str = "INSERT OR REPLACE INTO kv (key, value) VALUES (?1, ?2)";
    const NO_KEY: &str = "DELETE FROM kv WHERE key = ?1";

    fn row(row: Row, sql: &'static str, values: Vec<Sql>) -> Statement {
        Statement::Row { row, unit: None, sql, values }
    }

    fn dump(connection: &Connection) -> Vec<String> {
        let mut all = Vec::new();
        for sql in [
            "SELECT 'chat', id, '', data FROM chats ORDER BY id",
            "SELECT 'message', chat_id, seq, data FROM messages ORDER BY chat_id, seq",
            "SELECT 'words', chat_id, seq, body FROM messages_fts ORDER BY chat_id, seq",
            "SELECT 'step', run_id, id || ':' || seq, data FROM run_steps ORDER BY run_id, id",
            "SELECT 'run', id, '', data FROM runs ORDER BY id",
            "SELECT 'key', key, '', value FROM kv WHERE key NOT LIKE '\\_\\_%' ESCAPE '\\' ORDER BY key",
        ] {
            let mut statement = connection.prepare(sql).unwrap();
            let rows = statement.query_map([], |row| Ok((0..4).map(|at| format!("{:?}", row.get_ref(at).unwrap())).collect::<Vec<_>>().join(" "))).unwrap();
            all.extend(rows.map(Result::unwrap));
        }
        all
    }

    /// Changes as a state would make them: a message, a step only for a chat and a run that are there.
    fn changes(dice: &mut Dice, count: usize) -> Vec<Statement> {
        let mut there: [Option<i64>; 3] = [None; 3];
        let mut steps: [Option<Vec<String>>; 2] = [None, None];
        let mut all = Vec::new();
        for number in 0..count {
            let data = || Sql::Text(format!("v{number} text"));
            let at = dice.roll(3) as usize;
            let chat = format!("c{at}");
            let run = format!("r{}", at % 2);
            match (dice.roll(12), there[at]) {
                (0, Some(_)) => {
                    there[at] = None;
                    all.push(Statement::Drop { table: "chats", unit: None, id: chat });
                }
                (1, Some(len)) => {
                    let from = dice.roll(len as u64 + 1) as i64;
                    there[at] = Some(from);
                    all.push(Statement::Clear { table: "messages", unit: None, owner: chat, from });
                }
                (2..=6, Some(len)) => {
                    let seq = dice.roll(len as u64 + 1) as i64;
                    there[at] = Some(len.max(seq + 1));
                    all.push(row(Row::numbered("messages", &chat, seq), MESSAGE, vec![chat.clone().into(), seq.into(), data()]));
                    all.push(Statement::Words { chat, seq, text: (dice.roll(4) > 0).then(|| format!("words {number}")) });
                }
                (7, _) => {
                    let key = format!("k{at}");
                    let sql = if dice.roll(3) == 0 { NO_KEY } else { KEY };
                    all.push(row(Row::own("kv", &key), sql, if sql == KEY { vec![key.into(), data()] } else { vec![key.into()] }));
                }
                (8..=10, _) => {
                    let step = |id: &str, seq: usize, data: Sql| {
                        row(Row::named("run_steps", &run, id, seq as i64), STEP, vec![run.clone().into(), id.to_owned().into(), (seq as i64).into(), data])
                    };
                    let Some(names) = &mut steps[at % 2] else {
                        steps[at % 2] = Some(Vec::new());
                        all.push(row(Row::own("runs", &run), RUN, vec![run.into(), data()]));
                        continue;
                    };
                    match dice.roll(12) {
                        0 => {
                            steps[at % 2] = None;
                            all.push(Statement::Drop { table: "runs", unit: None, id: run.clone() });
                        }
                        // Steps that move are taken away and written anew.
                        1..=3 if !names.is_empty() => {
                            let from = dice.roll(names.len() as u64) as usize;
                            names.remove(from);
                            if dice.roll(2) == 0 {
                                names.insert(from, format!("s{number}"));
                            }
                            all.push(Statement::Clear { table: "run_steps", unit: None, owner: run.clone(), from: from as i64 });
                            all.extend(names.iter().enumerate().skip(from).map(|(seq, id)| step(id, seq, data())));
                        }
                        4..=6 => {
                            names.push(format!("s{number}"));
                            all.push(step(&names[names.len() - 1], names.len() - 1, data()));
                        }
                        _ if !names.is_empty() => {
                            let seq = dice.roll(names.len() as u64) as usize;
                            all.push(step(&names[seq], seq, data()));
                        }
                        _ => {}
                    }
                }
                _ => {
                    there[at] = there[at].or(Some(0));
                    all.push(row(Row::own("chats", &chat), CHAT, vec![chat.into(), data()]));
                }
            }
        }
        all
    }

    #[test]
    fn what_waits_comes_to_the_same_as_every_change_in_order() {
        for seed in 1..=60 {
            let folder = tempfile::tempdir().unwrap();
            let [every, newest] = ["every.db", "newest.db"].map(|name| schema::open(&folder.path().join(name)).unwrap());
            let mut dice = Dice(u64::wrapping_mul(seed, 0x9E37_79B9_7F4A_7C15));
            let all = changes(&mut dice, 400);
            for statement in &all {
                statement.run(&every).unwrap();
            }
            // Some of it is written on the way, and some of that has to be written again.
            let mut waiting = Waiting::default();
            for (number, statement) in all.into_iter().enumerate() {
                if number % 97 == 96 {
                    let first = std::mem::take(&mut waiting);
                    if dice.roll(2) == 0 {
                        first.iter().for_each(|statement| statement.run(&newest).unwrap());
                    } else {
                        let later = std::mem::replace(&mut waiting, first);
                        waiting.append(later);
                    }
                }
                waiting.push(statement);
            }
            waiting.iter().for_each(|statement| statement.run(&newest).unwrap());
            assert_eq!(dump(&newest), dump(&every), "seed {seed}");
            assert_eq!(waiting.bytes(), waiting.iter().map(Statement::size).sum::<usize>());
            assert_eq!(waiting.live, waiting.iter().count());
        }
    }

    #[test]
    fn only_the_newest_version_of_a_row_waits() {
        let mut waiting = Waiting::default();
        for number in 0..50_000 {
            let text = Sql::Text(format!("{number:01000}"));
            waiting.push(row(Row::own("chats", "c"), CHAT, vec!["c".to_owned().into(), text.clone()]));
            waiting.push(row(Row::numbered("messages", "c", number % 10), MESSAGE, vec!["c".to_owned().into(), (number % 10).into(), text]));
            if number % 3 == 0 {
                waiting.push(Statement::Clear { table: "routines", unit: None, owner: "c".into(), from: 0 });
            }
        }
        assert_eq!(waiting.live, 12);
        assert!(waiting.bytes() < 20_000 && waiting.statements.len() <= 257, "{} bytes in {} places", waiting.bytes(), waiting.statements.len());
        let held = |group: &Group| group.rows.len() + group.clears.len();
        assert!(waiting.groups.values().map(held).sum::<usize>() < 20);
    }
}
