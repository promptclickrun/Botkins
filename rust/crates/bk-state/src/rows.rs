//! Rows that belong to one document and are many: a chat's messages, a run's steps.
//!
//! Only the last few are in memory. The earlier ones are read from the database a page at a time,
//! when somebody looks at them, and let go again when nobody has for a while ([`Rows::rest`]). A
//! new row is added without reading the others, and looking from the back reads no more than it
//! needs to.
//!
//! A clone shares its rows with the original, so it costs next to nothing, however long the
//! history is. Whoever has to read much of a history clones the rows, lets go of the state, and
//! reads the clone: the pages are then read while everyone else goes on.

use std::{
    collections::BTreeSet,
    fmt,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};

/// How many rows are read at once.
const PAGE: usize = 128;

/// Where the earlier rows are.
pub trait Source<T>: Send + Sync {
    /// Rows `from..to`, in order. Fewer when they can't be read.
    fn read(&self, from: usize, to: usize) -> Vec<T>;

    /// The caller kept a page. Transient reads such as search and export skip this.
    fn retained(&self) {}

    /// The places below `below` of the saved rows that may be what is looked for under `key`, the last first, found without
    /// reading what comes between them. For messages these are the answers of the run `key`. A source that can't tell gives all.
    fn filed(&self, _key: &str, below: usize) -> Vec<usize> {
        (0..below).rev().collect()
    }
}

/// Which rows were changed since they were last saved.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Touched {
    #[default]
    No,
    /// These rows, and every row from the number on.
    Some {
        rows: BTreeSet<usize>,
        from: Option<usize>,
    },
    All,
}

type Page<T> = Arc<Vec<Arc<T>>>;

/// A number no rows had before.
fn new_version() -> u64 {
    static LAST: AtomicU64 = AtomicU64::new(0);
    LAST.fetch_add(1, Ordering::Relaxed) + 1
}

pub struct Rows<T> {
    /// How many rows come before `held`.
    base: usize,
    /// Those rows, by page, as far as they were looked at.
    pages: OnceLock<Vec<OnceLock<Page<T>>>>,
    held: Vec<Arc<T>>,
    source: Option<Arc<dyn Source<T>>>,
    touched: Touched,
    version: u64,
    /// The answer to [`Self::known`].
    known: OnceLock<bool>,
}

impl<T> Default for Rows<T> {
    fn default() -> Self {
        Self { base: 0, pages: OnceLock::new(), held: Vec::new(), source: None, touched: Touched::No, version: 0, known: OnceLock::new() }
    }
}

impl<T> Clone for Rows<T> {
    fn clone(&self) -> Self {
        Self {
            base: self.base,
            pages: self.pages.clone(),
            held: self.held.clone(),
            source: self.source.clone(),
            touched: self.touched.clone(),
            version: self.version,
            known: self.known.clone(),
        }
    }
}

impl<T: fmt::Debug> fmt::Debug for Rows<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Rows").field("len", &self.len()).field("held", &self.held).finish()
    }
}

impl<T> From<Vec<T>> for Rows<T> {
    /// New rows: all of them are to be saved.
    fn from(rows: Vec<T>) -> Self {
        Self { held: rows.into_iter().map(Arc::new).collect(), touched: Touched::All, version: new_version(), ..Self::default() }
    }
}

impl<T> Rows<T> {
    /// The rows of a document that was read: `count` in all, of which the last are in `held`.
    pub(crate) fn stored(count: usize, held: Vec<T>, source: Arc<dyn Source<T>>) -> Self {
        Self {
            base: count.saturating_sub(held.len()),
            held: held.into_iter().map(Arc::new).collect(),
            source: Some(source),
            version: new_version(),
            ..Self::default()
        }
    }

