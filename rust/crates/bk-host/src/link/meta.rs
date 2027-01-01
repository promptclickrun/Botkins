//! What a paired device is told of this computer first: its name, and what can be asked of it.
//!
//! A device shows a feature only when the computer says it has it. So a name is on the list only
//! while the calls it stands for are answered here.
//!
//! Follows `meta` in desktop/desktop/link/server.mjs.

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_linkhost::LinkHost;
use bk_methods::{
    capabilities::{Switches, link_capabilities},
    methods::is_remote_method,
};

use super::Around;

/// The version of the Link's own language.
const PROTOCOL: u32 = 1;

/// Calls the app has only for its devices. They go by their own names.
const EXTRAS: [&str; 4] = ["screenAssist", "adoptMcpSignIn", "startMcpSignIn", "finishMcpSignIn"];

/// What else the app says it can do, and the calls that need to be there for it.
const APP: &[(&str, &[&str])] = &[
    ("telemetry-v1", &[]),
    ("host-resources-v1", &[]),
    ("screen-tab-v1", &["link.screen.tab"]),
    ("screen-tab-recovery-v1", &["link.screen.tab"]),
    ("card-dismiss-v1", &["chat.a2uiAction"]),
];

/// What the Link itself can do, in the order it says it.
const LINK: &[(&str, &[&str])] = &[
    ("sync-push-v1", &[]),
    ("credentials-v1", &["link.credentials.save", "link.credentials.check"]),
    ("screen-v1", &["link.screen.info", "link.screen.frame"]),
    ("prs-v1", &["link.pullRequest", "link.pullRequests"]),
    ("uploads-v1", &["link.upload"]),
    ("direct-uploads-v1", &["link.upload"]),
    ("relay-v1", &[]),
    ("push-v1", &["link.push.register"]),
    ("device-v1", &["link.device.sources", "link.device.answer"]),
    ("phone-alarms-v1", &["link.device.answer"]),
    ("browser-v1", &["link.browser.state", "link.browser.answer"]),
    ("voice-v1", &["link.voice.transcribe", "link.voice.speak"]),
    ("live-voice-preview-v1", &["link.voice.previewLive"]),
    ("devices-v1", &["link.devices.list"]),
    ("device-person-v1", &["link.devices.setPerson"]),
    ("device-pairing-v1", &["link.devices.pairStart"]),
    ("maintenance-v1", &["clearCache", "testNotification"]),
    ("teams-v1", &["link.team.get"]),
    ("team-permissions-v2", &["link.team.saveRole"]),
    ("team-controls-v1", &["link.team.saveRole"]),
    ("stream-appends-v1", &[]),
    ("reasoning-appends-v1", &[]),
    ("separate-thinking-v1", &[]),
    ("text-streaming-off-v1", &[]),
    ("text-chunks-v1", &[]),
    ("text-watch-v1", &[]),
    ("text-versions-v1", &[]),
    ("widget-wakes-v1", &["link.push.register"]),
    ("step-details-v1", &["stepDetail"]),
    ("run-step-deltas-v1", &[]),
    ("run-summary-deltas-v1", &[]),
    ("team-people-v1", &["link.team.inviteToChat"]),
    ("chat-sections-v1", &["link.chats.addSection"]),
    ("chat-section-filters-v1", &["link.chats.addSection"]),
    ("message-pins-v1", &["link.chats.setMessagePin"]),
    ("chat-typing-v1", &["link.chat.typing"]),
    ("activity-bots-v1", &["link.push.activity"]),
    ("activity-all-v1", &["link.push.activity"]),
    ("member-rename-v1", &["link.team.renameMember"]),
    ("mac-background-opt-in-v1", &["setBackgroundSync"]),
    ("desktop-calendar-create-v1", &["link.device.enrollment", "link.device.sources", "link.device.answer"]),
    ("desktop-enrollment-management-v1", &["link.device.enrollment"]),
    ("device-enrollment-v1", &["link.team.setDeviceEnrollment", "link.device.enrollment"]),
    ("host-rename-v1", &["link.host.rename"]),
    ("profile-v1", &["link.profile.bind"]),
    ("people-avatars-v1", &["setMyAvatar"]),
    ("gadgets-v1", &["link.gadgets.add", "link.gadget.hello"]),
    ("gadget-settings-v1", &["link.gadgets.configure"]),
    ("pr-panel-v1", &["link.pullRequest"]),
    ("pr-panel-v2", &["link.pullRequestDiff"]),
    ("feedback-v1", &["link.feedback.send"]),
    ("chat-summary-deltas-v1", &[]),
    ("chat-page-deltas-v1", &[]),
    ("sync-stream-v1", &[]),
    ("owner-host-v1", &["link.host.status"]),
    ("live-endpoint-v1", &["link.voice.live"]),
    ("stt-destination-v1", &["link.voice.sttDestination"]),
    ("member-device-v1", &[]),
    ("voice-call-v1", &["link.voice.live"]),
    ("voice-place-v1", &["link.voice.live"]),
    ("device-policy-v1", &["link.device.sources"]),
    ("device-messages-v1", &["link.device.sources"]),
    ("device-reminders-v1", &["link.device.sources"]),
    ("device-homekit-v1", &["link.device.sources"]),
    ("device-homekit-v2", &["link.device.sources"]),
];

