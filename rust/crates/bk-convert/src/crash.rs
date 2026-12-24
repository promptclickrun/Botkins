//! The named steps of a move and of an undo, for the tests that end a process at each of them.
//!
//! A build without the `crash-points` feature has nothing here: [`step`] does nothing and there is no way to set it. Only the
//! tests of `bk-bundles` turn the feature on.

#[cfg(feature = "crash-points")]
type Hook = Box<dyn Fn(&str) + Send + Sync>;

#[cfg(feature = "crash-points")]
static HOOK: std::sync::OnceLock<Hook> = std::sync::OnceLock::new();

/// What a test does when a step is reached. Set once in a process.
#[cfg(feature = "crash-points")]
pub fn on_step(hook: impl Fn(&str) + Send + Sync + 'static) {
    let _ = HOOK.set(Box::new(hook));
}

/// A step is reached.
#[inline]
pub fn step(_name: &str) {
    #[cfg(feature = "crash-points")]
    if let Some(hook) = HOOK.get() {
        hook(_name);
    }
}
