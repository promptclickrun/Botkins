// The M5Stack StopWatch (SKU C152): ESP32-S3R8 (16 MB flash, 8 MB octal PSRAM), a round 1.75"
// 466x466 CO5300 AMOLED with a CST820 touch controller, one ES8311 for the speaker and the
// microphone, an M5PM1 power manager and an M5IOE1 I/O expander, a blue, a yellow and a red key.
//
// Controls:
// - The menus are the core's (botkins/nav.hpp): Home and Settings side by side. On Home a touch held
//   still (within 12 px) for 220 ms talks until it lifts; moved past 12 px first, it is a swipe, and a
//   swipe left slides Settings in under the finger. Settings is a scrolling column of cards (New chat,
//   Sound, Display, Wi-Fi, Battery, Status, Power); a card's page slides in from the right, and a swipe
//   right or the "< TITLE" header slides back. Untouched for 30 s off Home, the menus go back Home.
// - Blue key (top right): push-to-talk; a press while speaking stops it. From a menu: Home, then talk.
// - Yellow key (top left): approves an on-screen permission request on Home (short press approves,
//   hold >= 800 ms denies); otherwise Home -> Settings, a page -> Settings, Settings -> Home.
// - Red power button:
//   * Single press: toggles sleep mode (AMOLED off, M5PM1 green status LED off).
//   * Hold (~800 ms): opens the "Slide to power off" screen; dragging the slider to the right
//     powers the board off via M5PM1 (holding/pressing the red button boots it back up).
// - Settings > Wi-Fi lists the saved networks; "Add network" opens the touchscreen keyboard.
//
// Frames: a page is drawn whole into the PSRAM frame and sent in 8-row bands. While anything moves
// (a finger, a slide, a list gliding) frames come every 16 ms or as fast as the panel takes them; a
// slide's two pages are drawn once into PSRAM surfaces and each frame is copied from them; a slider
// redraws and sends only its card. A reply streaming in on Home redraws at most every 150 ms.
//
// Battery: the key task reads the M5PM1 every 5 s (battery.hpp). A reading never lights or wakes the
// screen; it redraws only a page that shows it.
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <mutex>
#include <set>
#include <string>

#include "audio.hpp"
#include "battery.hpp"
#include "botkins/nav.hpp"
#include "wifi_menu.hpp"
#include "display.hpp"
#include "esp_app_desc.h"
#include "esp_system.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "gadget_port/board.hpp"
#include "screen.hpp"
#include "stopwatch_power.hpp"
#include "touch.hpp"