    pub fn len(&self) -> usize {
        self.base + self.held.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Another number after every change, and never one that other rows have. Rows that are read
    /// from the database or let go of again are the same rows, and so is a clone.
    ///
    /// Whoever keeps something made of the rows knows by it whether it still holds.
    pub fn version(&self) -> u64 {
        self.version
    }

    /// The answer to the one question that is asked of rows of this kind again and again, such as whether a turn did nothing
    /// but react. It is looked for once, and anew after a change. It stays when the rows are let go.
    pub fn known(&self, find: impl FnOnce(&Self) -> bool) -> bool {
        *self.known.get_or_init(|| find(self))
    }

    /// Whether [`Self::known`] answers without looking.
    pub fn is_known(&self) -> bool {
        self.known.get().is_some()
    }

    /// Takes over what was found out about a clone of these rows. Nothing when they changed since.
    pub(crate) fn learn(&self, clone: &Self) {
        if self.version == clone.version
            && let Some(known) = clone.known.get()
        {
            let _ = self.known.set(*known);
        }
    }

    /// The page an earlier row is in, read when this is the first look at it.
    fn page(&self, index: usize) -> &Page<T> {
        let number = index / PAGE;
        let pages = self.pages.get_or_init(|| std::iter::repeat_with(OnceLock::new).take(self.base.div_ceil(PAGE)).collect());
        pages[number].get_or_init(|| {
            let from = number * PAGE;
            let read = |source: &Arc<dyn Source<T>>| {
                let rows = source.read(from, (from + PAGE).min(self.base));
                source.retained();
                rows
            };
            Arc::new(self.source.as_ref().map(read).unwrap_or_default().into_iter().map(Arc::new).collect())
        })
    }

    /// Reads the rows in this range, as far as they are on disk alone. False when all of them are in memory.
    pub(crate) fn fetch(&self, from: usize, to: usize) -> bool {
        let to = to.min(self.base);
        let missing: Vec<usize> = (from / PAGE..to.div_ceil(PAGE)).map(|number| number * PAGE).filter(|at| from < to && !self.resident(*at)).collect();
        missing.iter().for_each(|at| _ = self.page(*at));
        !missing.is_empty()
    }

    /// Takes over what was read for a clone of these rows. Nothing when either changed since.
    pub(crate) fn adopt(&self, read: &Self) {
        let Some(theirs) = read.pages.get().filter(|_| self.version == read.version && self.base == read.base) else { return };
        let ours = self.pages.get_or_init(|| std::iter::repeat_with(OnceLock::new).take(self.base.div_ceil(PAGE)).collect());
        for (ours, theirs) in ours.iter().zip(theirs) {
            if let Some(page) = theirs.get() {
                let _ = ours.set(page.clone());
            }
        }
    }

    pub fn get(&self, index: usize) -> Option<&T> {
        self.shared(index).map(|row| &**row)
    }

    /// A row as it is held, for whoever keeps it after the state is let go: it is shared with them, not copied.
    pub(crate) fn shared(&self, index: usize) -> Option<&std::sync::Arc<T>> {
        match index.checked_sub(self.base) {
            Some(held) => self.held.get(held),
            None => self.page(index).get(index % PAGE),
        }
    }

    pub fn first(&self) -> Option<&T> {
        self.get(0)
    }

    pub fn last(&self) -> Option<&T> {
        self.get(self.len().checked_sub(1)?)
    }

    pub(crate) fn resident(&self, index: usize) -> bool {
        if index >= self.base {
            return index < self.len();
        }
        self.pages.get().and_then(|pages| pages[index / PAGE].get()).is_some()
    }

    /// The place of the last row that `fits`, where only rows that [`Source::filed`] names under `key` can fit. The rows in
    /// memory are looked at, and of those on disk alone only the named ones are read: a long history isn't read back to
    /// find one far behind, or that there is none.
    pub fn rposition_filed(&self, key: &str, fits: impl Fn(&T) -> bool) -> Option<usize> {
        if let Some(at) = self.held.iter().rposition(|row| fits(row)) {
            return Some(self.base + at);
        }
        // A page in memory may have changes the database doesn't have yet.
        let read = self.loaded().take_while(|(at, _)| *at < self.base).filter(|(_, row)| fits(row)).last().map(|(at, _)| at);
        let filed = self.source.as_ref().filter(|_| self.base > 0).map(|source| source.filed(key, self.base)).unwrap_or_default();
        let saved = filed.into_iter().take_while(|&at| read.is_none_or(|read| at > read)).find(|&at| self.get(at).is_some_and(&fits));
        saved.or(read)
    }

    /// The rows in order. The earlier ones are read as they are reached, from either end.
    pub fn iter(&self) -> Iter<'_, T> {
        Iter { rows: self, front: 0, back: self.len() }
    }

