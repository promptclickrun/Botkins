//! Failed attempts, by where they came from. A source that fails too often is told to wait, and so is
//! everybody while the whole way in fails too often.

use std::collections::VecDeque;

use bk_base::now_ms;

const WINDOW_MS: i64 = 10_000;
const PER_SOURCE: usize = 20;
const MAX_SOURCES: usize = 256;

pub struct Failures {
    backstop: usize,
    all: VecDeque<i64>,
    by: Vec<(String, VecDeque<i64>)>,
}

fn recent(times: &mut VecDeque<i64>, now: i64) -> usize {
    while times.front().is_some_and(|at| now - at >= WINDOW_MS) {
        times.pop_front();
    }
    times.len()
}

impl Failures {
    pub fn new(backstop: usize) -> Self {
        Self { backstop, all: VecDeque::new(), by: Vec::new() }
    }

    /// This source has failed too often lately.
    pub fn blocks(&mut self, source: &str) -> bool {
        let now = now_ms();
        self.by.iter_mut().find(|(name, _)| name == source).is_some_and(|(_, times)| recent(times, now) >= PER_SOURCE)
    }

    /// The whole way in has.
    pub fn tripped(&mut self) -> bool {
        recent(&mut self.all, now_ms()) >= self.backstop
    }

    pub fn add(&mut self, source: &str) {
        let now = now_ms();
        self.all.push_back(now);
        recent(&mut self.all, now);
        let held = self.by.iter().position(|(name, _)| name == source).map(|at| self.by.remove(at));
        let (name, mut times) = held.unwrap_or_else(|| (source.to_owned(), VecDeque::new()));
        recent(&mut times, now);
        times.push_back(now);
        self.by.push((name, times));
        // The ones that went quiet are forgotten, the oldest first.
        let quiet = self.by.iter().take_while(|(_, times)| times.back().is_none_or(|last| now - last >= WINDOW_MS)).count();
        let over = self.by.len().saturating_sub(MAX_SOURCES);
        self.by.drain(..quiet.max(over));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_source_waits_after_its_tries_and_everybody_after_the_backstop() {
        let mut failures = Failures::new(30);
        for _ in 0..PER_SOURCE {
            assert!(!failures.blocks("one"));
            failures.add("one");
        }
        assert!(failures.blocks("one") && !failures.blocks("two") && !failures.tripped());
        for at in 0..10 {
            failures.add(&format!("other {at}"));
        }
        assert!(failures.tripped());
    }

    #[test]
    fn it_remembers_only_so_many_sources() {
        let mut failures = Failures::new(usize::MAX);
        for at in 0..1000 {
            failures.add(&format!("source {at}"));
        }
        assert_eq!(failures.by.len(), MAX_SOURCES);
        assert_eq!(failures.by.last().unwrap().0, "source 999");
    }
}