namespace board {
namespace {
const char* TAG = "stopwatch";
constexpr int kSda = 47, kScl = 48;
constexpr int kBlue = 1, kYellow = 2;
constexpr int kPollMs = 10, kDebouncePolls = 3;  // the Hermes firmware's key debounce: 3 polls of ~10 ms
constexpr int kRedEvery = 10;                     // the red key is read every 10th poll: 100 ms
constexpr int kBatteryEvery = 500;                // the battery every 500th: 5 s (off the red key's polls)
constexpr int64_t kShortestTalkMs = 300, kDenyHoldMs = 800;
// A reply streaming in on Home changes the view many times a second: it is redrawn at most this often.
// A finger, a slide or a glide is never held back by it.
constexpr int kRedrawMs = 150;
constexpr int kMotionMs = 16;                // while something moves: the next frame this soon (or as fast as the panel takes them)
constexpr int kSliderRedrawMs = 25;
constexpr int64_t kPowerOffCloseMs = 15000;  // the power-off slider closes after this long without a touch

// Power-off slider geometry (466x466 screen coordinates, matching screen.cpp).
constexpr float kSliderMinCx = 101.0f, kSliderMaxCx = 365.0f, kSliderCy = 233.0f;
constexpr float kSliderHitR = 56.0f;
constexpr float kCancelCx = 233.0f, kCancelCy = 352.0f, kCancelHitR = 52.0f;
constexpr int kSliderConfirmPermille = 820;

i2c_master_bus_handle_t g_bus = nullptr;
stopwatch::Power g_power;
stopwatch::Display g_display;
stopwatch::Audio g_audio;
stopwatch::Touch g_touch;
stopwatch::Screen g_screen;
stopwatch::WifiMenu g_wifi;
bool g_power_ok = false, g_display_ok = false, g_audio_ok = false, g_touch_ok = false;
botkins::Gadget* g_gadget = nullptr;
// The menus: touches and keys on the key task, frames on the draw task. Held only for a call or a copy.
botkins::Nav* g_nav = nullptr;
std::mutex g_nav_lock;
TaskHandle_t g_draw_task = nullptr;
// Held while the frame is drawn, and while the console copies it out.
SemaphoreHandle_t g_frame_lock = nullptr;
std::string g_kind = "boot";  // what the frame shows (under g_frame_lock)
// The last frame was a slide or a scroll sent from the surfaces (under g_frame_lock): the frame holds only
// its own rows (the title, the dots); the rest are put together as they are sent.
botkins::NavRenderer::Result g_slide;

/** Row y of a deferred frame: the frame's own rows, or the surfaces'. */
void deferred_row(const botkins::NavRenderer::Result& r, const uint16_t* frame, int y, uint16_t* out) {
  constexpr int W = stopwatch::Display::kWidth;
  const bool own = (y >= r.y0 && y < r.y1) || (y >= r.y2 && y < r.y3);
  if (own) memcpy(out, frame + (size_t)y * W, W * 2);
  else if (r.kind == botkins::NavRenderer::Result::Kind::Scroll) botkins::NavRenderer::scroll_row(out, r, y, W);
  else botkins::NavRenderer::slide_row(out, r.from + (size_t)y * W, r.to + (size_t)y * W, W, r.shift, r.dir);
}

int64_t now_ms() { return esp_timer_get_time() / 1000; }

// ── What the person did lately ──────────────────────────────────────────────────────────────────
std::atomic<int64_t> g_activity_at{0};     // a key or a touch: the screen lights up
std::atomic<bool> g_manual_sleep{false};   // single-pressed power button: stay dark until woken
std::atomic<bool> g_power_off_open{false}; // the slide-to-power-off overlay is on show
std::atomic<int64_t> g_power_off_at{0};
std::atomic<int> g_slider_permille{0};     // 0..1000
std::atomic<bool> g_powering_off{false};

// ── The battery ─────────────────────────────────────────────────────────────────────────────────
// The gauge (battery::pack), written by the key task, read by the draw task. 0: no gauge (no PM1).
std::atomic<uint32_t> g_battery{0};
// The last raw reading, for the console's `battery` line and the Battery page.
std::atomic<bool> g_battery_read_ok{false};
std::atomic<uint32_t> g_battery_cell_mv{0}, g_battery_vin_mv{0}, g_battery_pins{0};
std::atomic<int64_t> g_battery_at{0};

// ── A finger from the console (`touch`, `drag`): read by the key task in place of the panel's ──
std::atomic<bool> g_sim_active{false}, g_sim_down{false};
std::atomic<int> g_sim_x{0}, g_sim_y{0};

// ── Frame timings, for the log and the console's `perf` ─────────────────────────────────────────
struct Timing {
  uint32_t count = 0;
  int64_t draw_us = 0, flush_us = 0, max_us = 0;
  void add(int64_t draw, int64_t flush) {
    count++, draw_us += draw, flush_us += flush;
    if (draw + flush > max_us) max_us = draw + flush;
  }
};
enum TimingKind { kTimeHome, kTimePage, kTimeScrollFirst, kTimeScroll, kTimeBand, kTimeSlideFirst, kTimeSlide, kTimings };
const char* const kTimingNames[kTimings] = {"home", "page", "scrollFirst", "scroll", "band", "slideFirst", "slide"};
Timing g_timing[kTimings];  // the draw task's; copied under g_frame_lock
struct Burst {               // frames while something moved: how many, over how long
  int64_t started = 0, last = 0;
  uint32_t frames = 0;
  const char* what = "";
};
float g_last_fps = 0;
std::string g_last_burst;

enum class Light { Bright, Dim, Dark };
const char* const kLightNames[] = {"bright", "dim", "dark"};
std::atomic<int> g_light{(int)Light::Bright};  // the draw task's; read by the touch path

void wake_draw() {
  if (g_draw_task) xTaskNotifyGive(g_draw_task);
}
void activity() {
  g_manual_sleep = false;
  g_activity_at = now_ms();
  wake_draw();
}
/** The menus back to Home at once (the talk key, sleep, the screen dimming). */
void nav_home(const char* why) {
  if (!g_nav) return;
  bool moved;
  {
    std::lock_guard<std::mutex> lock(g_nav_lock);
    moved = g_nav->page() != botkins::Page::Home;
    g_nav->home_now();
  }
  if (moved) ESP_LOGI(TAG, "menus: home (%s)", why);
  wake_draw();
}
void set_power_off(bool open, const char* why) {
  if (open) {
    g_slider_permille = 0;
    g_powering_off = false;
  }
  if (g_power_off_open.exchange(open) == open) return;
  g_power_off_at = now_ms();
  ESP_LOGI(TAG, "power-off screen %s (%s)", open ? "open" : "closed", why);
  wake_draw();
}

// ── The settings, applied ───────────────────────────────────────────────────────────────────────
int mic_db(const std::string& mic) { return mic == "low" ? 18 : mic == "high" ? 30 : 24; }  // the ES8311's 6 dB steps

/** What the settings ask of the panel's brightness in each light. Dimmed: a fifth of it, at least 1. */
uint8_t panel_percent(const botkins::View::Settings& s, Light light) {
  const int bright = s.brightness < 1 ? 1 : s.brightness > 100 ? 100 : s.brightness;
  if (light == Light::Dark) return 0;
  return (uint8_t)(light == Light::Bright ? bright : (bright / 5 > 1 ? bright / 5 : 1));
}

// ── The screen, and how bright it is ────────────────────────────────────────────────────────────
Light g_shown_light = Light::Bright;  // the draw task's own
uint8_t g_panel_percent = 100;        // what the panel was last told (kInit leaves it at 0xFF)

/** The draw task's only way to change the panel's light, with one log line for each change. */
void set_light(Light next, const botkins::View::Settings& s, const char* why) {
  const uint8_t percent = panel_percent(s, next);
  if (next == g_shown_light && (next == Light::Dark || percent == g_panel_percent)) return;
  bool ok = true;
  if (next == Light::Dark) {
    ok = g_display.brightness(0) && g_display.output(false);
    if (g_power_ok) {
      g_power.set_amplifier(false);
      g_power.set_status_led(false);
    }
  } else {
    if (g_shown_light == Light::Dark) ok = g_display.output(true);
    ok = g_display.brightness(percent) && ok;
  }
  g_panel_percent = percent;
  if (next != g_shown_light)
    ESP_LOGI(TAG, "screen %s -> %s at %u%% (%s)%s", kLightNames[(int)g_shown_light], kLightNames[(int)next], (unsigned)percent, why, ok ? "" : ", panel command failed");
  else
    ESP_LOGI(TAG, "screen brightness %u%% (%s)%s", (unsigned)percent, why, ok ? "" : ", panel command failed");
  g_shown_light = next;
  g_light = (int)next;
}

bool idle(const botkins::View& view) {
  return view.stage == botkins::View::Stage::Online && !view.listening && !view.sending && !view.speaking && view.phase == "idle" && view.request.id.empty();
}

/** What the screen shows is the same (the revision goes up for changes that show nothing new). */
bool same(const botkins::View& a, const botkins::View& b) {
  const auto& s = a.settings;
  const auto& t = b.settings;
  return a.stage == b.stage && a.name == b.name && a.computer == b.computer && a.bot == b.bot && a.phase == b.phase && a.doing == b.doing && a.text == b.text &&
         a.heard == b.heard && a.notice == b.notice && a.listening == b.listening && a.sending == b.sending && a.speaking == b.speaking &&
         a.can_hear == b.can_hear && a.can_speak == b.can_speak && a.request.id == b.request.id && a.request.kind == b.request.kind &&
         a.request.title == b.request.title && a.request.preview == b.request.preview && a.request.choices == b.request.choices &&
         a.request.remember == b.request.remember && a.steps == b.steps && a.look == b.look && a.faces == b.faces && a.network == b.network &&
         s.volume == t.volume && s.mute == t.mute && s.brightness == t.brightness;
}

/** What only the board knows, for the menus' pages. Saved networks refresh every 2 s; scan state every 250 ms. */
botkins::NavModel nav_model(int64_t now) {
  static botkins::NavModel model;
  static int64_t networks_at = -100000;
  static int64_t scan_at = -100000;
  static bool first = true;
  if (first) {
    first = false;
    model.board = "M5Stack StopWatch";
    model.firmware = esp_app_get_description()->version;
  }
  model.battery = stopwatch::battery::unpack(g_battery.load());
  model.battery_read = g_battery_read_ok.load();
  model.cell_mv = (int)g_battery_cell_mv.load();
  model.vin_mv = (int)g_battery_vin_mv.load();
  if (now - networks_at >= 2000) {
    networks_at = now;
    model.networks = g_gadget->saved_networks(&model.network_current);
  }
  if (now - scan_at >= 250) {
    scan_at = now;
    model.wifi_scanning = g_gadget->scanning_networks();
    uint32_t gen = 0;
    auto found = g_gadget->scanned_networks(&gen);
    if (gen != model.wifi_scan_gen) {
      model.wifi_scan_gen = gen;
      model.scanned_networks = std::move(found);
    }
  }
  return model;
}

/** A name for what is on screen, for the log's timings and the console's frame. */
std::string kind_of(const botkins::View& view, stopwatch::Screen::Mode mode, const botkins::NavFrame& nav) {
  using Mode = stopwatch::Screen::Mode;
  if (mode == Mode::PowerOff) return g_powering_off.load() ? "powering-off" : "power-off";
  if (mode == Mode::Wifi) return "wifi-keyboard";
  if (mode == Mode::Dimmed) return "dimmed";
  if (nav.sliding) return std::string("slide-") + botkins::page_name(nav.page) + "-" + botkins::page_name(nav.to);
  if (nav.page != botkins::Page::Home) return botkins::page_name(nav.page);
  static const char* const stages[] = {"setup", "joining", "no-network", "connecting", "online", "removed"};
  if (view.stage != botkins::View::Stage::Online) return stages[(int)view.stage];
  const std::string pose = botkins::pose_for(view);
  if (pose != "ready") return pose;
  return pose + (view.settings.mute ? "-muted" : "") + (view.notice.empty() ? "" : "-notice");
}

/** Applies what changed in the settings to the codec, with one log line for each. The panel follows in set_light. */
void apply_settings(const botkins::View::Settings& s, botkins::View::Settings& applied, bool first) {
  if (first || s.volume != applied.volume) {
    g_audio.set_volume(s.volume);
    ESP_LOGI(TAG, "volume %d%s", s.volume, s.volume == 0 ? " (silent)" : "");
  }
  if (first || s.mic != applied.mic) {
    g_audio.set_mic_gain(mic_db(s.mic));
    ESP_LOGI(TAG, "microphone %s: %d dB", s.mic.c_str(), mic_db(s.mic));
  }
  if (first || s.mute != applied.mute) ESP_LOGI(TAG, "microphone %s", s.mute ? "muted" : "on");
  if (first || s.brightness != applied.brightness) ESP_LOGI(TAG, "brightness %d%%", s.brightness);
  if (first || s.dim_after != applied.dim_after || s.off_after != applied.off_after) {
    const std::string dim = s.dim_after > 0 ? std::to_string(s.dim_after) + " s" : "never";
    const std::string off = s.off_after > 0 ? std::to_string(s.off_after) + " s" : "never";
    ESP_LOGI(TAG, "screen dims after %s, goes dark after %s", dim.c_str(), off.c_str());
  }
  applied = s;
}

void draw_task(void*) {
  using Mode = stopwatch::Screen::Mode;
  botkins::View shown;
  botkins::View::Settings applied;
  Mode shown_mode = Mode::Nav;
  int shown_slider = -1;
  bool shown_powering_off = false;
  stopwatch::WifiMenu::Shown shown_wifi;
  uint32_t shown_nav = 0, shown_nav_slider = 0, shown_motion = 0;
  bool shown_moving = false;
  float shown_progress = -1;
  bool drawn = false, settings_seen = false;
  int64_t active_at = now_ms(), activity_seen = 0, view_drawn_at = 0;
  std::string request_seen;
  std::set<std::string> timed;
  std::set<std::string> timed_again;
  Burst burst;
  int wait_ms = 1000;
  for (;;) {
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(wait_ms));
    wait_ms = 1000;
    // The copies below (the view, the menus' frame and model) in PSRAM, not internal RAM. A draw's own
    // scope ends it (Screen), so it covers these copies only.
    stopwatch::Screen::PsramScope psram;
    const botkins::View view = g_gadget->view();
    const int64_t now = now_ms();
    // The menus: what the view and the board say, then a copy of the frame to draw.
    botkins::NavFrame nav;
    bool nav_touching;
    {
      const botkins::NavModel model = nav_model(now);
      std::lock_guard<std::mutex> lock(g_nav_lock);
      g_nav->set_view(view, view.speaking || g_audio.playing());
      g_nav->set_model(model);
      // A new request comes to Home, where the yellow key answers it.
      if (!view.request.id.empty() && view.request.id != request_seen && g_nav->page() != botkins::Page::Home) g_nav->go(botkins::Page::Home, now, true);
      nav = g_nav->frame(now);
      nav_touching = g_nav->touching();
    }
    request_seen = view.request.id;
    // The settings as the menus have them: a brightness slider's value lights the panel as it moves.
    botkins::View::Settings s = view.settings;
    s.brightness = nav.settings.brightness;
    apply_settings(view.settings, applied, !settings_seen);
    settings_seen = true;
    const int64_t act = g_activity_at;
    if (act != activity_seen) {
      activity_seen = act;
      active_at = now;
    }
    const bool changed = !drawn || !same(view, shown);
    if (!g_manual_sleep.load() && (changed || !idle(view))) active_at = now;
    // The Wi-Fi keyboard (or a trial's result) over the menus' Wi-Fi page: no dimming while typing.
    const auto wifi = g_wifi.shown(*g_gadget);
    const bool wifi_open = wifi.page != stopwatch::WifiMenu::Page::Closed;
    if (wifi_open || nav_touching) active_at = now;

    // The power-off slider closes by itself if untouched (unless already powering off).
    if (g_power_off_open && !g_powering_off.load()) {
      const int64_t left = kPowerOffCloseMs - (now - g_power_off_at);
      if (left <= 0) set_power_off(false, "15 s without a touch");
      else if (left < wait_ms) wait_ms = (int)left;
    }

    const int64_t quiet = now - active_at;
    Light want = Light::Bright;
    const char* why = "activity";
    if (g_manual_sleep.load()) {
      want = Light::Dark;
      why = "sleep";
    } else if (s.off_after > 0 && quiet >= (int64_t)s.off_after * 1000 && !g_power_off_open) {
      want = Light::Dark;
      why = "offAfter";
    } else if (s.dim_after > 0 && quiet >= (int64_t)s.dim_after * 1000 && !g_power_off_open) {
      want = Light::Dim;
      why = "dimAfter";
    }
    if (want != Light::Bright && nav.page != botkins::Page::Home) {
      nav_home("the screen dims");
      std::lock_guard<std::mutex> lock(g_nav_lock);
      nav = g_nav->frame(now);
    }
    if (want == Light::Dark) set_power_off(false, "sleep");

    const Mode mode = wifi_open && want != Light::Dark ? Mode::Wifi
                      : g_power_off_open                ? Mode::PowerOff
                      : want == Light::Dim              ? Mode::Dimmed
                                                        : Mode::Nav;
    const bool wifi_changed = mode == Mode::Wifi && wifi != shown_wifi;
    if (mode == Mode::Wifi && wait_ms > 250) wait_ms = 250;
    const int slider = g_slider_permille.load();
    const bool powering_off = g_powering_off.load();
    const bool overlay_changed = mode == Mode::PowerOff && (slider != shown_slider || powering_off != shown_powering_off);
    // The menus: a change of theirs, or motion, is drawn now. A change of the view shows only on Home
    // (or a slide from it) and, while a reply streams in, at most every 150 ms.
    const bool home_shown = nav.page == botkins::Page::Home || (nav.sliding && nav.to == botkins::Page::Home);
    const bool nav_changed = mode == Mode::Nav && (nav.revision != shown_nav || nav.slider_revision != shown_nav_slider || nav.motion != shown_motion || nav.moving || shown_moving ||
                                                   (nav.sliding && nav.progress != shown_progress));
    bool view_due = mode == Mode::Nav ? changed && home_shown : changed;
    if (view_due && mode == Mode::Nav && drawn && shown_mode == Mode::Nav && !nav_changed && now - view_drawn_at < kRedrawMs) {
      view_due = false;
      wait_ms = std::min<int>(wait_ms, (int)(kRedrawMs - (now - view_drawn_at)));
    }

    if (want != Light::Dark && (view_due || nav_changed || mode != shown_mode || overlay_changed || wifi_changed || !drawn)) {
      const std::string kind = mode == Mode::Nav ? kind_of(view, mode, nav) : kind_of(view, mode, nav);
      const size_t faces_before = g_screen.face_memory();
      xSemaphoreTake(g_frame_lock, portMAX_DELAY);
      const int64_t t0 = esp_timer_get_time();
      botkins::NavRenderer::Result result;
      if (mode == Mode::Nav) {
        result = g_screen.draw_nav(view, nav);
      } else {
        g_screen.set_wifi(wifi);
        g_screen.draw(view, mode, slider / 1000.0f, powering_off);
      }
      const int64_t t1 = esp_timer_get_time();
      g_kind = kind;
      xSemaphoreGive(g_frame_lock);
      xSemaphoreTake(g_frame_lock, portMAX_DELAY);
      g_slide = result.deferred ? result : botkins::NavRenderer::Result();
      xSemaphoreGive(g_frame_lock);
      if (result.deferred) {
        // A slide or a scroll: each row from the surfaces straight into the DMA band, the title's and dots' from the frame.
        const uint16_t* frame = g_display.frame();
        g_display.flush_from([&](int y, uint16_t* out) { deferred_row(result, frame, y, out); });
        if (result.pages_drawn && result.kind == botkins::NavRenderer::Result::Kind::Composite) {
          std::lock_guard<std::mutex> lock(g_nav_lock);
          g_nav->slide_shown(now_ms());
        }
      } else if (result.kind == botkins::NavRenderer::Result::Kind::Band) {
        g_display.flush_rows(result.y0, result.y1);
      } else {
        g_display.flush();
      }
      const int64_t t2 = esp_timer_get_time();
      // Timings: by kind of frame; a burst of motion is logged once it ends, with its rate.
      if (mode == Mode::Nav) {
        using K = botkins::NavRenderer::Result::Kind;
        TimingKind tk = result.kind == K::Composite ? (result.pages_drawn ? kTimeSlideFirst : kTimeSlide)
                        : result.kind == K::Band    ? kTimeBand
                        : result.kind == K::Scroll  ? (result.pages_drawn ? kTimeScrollFirst : kTimeScroll)
                        : nav.page == botkins::Page::Home ? kTimeHome
                                                          : kTimePage;
        xSemaphoreTake(g_frame_lock, portMAX_DELAY);
        g_timing[tk].add(t1 - t0, t2 - t1);
        xSemaphoreGive(g_frame_lock);
        const bool motion = nav.sliding || nav.moving || nav_touching;
        if (motion) {
          if (!burst.frames) burst.started = t0 / 1000, burst.what = "scroll";
          // Named by what moved: a slide over a slider over a scroll.
          if (result.kind == K::Composite) burst.what = "slide";
          else if (result.kind == K::Band && strcmp(burst.what, "slide") != 0) burst.what = "slider";
          burst.frames++;
          burst.last = t2 / 1000;
        }
      }
      const size_t faces_after = g_screen.face_memory();
      const bool first = timed.insert(kind).second;
      if (first || timed_again.insert(kind).second || faces_after != faces_before) {
        ESP_LOGI(TAG, "screen %s: draw %lld ms (%s%s), flush %lld ms; faces %u KB; draw stack left %u bytes", kind.c_str(), (long long)((t1 - t0) / 1000),
                 first ? "first" : "again", faces_after != faces_before ? ", faces drawn" : "", (long long)((t2 - t1) / 1000), (unsigned)(faces_after / 1024),
                 (unsigned)uxTaskGetStackHighWaterMark(nullptr));
      }
      if (view_due || !drawn) view_drawn_at = now;
      shown = view;
      shown_mode = mode;
      shown_slider = slider;
      shown_powering_off = powering_off;
      shown_wifi = wifi;
      shown_nav = nav.revision, shown_nav_slider = nav.slider_revision, shown_motion = nav.motion, shown_moving = nav.moving;
      shown_progress = nav.sliding ? nav.progress : -1;
      drawn = true;
      set_light(want, s, changed ? "the view changed" : why);
      if (mode == Mode::PowerOff) wait_ms = kSliderRedrawMs;
      else if (mode == Mode::Wifi) wait_ms = g_wifi.active_input() ? 50 : 250;
      else if (nav.moving || nav.sliding || nav_touching) wait_ms = kMotionMs;
      else if (nav.page == botkins::Page::Wifi && nav.model.wifi_scanning) wait_ms = 250;
      else if (wait_ms > kRedrawMs && changed) wait_ms = kRedrawMs;  // a reply streaming in: look again soon
      continue;
    }
    // Motion over: one line for the burst, with its frame rate.
    if (burst.frames > 1 && !nav.moving && !nav.sliding && !nav_touching) {
      const int64_t ms = std::max<int64_t>(1, burst.last - burst.started);
      g_last_fps = burst.frames * 1000.0f / (float)ms;
      char line[160];
      snprintf(line, sizeof line, "%s: %u frames in %lld ms (%.1f fps)", burst.what, (unsigned)burst.frames, (long long)ms, g_last_fps);
      g_last_burst = line;
      ESP_LOGI(TAG, "frames %s", line);
      burst = Burst();
    } else if (!nav.moving && !nav.sliding && !nav_touching) {
      burst = Burst();
    }
    set_light(want, s, want == Light::Bright ? "brightness" : why);
    if (drawn && want != Light::Dark && mode == Mode::Nav && nav.page == botkins::Page::Home && !nav.sliding && idle(view) && !nav_touching &&
        ulTaskNotifyValueClear(nullptr, 0) == 0) {
      xSemaphoreTake(g_frame_lock, portMAX_DELAY);
      const int64_t t0 = esp_timer_get_time();
      const bool did = g_screen.warm(shown);
      const int64_t ms = (esp_timer_get_time() - t0) / 1000;
      xSemaphoreGive(g_frame_lock);
      if (did) {
        if (ms > 300) ESP_LOGI(TAG, "a face drawn ahead in %lld ms; faces %u KB", (long long)ms, (unsigned)(g_screen.face_memory() / 1024));
        wait_ms = 50;
      }
    }
  }
}

/** One battery reading into the gauge. Logs and redraws (a page that shows it) when the gauge changes. */
void sample_battery(stopwatch::battery::Meter& meter) {
  stopwatch::battery::Sample sample;
  const bool ok = g_power.read_battery(sample);
  const botkins::BatteryGauge gauge = ok ? meter.update(sample) : meter.failed();
  const bool raw_changed = ok != g_battery_read_ok.load() || (ok && (sample.cell_mv != g_battery_cell_mv.load() || sample.vin_mv != g_battery_vin_mv.load()));
  g_battery_read_ok = ok;
  if (ok) {
    g_battery_cell_mv = sample.cell_mv;
    g_battery_vin_mv = sample.vin_mv;
    g_battery_pins = sample.gpio_in;
  }
  g_battery_at = now_ms();
  const uint32_t packed = stopwatch::battery::pack(gauge);
  const bool gauge_changed = g_battery.exchange(packed) != packed;
  if (gauge_changed) {
    if (!gauge.known)
      ESP_LOGI(TAG, "battery unknown (%s)", ok ? "no cell reading in range" : "the M5PM1 didn't answer");
    else
      ESP_LOGI(TAG, "battery about %d%%%s (cell %u mV, VIN %u mV)", gauge.percent, gauge.charging ? ", charging" : "", (unsigned)sample.cell_mv, (unsigned)sample.vin_mv);
  }
  // Only a page that shows the battery is redrawn: the draw task finds the menus' model changed.
  botkins::Page page;
  {
    std::lock_guard<std::mutex> lock(g_nav_lock);
    page = g_nav ? g_nav->page() : botkins::Page::Home;
  }
  if ((gauge_changed || raw_changed) && (page == botkins::Page::Settings || page == botkins::Page::Battery)) wake_draw();
}

// ── The keys and the touch screen ───────────────────────────────────────────────────────────────
enum KeyId { kKeyBlue, kKeyYellow, kKeyRed, kKeys };
// A press from the console (`@botkins {"do":"key"}`): the key reads as down until this time.
std::atomic<int64_t> g_forced_until[kKeys];

struct Key {
  int gpio;
  KeyId id;
  bool down = false;
  int stable = 0;
  int64_t since = 0;
  /** True once per change of the debounced level. */
  bool poll() {
    const bool level = gpio_get_level(static_cast<gpio_num_t>(gpio)) == 0 || now_ms() < g_forced_until[id];
    if (level == down) {
      stable = 0;
      return false;
    }
    if (++stable < kDebouncePolls) return false;
    stable = 0;
    down = level;
    since = now_ms();
    return true;
  }
};

bool sleeping() { return (Light)g_light.load() == Light::Dark || g_manual_sleep.load(); }

/** Reads the touch screen, or the console's finger while it has one. */
stopwatch::Touch::Event touch_poll(int& x, int& y) {
  using Event = stopwatch::Touch::Event;
  static bool sim_was_down = false;
  static int sim_x = 0, sim_y = 0;
  if (g_sim_active.load() || sim_was_down) {
    const bool down = g_sim_down.load();
    x = g_sim_x.load(), y = g_sim_y.load();
    if (down && !sim_was_down) {
      sim_was_down = true, sim_x = x, sim_y = y;
      return Event::Down;
    }
    if (!down && sim_was_down) {
      sim_was_down = false;
      x = sim_x, y = sim_y;
      if (!g_sim_down.load()) g_sim_active = false;
      return Event::Up;
    }
    if (down && (x != sim_x || y != sim_y)) {
      sim_x = x, sim_y = y;
      return Event::Move;
    }
    if (!down) g_sim_active = false;
    return Event::None;
  }
  return g_touch_ok ? g_touch.poll(x, y) : Event::None;
}

void keys_task(void*) {
  enum class TalkSource { None, Blue, Touch };
  Key blue{kBlue, kKeyBlue}, yellow{kYellow, kKeyYellow};
  TalkSource talk_source = TalkSource::None;
  int64_t talk_down_at = 0;
  int64_t yellow_down_at = 0;
  bool yellow_ignored = false;

  bool forced_red_down = false;
  bool forced_red_hold_fired = false;
  int forced_red_polls = 0;

  bool touch_ignored = false;
  bool touch_woke_screen = false;
  bool board_touch = false;  // a touch on the Wi-Fi keypad (live down/move/up/hold tracking)
  bool nav_touch = false;    // a touch the menus have
  bool slider_dragging = false;
  float slider_drag_offset = 0.0f;
  stopwatch::battery::Meter battery_meter;

  auto begin_talk = [&](TalkSource src, const char* why) {
    activity();
    set_power_off(false, why);
    const botkins::View view = g_gadget->view();
    if ((view.speaking || g_audio.playing()) && !view.live) {
      g_gadget->stop_speaking();
      g_audio.cut();
      return;
    }
    if (view.stage == botkins::View::Stage::Online && talk_source == TalkSource::None) {
      if (src == TalkSource::Touch && !view.request.id.empty()) return;
      g_gadget->start_listening();
      talk_source = src;
      talk_down_at = now_ms();
    }
  };

  auto end_talk = [&](TalkSource src) {
    if (talk_source != src) return;
    talk_source = TalkSource::None;
    const int64_t held = now_ms() - talk_down_at;
    g_gadget->stop_listening(held >= kShortestTalkMs);
    if (held < kShortestTalkMs) ESP_LOGI(TAG, "a press of %lld ms is given up", (long long)held);
  };

  auto cancel_active_voice = [&]() {
    if (talk_source != TalkSource::None) {
      talk_source = TalkSource::None;
      g_gadget->stop_listening(false);
    }
    const botkins::View view = g_gadget->view();
    if (view.speaking || g_audio.playing()) {
      g_gadget->stop_speaking();
      g_audio.cut();
    }
  };

  auto go_to_sleep = [&](const char* why) {
    ESP_LOGI(TAG, "%s: entering sleep mode", why);
    cancel_active_voice();
    nav_home("sleep");
    g_manual_sleep = true;
    if (g_power_ok) g_power.set_status_led(false);
    wake_draw();
  };

  // What the menus asked for.
  auto run = [&](const botkins::NavAction& a) {
    using K = botkins::NavAction::Kind;
    switch (a.kind) {
      case K::BeginTalk:
        ESP_LOGI(TAG, "home held: voice mode");
        begin_talk(TalkSource::Touch, "screen hold");
        break;
      case K::EndTalk: end_talk(TalkSource::Touch); break;
      case K::StopSpeaking:
        g_gadget->stop_speaking();
        g_audio.cut();
        break;
      case K::NewChat:
        ESP_LOGI(TAG, "menus: new chat");
        g_gadget->new_chat();
        break;
      case K::Settings:
        ESP_LOGI(TAG, "menus: settings %s", a.patch.dump().c_str());
        g_gadget->change_settings(a.patch);
        break;
      case K::Volume: g_audio.set_volume(a.value); break;
      case K::Tick: g_audio.tick(); break;
      case K::Brightness: break;  // the draw task lights the panel from the menus' value
      case K::Restart:
        ESP_LOGI(TAG, "menus: restart");
        vTaskDelay(pdMS_TO_TICKS(150));
        esp_restart();
        break;
      case K::Sleep: go_to_sleep("menus: Sleep now"); break;
      case K::PowerOff:
        cancel_active_voice();
        set_power_off(true, "menus: Power off");
        break;
      case K::WifiJoin: {
        const std::string why = g_wifi.join(*g_gadget, a.text);
        ESP_LOGI(TAG, "menus: try a saved Wi-Fi network%s%s", why.empty() ? "" : ": ", why.c_str());
        if (g_wifi.page() == stopwatch::WifiMenu::Page::Networks) g_wifi.close();
        break;
      }
      case K::WifiAdd:
        ESP_LOGI(TAG, "menus: add a Wi-Fi network");
        g_wifi.add(*g_gadget);
        break;
      case K::WifiScan:
        ESP_LOGI(TAG, "menus: start Wi-Fi scan");
        g_gadget->scan_networks();
        break;
      case K::WifiPick:
        if (a.value != 0) {
          const std::string why = g_wifi.join_open(*g_gadget, a.text);
          ESP_LOGI(TAG, "menus: join open nearby Wi-Fi%s%s", why.empty() ? "" : ": ", why.c_str());
        } else {
          ESP_LOGI(TAG, "menus: enter password for nearby Wi-Fi");
          g_wifi.password(*g_gadget, a.text);
        }
        break;
    }
  };

  for (unsigned tick = 0;; tick++) {
    vTaskDelay(pdMS_TO_TICKS(kPollMs));
    const int64_t now = now_ms();

    // ── Blue key: push-to-talk (from a menu: Home first) ──
    if (blue.poll()) {
      if (blue.down && g_wifi.is_open()) {
        g_wifi.close();
        activity();
      } else if (blue.down) {
        nav_home("the blue key");
        begin_talk(TalkSource::Blue, "the blue key");
      } else {
        end_talk(TalkSource::Blue);
      }
    }

    // ── Yellow key: a permission request on Home, or the menus ──
    if (yellow.poll()) {
      if (yellow.down) {
        if (g_wifi.is_open()) {
          g_wifi.close();
          yellow_ignored = true;
          activity();
        } else if (sleeping()) {
          yellow_ignored = true;
        } else {
          yellow_ignored = false;
          activity();
          yellow_down_at = yellow.since;
        }
      } else {
        if (yellow_ignored) {
          yellow_ignored = false;
        } else {
          const int64_t held = yellow.since - yellow_down_at;
          if (g_power_off_open) {
            set_power_off(false, "the yellow key");
          } else {
            const botkins::View view = g_gadget->view();
            bool home;
            {
              std::lock_guard<std::mutex> lock(g_nav_lock);
              home = g_nav->page() == botkins::Page::Home;
            }
            if (home && view.stage == botkins::View::Stage::Online && !view.request.id.empty() && view.request.kind == "permission") {
              g_gadget->answer(held >= kDenyHoldMs ? "deny" : "approve");
            } else {
              std::lock_guard<std::mutex> lock(g_nav_lock);
              g_nav->yellow(now);
            }
            wake_draw();
          }
        }
      }
    }

    if (tick % kRedEvery == 5) g_wifi.expire();
    // ── Battery (M5PM1): a reading every 5 s, never on the same tick as the red key's ──
    if (g_power_ok && tick % kBatteryEvery == 5) sample_battery(battery_meter);

    // ── Red power button (M5PM1): single-press = sleep/wake, hold = slide-to-power-off ──
    if (tick % kRedEvery == 0) {
      using RedEvent = stopwatch::Power::RedEvent;
      RedEvent red = g_power_ok ? g_power.poll_red() : RedEvent::None;
      if (now_ms() < g_forced_until[kKeyRed]) {
        forced_red_down = true;
        if (forced_red_polls < 255) forced_red_polls++;
        if (!forced_red_hold_fired && forced_red_polls >= 8) {
          forced_red_hold_fired = true;
          red = RedEvent::LongHold;
        }
      } else if (forced_red_down) {
        if (!forced_red_hold_fired) red = RedEvent::ShortPress;
        forced_red_down = false;
        forced_red_hold_fired = false;
        forced_red_polls = 0;
      }

      if (red != RedEvent::None && g_wifi.is_open()) {
        g_wifi.close();
        activity();
        red = RedEvent::None;
      }
      if (red == RedEvent::LongHold) {
        ESP_LOGI(TAG, "the red key held: opening power-off slider");
        cancel_active_voice();
        activity();
        set_power_off(true, "the red key held");
      } else if (red == RedEvent::ShortPress) {
        if (g_power_off_open) {
          ESP_LOGI(TAG, "the red key: closing power-off slider");
          set_power_off(false, "the red key");
        } else if ((Light)g_light.load() == Light::Dark || g_manual_sleep.load()) {
          ESP_LOGI(TAG, "the red key: wakes from sleep");
          activity();
        } else {
          go_to_sleep("the red key");
        }
      }
    }

    // ── Touch screen (CST820, polled every 10 ms) ──
    {
      int x = 0, y = 0;
      const auto ev = touch_poll(x, y);
      if (ev == stopwatch::Touch::Event::Down) {
        if (sleeping()) {
          touch_ignored = true;
        } else if ((Light)g_light.load() != Light::Bright) {
          ESP_LOGI(TAG, "touch at %d,%d: wakes the screen", x, y);
          touch_woke_screen = true;
          activity();
        } else if (g_power_off_open) {
          activity();
          g_power_off_at = now_ms();
          const float thumb_cx = kSliderMinCx + (g_slider_permille.load() / 1000.0f) * (kSliderMaxCx - kSliderMinCx);
          const float sdx = (float)x - thumb_cx, sdy = (float)y - kSliderCy;
          const float cdx = (float)x - kCancelCx, cdy = (float)y - kCancelCy;
          if (sdx * sdx + sdy * sdy <= kSliderHitR * kSliderHitR) {
            slider_dragging = true;
            slider_drag_offset = (float)x - thumb_cx;
          } else if (cdx * cdx + cdy * cdy <= kCancelHitR * kCancelHitR) {
            set_power_off(false, "Cancel");
          }
        } else if (g_wifi.is_open()) {
          activity();
          board_touch = true;
          g_wifi.touch_down(x, y, *g_gadget, now);
        } else {
          activity();
          nav_touch = true;
          std::lock_guard<std::mutex> lock(g_nav_lock);
          g_nav->down(x, y, now);
        }
        wake_draw();
      } else if (ev == stopwatch::Touch::Event::Move) {
        if (!touch_ignored && slider_dragging && g_power_off_open) {
          g_power_off_at = now_ms();
          const float cx = std::max(kSliderMinCx, std::min(kSliderMaxCx, (float)x - slider_drag_offset));
          const int permille = (int)std::lround(((cx - kSliderMinCx) / (kSliderMaxCx - kSliderMinCx)) * 1000.0f);
          if (permille != g_slider_permille.load()) {
            g_slider_permille = permille;
            wake_draw();
          }
        } else if (board_touch) {
          g_activity_at = now;
          if (g_wifi.touch_move(x, y, now)) wake_draw();
        } else if (nav_touch) {
          g_activity_at = now;
          {
            std::lock_guard<std::mutex> lock(g_nav_lock);
            g_nav->move(x, y, now);
          }
          wake_draw();
        }
      } else if (ev == stopwatch::Touch::Event::Up) {
        if (touch_ignored) {
          touch_ignored = false;
        } else if (touch_woke_screen) {
          touch_woke_screen = false;
        } else if (slider_dragging) {
          slider_dragging = false;
          if (g_slider_permille.load() >= kSliderConfirmPermille) {
            ESP_LOGI(TAG, "power-off slider confirmed: shutting down");
            g_powering_off = true;
            wake_draw();
            vTaskDelay(pdMS_TO_TICKS(250));
            if (g_display_ok) {
              g_display.brightness(0);
              g_display.output(false);
            }
            if (g_power_ok) g_power.power_off();
            vTaskDelay(pdMS_TO_TICKS(1000));
          } else {
            g_slider_permille = 0;
            wake_draw();
          }
        } else if (board_touch) {
          board_touch = false;
          if (g_wifi.touch_up(x, y, *g_gadget, now)) wake_draw();
        } else if (nav_touch) {
          nav_touch = false;
          {
            std::lock_guard<std::mutex> lock(g_nav_lock);
            g_nav->up(x, y, now);
          }
          wake_draw();
        }
      }
    }

    if (g_wifi.is_open() && g_wifi.tick(now)) wake_draw();

    // ── The menus: holds, the idle return, motion ending; then what they asked for ──
    std::vector<botkins::NavAction> actions;
    {
      std::lock_guard<std::mutex> lock(g_nav_lock);
      g_nav->set_keyboard(g_wifi.is_open(), now);
      const uint32_t before = g_nav->revision();
      g_nav->tick(now);
      actions = g_nav->take_actions();
      if (g_nav->revision() != before) wake_draw();
    }
    for (const botkins::NavAction& a : actions) run(a);
    if (!actions.empty()) wake_draw();
  }
}

// ── The console's own lines ─────────────────────────────────────────────────────────────────────
const char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

void base64(const uint8_t* in, size_t size, std::string& out) {
  size_t i = 0;
  for (; i + 2 < size; i += 3) {
    const uint32_t v = (uint32_t)in[i] << 16 | (uint32_t)in[i + 1] << 8 | in[i + 2];
    out += kB64[v >> 18], out += kB64[(v >> 12) & 63], out += kB64[(v >> 6) & 63], out += kB64[v & 63];
  }
  if (i < size) {
    const uint32_t v = (uint32_t)in[i] << 16 | (i + 1 < size ? (uint32_t)in[i + 1] << 8 : 0);
    out += kB64[v >> 18], out += kB64[(v >> 12) & 63];
    out += i + 1 < size ? kB64[(v >> 6) & 63] : '=';
    out += '=';
  }
}

/** The frame as it was last drawn: a header, one line per row (RGB565, big-endian, base64), an end line. */
void dump_frame(const std::function<void(const std::string&)>& print) {
  constexpr int W = stopwatch::Display::kWidth, H = stopwatch::Display::kHeight;
  const size_t bytes = (size_t)W * H * 2;
  uint8_t* copy = (uint8_t*)heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
  if (!copy || !g_display_ok) {
    free(copy);
    print("@botkins {\"error\":\"No frame to show.\"}");
    return;
  }
  xSemaphoreTake(g_frame_lock, portMAX_DELAY);
  memcpy(copy, g_display.frame(), bytes);
  if (g_slide.deferred)  // a slide or a scroll on the panel: most of its rows are in the surfaces
    for (int y = 0; y < H; y++) deferred_row(g_slide, g_display.frame(), y, (uint16_t*)copy + (size_t)y * W);
  const std::string kind = g_kind;
  xSemaphoreGive(g_frame_lock);
  const int64_t started = esp_timer_get_time();
  print("@botkins {\"frame\":{\"width\":" + std::to_string(W) + ",\"height\":" + std::to_string(H) + ",\"format\":\"rgb565be\",\"kind\":\"" + kind +
        "\",\"light\":\"" + kLightNames[g_light.load()] + "\"}}");
  std::string line;
  line.reserve(16 + W * 2 * 4 / 3 + 4);
  for (int y = 0; y < H; y++) {
    line = "@frame " + std::to_string(y) + " ";
    base64(copy + (size_t)y * W * 2, (size_t)W * 2, line);
    print(line);
  }
  free(copy);
  print("@botkins {\"frame\":\"end\",\"ms\":" + std::to_string((esp_timer_get_time() - started) / 1000) + "}");
}

}  // namespace