/// What of this computer changes while it runs, or differs from one to the next.
#[derive(Clone, Copy, Debug, Default)]
pub struct About {
    /// The app looks for new versions of itself.
    pub updates: bool,
    /// A device can talk to it over a direct connection of its own.
    pub peer: bool,
    pub proton: bool,
    /// It has no window of its own, so a phone may set what its screen shows.
    pub headless: bool,
    /// The relay is this server's own.
    pub own_relay: bool,
    pub spaces: bool,
    pub local_voice: bool,
    /// Clips can be sent with feedback.
    pub feedback_clips: bool,
    /// Its app can show the dock over other apps: a Mac or a Windows PC with a window (desktop/dock.mjs).
    pub dock: bool,
}

/// Everything a device can be told, by what is answered here.
pub fn capabilities(about: About, answers: &dyn Fn(&str) -> bool, switches: Switches) -> Vec<&'static str> {
    let there = |list: &'static [(&'static str, &'static [&'static str])]| {
        list.iter().filter(|(_, needs)| needs.iter().all(|call| answers(call))).map(|(name, _)| *name)
    };
    let extra = |name: &&'static str| answers(&format!("link.{name}"));
    let own: [(bool, &'static str); 13] = [
        (about.feedback_clips, "feedback-clips-v1"),
        (about.peer, "peer-v1"),
        (about.proton, "proton-pass-setup-v1"),
        (about.headless, "screen-grant-v1"),
        (about.headless && about.own_relay, "screen-grant-relay-v1"),
        (true, "frames-v1"),
        (answers("link.device.geofence"), "geofences-v1"),
        (about.spaces, "space-alerts-v1"),
        (about.local_voice, "local-voice-models-v1"),
        (about.dock, "dock-v1"),
        // A page a bot sent, full size: its versions, its picture, and the screens `page_check` draws at.
        // Here and not with the JavaScript host's lists, which its recorded answers are made from.
        (answers("artifacts.read") && answers("artifacts.thumbnail"), "page-preview-v1"),
        // A channel's policy keeps the person's own accounts.
        (answers("channelSetPolicy"), "channel-own-account-v1"),
        // A channel keeps the credential its webhook checks a post with.
        (answers("channelUpdate"), "channel-webhook-check-v1"),
    ];
    let mut all: Vec<&'static str> = Vec::new();
    let said = EXTRAS
        .into_iter()
        .filter(extra)
        .chain(link_capabilities(&|call| is_remote_method(call) && answers(call), switches).into_iter().filter(|name| !name.starts_with("pi-packages")))
        .chain(about.updates.then_some("app-update-v1"))
        .chain(there(APP))
        .chain(there(LINK))
        .chain(own.into_iter().filter(|(on, _)| *on).map(|(_, name)| name));
    for name in said {
        if !all.contains(&name) {
            all.push(name);
        }
    }
    all
}