    /// Rows `from..`, without reading what comes before them.
    pub fn since(&self, from: usize) -> Iter<'_, T> {
        Iter { rows: self, front: from.min(self.len()), back: self.len() }
    }

    /// Rows `from..to`.
    pub fn range(&self, from: usize, to: usize) -> Iter<'_, T> {
        let back = to.min(self.len());
        Iter { rows: self, front: from.min(back), back }
    }

    /// A transient page for readers such as search and export. Respect in-memory edits,
    /// but don't pin every old page a reader scrolls through in the workspace.
    pub fn read_window(&self, from: usize, to: usize) -> Vec<Arc<T>> {
        let end = to.min(self.len());
        let mut at = from.min(end);
        let mut rows = Vec::with_capacity(end - at);
        while at < end.min(self.base) {
            let first = at / PAGE * PAGE;
            let next = (first + PAGE).min(end).min(self.base);
            if let Some(page) = self.pages.get().and_then(|pages| pages[at / PAGE].get()) {
                rows.extend(page.iter().skip(at - first).take(next - at).cloned());
            } else if let Some(source) = &self.source {
                rows.extend(source.read(at, next).into_iter().map(Arc::new));
            }
            if rows.len() != next - from {
                return rows;
            }
            at = next;
        }
        if at < end {
            rows.extend_from_slice(&self.held[at - self.base..end - self.base]);
        }
        rows
    }

    /// For a one-time repair or an export. Each page is released before the
    /// next is read, including when the scan reaches the end of a long chat.
    pub fn scan_from(&self, start: usize) -> impl Iterator<Item = (usize, Arc<T>)> + '_ {
        (start..self.len())
            .step_by(PAGE)
            .flat_map(move |at| self.read_window(at, at.saturating_add(PAGE)).into_iter().enumerate().map(move |(offset, row)| (at + offset, row)))
    }

    pub fn push(&mut self, row: T) {
        self.touch_from(self.len());
        self.held.push(Arc::new(row));
    }

    /// Puts a row before the one with this number.
    pub fn insert(&mut self, index: usize, row: T) {
        let index = index.min(self.len());
        self.hold_from(index);
        self.touch_from(index);
        self.held.insert(index - self.base, Arc::new(row));
    }

    /// Takes a row away. The ones behind it move up.
    pub fn remove(&mut self, index: usize) {
        if index >= self.len() {
            return;
        }
        self.hold_from(index);
        self.touch_from(index);
        self.held.remove(index - self.base);
    }

    /// Takes away the rows from `len` on.
    pub fn truncate(&mut self, len: usize) {
        if len >= self.len() {
            return;
        }
        self.hold_from(len);
        self.touch_from(len);
        self.held.truncate(len - self.base);
    }

    /// Reads the page of an earlier row, and all that follow it, into `held`.
    fn hold_from(&mut self, index: usize) {
        if index >= self.base {
            return;
        }
        let from = index - index % PAGE;
        let mut rows: Vec<Arc<T>> = Vec::with_capacity(self.len() - from);
        for page in (from..self.base).step_by(PAGE) {
            rows.extend(self.page(page).iter().cloned());
        }
        // A row that couldn't be read would move every later one: they are all written again then.
        if rows.len() != self.base - from {
            self.touch_from(from);
        }
        rows.append(&mut self.held);
        self.held = rows;
        self.base = from;
        if let Some(pages) = self.pages.get_mut() {
            pages.truncate(from / PAGE);
        }
    }

    fn touch(&mut self, index: usize) {
        self.version = new_version();
        self.known = OnceLock::new();
        match &mut self.touched {
            Touched::All => {}
            Touched::Some { from: Some(from), .. } if *from <= index => {}
            Touched::Some { rows, .. } => {
                rows.insert(index);
            }
            Touched::No => self.touched = Touched::Some { rows: BTreeSet::from([index]), from: None },
        }
    }

    fn touch_from(&mut self, index: usize) {
        self.version = new_version();
        self.known = OnceLock::new();
        match &mut self.touched {
            Touched::All => {}
            Touched::Some { from, .. } => *from = Some(from.map_or(index, |from| from.min(index))),
            Touched::No => self.touched = Touched::Some { rows: BTreeSet::new(), from: Some(index) },
        }
    }

    pub(crate) fn take_touched(&mut self) -> Touched {
        std::mem::take(&mut self.touched)
    }

    pub(crate) fn changed_from(&self) -> Option<usize> {
        match &self.touched {
            Touched::No => None,
            Touched::All => Some(0),
            Touched::Some { rows, from } => rows.first().copied().into_iter().chain(*from).min(),
        }
    }

    pub(crate) fn is_touched(&self) -> bool {
        self.touched != Touched::No
    }

    /// From now on the rows are in the database too.
    pub(crate) fn saved_in(&mut self, source: impl FnOnce() -> Arc<dyn Source<T>>) {
        if self.source.is_none() {
            self.source = Some(source());
        }
    }

    pub(crate) fn can_rest(&self, keep: usize) -> bool {
        self.source.is_some() && (self.held.len() > keep || self.pages.get().is_some())
    }

    /// Lets go of all but the last `keep` rows. Only for rows that are saved.
    pub(crate) fn rest(&mut self, keep: usize) {
        if self.source.is_none() || self.is_touched() {
            return;
        }
        self.pages = OnceLock::new();
        if self.held.len() > keep {
            let go = self.held.len() - keep;
            self.held.drain(..go);
            self.held.shrink_to_fit();
            self.base += go;
        }
    }

    /// The rows that are in memory, with their places, in order. Nothing is read for it.
    pub fn loaded(&self) -> impl Iterator<Item = (usize, &T)> {
        self.loaded_since(0)
    }

    /// Already resident rows from an absolute index, without walking earlier pages.
    pub fn loaded_since(&self, from: usize) -> impl Iterator<Item = (usize, &T)> {
        let pages = self.pages.get().map(Vec::as_slice).unwrap_or_default();
        let earlier = pages
            .iter()
            .enumerate()
            .skip(from / PAGE)
            .filter_map(|(number, page)| Some((number * PAGE, page.get()?)))
            .flat_map(move |(start, page)| page.iter().enumerate().skip(from.saturating_sub(start)).map(move |(at, row)| (start + at, &**row)));
        earlier.chain(self.held.iter().enumerate().skip(from.saturating_sub(self.base)).map(|(at, row)| (self.base + at, &**row)))
    }

    /// How many rows are in memory.
    pub fn in_memory(&self) -> usize {
        let pages = self.pages.get().into_iter().flatten().filter_map(OnceLock::get);
        self.held.len() + pages.map(|page| page.len()).sum::<usize>()
    }
}