bool begin() {
  g_frame_lock = xSemaphoreCreateMutex();
  i2c_master_bus_config_t bus_cfg = {};
  bus_cfg.i2c_port = I2C_NUM_0;
  bus_cfg.sda_io_num = static_cast<gpio_num_t>(kSda);
  bus_cfg.scl_io_num = static_cast<gpio_num_t>(kScl);
  bus_cfg.clk_source = I2C_CLK_SRC_DEFAULT;
  bus_cfg.glitch_ignore_cnt = 7;
  bus_cfg.flags.enable_internal_pullup = true;
  if (i2c_new_master_bus(&bus_cfg, &g_bus) != ESP_OK) {
    ESP_LOGE(TAG, "I2C bus failed");
    return false;
  }
  // The panel and the codec have no supply until the M5IOE1 switches it on.
  if (!g_power.begin(g_bus)) {
    ESP_LOGE(TAG, "power chips didn't answer: no display and no audio");
    return false;
  }
  g_power_ok = true;
  g_display_ok = g_display.begin() && g_screen.begin(g_display.frame(), stopwatch::Display::kWidth, stopwatch::Display::kHeight);
  if (g_display_ok) {
    g_screen.boot();
    g_display.flush();
  }
  g_audio_ok = g_audio.begin(g_bus, &g_power);
  g_touch_ok = g_touch.begin(g_bus);
  for (int pin : {kBlue, kYellow}) {
    gpio_config_t io = {};
    io.pin_bit_mask = 1ULL << pin;
    io.mode = GPIO_MODE_INPUT;
    io.pull_up_en = GPIO_PULLUP_ENABLE;
    gpio_config(&io);
  }
  ESP_LOGI(TAG, "display %s, audio %s, touch %s", g_display_ok ? "ready" : "MISSING", g_audio_ok ? "ready" : "MISSING", g_touch_ok ? "ready" : "MISSING");
  return g_display_ok && g_audio_ok;
}

