// The gadget's menus and how a finger moves through them, with no board in it: Home and Settings
// side by side (a swipe left from Home, a swipe right back), Settings a scrolling column of cards,
// and each card's page pushed in from the right (a swipe right, or the "< TITLE" header, goes back).
// Modelled on the Muse Gadget SDK's round-screen menus (muse_ui.c, muse_settings_ui.c, muse_swipe.h)
// and drawn through Canvas in the Halo palette. No LVGL, no clock of its own and no thread: a port
// feeds it touches, keys and the time, takes the actions it asks for, and draws its frames.
//
//   botkins::Nav nav(466, 466);
//   nav.set_view(gadget.view(), speaking);   // what the pages show (every change)
//   nav.set_model(model);                    // what only the board knows (battery, networks)
//   nav.down(x, y, now); nav.move(x, y, now); nav.up(x, y, now);   // the touch screen
//   nav.tick(now);                           // every 10-20 ms: holds, idle return, animations ending
//   for (auto& a : nav.take_actions()) ...   // talk, settings, new chat, restart, ...
//   NavFrame frame = nav.frame(now);         // a copy: draw it without holding the board's lock
//   renderer.render(canvas, faces, frame, view, home_options);
//
// A touch on Home is not talk until it is held: it waits, and within the slop (12 px) for 220 ms it
// is push-to-talk (swipes are off until it lifts); moved past the slop first, it is a swipe and never
// talks. On the pages a touch past the slop is a scroll, a swipe back, or a slider's drag, and the
// card under it is no longer pressed.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

#include "botkins/draw.hpp"
#include "botkins/gadget.hpp"
#include "botkins/json.hpp"