impl<T: Clone> Rows<T> {
    pub fn last_mut(&mut self) -> Option<&mut T> {
        self.len().checked_sub(1).and_then(|last| self.get_mut(last))
    }

    /// A row to change.
    pub fn get_mut(&mut self, index: usize) -> Option<&mut T> {
        if let Some(held) = index.checked_sub(self.base) {
            if held >= self.held.len() {
                return None;
            }
            self.touch(index);
            return self.held.get_mut(held).map(Arc::make_mut);
        }
        if index % PAGE >= self.page(index).len() {
            return None;
        }
        self.touch(index);
        let page = self.pages.get_mut()?.get_mut(index / PAGE)?.get_mut()?;
        Arc::make_mut(page).get_mut(index % PAGE).map(Arc::make_mut)
    }

    /// The last row that fits, to change.
    pub fn find_last_mut(&mut self, mut fits: impl FnMut(&T) -> bool) -> Option<&mut T> {
        let index = self.iter().rposition(&mut fits)?;
        self.get_mut(index)
    }

    /// The first row that fits, to change.
    pub fn find_mut(&mut self, mut fits: impl FnMut(&T) -> bool) -> Option<&mut T> {
        let index = self.iter().position(&mut fits)?;
        self.get_mut(index)
    }
}

pub struct Iter<'a, T> {
    rows: &'a Rows<T>,
    front: usize,
    back: usize,
}

