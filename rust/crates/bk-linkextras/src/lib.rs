//! What a phone, a gadget or another computer does with this host over the link, beside the big calls.
//!
//! Chat sections and pinned messages, who is typing, files sent in parts, a chat as a transcript, the
//! small differences a long run and a long chat are sent as, a routine's run history, the tools that
//! run on a phone, gadgets (the desk display), screen grants, a clip sent with feedback and the
//! pages of Settings › Phone.
//!
//! It follows `mobile/link-host/*.mjs` (mirrored in `desktop/desktop/link/`) and, for the calls,
//! `link.*` in `mobile/link-host/server.mjs` and the handlers of `desktop/desktop/runtime.mjs`.
//! What needs the link itself (its sessions, its store, pushing to a device) is the [`Link`] trait,
//! given by whoever runs the link.

mod apple_home;
mod calls;
mod deltas;
mod device;
mod export;
mod feedback_clip;
mod follow;
mod gadget;
mod gadget_setup;
mod gadgets;
mod grant;
mod json_cache;
mod link;
mod phone_alarms;
mod pins;
mod qr;
mod reactions;
mod sections;
mod speech;
mod typing;
mod uploads;
mod util;
mod video;

pub use apple_home::{HOME_ACTIONS, HomeTool, home_reading, home_receipt, is_home_tool, valid_home_request};
pub use calls::{Extras, Hosts, MAX_FILE, export_input, install, install_full, install_with};
pub use deltas::{
    ChatRow, ChatRows, Delivered, LIGHT_STEP_TEXT, MAX_CHAT_PAGE_BASE_BYTES, MAX_CHAT_PAGE_BASES, Part, Snapshot, chat_page_for, chat_rows_for,
    is_background_step, light_part, light_run, remember_chat_page_base, run_rows_for, task_rows_for,
};
pub use device::{
    DEVICE_LEVELS, DEVICE_SOURCES, DeviceCall, DeviceHost, DeviceTool, DeviceTools, MAX_RESULT as DEVICE_MAX_RESULT, MAX_SEND as DEVICE_MAX_SEND,
    MemoryDevices, NoDevices, clean_sources, device_tools, is_alarm_tool, is_apple_device_tool,
};
pub use export::{
    Alerts as ExportAlerts, ChatInput, Context as ExportContext, Head, Messages, Options as ExportOptions, RunInfo, card_title, csv_cell, export_options,
    export_to, plain_text, render, slug_of, time_in, transcript_of, valid_time_zone,
};
pub use feedback_clip::{
    CLIP_CODECS, CLIP_CONSENT_SCOPE, CLIP_LIMITS, Clip, ClipLimits, FEEDBACK_V2_PREFIX, FEEDBACK_WITHDRAW_PREFIX, Reason as ClipReason, SHA256_HEX, UUID_V4,
    feedback_v2_challenge, feedback_withdraw_challenge, inspect_clip, strip_clip,
};
pub use follow::{
    FollowGuard, MAX_BODY, MAX_PER_ADDRESS, MAX_RPC_BODY, MAX_TEAMWORK_BODY, PRESSURE_DECAY_MS, STREAM_END, STREAM_FORMAT, STREAM_HEADER, STREAM_MAX_BUFFERED,
    STREAM_PART, STREAM_STUCK_MS, STREAM_TYPE, Socket, Verdict, answer_frame, public_hello, stream_frame,
};
pub use gadget::{
    GADGET_CAPABILITY, GADGET_SETTINGS_CAPABILITY, Introduced, MAX_REPLY, PartInput, RATES, WIFI_WAIT_MS, clean_hello, clean_introduction, clean_settings,
    clean_wifi_change, gadget_defaults, gadget_part,
};
#[cfg(unix)]
pub use gadget_setup::SerialLines;
#[cfg(not(unix))]
pub use gadget_setup::serial_lines_unavailable;
pub use gadget_setup::{Introduction, Lines, SetupChannel, introduce};
pub use gadgets::{GadgetHost, GadgetView, Gadgets, NoGadgets, POSES, Spoken};
pub use grant::{
    GRANT_CAPABILITY, GRANT_LEVELS, GRANT_RELAY_CAPABILITY, GrantSession, NO_PRESENCE_KEY, NOT_A_PHONE, NOT_CONFIRMED, NOT_DIRECT, NOT_HEADLESS, ScreenGrants,
    ScreenGrantsOptions, TICKET_GONE, TICKET_MS, clean_presence_key, grant_message, signed_by_phone,
};
pub use json_cache::{Copy, Interner, Node, json_fragments, json_of, node_of, same_fragments};
pub use link::{Link, NoLink, Route, change_view_in};
pub use phone_alarms::{ALARM_CAPABILITY, ALARM_TITLE_MAX, alarm_id, alarm_time, is_alarm_id, is_phone_alarm};
pub use pins::Pins;
pub use qr::{Modules, qr_modules, qr_path, qr_svg, qr_text};
pub use reactions::{Reacted, set_reaction};
pub use sections::{Candidate, Sections, clean_filters};
pub use speech::{LATER_PART_MAX, pcm_from_wav, resample, speakable, split_for_speech, strip_citation_links, wav_from_pcm};
pub use typing::{Typing, TypingOptions};
pub use uploads::{
    Limits, REFERENCE_SLICE, References, Uploads, UploadsOptions, WorkspaceReferences, base64_bytes, failure_with_status, inert_name, safe_name, status_of,
};
pub use video::{AVC_31, AVC_42, Create as VideoCreate, VIDEO_FORMATS, VP8, VideoMedia, VideoStreams, is_session_id};
