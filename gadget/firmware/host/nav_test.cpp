// The menus' gestures and actions (core/include/botkins/nav.hpp), on this computer with a clock of
// its own: a hold that talks and a swipe that never does (Muse's 12 px slop), Home and Settings side
// by side, pages pushed and popped, scrolling with momentum, sliders, and what each card does.
// Prints "nav checks ok", or each check that failed and exits 1. Run by tests/nav.test.mjs.
#include <cmath>
#include <cstdio>
#include <string>
#include <vector>

#include "botkins/nav.hpp"

using namespace botkins;

namespace {
int failed = 0;
void check(bool ok, const std::string& what) {
  if (!ok) {
    std::printf("FAILED: %s\n", what.c_str());
    failed++;
  }
}

using K = NavAction::Kind;
int64_t T = 1000;  // the test's clock, ms

std::vector<NavAction> taken;
/** Takes the actions so far into `taken` (appending) and returns how many of `kind` came. */
int count(Nav& nav, K kind) {
  for (auto& a : nav.take_actions()) taken.push_back(a);
  int n = 0;
  for (auto& a : taken)
    if (a.kind == kind) n++;
  return n;
}
const NavAction* last(Nav& nav, K kind) {
  count(nav, kind);
  for (auto it = taken.rbegin(); it != taken.rend(); ++it)
    if (it->kind == kind) return &*it;
  return nullptr;
}
void reset(Nav& nav) {
  nav.take_actions();
  taken.clear();
}
/** Time passes in 10 ms ticks, as the board's key task gives them. */
void wait(Nav& nav, int ms) {
  for (int i = 0; i < ms; i += 10) {
    T += 10;
    nav.tick(T);
  }
}
void tap(Nav& nav, int x, int y) {
  nav.down(x, y, T);
  wait(nav, 60);
  nav.up(x, y, T);
  wait(nav, 10);
}
/** A finger from (x0, y0) to (x1, y1) over `ms`, a sample every 10 ms; lifted unless `hold`. */
void drag(Nav& nav, int x0, int y0, int x1, int y1, int ms, bool lift = true) {
  nav.down(x0, y0, T);
  const int steps = std::max(1, ms / 10);
  for (int i = 1; i <= steps; i++) {
    T += 10;
    nav.move(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps, T);
    nav.tick(T);
  }
  if (lift) nav.up(x1, y1, T);
}
/** Settles any slide or glide. */
void settle(Nav& nav) { wait(nav, 10); for (int i = 0; i < 300 && nav.moving(T); i++) wait(nav, 10); }

/** The centre of the row `id` (the `nth` of them) on the page on show, in panel pixels (466 square: design units). */
bool centre(Nav& nav, NavRow::Id id, int& x, int& y, int nth = 0, int arg = -1) {
  const NavFrame f = nav.frame(T);
  const auto rows = nav_rows(f.page, f);
  for (const NavRow& r : rows) {
    if (r.id != id || (arg >= 0 && r.arg != arg)) continue;
    if (nth-- > 0) continue;
    x = 233;
    y = (int)std::lround(84 + r.y + r.h / 2 - f.scroll[(int)f.page]);
    return true;
  }
  return false;
}
void tap_row(Nav& nav, NavRow::Id id, int arg = -1) {
  int x = 0, y = 0;
  if (!centre(nav, id, x, y, 0, arg)) {
    check(false, "a row to tap is on the page");
    return;
  }
  tap(nav, x, y);
}

View online() {
  View v;
  v.stage = View::Stage::Online;
  v.bot = "Mira";
  v.computer = "Demo Mac";
  v.network = "Home network";
  return v;
}
}  // namespace