namespace botkins {

enum class Page : uint8_t { Home, Settings, Sound, Display, Wifi, Battery, Status, Power };
constexpr int kPages = 8;
const char* page_name(Page page);
/** "home", "settings", "sound", ...: false for another name. */
bool page_named(const std::string& name, Page& page);

/** What only the board knows, for the pages that show it. */
struct NavModel {
  BatteryGauge battery;           // `shown` false: no battery (the Battery card says so)
  bool battery_read = false;      // the last reading answered: cell_mv and vin_mv are it
  int cell_mv = 0, vin_mv = 0;
  std::vector<std::string> networks;           // saved Wi-Fi networks, most recent first; never a password
  std::string network_current;                 // the one in use or being joined
  bool wifi_scanning = false;                  // a Wi-Fi scan is currently running
  uint32_t wifi_scan_gen = 0;                  // increments after each completed scan
  std::vector<ScannedNetwork> scanned_networks;  // nearby Wi-Fi networks, strongest first
  std::string board, firmware;                 // for Status
  bool operator==(const NavModel& o) const;
};

/** Something the board does for the menus. */
struct NavAction {
  enum class Kind : uint8_t {
    BeginTalk,     // a hold on Home: start listening (as the talk key does)
    EndTalk,       // that hold let go
    StopSpeaking,  // a touch on Home while the bot speaks
    NewChat,
    Settings,      // `patch`: settings in the part's names, for Gadget::change_settings
    Volume,        // `value`: the speaker's volume while a slider moves (not kept yet)
    Tick,          // a soft tick: the volume slider passed a step, or let go
    Brightness,    // `value`: the panel's brightness while its slider moves (not kept yet)
    Restart,
    Sleep,         // the screen off now, as the power key's short press
    PowerOff,      // the slide-to-power-off screen
    WifiJoin,      // `text`: a saved network to try
    WifiAdd,       // the keyboard, for a new network
    WifiScan,      // start a Wi-Fi scan for nearby networks
    WifiPick,      // `text`: a nearby scanned network; `value`: 1 if open, 0 if password needed
  };
  Kind kind;
  Json patch;
  int value = 0;
  std::string text;
};

/** A card on a page, laid out in the 466 design's units from the top of the page's list. */
struct NavRow {
  enum class Kind : uint8_t { Link, Action, Toggle, Slider, Option, Info, Section, Note, Hero };
  enum class Id : uint8_t {
    None, NewChat, Sound, Display, Wifi, Battery, Status, Power,                   // Settings
    Mic, Volume, Gain,                                                             // Sound
    Brightness, DimAfter, OffAfter,                                                // Display
    Network, WifiScan, NearbyNetwork, AddNetwork,                                  // Wi-Fi
    Gauge, Info,                                                                   // Battery, Status
    Sleep, Restart, ShutDown,                                                      // Power
  };
  Kind kind = Kind::Info;
  Id id = Id::None;
  int arg = 0;            // an option's value, a network's index, a slider's 0-100 value
  float y = 0, h = 0;     // design units from the list's top
  const char* icon = nullptr;  // a 24-unit SVG, or null
  std::string label, value;
  bool on = false;        // a toggle's state, an option chosen
  bool bolt = false;      // a honey bolt before the value (charging)
  Rgb tone{0xB9, 0xAE, 0x9C};  // the value's colour (and a label's, for clay actions)
  bool label_toned = false;    // the label in `tone` too
  int lo = 0, hi = 100;   // a slider's range
  bool clickable() const { return kind == Kind::Link || kind == Kind::Action || kind == Kind::Toggle || kind == Kind::Option; }
};

/** Everything a frame shows: a copy, so it is drawn without the board's lock. */
struct NavFrame {
  Page page = Page::Home;         // the page on show (when sliding: the one it leaves)
  bool sliding = false;           // two pages side by side
  Page to = Page::Home;           // when sliding: the page it goes to
  float progress = 0;             // 0: `page` alone; 1: `to` alone
  int dir = 1;                    // +1: `to` comes in from the right (deeper); -1: from the left (back)
  float scroll[kPages] = {};      // each list page's scroll, design units (may be past an end: rubber band)
  int pressed = -1;               // the row index pressed on `page`, -1 none
  bool back_pressed = false;      // the header of a sub-page
  int slider = -1;                // the row index of a slider being dragged
  bool restart_armed = false;     // Restart asks for a second tap
  bool keyboard = false;          // the board's Wi-Fi keyboard is on show over the Wi-Fi page
  View::Settings settings;        // as the menus show them (a slider's value as it moves)
  // From the view: what Status, Wi-Fi and the root's values say.
  View::Stage stage = View::Stage::Setup;
  std::string bot, computer, network;
  NavModel model;
  uint32_t revision = 0;          // changes whenever what is drawn changes, but for motion in time and a slider's value
  uint32_t slider_revision = 0;   // changes as a dragged slider's value does
  uint32_t slide_id = 0;          // changes with each slide that starts
  uint32_t motion = 0;            // changes as a finger moves a page or a list
  bool scrolling = false;         // a finger is scrolling the list (with `moving`: the list is in motion)
  bool moving = false;            // drawn again in a frame or two: a slide, a scroll gliding or springing
  int width = 466, height = 466;
};

/** The rows of `page` as `frame` has it (the board's and the view's values in them). */
std::vector<NavRow> nav_rows(Page page, const NavFrame& frame);
/** The list's height in design units, with the bottom's padding: how far it scrolls. */
float nav_content_height(const std::vector<NavRow>& rows);

class Nav {
 public:
  static constexpr int kSlop = 12;            // px (Muse: MUSE_SWIPE_SLOP_PX)
  static constexpr int kHoldMs = 220;         // a still touch on Home is talk after this
  static constexpr int kSlideMs = 220;        // a page pushed or popped, ease-out cubic
  static constexpr int kIdleMs = 30000;       // untouched off Home this long: back to Home
  static constexpr int kRestartMs = 3000;     // the second tap on Restart within this
  static constexpr int kHeldMs = 2500;        // a setting changed here holds this long against the computer's copy

  Nav(int width, int height);

  // ── What is shown ──
  /** The view (every change). `speaking`: a reply is playing (a touch on Home stops it). */
  void set_view(const View& view, bool speaking);
  void set_model(const NavModel& model);
  /** The board's Wi-Fi keyboard is over the Wi-Fi page: touches go to it, there is no swipe back, and no idle return. */
  void set_keyboard(bool open, int64_t now);

  // ── The touch screen (panel pixels, a clock in ms) ──
  void down(int x, int y, int64_t now);
  void move(int x, int y, int64_t now);
  void up(int x, int y, int64_t now);
  /** Holds becoming talk, the idle return, the restart's second tap expiring, motion ending. Often. */
  void tick(int64_t now);

  // ── Keys and the console ──
  /** The yellow key (no request on show): Home → Settings, a page → Settings, Settings → Home. */
  void yellow(int64_t now);
  /** Home at once, no slide (the talk key, the screen dimming, sleep). */
  void home_now();
  /** To `page` (Settings first for a page under it); slid or at once. */
  void go(Page page, int64_t now, bool slide);
  /** The board showed a slide's first frame: its time starts now (drawing its pages took no part of it). */
  void slide_shown(int64_t now);
  /** Sets the scroll of the page on show, in design units (clamped). */
  void set_scroll(float y);

