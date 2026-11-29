#pragma once

#include <chrono>
#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

#include "botkins/draw.hpp"

namespace stopwatch {

// Local touchscreen Wi-Fi editor. On the StopWatch the saved and nearby networks live on the
// menus' Wi-Fi page (botkins/nav.hpp); this draws a Muse-style 12-key multi-tap keypad for
// typing a network name or password and a trial's result over that page.
class WifiMenu {
 public:
  enum class Page { Closed, Networks, Name, Password, Result };
  struct Shown {
    Page page = Page::Closed;
    int keys = 0;            // keypad mode (0 lower, 1 upper, 2 digits, 3 symbols) or list offset
    int pressed = -1;        // key index currently held down, or -1
    int pending = -1;        // multi-tap key index waiting to commit, or -1
    bool show_password = false;
    bool more = false;
    std::vector<std::string> names;
    std::string title, current, input, note, state, fallback;
    bool operator!=(const Shown& other) const;
  };

  bool is_open();
  Page page();
  void open(botkins::Gadget& gadget);
  /** The keyboard for a new network's name (from the menus' "Add network"). */
  void add(botkins::Gadget& gadget);
  /** The keyboard directly on Password for a nearby scanned network. */
  void password(botkins::Gadget& gadget, const std::string& ssid);
  /** Joins an open nearby network immediately with an empty password. */
  std::string join_open(botkins::Gadget& gadget, const std::string& ssid);
  /** Tries a saved network and shows how it goes. Returns why it couldn't start, or "". */
  std::string join(botkins::Gadget& gadget, const std::string& ssid);
  void close();
  void expire();
  /** Live touch tracking for the keypad: press highlight, slide-off cancel, multi-tap and hold. */
  bool touch_down(int x, int y, botkins::Gadget& gadget, int64_t now_ms);
  bool touch_move(int x, int y, int64_t now_ms);
  bool touch_up(int x, int y, botkins::Gadget& gadget, int64_t now_ms);
  /** Advances multi-tap commit and hold-for-digit / backspace-repeat timers. True when display changed. */
  bool tick(int64_t now_ms);
  /** True while a key is pressed or a multi-tap character is pending commit. */
  bool active_input();
  /** Convenience single tap (down + up at `now_ms`), used by host tests. */
  void tap(int x, int y, botkins::Gadget& gadget, int64_t now_ms = -1);
  Shown shown(botkins::Gadget& gadget);
  static void draw(botkins::Canvas& canvas, botkins::Faces& faces, const Shown& shown);

 private:
  void close_locked();
  void reset_input_state();
  void commit_pending_locked();
  void list(botkins::Gadget& gadget);
  void start(botkins::Gadget& gadget, const std::string& ssid, const std::string* password);
  int hit_test_locked(int x, int y, int pad) const;
  void activate_key_locked(int key, botkins::Gadget& gadget, int64_t now_ms);
  std::string& active_text_locked();
  size_t active_max_len_locked() const;

  std::mutex mutex_;
  Page page_ = Page::Closed;
  bool standalone_list_ = false;
  bool direct_password_ = false;
  bool show_password_ = false;
  std::vector<std::string> names_;
  std::string current_, name_, password_, note_;
  int offset_ = 0, keys_ = 0;
  int pressed_key_ = -1;
  int64_t press_at_ = 0;
  bool hold_fired_ = false;
  int64_t last_repeat_ = 0;
  int pending_key_ = -1;
  int pending_idx_ = 0;
  int64_t pending_at_ = 0;
  std::chrono::steady_clock::time_point last_touch_;
};

}  // namespace stopwatch
