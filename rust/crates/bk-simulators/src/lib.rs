//! The iOS Simulators and Android emulators of this computer, seen and worked from the app and by a
//! bot. Follows `desktop/desktop/simulators.mjs`, `desktop/scripts/simulator-touch.mjs` and the
//! `simulators.*` calls of `runtime.mjs`.
//!
//! Every outside program, the hub's HTTP, the native touch helper, the paired computers and the
//! side pane are behind a trait ([`system`]), so a test gives recorders and stand-ins and no real
//! `simctl`, `adb` or `emulator` ever runs.

mod agent;
mod calls;
mod control;
mod devices;
pub mod input;
#[cfg(target_os = "macos")]
pub mod node_helper;
mod pane;
mod sim;
pub mod stage;
pub mod system;

pub use agent::SimulatorTools;
pub use calls::{NODE_OPERATIONS, install};
pub use devices::{Found, Search, Target};
pub use input::{
    DISABLED, HARDWARE_KEYS, IOS_REQUIRES_MAC, LOCAL_HOST, MAX_FRAME_BYTES, TOOL_LICENSE, TOOL_VERSIONS, clean_host_id, clean_id, clean_platform,
    image_dimensions, parse_adb_devices, parse_emulator_avds, parse_simctl_devices, validate_input as validate_simulator_input,
};
pub use pane::BuiltInPanes;
pub use sim::{Capabilities, Env, Options, Simulators, Toolchain};
