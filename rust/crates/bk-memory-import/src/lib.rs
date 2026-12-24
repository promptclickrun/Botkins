//! Bringing what another assistant knows of the person into a bot's memory, with the person's review.
//!
//! Follows `memory-import.mjs` and `memory-import-zip-worker.mjs`. The person gives a pasted summary,
//! an export ZIP of ChatGPT, Claude or Gemini, or lets a bot read the last days of mail and calendar
//! through the connectors that are on. A model reads the text in pieces and proposes memories; only
//! what the person keeps is written, and only by `botMemoryImportConfirm`.
//!
//! What is imported is data. It is cleaned of secrets, hidden characters and identifiers before a
//! model sees it, put between delimiters the model is told never to obey, and the model has no tools.
//! An archive is hostile: it is read as a stream on a thread of its own, within the limits of
//! [`limits`], and nothing of it is unpacked to disk.

pub mod archive;
mod confirm;
pub mod connectors;
pub mod date;
pub mod export;
mod extract;
mod feature;
mod importer;
pub mod limits;
mod parse;
mod posix;
mod scan;
pub mod sources;
pub mod staging;
pub mod text;
pub mod zip;

#[cfg(test)]
mod tests;

pub use extract::{Extracted, Job, Known, Stats};
pub use feature::install;
pub use importer::{Importer, Options, is_import_id};
pub use scan::{Collected, Found};
pub use sources::{NoSources, Scan, Sources};