impl<T> Clone for Iter<'_, T> {
    fn clone(&self) -> Self {
        Self { rows: self.rows, front: self.front, back: self.back }
    }
}

impl<'a, T> Iterator for Iter<'a, T> {
    type Item = &'a T;

    fn next(&mut self) -> Option<&'a T> {
        if self.front >= self.back {
            return None;
        }
        self.front += 1;
        self.rows.get(self.front - 1)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        let left = self.back - self.front;
        (left, Some(left))
    }

    /// Rows that are passed over aren't read.
    fn nth(&mut self, count: usize) -> Option<&'a T> {
        self.front = self.front.saturating_add(count).min(self.back);
        self.next()
    }
}

impl<'a, T> DoubleEndedIterator for Iter<'a, T> {
    fn next_back(&mut self) -> Option<&'a T> {
        if self.front >= self.back {
            return None;
        }
        self.back -= 1;
        self.rows.get(self.back)
    }

    fn nth_back(&mut self, count: usize) -> Option<&'a T> {
        self.back = self.back.saturating_sub(count).max(self.front);
        self.next_back()
    }
}

impl<T> ExactSizeIterator for Iter<'_, T> {}

impl<'a, T> IntoIterator for &'a Rows<T> {
    type Item = &'a T;
    type IntoIter = Iter<'a, T>;
    fn into_iter(self) -> Iter<'a, T> {
        self.iter()
    }
}

#[cfg(test)]
mod tests {
    use parking_lot::Mutex;

    use super::*;

    /// Says which rows were read.
    #[derive(Default)]
    struct Counting(Mutex<Vec<(usize, usize)>>);
    impl Source<usize> for Counting {
        fn read(&self, from: usize, to: usize) -> Vec<usize> {
            self.0.lock().push((from, to));
            (from..to).collect()
        }
    }

    impl Counting {
        fn seen(&self) -> Vec<(usize, usize)> {
            self.0.lock().clone()
        }
    }

    fn rows(count: usize) -> (Rows<usize>, Arc<Counting>) {
        let source = Arc::new(Counting::default());
        (Rows::stored(count, vec![count - 2, count - 1], source.clone()), source)
    }

    /// Files the rows 7 and 300, and says which rows were read.
    #[derive(Default)]
    struct Filing(Counting);
    impl Source<usize> for Filing {
        fn read(&self, from: usize, to: usize) -> Vec<usize> {
            self.0.read(from, to)
        }
        fn filed(&self, _key: &str, below: usize) -> Vec<usize> {
            [300, 7].into_iter().filter(|at| *at < below).collect()
        }
    }