void describe(botkins::Board& out) {
  out.name = "m5stack-stopwatch";
  out.speaker = g_audio_ok ? &g_audio : nullptr;
  out.speaker_rate = stopwatch::Audio::kRate;
  out.mic_rate = stopwatch::Audio::kRate;
  out.screen_width = stopwatch::Display::kWidth;
  out.screen_height = stopwatch::Display::kHeight;
  out.screen_round = true;
}

void redraw() { wake_draw(); }

void run(botkins::Gadget& gadget) {
  g_gadget = &gadget;
  // The microphone always runs; the core keeps only what comes while it listens.
  if (g_audio_ok) g_audio.on_samples = [](const int16_t* samples, size_t count) { g_gadget->feed(samples, count); };
  g_nav = new botkins::Nav(stopwatch::Display::kWidth, stopwatch::Display::kHeight);
  // The draw task parses SVG and rasterizes glyphs on its stack, and draws the menus: at most about
  // 6.7 KB measured with them (its log line says what is left), so 10 KB.
  if (g_display_ok) xTaskCreatePinnedToCore(draw_task, "draw", 10240, nullptr, 3, &g_draw_task, 0);
  // The key task also runs the menus' gestures and their actions (settings, Wi-Fi, a log line each).
  // Its deepest measured use was 3.2 KB.
  xTaskCreate(keys_task, "keys", 5120, nullptr, 5, nullptr);
  redraw();
}

