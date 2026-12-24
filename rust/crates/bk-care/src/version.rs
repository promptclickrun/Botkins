//! Versions as `semver` 7 reads them (the strict reading, with a leading "v" allowed): which are
//! valid, which is newer, and whether one is a pre-release. Follows what updates.mjs asks of it.

use std::cmp::Ordering;

use bk_base::js;

const MAX_LENGTH: usize = 256;
const MAX_SAFE: u64 = 9_007_199_254_740_991;

/// A parsed version. Build metadata is dropped, as `semver.valid` drops it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre: Vec<String>,
}

fn numeric(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// A number as the grammar allows it ("0", or digits without a leading zero); too many digits to hold counts as huge.
fn plain_number(text: &str) -> Option<u128> {
    if !numeric(text) || (text.len() > 1 && text.starts_with('0')) {
        return None;
    }
    Some(text.parse::<u128>().unwrap_or(u128::MAX))
}

fn main_number(text: &str) -> Option<u64> {
    plain_number(text).and_then(|number| u64::try_from(number).ok()).filter(|number| *number <= MAX_SAFE)
}

fn identifier(text: &str) -> bool {
    if numeric(text) {
        return main_number(text).is_some() || !text.starts_with('0');
    }
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

impl Version {
    /// `new SemVer(text)`: the sentence of the error is what JavaScript says.
    pub fn parse(text: &str) -> Result<Self, String> {
        if js::len(text) > MAX_LENGTH {
            return Err(format!("version is longer than {MAX_LENGTH} characters"));
        }
        let invalid = || format!("Invalid Version: {text}");
        let trimmed = js::trim(text);
        let body = trimmed.strip_prefix('v').unwrap_or(trimmed);
        let (body, build) = match body.split_once('+') {
            Some((body, build)) => (body, Some(build)),
            None => (body, None),
        };
        if build.is_some_and(|build| build.split('.').any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))) {
            return Err(invalid());
        }
        let (core, pre) = match body.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (body, None),
        };
        let numbers: Vec<&str> = core.split('.').collect();
        let [major, minor, patch] = numbers[..] else { return Err(invalid()) };
        let (Some(major), Some(minor), Some(patch)) = (plain_number(major), plain_number(minor), plain_number(patch)) else { return Err(invalid()) };
        let held = |number: u128, name: &str| u64::try_from(number).ok().filter(|number| *number <= MAX_SAFE).ok_or(format!("Invalid {name} version"));
        let (major, minor, patch) = (held(major, "major")?, held(minor, "minor")?, held(patch, "patch")?);
        let pre: Vec<String> = match pre {
            Some(pre) if pre.split('.').all(identifier) => pre.split('.').map(str::to_owned).collect(),
            Some(_) => return Err(invalid()),
            None => Vec::new(),
        };
        Ok(Self { major, minor, patch, pre })
    }

    /// `semver.valid(text)`: the version in its plain form, or nothing.
    pub fn valid(text: &str) -> Option<String> {
        Self::parse(text).ok().map(|version| version.to_string())
    }

    pub fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.pre.is_empty() {
            write!(f, "-{}", self.pre.join("."))?;
        }
        Ok(())
    }
}

fn compare_identifiers(a: &str, b: &str) -> Ordering {
    match (numeric(a), numeric(b)) {
        (true, true) => a.len().cmp(&b.len()).then_with(|| a.cmp(b)),
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => a.cmp(b),
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch).cmp(&(other.major, other.minor, other.patch)).then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => {
                for (a, b) in self.pre.iter().zip(&other.pre) {
                    let order = compare_identifiers(a, b);
                    if order != Ordering::Equal {
                        return order;
                    }
                }
                self.pre.len().cmp(&other.pre.len())
            }
        })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// `semver.gt(a, b)`. Refuses with JavaScript's sentence when either is no version.
pub fn greater(a: &str, b: &str) -> Result<bool, String> {
    Ok(Version::parse(a)? > Version::parse(b)?)
}