    #[test]
    fn a_filed_row_is_found_without_reading_the_rows_between() {
        let source = Arc::new(Filing::default());
        let mut rows = Rows::stored(1000, vec![998, 999], source.clone());
        assert_eq!(rows.rposition_filed("run", |row| *row == 999), Some(999));
        assert_eq!(rows.rposition_filed("run", |row| *row == 5), None, "none of the filed ones fits");
        assert_eq!(source.0.seen(), vec![(256, 384), (0, 128)], "only the pages of the filed rows");
        assert_eq!(rows.rposition_filed("run", |row| *row == 300 || *row == 7), Some(300), "the last first");
        // A change that isn't saved yet counts, wherever the source thinks the last one is.
        *rows.get_mut(310).expect("a row") = 5000;
        assert_eq!(rows.rposition_filed("run", |row| *row == 5000 || *row == 7), Some(310));
        assert_eq!(source.0.seen().len(), 2);
    }

    #[test]
    fn a_window_observes_unsaved_edits_without_retaining_cold_pages() {
        let (mut rows, source) = rows(300);
        *rows.get_mut(132).unwrap() = 777;
        rows.push(300);
        let held = rows.in_memory();
        let page = rows.read_window(123, 999);
        assert_eq!(page.len(), 178);
        assert_eq!((*page[0], *page[9], *page[177]), (123, 777, 300));
        assert_eq!(source.seen(), [(128, 256), (123, 128), (256, 298)]);
        assert_eq!(rows.in_memory(), held);
        assert!(rows.read_window(301, 123).is_empty());
    }

    #[test]
    fn what_was_read_for_a_clone_is_taken_over_unless_the_rows_changed_meanwhile() {
        let (mut rows, source) = rows(300);
        let clone = rows.clone();
        assert!(clone.fetch(100, 140) && !clone.fetch(130, 200) && !clone.fetch(298, 300) && !clone.fetch(5, 5));
        assert_eq!(source.seen(), [(0, 128), (128, 256)]);
        let mut other = rows.clone();
        rows.adopt(&clone);
        assert_eq!(rows.range(0, 256).copied().collect::<Vec<_>>(), (0..256).collect::<Vec<_>>());
        assert_eq!(source.seen().len(), 2, "nothing is read again");

        *other.last_mut().unwrap() = 777;
        other.adopt(&clone);
        assert!(!other.resident(5));
        // Those that rested meanwhile have other pages.
        rows.push(300);
        let clone = rows.clone();
        clone.fetch(0, 1);
        rows.touched = Touched::No;
        rows.rest(1);
        rows.adopt(&clone);
        assert!(!rows.resident(5));
    }

    #[test]
    fn the_version_is_another_one_after_a_change_and_after_nothing_else() {
        let (mut rows, _source) = rows(300);
        let mut seen = BTreeSet::from([rows.version(), Rows::from(vec![1]).version()]);
        assert_eq!(seen.len(), 2, "no two rows have the same");
        assert_eq!((rows.iter().count(), rows.clone().version()), (300, rows.version()));
        let before = rows.version();
        rows.rest(2);
        assert_eq!((rows.in_memory(), rows.version()), (2, before), "reading and letting go change nothing");
        let changes: [fn(&mut Rows<usize>); 7] = [
            |rows| rows.push(300),
            |rows| *rows.get_mut(299).unwrap() = 7,
            |rows| *rows.get_mut(3).unwrap() = 7,
            |rows| *rows.find_last_mut(|row| *row == 7).unwrap() = 8,
            |rows| rows.insert(280, 9),
            |rows| rows.remove(0),
            |rows| rows.truncate(5),
        ];
        for (at, change) in changes.iter().enumerate() {
            change(&mut rows);
            assert!(seen.insert(rows.version()), "change {at}");
            rows.take_touched();
        }
    }

