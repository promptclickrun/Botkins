//! `a.localeCompare(b)`: how the app sorts the names it shows. Node compares with the root collation
//! of the Unicode locale data (case after letters, accents after bases, punctuation before digits).

use std::{cmp::Ordering, sync::OnceLock};

use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences, options::CollatorOptions};

fn collator() -> &'static CollatorBorrowed<'static> {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR.get_or_init(|| Collator::try_new(CollatorPreferences::default(), CollatorOptions::default()).expect("the compiled-in collation data loads"))
}

/// `a.localeCompare(b)` as an ordering.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    collator().compare(a, b)
}
