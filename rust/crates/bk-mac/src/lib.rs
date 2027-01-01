//! What a bot can do with the apps of the Mac it runs on and with the person's paired phone.
//!
//! Mail and iMessage through `/usr/bin/osascript` and `imsg`, and a paired phone's alarms, calendar,
//! reminders, contacts, health, location, photos, music, Messages and Apple Home through the Link.
//! The Link itself, Settings › Phone and the asks a phone answers are the Link host's: this crate
//! asks it through [`device::DeviceLink`].

mod agenda;
pub mod alarms;
pub mod calendar;
pub mod datetime;
pub mod device;
pub mod feature;
pub mod files;
pub mod home;
pub mod imsg;
pub mod launch;
pub mod mac;
pub mod mac_tools;
pub mod phone;
pub mod scripts;
pub mod seams;
