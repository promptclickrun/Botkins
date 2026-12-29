//! Bounded regex context, with the hit count independent of the display
//! limit. Adjacent hits share their context. Positions are one-based lines,
//! while matchOffset is the number of matching lines already inspected.
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, fmt::Write};
use tokio_util::sync::CancellationToken;

use super::check;
use crate::{
    caps::READ_DEFAULT_MAX_BYTES,
    failure::{Failure, Outcome},
};

#[derive(Clone, Copy, Debug)]
pub(super) struct Window {
    before_after: usize,
    skip: usize,
}
impl Window {
    pub(super) fn parse(args: &Value) -> Outcome<Self> {
        let number = |key: &str, max: u64| match args.get(key) {
            None => Ok(0),
            Some(value) => value.as_u64().filter(|&n| n <= max).map(|v| v as usize).ok_or_else(|| Failure::new(format!("Invalid {key}."))),
        };
        Ok(Self { before_after: number("context", 10)?, skip: number("matchOffset", 4 * 1024 * 1024)? })
    }
}
pub(super) struct Context {
    window: Window,
    scanned: usize,
    matches: usize,
    shown: usize,
    clipped: bool,
    lines: usize,
    output: String,
    version: Sha256,
}
impl Context {
    pub(super) fn new(window: Window) -> Self {
        Self { window, scanned: 0, matches: 0, shown: 0, clipped: false, lines: 0, output: String::new(), version: Sha256::new() }
    }
    fn line(&mut self, path: &str, number: usize, text: &str) -> bool {
        if self.lines >= 200 || self.output.len() + path.len() + text.len() + 640 > READ_DEFAULT_MAX_BYTES {
            self.clipped = true;
            return false;
        }
        self.lines += 1;
        writeln!(self.output, "{path}:{number}:{text}").unwrap();
        true
    }
    pub(super) fn visit(&mut self, path: &str, pattern: &Regex, content: &str, stop: &CancellationToken) -> Outcome<()> {
        self.scanned += 1;
        self.version.update(path.as_bytes());
        self.version.update([0]);
        self.version.update(content.as_bytes());
        self.version.update([0]);
        let mut before = VecDeque::with_capacity(self.window.before_after);
        let mut until = 0;
        for (i, line) in content.lines().enumerate() {
            if i % 128 == 0 {
                check(stop)?
            }
            let n = i + 1;
            let hit = pattern.is_match(line);
            if hit {
                self.matches += 1;
            }
            if self.clipped {
                continue;
            }
            if hit && self.matches > self.window.skip {
                for (at, text) in before.drain(..) {
                    if !self.line(path, at, text) {
                        break;
                    }
                }
                if !self.clipped && self.line(path, n, line) {
                    self.shown += 1;
                    until = n + self.window.before_after;
                } else if self.shown == 0 {
                    // An enormous line must not cause an endless continuation.
                    // Keep the exact location and a bounded window at the match.
                    let found = pattern.find(line).unwrap();
                    let lo = line.ceil_char_boundary(found.start().saturating_sub(160));
                    let hi = line.floor_char_boundary((found.start() + 320).min(line.len()));
                    self.output.clear();
                    self.lines = 0;
                    self.line(path, n, &format!("[excerpt] {}", &line[lo..hi]));
                    self.shown += 1;
                }
            } else if n <= until {
                self.line(path, n, line);
            } else if self.window.before_after > 0 {
                if before.len() == self.window.before_after {
                    before.pop_front();
                }
                before.push_back((n, line));
            }
        }
        Ok(())
    }
    pub(super) fn finish(self, partial: bool) -> String {
        let delivered = self.window.skip + self.shown;
        let remaining = self.matches.saturating_sub(delivered);
        let mut meta = json!({"files":self.scanned,"sourceVersion":hex::encode(self.version.finalize()),
            "matches":self.matches,"matchOffset":self.window.skip,"shownMatches":self.shown,"omittedMatches":remaining,
            "context":self.window.before_after,"complete":!partial&&!self.clipped && remaining==0,"truncated":self.clipped,"incompleteScan":partial});
        if remaining > 0 && self.shown > 0 {
            meta["nextMatchOffset"] = json!(delivered);
        }
        if partial {
            meta["limit"] = json!("Some files were skipped. Narrow path to search them.");
        }
        if self.clipped {
            meta["expand"] = json!("Continue with matchOffset or read the indicated lines with ranges.");
        }
        format!("{meta}\n{}", self.output)
    }
}