  /** What the board should do, oldest first; taken once. */
  std::vector<NavAction> take_actions();
  NavFrame frame(int64_t now) const;
  Page page() const { return page_; }
  /** Goes up with every change to what is drawn (not motion in time, not a slider's value). */
  uint32_t revision() const { return revision_; }
  bool touching() const { return touch_.down; }
  /** The frame moves by itself now (a slide, a glide): draw again soon. */
  bool moving(int64_t now) const;
  /** The settings as the menus have them, a slider's value included. */
  const View::Settings& settings() const { return settings_; }

 private:
  enum class Claim : uint8_t { None, Pending, Swipe, Scroll, Slider, Talk, Ignore };
  struct Sample {
    int64_t t;
    int x, y;
  };
  struct Touch {
    bool down = false;
    Claim claim = Claim::None;
    int x0 = 0, y0 = 0, x = 0, y = 0;
    int64_t t0 = 0;
    bool no_talk = false;   // this touch on Home never talks (a request on show, speaking, offline)
    bool caught = false;    // it stopped a glide: never a tap
    int row = -1;           // the row under its start
    bool back = false;      // the header under its start
    float scroll0 = 0;
    Sample samples[6];
    int count = 0;
  };
  struct Slide {
    bool active = false, finger = false, shown = false;
    Page from = Page::Home, to = Page::Home;
    int dir = 1;
    float p = 0;            // the finger's progress
    float a = 0, b = 0;     // animating from a to b
    int64_t t0 = 0;
    int ms = kSlideMs;
  };
  struct Glide {           // a list moving by itself: decelerating, then springing back inside
    bool active = false;
    float s0 = 0, end = 0, tau = 1;
    int64_t t0 = 0, t1 = 0;  // the glide ends at t1; a spring back runs from t1
    bool spring = false;
    float bound = 0;
    int spring_ms = 260;
  };

  float s() const { return scale_; }
  float dx_units(int px) const { return px / scale_; }
  float to_design_x(int x) const { return ((float)x + 0.5f - ox_) / scale_; }
  float to_design_y(int y) const { return ((float)y + 0.5f - oy_) / scale_; }
  bool is_list(Page p) const { return p != Page::Home; }
  Page parent(Page p) const { return p == Page::Home || p == Page::Settings ? Page::Home : Page::Settings; }
  int row_at(Page p, float dx, float dy, float scroll) const;
  float max_scroll(Page p) const;
  float scroll_now(Page p, int64_t now) const;
  float slide_progress(int64_t now) const;
  void start_slide(Page to, int dir, float from_p, int64_t now);
  void finish_slide(bool commit);
  void settle(int64_t now);
  void activate(int row, int64_t now);
  void slider_to(const NavRow& row, int x, bool final);
  void push(NavAction::Kind kind, int value = 0, const std::string& text = std::string());
  void push_settings(const Json& patch, int64_t now);
  void changed() { revision_++; }
  float velocity_x() const;
  float velocity_y() const;
  NavFrame base_frame() const;