    #[test]
    fn earlier_rows_are_read_only_when_they_are_looked_at() {
        let (mut rows, source) = rows(1000);
        rows.push(1000);
        assert_eq!((rows.len(), rows.last(), rows.get(998), rows.since(999).copied().collect::<Vec<_>>()), (1001, Some(&1000), Some(&998), vec![999, 1000]));
        assert_eq!(rows.iter().rev().find(|row| **row % 2 == 0), Some(&1000));
        assert!(source.seen().is_empty(), "nothing needed the earlier rows");
        assert_eq!(rows.iter().rposition(|row| *row == 990), Some(990));
        assert_eq!(source.seen(), [(896, 998)], "from the back, one page");
        assert_eq!((rows.get(300), rows.iter().nth(257)), (Some(&300), Some(&257)));
        assert_eq!(source.seen(), [(896, 998), (256, 384)], "the rows that are passed over aren't read");
        assert_eq!(rows.iter().copied().sum::<usize>(), 500_500);
        assert_eq!((rows.first(), rows.in_memory(), source.seen().len()), (Some(&0), 1001, 8), "each page once");
    }

    #[test]
    fn a_change_marks_what_has_to_be_saved() {
        let (mut rows, source) = rows(300);
        rows.push(300);
        assert_eq!(rows.touched, Touched::Some { rows: BTreeSet::new(), from: Some(300) });
        *rows.get_mut(3).unwrap() = 7;
        *rows.last_mut().unwrap() = 8;
        assert_eq!(source.seen(), [(0, 128)], "a change reads the page it is in");
        assert_eq!((rows.get(3), rows.get(4)), (Some(&7), Some(&4)));
        assert_eq!(rows.get_mut(999), None);
        assert_eq!(rows.take_touched(), Touched::Some { rows: BTreeSet::from([3]), from: Some(300) });
        rows.truncate(150);
        assert_eq!((rows.len(), rows.last()), (150, Some(&149)));
        assert_eq!(rows.take_touched(), Touched::Some { rows: BTreeSet::new(), from: Some(150) });
        assert_eq!(source.seen(), [(0, 128), (128, 256), (256, 298)]);
        assert_eq!(rows.get(3), Some(&7), "what was changed is kept");
        rows.insert(149, 1);
        assert_eq!(rows.iter().rev().take(3).copied().collect::<Vec<_>>(), [149, 1, 148]);
        assert_eq!(rows.take_touched(), Touched::Some { rows: BTreeSet::new(), from: Some(149) });
        rows.remove(0);
        assert_eq!((rows.len(), rows.first(), rows.get(2)), (150, Some(&1), Some(&7)));
        assert_eq!(rows.take_touched(), Touched::Some { rows: BTreeSet::new(), from: Some(0) });
    }

    #[test]
    fn saved_rows_are_let_go_and_read_again() {
        let (mut rows, source) = rows(100);
        assert_eq!(rows.iter().count(), 100);
        rows.push(100);
        rows.rest(2);
        assert_eq!(rows.in_memory(), 101, "a row that is not saved yet stays, and so do the others");
        rows.take_touched();
        rows.rest(2);
        assert_eq!((rows.in_memory(), rows.len()), (2, 101));
        assert_eq!((rows.get(5), source.seen()), (Some(&5), vec![(0, 98), (0, 99)]));
    }

    #[test]
    fn a_clone_shares_its_rows_until_one_side_changes_them() {
        let (mut rows, source) = rows(1000);
        assert_eq!(rows.get(5), Some(&5));
        let mut copy = rows.clone();
        assert!(Arc::ptr_eq(&rows.held[0], &copy.held[0]) && Arc::ptr_eq(rows.page(5), copy.page(5)), "nothing is copied");
        *rows.get_mut(5).unwrap() = 50;
        *copy.last_mut().unwrap() = 70;
        assert_eq!((rows.get(5), copy.get(5), rows.last(), copy.last()), (Some(&50), Some(&5), Some(&999), Some(&70)));
        assert_eq!((copy.get(500), rows.in_memory(), source.seen().len()), (Some(&500), 130, 2), "what a copy reads stays with it");
    }
}