int main() {
  // ── Home: a still hold talks; a swipe never does ──
  {
    Nav nav(466, 466);
    nav.set_view(online(), false);
    reset(nav);
    nav.down(233, 300, T);
    wait(nav, 200);
    check(count(nav, K::BeginTalk) == 0, "not talk before 220 ms");
    nav.move(240, 305, T);  // within the slop
    wait(nav, 30);
    check(count(nav, K::BeginTalk) == 1, "a hold within 12 px is talk at 220 ms");
    nav.move(100, 300, T);  // now a swipe would be past the slop: talk holds, no slide
    wait(nav, 50);
    check(!nav.frame(T).sliding, "a hold that talks never becomes a swipe");
    nav.up(100, 300, T);
    check(count(nav, K::EndTalk) == 1, "lifting ends the talk");
    check(nav.page() == Page::Home, "still Home");
  }
  {
    Nav nav(466, 466);
    nav.set_view(online(), false);
    reset(nav);
    drag(nav, 380, 240, 120, 240, 300);  // a swipe left that takes longer than the hold delay
    check(count(nav, K::BeginTalk) == 0, "a swipe left past the slop never talks, however long it takes");
    check(nav.frame(T).sliding, "it slides");
    settle(nav);
    check(nav.page() == Page::Settings, "a swipe left from Home opens Settings");
  }
  {
    // A short, slow swipe snaps back.
    Nav nav(466, 466);
    nav.set_view(online(), false);
    reset(nav);
    nav.down(300, 240, T);
    for (int i = 1; i <= 10; i++) {
      T += 30;
      nav.move(300 - i * 5, 240, T);
      nav.tick(T);
    }
    const float p = nav.frame(T).progress;
    check(p > 0.08f && p < 0.15f, "the page follows the finger: " + std::to_string(p));
    T += 200;
    nav.up(250, 240, T);
    settle(nav);
    check(nav.page() == Page::Home && count(nav, K::BeginTalk) == 0, "a short slow swipe snaps back to Home, without talk");
  }
  {
    // A quick flick commits however short.
    Nav nav(466, 466);
    nav.set_view(online(), false);
    drag(nav, 300, 240, 240, 240, 60);
    settle(nav);
    check(nav.page() == Page::Settings, "a quick flick left opens Settings");
  }
  {
    // A vertical drag on Home: nothing (no talk, no slide).
    Nav nav(466, 466);
    nav.set_view(online(), false);
    reset(nav);
    drag(nav, 233, 300, 233, 150, 400);
    check(count(nav, K::BeginTalk) == 0 && nav.page() == Page::Home && !nav.frame(T).sliding, "a vertical drag on Home does nothing");
  }
  {
    // Speaking: a touch stops it at once and never talks; a request on show or offline: no talk.
    Nav nav(466, 466);
    nav.set_view(online(), true);
    reset(nav);
    nav.down(233, 300, T);
    check(count(nav, K::StopSpeaking) == 1, "a touch while speaking stops it at once");
    wait(nav, 400);
    nav.up(233, 300, T);
    check(count(nav, K::BeginTalk) == 0, "and that touch doesn't talk");
    View v = online();
    v.request.id = "r1", v.request.kind = "permission";
    nav.set_view(v, false);
    reset(nav);
    nav.down(233, 300, T);
    wait(nav, 400);
    nav.up(233, 300, T);
    check(count(nav, K::BeginTalk) == 0, "no talk from a touch while a request is on show");
    v = online();
    v.stage = View::Stage::Connecting;
    nav.set_view(v, false);
    nav.down(233, 300, T);
    wait(nav, 400);
    nav.up(233, 300, T);
    check(count(nav, K::BeginTalk) == 0, "no talk offline");
    drag(nav, 380, 240, 100, 240, 200);
    settle(nav);
    check(nav.page() == Page::Settings, "but Settings opens offline (Wi-Fi is there)");
  }

  // ── Settings: back to Home, pages pushed and popped ──
  {
    Nav nav(466, 466);
    nav.set_view(online(), false);
    nav.go(Page::Settings, T, false);
    drag(nav, 100, 300, 360, 300, 250);
    settle(nav);
    check(nav.page() == Page::Home, "a swipe right on Settings goes back to Home");

    nav.go(Page::Settings, T, false);
    reset(nav);
    tap_row(nav, NavRow::Id::Sound);
    check(nav.frame(T).sliding && nav.frame(T).to == Page::Sound && nav.frame(T).dir == 1, "a tap on Sound pushes its page from the right");
    wait(nav, 110);
    const float mid = nav.frame(T).progress;
    check(mid > 0.6f && mid < 0.97f, "eased out: past half way at half the time " + std::to_string(mid));
    settle(nav);
    check(nav.page() == Page::Sound, "Sound");

    // The microphone switch.
    reset(nav);
    tap_row(nav, NavRow::Id::Mic);
    const NavAction* a = last(nav, K::Settings);
    check(a && a->patch.has("mute") && a->patch["mute"].truthy(), "the switch mutes the microphone");
    check(nav.settings().mute, "and shows it at once");
    // Mic gain.
    tap_row(nav, NavRow::Id::Gain, 2);
    a = last(nav, K::Settings);
    check(a && a->patch["mic"].str() == "high", "mic gain High");

    // The volume slider: dragged right, it moves and never swipes back.
    int x = 0, y = 0;
    centre(nav, NavRow::Id::Volume, x, y);
    reset(nav);
    const int track_y = y + 20;  // the track, below the label
    drag(nav, 200, track_y, 380, track_y, 300, false);
    check(nav.page() == Page::Sound && !nav.frame(T).sliding, "dragging the slider right is not a swipe back");
    check(nav.frame(T).slider >= 0 && nav.settings().volume > 90, "the slider follows the finger: " + std::to_string(nav.settings().volume));
    check(count(nav, K::Volume) > 3 && count(nav, K::Tick) >= 2, "the volume changes as it moves, with a tick each 10");
    check(count(nav, K::Settings) == 0, "not kept until let go");
    nav.up(380, track_y, T);
    a = last(nav, K::Settings);
    check(a && a->patch.has("volume") && (int)a->patch["volume"].num() == nav.settings().volume, "kept on release");
    // A tap on the track sets it there.
    reset(nav);
    tap(nav, 233, track_y);
    a = last(nav, K::Settings);
    check(a && std::abs((int)a->patch["volume"].num() - 50) <= 2, "a tap at the track's middle is about 50: " + std::to_string(a ? (int)a->patch["volume"].num() : -1));

    // Swipe right elsewhere: back to Settings.
    drag(nav, 120, 140, 360, 140, 200);
    settle(nav);
    check(nav.page() == Page::Settings, "a swipe right on a page goes back to Settings");

    // The header's "< TITLE" goes back too.
    tap_row(nav, NavRow::Id::Display);
    settle(nav);
    check(nav.page() == Page::Display, "Display");
    nav.down(233, 50, T);
    check(nav.frame(T).back_pressed, "the header lights while pressed");
    wait(nav, 50);
    nav.up(233, 50, T);
    settle(nav);
    check(nav.page() == Page::Settings, "a tap on the header goes back");
  }

  // ── Display: the brightness slider, dim and off choices, scrolling ──
  {
    Nav nav(466, 466);
    nav.set_view(online(), false);
    nav.go(Page::Display, T, false);
    int x = 0, y = 0;
    centre(nav, NavRow::Id::Brightness, x, y);
    reset(nav);
    drag(nav, 233, y + 20, 92, y + 20, 200);
    check(count(nav, K::Brightness) > 2, "the panel's brightness follows the slider");
    const NavAction* a = last(nav, K::Settings);
    check(a && (int)a->patch["brightness"].num() == 10, "brightness bottoms out at 10%");
    tap_row(nav, NavRow::Id::DimAfter, 120);
    a = last(nav, K::Settings);
    check(a && (int)a->patch["dimAfter"].num() == 120, "dim after 2 min");
    // "Screen off" is further down: scroll to it.
    nav.set_scroll(10000);
    const float bottom = nav.frame(T).scroll[(int)Page::Display];
    check(bottom > 200, "the page scrolls: " + std::to_string(bottom));
    tap_row(nav, NavRow::Id::OffAfter, 600);
    a = last(nav, K::Settings);
    check(a && (int)a->patch["offAfter"].num() == 600, "screen off after 10 min");
    // A held setting isn't undone by the computer's older copy.
    View stale = online();
    stale.settings.off_after = 300;
    nav.set_view(stale, false);
    check(nav.settings().off_after == 600, "a change holds against an older copy for a moment");
    wait(nav, 3000);
    check(nav.settings().off_after == 300, "then the computer's copy wins");
  }

  // ── Scrolling: a tap that turns into a scroll does nothing; a flick glides and stays in bounds ──
  {
    Nav nav(466, 466);
    nav.set_view(online(), false);
    nav.go(Page::Settings, T, false);
    int x = 0, y = 0;
    centre(nav, NavRow::Id::Status, x, y);
    reset(nav);
    nav.down(x, y, T);
    check(nav.frame(T).pressed >= 0, "a card lights at once when pressed");
    T += 20;
    nav.move(x, y - 8, T);
    check(nav.frame(T).pressed >= 0, "within the slop it stays pressed");
    T += 20;
    nav.move(x, y - 40, T);
    check(nav.frame(T).pressed < 0, "past the slop the press is cancelled");
    T += 20;
    nav.up(x, y - 40, T);
    settle(nav);
    check(nav.page() == Page::Settings && taken.empty() && nav.take_actions().empty(), "a scroll is never a tap");

    // A flick up: the list glides on after the finger and stops inside its bounds.
    nav.set_scroll(0);
    drag(nav, 233, 380, 233, 300, 40);  // fast: 2 px/ms
    const float at_release = nav.frame(T).scroll[(int)Page::Settings];
    wait(nav, 100);
    const float later = nav.frame(T).scroll[(int)Page::Settings];
    check(nav.moving(T) && later > at_release + 20, "momentum: " + std::to_string(at_release) + " then " + std::to_string(later));
    settle(nav);
    const float rest = nav.frame(T).scroll[(int)Page::Settings];
    nav.set_scroll(10000);
    const float top = nav.frame(T).scroll[(int)Page::Settings];
    check(rest > at_release && rest >= 0 && rest <= top + 0.01f, "it settles within the list: " + std::to_string(rest) + " of " + std::to_string(top));
    // Pulled past the end it gives a little, then springs back.
    nav.set_scroll(top);
    drag(nav, 233, 300, 233, 100, 600, false);
    const float pulled = nav.frame(T).scroll[(int)Page::Settings];
    check(pulled > top && pulled < top + 110, "rubber band past the end: " + std::to_string(pulled - top));
    T += 200;  // held still, then let go
    nav.up(233, 100, T);
    settle(nav);
    check(std::fabs(nav.frame(T).scroll[(int)Page::Settings] - top) < 0.5f, "springs back to the end");
    // A touch during a glide catches it and isn't a tap.
    nav.set_scroll(0);
    drag(nav, 233, 380, 233, 320, 30);
    wait(nav, 40);
    centre(nav, NavRow::Id::Sound, x, y);
    reset(nav);
    tap(nav, x, y);
    check(nav.page() == Page::Settings && !nav.frame(T).sliding, "a touch that stops a glide doesn't open a card");
  }

  // ── Power: sleep, restart's second tap, power off ──
  {
    Nav nav(466, 466);
    nav.set_view(online(), false);
    nav.go(Page::Power, T, false);
    reset(nav);
    tap_row(nav, NavRow::Id::Restart);
    check(count(nav, K::Restart) == 0 && nav.frame(T).restart_armed, "one tap on Restart asks for another");
    {
      const NavFrame f = nav.frame(T);
      bool asks = false;
      for (const NavRow& r : nav_rows(Page::Power, f)) asks = asks || r.label == "Tap again to restart";
      check(asks, "it says \"Tap again to restart\"");
    }
    wait(nav, 3100);
    check(!nav.frame(T).restart_armed, "after 3 s it forgets");
    tap_row(nav, NavRow::Id::Restart);
    check(count(nav, K::Restart) == 0, "a tap after that asks again");
    wait(nav, 1000);
    tap_row(nav, NavRow::Id::Restart);
    check(count(nav, K::Restart) == 1, "two taps within 3 s restart");
    tap_row(nav, NavRow::Id::Sleep);
    check(count(nav, K::Sleep) == 1, "Sleep now");
    tap_row(nav, NavRow::Id::ShutDown);
    check(count(nav, K::PowerOff) == 1, "Power off opens the slider");
  }

  // ── Wi-Fi: saved networks, Add, and the keyboard's touches ──
  {
    Nav nav(466, 466);
    nav.set_view(online(), false);
    NavModel m;
    m.networks = {"Home network", "Cafe", "Office"};
    m.network_current = "Home network";
    nav.set_model(m);
    nav.go(Page::Wifi, T, false);
    check(count(nav, K::WifiScan) == 1, "entering Wi-Fi automatically starts a scan");
    reset(nav);
    tap_row(nav, NavRow::Id::Network, 1);
    const NavAction* a = last(nav, K::WifiJoin);
    check(a && a->text == "Cafe", "a saved network is tried");
    tap_row(nav, NavRow::Id::WifiScan);
    check(count(nav, K::WifiScan) == 1, "Scan for networks requests a scan");
    tap_row(nav, NavRow::Id::AddNetwork);
    check(count(nav, K::WifiAdd) == 1, "Add network opens the keyboard");
    nav.set_keyboard(true, T);
    drag(nav, 100, 300, 380, 300, 200);
    settle(nav);
    check(nav.page() == Page::Wifi, "no swipe back while the keyboard is open");
    wait(nav, Nav::kIdleMs + 1000);
    check(nav.page() == Page::Wifi, "no idle return while typing");
    nav.set_keyboard(false, T);
    const auto rows = nav_rows(Page::Wifi, nav.frame(T));
    check(rows.size() == 5 && rows[0].value == "Connected" && rows[1].value.empty() && rows[3].id == NavRow::Id::WifiScan, "saved networks plus scan and add");

    // Nearby scanned networks deduplicate saved ones and pick open vs secured.
    m.wifi_scan_gen = 1;
    m.scanned_networks = {{"Home", -45, false}, {"GuestOpen", -58, true}, {"Office5G", -62, false}};
    nav.set_model(m);
    reset(nav);
    tap_row(nav, NavRow::Id::NearbyNetwork, 1);  // GuestOpen (index 1 in scanned_networks)
    const NavAction* pick_open = last(nav, K::WifiPick);
    check(pick_open && pick_open->text == "GuestOpen" && pick_open->value == 1, "tapping open nearby network sets value=1");
    reset(nav);
    tap_row(nav, NavRow::Id::NearbyNetwork, 2);  // Office5G
    const NavAction* pick_sec = last(nav, K::WifiPick);
    check(pick_sec && pick_sec->text == "Office5G" && pick_sec->value == 0, "tapping secured nearby network sets value=0");
  }

  // ── Keys, idle, New chat ──
  {
    Nav nav(466, 466);
    nav.set_view(online(), false);
    nav.yellow(T);
    settle(nav);
    check(nav.page() == Page::Settings, "yellow: Home to Settings");
    tap_row(nav, NavRow::Id::Battery);
    settle(nav);
    nav.yellow(T);
    settle(nav);
    check(nav.page() == Page::Settings, "yellow: a page back to Settings");
    nav.yellow(T);
    settle(nav);
    check(nav.page() == Page::Home, "yellow: Settings back to Home");

    nav.go(Page::Sound, T, false);
    wait(nav, Nav::kIdleMs - 1000);
    check(nav.page() == Page::Sound, "not before 30 s");
    wait(nav, 1500);
    settle(nav);
    check(nav.page() == Page::Home, "30 s untouched: back to Home");

    nav.go(Page::Settings, T, false);
    reset(nav);
    tap_row(nav, NavRow::Id::NewChat);
    check(count(nav, K::NewChat) == 1, "New chat");
    settle(nav);
    check(nav.page() == Page::Home, "and back to Home");

    nav.go(Page::Status, T, false);
    nav.home_now();
    check(nav.page() == Page::Home && !nav.frame(T).sliding, "the talk key: Home at once");
  }

  // ── What the rows say ──
  {
    NavFrame f;
    f.stage = View::Stage::Online;
    f.settings.volume = 60, f.settings.brightness = 80;
    f.model.battery = BatteryGauge{true, true, 84, true};
    f.network = "Home network";
    const auto rows = nav_rows(Page::Settings, f);
    check(rows.size() == 7, "seven rows in Settings");
    check(rows[1].value == "60%" && rows[2].value == "80%" && rows[3].value == "Home network", "Sound, Display, Wi-Fi values");
    check(rows[4].value == "84%" && rows[4].bolt, "Battery: 84% with a bolt while charging");
    check(rows[5].value == "Online", "Status: Online");
    f.settings.volume = 0;
    f.model.battery = BatteryGauge{true, false, 0, false};
    const auto again = nav_rows(Page::Settings, f);
    check(again[1].value == "Muted" && again[4].value == "\xE2\x80\x94", "Muted, and a dash with no reading");
    // The bottom card scrolls into the middle: a quarter of the screen under it.
    const float h = nav_content_height(rows);
    check(h > 7 * 58 + 6 * 10 + 100, "bottom padding under the last card");
  }

  if (failed) return 1;
  std::printf("nav checks ok\n");
  return 0;
}