  int width_, height_;
  float scale_, ox_, oy_;
  Page page_ = Page::Home;
  float scroll_[kPages] = {};
  Touch touch_;
  Slide slide_;
  Glide glide_;
  Page glide_page_ = Page::Home;
  int64_t now_ = 0;        // the last time any call was given
  uint32_t slide_id_ = 0, slider_revision_ = 0, motion_ = 0;
  int pressed_ = -1;
  bool back_pressed_ = false;
  int slider_ = -1;
  int slider_tick_ = -1;   // the volume's last step that ticked
  int64_t restart_until_ = 0;
  int64_t last_touch_ = 0;
  bool keyboard_ = false;
  // What the view says.
  View::Settings settings_, view_settings_;
  int64_t held_until_ = 0;
  View::Stage stage_ = View::Stage::Setup;
  bool request_ = false, speaking_ = false, live_ = false;
  std::string bot_, computer_, network_;
  NavModel model_;
  uint32_t revision_ = 1;
  std::vector<NavAction> actions_;
};

/**
 * Draws Nav's frames: a page into the frame, or two pages side by side while sliding. Each page of
 * a slide is drawn once into an offscreen surface (two frames' worth, `set_surfaces`) and the frames
 * of the slide are copied from them a row at a time; without surfaces a slide shows its end at once.
 */
class NavRenderer {
 public:
  /** Two frames the canvas's size (RGB565 as the canvas stores it); null: no slides. Never owned. */
  void set_surfaces(uint16_t* a, uint16_t* b) { surface_[0] = a, surface_[1] = b, key_[0] = key_[1] = Key(); }
  /**
   * A slide's frames left to the board's flush: the rows go from the two surfaces straight to the
   * panel (`Result::from`, `to`, `shift`, `dir`), never through the canvas's frame, which then holds
   * only the rows of the page dots (`y0` to `y1`), drawn over the pages there. Saves a frame's copy
   * through PSRAM each frame. Off: the canvas gets the whole frame.
   */
  void set_deferred_slides(bool on) { deferred_ = on; }
  /**
   * A tall surface (`rows` rows of the canvas's width) for scrolling: while a list moves, its cards
   * are drawn once into it, and each frame takes its rows at the scroll's offset (with deferred
   * slides on, in the board's flush). Null: each frame of a scroll draws the page again.
   */
  void set_scroll_surface(uint16_t* tall, int rows) { tall_ = tall, tall_rows_ = rows, tall_key_ = Key(); }
  /** What a render did, for the board's timings and its flush. */
  struct Result {
    enum class Kind : uint8_t { Full, Band, Composite, Scroll } kind = Kind::Full;
    int y0 = 0, y1 = 0;        // the rows that changed: send these (a deferred slide: the rows to take from the canvas)
    bool pages_drawn = false;  // a slide's pages were drawn this time (not only copied)
    bool deferred = false;     // a slide the board's flush puts together (set_deferred_slides)
    const uint16_t* from = nullptr;
    const uint16_t* to = nullptr;
    int shift = 0, dir = 1;
    // A deferred scroll: screen row y >= y1 (outside [y2, y3)) is `content` row y + offset, black outside
    // [0, content_rows); rows [0, y1) and [y2, y3) are the canvas's (the title, the fade, the dots).
    const uint16_t* content = nullptr;
    int offset = 0, content_rows = 0, y2 = 0, y3 = 0;
  };
  /** One row of a deferred scroll's frame (`Result::Kind::Scroll`), when it isn't the canvas's. */
  static void scroll_row(uint16_t* dst, const Result& r, int y, int width);
  /** One row of a slide's frame: `from` and `to` `shift` pixels apart (as the canvas would have it). */
  static void slide_row(uint16_t* dst, const uint16_t* from, const uint16_t* to, int width, int shift, int dir);
  /** The frame into `canvas`'s own pixels. `home` is how Home is drawn (draw_home). */
  Result render(Canvas& canvas, Faces& faces, const NavFrame& frame, const View& view, const HomeOptions& home);
  /** Forget what the surfaces hold (the faces changed, the screen was drawn by something else). */
  void invalidate() { key_[0] = key_[1] = Key(); last_ = Key(); tall_key_ = Key(); head_key_ = Key(); }
  /** Forget only what the surfaces hold (something else was drawn into them). */
  void invalidate_surfaces() { key_[0] = key_[1] = Key(); }

 private:
  struct Key {
    bool valid = false;
    Page page = Page::Home;
    uint32_t revision = 0, view = 0;
    float scroll = 0;
    int pressed = -1;
    bool operator==(const Key& o) const {
      return valid && o.valid && page == o.page && revision == o.revision && view == o.view && scroll == o.scroll && pressed == o.pressed;
    }
  };
  void page(Canvas& canvas, Faces& faces, const NavFrame& frame, Page p, const View& view, const HomeOptions& home, int pressed, bool back);
  uint16_t* surface_[2] = {nullptr, nullptr};
  bool deferred_ = false;
  uint16_t* tall_ = nullptr;
  int tall_rows_ = 0;
  Key tall_key_;
  Key head_key_;  // the title over black is in the canvas's frame for this page (scroll frames skip it)
  Key key_[2];
  Key last_;          // the frame drawn last into the canvas, not sliding
  int last_slider_ = -1;
};

/** The two page dots at the bottom: `settings` 0 (Home) to 1 (Settings). */
void draw_page_dots(Canvas& canvas, float settings);

/** A sub-page's header ("< WI-FI", honey capitals), as the menus draw it; for a board's own pages. */
void draw_nav_header(Canvas& canvas, Faces& faces, const char* title, bool back);

}  // namespace botkins