bool console(const std::string& line, const std::function<void(const std::string&)>& print) {
  static const char kMark[] = "@botkins ";
  const size_t mark = line.find(kMark);
  if (mark == std::string::npos) return false;
  botkins::Json ask;
  if (!botkins::Json::parse(line.substr(mark + sizeof kMark - 1), ask) || !ask.is_object()) return false;
  const std::string what = ask["do"].str();
  if (what == "frame") {
    dump_frame(print);
    return true;
  }
  if (what == "key") {
    const std::string key = ask["key"].str();
    const KeyId id = key == "blue" ? kKeyBlue : key == "yellow" ? kKeyYellow : key == "red" ? kKeyRed : kKeys;
    if (id == kKeys) {
      print("@botkins {\"error\":\"The keys are blue, yellow and red.\"}");
      return true;
    }
    int ms = ask.has("ms") ? (int)ask["ms"].num() : 100;
    ms = ms < 50 ? 50 : ms > 10000 ? 10000 : ms;
    g_forced_until[id] = now_ms() + ms;
    print("@botkins {\"ok\":true}");
    return true;
  }
  if (what == "wifi-menu") {
    // No names, passwords or keystrokes in diagnostic output.
    const auto shown = g_wifi.shown(*g_gadget);
    static const char* const pages[] = {"closed", "networks", "name", "password", "result"};
    print("@botkins " + botkins::Json::object().set("wifiMenu", pages[(int)shown.page]).set("trial", shown.state).set("fallback", shown.fallback).dump());
    return true;
  }
  if (what == "wifi-scan") {
    // Privacy-safe scan status: never prints SSIDs or passwords.
    if (ask["start"].truthy()) g_gadget->scan_networks();
    uint32_t gen = 0;
    const auto found = g_gadget->scanned_networks(&gen);
    int open_count = 0;
    int strongest = -127;
    for (const auto& n : found) {
      if (n.open) open_count++;
      if (n.rssi > strongest) strongest = n.rssi;
    }
    botkins::Json out = botkins::Json::object()
                            .set("scanning", g_gadget->scanning_networks())
                            .set("generation", (int64_t)gen)
                            .set("count", (int64_t)found.size())
                            .set("openCount", (int64_t)open_count);
    if (!found.empty()) out.set("strongestRssi", (int64_t)strongest);
    print("@botkins " + out.dump());
    wake_draw();
    return true;
  }
  if (what == "battery") {
    // The gauge as the menus show it, and the last M5PM1 reading it came from.
    const botkins::BatteryGauge g = stopwatch::battery::unpack(g_battery.load());
    if (!g.shown) {
      print("@botkins {\"battery\":{\"shown\":false}}");
      return true;
    }
    const uint32_t pins = g_battery_pins.load();
    const int64_t at = g_battery_at.load();
    std::string out = "@botkins {\"battery\":{\"shown\":true,\"known\":" + std::string(g.known ? "true" : "false");
    if (g.known) out += ",\"percent\":" + std::to_string(g.percent) + ",\"percentIs\":\"estimate\"";
    out += ",\"charging\":" + std::string(g.charging ? "true" : "false");
    out += ",\"readOk\":" + std::string(g_battery_read_ok.load() ? "true" : "false");
    if (g_battery_read_ok.load()) {
      out += ",\"cellMv\":" + std::to_string(g_battery_cell_mv.load()) + ",\"vinMv\":" + std::to_string(g_battery_vin_mv.load());
      out += ",\"chargeStatusLow\":" + std::string(pins & stopwatch::battery::kChargeStatus ? "false" : "true");
    }
    out += ",\"ageMs\":" + std::to_string(at ? now_ms() - at : -1) + "}}";
    print(out);
    return true;
  }
  // A finger from the console, read by the key task as the touch screen's: a tap, a drag (held at
  // its end with "release":false, to look at a slide half way), a release.
  auto finger = [](bool down, int x, int y) {
    g_sim_x = x, g_sim_y = y;
    g_sim_down = down;
    g_sim_active = true;
  };
  auto on_screen = [](int x, int y) { return x >= 0 && y >= 0 && x < stopwatch::Display::kWidth && y < stopwatch::Display::kHeight; };
  if (what == "touch") {
    const int x = (int)ask["x"].num(), y = (int)ask["y"].num();
    if (!on_screen(x, y)) {
      print("@botkins {\"error\":\"That point is off the screen.\"}");
      return true;
    }
    finger(true, x, y);
    vTaskDelay(pdMS_TO_TICKS(ask.has("ms") ? std::max(30, std::min(5000, (int)ask["ms"].num())) : 60));
    finger(false, x, y);
    vTaskDelay(pdMS_TO_TICKS(40));
    print("@botkins {\"ok\":true}");
    return true;
  }
  if (what == "drag") {
    const botkins::Json& from = ask["from"];
    const botkins::Json& to = ask["to"];
    const int x0 = (int)from[(size_t)0].num(), y0 = (int)from[(size_t)1].num(), x1 = (int)to[(size_t)0].num(), y1 = (int)to[(size_t)1].num();
    if (!from.is_array() || !to.is_array() || !on_screen(x0, y0) || !on_screen(x1, y1)) {
      print("@botkins {\"error\":\"A drag goes from [x, y] to [x, y], on the screen.\"}");
      return true;
    }
    const int ms = ask.has("ms") ? std::max(20, std::min(5000, (int)ask["ms"].num())) : 250;
    const bool release = !ask.has("release") || ask["release"].truthy();
    finger(true, x0, y0);
    const int steps = std::max(1, ms / 10);
    for (int i = 1; i <= steps; i++) {
      vTaskDelay(pdMS_TO_TICKS(10));
      finger(true, x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps);
    }
    if (release) {
      vTaskDelay(pdMS_TO_TICKS(20));
      finger(false, x1, y1);
    }
    print("@botkins {\"ok\":true}");
    return true;
  }
  if (what == "release") {
    finger(false, g_sim_x.load(), g_sim_y.load());
    print("@botkins {\"ok\":true}");
    return true;
  }
  if (what == "nav" || what == "scroll") {
    // Where the menus are; "page" goes to one (at once, or "slide":true), "y" scrolls the page on show.
    const int64_t now = now_ms();
    std::string error;
    botkins::NavFrame f;
    {
      std::lock_guard<std::mutex> lock(g_nav_lock);
      if (what == "nav" && ask.has("page")) {
        botkins::Page page;
        if (!botkins::page_named(ask["page"].str(), page)) error = "The pages are home, settings, sound, display, wifi, battery, status and power.";
        else g_nav->go(page, now, ask["slide"].truthy());
      }
      if (what == "scroll") g_nav->set_scroll((float)ask["y"].num());
      f = g_nav->frame(now);
    }
    activity();
    if (!error.empty()) {
      print("@botkins " + botkins::Json::object().set("error", error).dump());
      return true;
    }
    print("@botkins " + botkins::Json::object()
                            .set("nav", botkins::Json::object()
                                            .set("page", botkins::page_name(f.page))
                                            .set("sliding", f.sliding)
                                            .set("to", botkins::page_name(f.to))
                                            .set("progress", (double)f.progress)
                                            .set("scroll", (double)f.scroll[(int)f.page]))
                            .dump());
    return true;
  }
  if (what == "perf") {
    // Frame timings by kind (mean draw and flush, slowest whole frame, in ms), the last burst of
    // motion's rate, and the memory left.
    botkins::Json kinds = botkins::Json::object();
    xSemaphoreTake(g_frame_lock, portMAX_DELAY);
    for (int i = 0; i < kTimings; i++) {
      const Timing& t = g_timing[i];
      if (!t.count) continue;
      kinds.set(kTimingNames[i], botkins::Json::object()
                                    .set("frames", (int)t.count)
                                    .set("drawMs", std::round(t.draw_us / 100.0 / t.count) / 10.0)
                                    .set("flushMs", std::round(t.flush_us / 100.0 / t.count) / 10.0)
                                    .set("slowestMs", std::round(t.max_us / 100.0) / 10.0));
    }
    const std::string burst = g_last_burst;
    if (ask["reset"].truthy())
      for (Timing& t : g_timing) t = Timing();
    xSemaphoreGive(g_frame_lock);
    print("@botkins " + botkins::Json::object()
                            .set("perf", botkins::Json::object()
                                            .set("frames", kinds)
                                            .set("lastBurst", burst)
                                            .set("internalFree", (int)heap_caps_get_free_size(MALLOC_CAP_INTERNAL))
                                            .set("internalLeast", (int)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL))
                                            .set("psramFree", (int)heap_caps_get_free_size(MALLOC_CAP_SPIRAM)))
                            .dump());
    return true;
  }
  return false;
}

}  // namespace board