/// What this computer can do now, for its devices.
pub fn said(around: &Around) -> Vec<&'static str> {
    let Some(ws) = around.ws() else { return Vec::new() };
    let on = |name: &str| std::env::var(name).is_ok_and(|value| value == "1");
    let about = About {
        updates: ws.host.packaged(),
        peer: around.gate().is_some_and(|gate| gate.edge.peers().yes("enabled")),
        proton: true,
        headless: ws.host.headless(),
        own_relay: around.own_relay,
        spaces: ws.registry().has("spaces.read"),
        local_voice: around.has_local_voice(),
        feedback_clips: around.answers.publishes_clips(),
        dock: !ws.host.headless() && cfg!(any(target_os = "macos", windows)),
    };
    let following = ws.services.get::<bk_following::Following>().is_some_and(|following| following.enabled());
    let switches = Switches { following, learning_policy: on("BOTKINS_ENABLE_LEARNING_POLICY") };
    // These are always answered, if only with why they can't be done.
    let does = |call: &str| match call {
        "link.screenAssist" => around.answers.sees_screens(),
        "link.feedback.send" => around.answers.takes_reports(),
        _ => true,
    };
    capabilities(about, &|call| ws.registry().has(call) && does(call), switches)
}

/// The "meta" part, as an owner's device with admin mode on has it.
pub fn of(around: &Around, link: &LinkHost) -> Value {
    let named = link.meta_info();
    let mut out = Map::new();
    out.put("app", "botkins");
    out.put("version", around.ws().map(|ws| ws.version().to_owned()).unwrap_or_default());
    out.put("platform", bk_core::platform());
    out.put("name", named.at("name").clone());
    out.put("serverId", named.at("serverId").clone());
    out.put("protocol", PROTOCOL);
    out.put("capabilities", said(around));
    out.put("a2uiRendererCapabilities", bk_a2ui::consts::renderer_capabilities(&[], &[]));
    let mut you = json!({"kind": "owner", "admin": true});
    you.set("avatar", link.owner_avatar());
    out.put("you", you);
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The JavaScript host's own list, from a host that runs on a Mac without a window.
    const SAID: &str = include_str!("said.json");

    #[test]
    fn a_whole_host_says_what_the_javascript_one_says() {
        let theirs: Vec<String> = serde_json::from_str(SAID).unwrap();
        let about = About { peer: true, proton: true, headless: true, spaces: true, local_voice: true, ..About::default() };
        let ours = capabilities(about, &|_| true, Switches::default());
        // It has the harness that Pi's packages are for.
        let theirs: Vec<&str> = theirs.iter().map(String::as_str).filter(|name| !name.starts_with("pi-packages")).collect();
        // Nor does the JavaScript host know a call from a car, or keep a page's versions.
        assert!(ours.windows(2).any(|pair| pair == ["voice-call-v1", "voice-place-v1"]));
        // Nor a way out of every card that waits.
        let only = [
            "voice-place-v1",
            "page-preview-v1",
            "card-dismiss-v1",
            "channel-own-account-v1",
            "channel-webhook-check-v1",
            "desktop-enrollment-management-v1",
            "device-enrollment-v1",
            "desktop-calendar-create-v1",
            "mac-background-opt-in-v1",
        ];
        assert!(only.iter().all(|name| ours.contains(name)));
        let ours: Vec<&str> = ours.into_iter().filter(|name| !only.contains(name)).collect();
        assert_eq!(ours, theirs);
    }

    #[test]
    fn what_is_not_answered_is_not_said() {
        for missing in ["link.team.setDeviceEnrollment", "link.device.enrollment"] {
            assert!(!capabilities(About::default(), &|call| call != missing, Switches::default()).contains(&"device-enrollment-v1"));
        }
        let ours = capabilities(About::default(), &|call| !call.starts_with("link.screen") && call != "routineRuns", Switches::default());
        assert!(!ours.contains(&"screen-v1") && !ours.contains(&"screen-tab-v1") && !ours.contains(&"routine-runs-v1"));
        assert!(!ours.contains(&"dock-v1") && capabilities(About { dock: true, ..About::default() }, &|_| true, Switches::default()).contains(&"dock-v1"));
        assert!(ours.contains(&"push-v1") && ours.contains(&"main-chat-v1") && !ours.contains(&"peer-v1"));
    }
}
